import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  type AttachmentKind,
  attachmentExtensionForKind,
  attachmentKindForFilePath,
  type NoscoInspectResult,
  noscoInspectToSourceFields,
  type ProjectData,
  type SourceItem,
} from '@ziegel/shared';
import type {
  ReaderManifest,
  ReaderSearchHit,
  ReaderSectionContent,
  SourceInput,
} from '../../shared/ipc';
import type { NoscoService } from '../nosco-service';
import { type DnsLookup, fetchSafeRemotePdf } from '../pdf-download';
import { validatePdfStream, verifyPdfHeader } from '../pdf-header';
import {
  computeFileSha256,
  type FileChange,
  fileInfo,
  projectPath,
  sibling,
} from '../project-files';
import {
  extractEpubMetadata,
  PublicationService,
  readBoundedSnapshotBytes,
  validateAndSanitizeSnapshotBytes,
} from '../publications';
import {
  findById,
  now,
  type OpenProject,
  type ProjectCommands,
  ProjectDraft,
} from './project-store';

export interface StagedAttachment {
  path: string;
  kind: AttachmentKind;
  sha256: string;
  canonicalText?: string;
  inspection?: Promise<NoscoInspectResult | undefined>;
  epubMetadata?: Awaited<ReturnType<typeof extractEpubMetadata>>;
}

export async function stageAttachment(
  destination: string,
  kind: AttachmentKind,
  input: Pick<SourceInput, 'localFilePath' | 'pdfUrl'> & {
    pageUrl?: string;
    title?: string;
    sourceUrl?: string;
    snapshotBytes?: Uint8Array;
    preserveSnapshotMetadata?: boolean;
  },
  fetchImpl?: typeof globalThis.fetch,
  options?: {
    allowPrivateHosts?: boolean;
    lookupImpl?: DnsLookup;
    signal?: AbortSignal;
  },
): Promise<StagedAttachment> {
  const ext = attachmentExtensionForKind(kind);
  const temporary = sibling(destination, ext);
  try {
    await mkdir(dirname(destination), { recursive: true });
    let canonicalText: string | undefined;
    let epubMetadata: StagedAttachment['epubMetadata'];
    if (kind === 'pdf') {
      if (input.localFilePath) {
        await copyFile(input.localFilePath, temporary);
        await verifyPdfHeader(temporary);
      } else if (input.pdfUrl) {
        const { response } = await fetchSafeRemotePdf(input.pdfUrl, {
          fetchImpl,
          pageUrl: input.pageUrl,
          allowPrivateHosts: options?.allowPrivateHosts,
          lookupImpl: options?.lookupImpl,
          signal: options?.signal,
        });
        if (!response.body) throw new Error('PDF download returned no body.');
        await pipeline(
          response.body,
          validatePdfStream,
          createWriteStream(temporary, { flags: 'wx' }),
        );
      } else {
        throw new Error('Missing PDF source.');
      }
    } else if (kind === 'epub') {
      if (!input.localFilePath) throw new Error('Missing EPUB file.');
      await copyFile(input.localFilePath, temporary);
      epubMetadata = await extractEpubMetadata(temporary);
    } else {
      if (!input.snapshotBytes && !input.localFilePath)
        throw new Error('Missing HTML snapshot file.');
      const raw =
        input.snapshotBytes ??
        (await readBoundedSnapshotBytes(input.localFilePath as string));
      const sanitized = validateAndSanitizeSnapshotBytes(
        raw,
        input.preserveSnapshotMetadata
          ? undefined
          : {
              title: input.title,
              sourceUrl: input.sourceUrl ?? input.pageUrl,
            },
      );
      canonicalText = sanitized.canonicalText;
      await writeFile(temporary, sanitized.bytes, { flag: 'wx' });
    }
    const sha256 = await computeFileSha256(temporary);
    return {
      path: temporary,
      kind,
      sha256,
      canonicalText,
      epubMetadata,
    };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * A command owns each staged install path. Files with identical bytes share
 * one hash-addressed backing file until the batch finishes.
 */
export class AttachmentImportStage {
  private readonly content = new Map<string, string>();

  private constructor(private readonly root: string) {}

  static async create(projectRoot: string) {
    return new AttachmentImportStage(
      await mkdtemp(join(projectRoot, '.ziegel-import-')),
    );
  }

  async stage(
    kind: AttachmentKind,
    input: Parameters<typeof stageAttachment>[2],
    id: string,
    signal?: AbortSignal,
  ) {
    const staged = await stageAttachment(
      join(this.root, 'attachment'),
      kind,
      input,
      undefined,
      { signal },
    );
    const extension = attachmentExtensionForKind(kind);
    const key = staged.sha256 + extension;
    const existing = this.content.get(key);
    const addressed = existing ?? join(this.root, key);
    if (existing) await rm(staged.path, { force: true });
    else {
      await rename(staged.path, addressed);
      this.content.set(key, addressed);
    }
    const path = join(this.root, id + extension);
    await link(addressed, path).catch(() => copyFile(addressed, path));
    return { ...staged, path };
  }

  async dispose() {
    await rm(this.root, { recursive: true, force: true }).catch(console.warn);
  }
}

export function validateImportedImage(png: Uint8Array) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    !(png instanceof Uint8Array) ||
    !signature.every((byte, index) => byte === png[index])
  ) {
    throw new Error('Provide a PNG image.');
  }
}

export async function removeAttachment(
  project: OpenProject,
  data: ProjectData,
  source: SourceItem,
): Promise<FileChange[]> {
  const currentPath = source.attachment?.path;
  if (
    !currentPath ||
    data.sources.some(
      (entry) =>
        entry.id !== source.id && entry.attachment?.path === currentPath,
    )
  )
    return [];
  return [{ path: await projectPath(project.path, currentPath, 'sources') }];
}

interface AttachmentOptions {
  nosco(): NoscoService | undefined;
  registryDir(): string;
  pdfOptions(): {
    fetchImpl?: typeof globalThis.fetch;
    allowPrivateHosts?: boolean;
    lookupImpl?: DnsLookup;
  };
  ensureAvailable(projectPath: string, attachmentPath: string): Promise<void>;
  pdfAttached(projectId: string, sourceId: string): void;
}

export class AttachmentStore {
  private readonly publications = new PublicationService();
  private readonly activeSearches = new Map<string, AbortController>();

  constructor(
    private readonly commands: ProjectCommands,
    private readonly options: AttachmentOptions,
  ) {}

  inspectStagedPdf(staged: StagedAttachment) {
    staged.inspection ??=
      this.options
        .nosco()
        ?.inspectPdf(staged.path)
        .catch(() => undefined) ?? Promise.resolve(undefined);
    return staged.inspection;
  }

  async readPdfMetadata(staged: StagedAttachment, stem: string) {
    const inspection = await this.inspectStagedPdf(staged);
    const fields: ReturnType<typeof noscoInspectToSourceFields> = inspection
      ? noscoInspectToSourceFields(inspection, stem)
      : { title: stem, type: 'misc' as const };
    const ranked = [...(inspection?.identifier_candidates ?? [])].sort(
      (left, right) => right.rank - left.rank,
    );
    return {
      fields: Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ) as typeof fields,
      options: {
        candidateDois: ranked
          .filter(({ kind }) => kind === 'doi')
          .map(({ value }) => value),
        candidateIsbns: ranked
          .filter(({ kind }) => kind === 'isbn')
          .map(({ value }) => value),
        titleIsFallback: fields.title === stem,
      },
    };
  }

  async saveSourceWithAttachment(
    project: OpenProject,
    draft: ProjectDraft,
    source: SourceItem,
    input: Pick<SourceInput, 'localFilePath' | 'pdfUrl'>,
    stagedAttachment?: StagedAttachment,
  ) {
    const { data } = draft;
    let staged = stagedAttachment;
    const previousAttachment = source.attachment;
    try {
      this.commands.assertWritable(project);
      if (!staged && !input.localFilePath && !input.pdfUrl) {
        await this.commands.commit(project, draft, [], {
          mutations: [
            {
              type: 'source:upserted',
              source: structuredClone(source),
            },
          ],
        });
        return;
      }
      const kind =
        staged?.kind ??
        (input.localFilePath
          ? attachmentKindForFilePath(input.localFilePath)
          : 'pdf');
      if (!kind) throw new Error('Choose a local PDF, EPUB, or HTML file.');
      const previous = await removeAttachment(project, data, source);
      const ext = attachmentExtensionForKind(kind);
      const referencedByOther = new Set(
        data.sources
          .filter((entry) => entry.id !== source.id && entry.attachment?.path)
          .map((entry) => entry.attachment?.path as string),
      );
      let relative = `sources/${source.citekey}${ext}`;
      let path = await projectPath(project.path, relative, 'sources');
      for (let attempt = 0; ; attempt++) {
        const occupiedOnDisk =
          Boolean(await fileInfo(path)) && previous[0]?.path !== path;
        if (!referencedByOther.has(relative) && !occupiedOnDisk) break;
        relative =
          attempt === 0
            ? `sources/${source.citekey}-${source.id}${ext}`
            : `sources/${source.citekey}-${source.id}-${attempt + 1}${ext}`;
        path = await projectPath(project.path, relative, 'sources');
      }
      const pdf = this.options.pdfOptions();
      staged ??= await stageAttachment(
        path,
        kind,
        {
          ...input,
          title: source.title,
          sourceUrl: source.url,
        },
        pdf.fetchImpl,
        pdf,
      );
      const pageLabels =
        staged.kind === 'pdf'
          ? (await this.inspectStagedPdf(staged))?.page_labels
          : undefined;
      source.attachment = {
        kind: staged.kind,
        path: relative,
        sha256: staged.sha256,
        ...(pageLabels && { pageLabels }),
      };
      await this.commands.commit(
        project,
        draft,
        [
          ...previous.filter((change) => change.path !== path),
          { path, staged: staged.path },
        ],
        {
          mutations: [
            {
              type: 'source:upserted',
              source: structuredClone(source),
              attachmentChanged: true,
            },
          ],
        },
      );
    } finally {
      if (staged) await rm(staged.path, { force: true }).catch(console.warn);
    }
    if (
      previousAttachment &&
      previousAttachment.sha256 !== source.attachment?.sha256
    ) {
      this.publications.clearCache(previousAttachment.sha256);
    }
    if (source.attachment?.kind === 'pdf') {
      this.options.pdfAttached(data.meta.id, source.id);
    }
  }

  async attachFile(id: string, localFilePath: string): Promise<SourceItem> {
    const kind = isAbsolute(localFilePath)
      ? attachmentKindForFilePath(localFilePath)
      : undefined;
    if (!kind || !(await fileInfo(localFilePath))?.isFile()) {
      throw new Error('Choose a local PDF, EPUB, or HTML file.');
    }
    const project = await this.commands.run(() => {
      const active = this.commands.active();
      this.commands.assertWritable(active);
      findById(active.data.sources, id, 'Source');
      return active;
    });
    const ext = attachmentExtensionForKind(kind);
    const stagingDest = await projectPath(
      project.path,
      `sources/${randomUUID()}${ext}`,
      'sources',
    );
    const staged = await stageAttachment(stagingDest, kind, {
      localFilePath,
      title: project.data.sources.find((s) => s.id === id)?.title,
      sourceUrl: project.data.sources.find((s) => s.id === id)?.url,
    });
    let stagedToCommit: StagedAttachment | undefined = staged;
    try {
      return await this.commands.run(async () => {
        if (this.commands.current() !== project)
          throw new Error('The active project has changed.');
        this.commands.assertWritable(project);
        const draft = new ProjectDraft(project);
        const { data } = draft;
        const source = draft.update(findById(data.sources, id, 'Source'));
        source.updatedAt = now();
        this.commands.bumpSourceGeneration(data.meta.id, source.id);
        const commit = stagedToCommit;
        stagedToCommit = undefined;
        await this.saveSourceWithAttachment(project, draft, source, {}, commit);
        return structuredClone(source);
      });
    } finally {
      if (stagedToCommit)
        await rm(stagedToCommit.path, { force: true }).catch(() => undefined);
    }
  }

  detachAttachment(id: string): Promise<SourceItem> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const source = draft.update(findById(data.sources, id, 'Source'));
      const previous = source.attachment;
      const files = await removeAttachment(project, data, source);
      delete source.attachment;
      source.updatedAt = now();
      this.commands.bumpSourceGeneration(data.meta.id, source.id);
      await this.commands.commit(project, draft, files, {
        mutations: [
          {
            type: 'source:upserted',
            source: structuredClone(source),
            attachmentChanged: true,
          },
        ],
      });
      if (previous) this.publications.clearCache(previous.sha256);
      return structuredClone(source);
    });
  }

  private async ensureAttachmentReady(id: string) {
    const target = await this.commands.run(() => {
      const project = this.commands.active();
      const source = findById(project.data.sources, id, 'Source');
      return source.attachment
        ? { path: project.path, attachmentPath: source.attachment.path }
        : null;
    });
    if (!target) return;
    await this.options.ensureAvailable(target.path, target.attachmentPath);
  }

  async storePdfPageLabels(root: string, sha256: string, pageLabels: string[]) {
    await this.commands.run(async () => {
      const project = this.commands.current();
      if (
        !project ||
        project.path !== root ||
        !this.commands.isWritable(project)
      )
        return;
      const needsLabels = ({ attachment }: SourceItem) =>
        attachment?.kind === 'pdf' &&
        attachment.sha256 === sha256 &&
        !isDeepStrictEqual(attachment.pageLabels, pageLabels);
      if (!project.data.sources.some(needsLabels)) return;
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const updated = data.sources
        .filter(needsLabels)
        .map((source) => draft.update(source));
      for (const source of updated) {
        if (source.attachment) source.attachment.pageLabels = pageLabels;
      }
      await this.commands.commit(project, draft);
    });
  }

  async readPdf(id: string): Promise<Uint8Array | null> {
    await this.ensureAttachmentReady(id);
    return this.commands.run(async () => {
      const project = this.commands.active();
      const source = findById(project.data.sources, id, 'Source');
      if (source.attachment?.kind !== 'pdf') return null;
      return new Uint8Array(
        await readFile(
          await projectPath(project.path, source.attachment.path, 'pdfSources'),
        ),
      );
    });
  }

  private isCurrentDomAttachment(
    projectId: string,
    sourceId: string,
    sha256: string,
  ): boolean {
    const project = this.commands.current();
    if (!project || project.data.meta.id !== projectId) return false;
    const source = project.data.sources.find((entry) => entry.id === sourceId);
    return source?.attachment?.sha256 === sha256;
  }

  private async resolveDomAttachment(
    id: string,
    expectedSha256?: string,
  ): Promise<{
    projectId: string;
    filePath: string;
    kind: 'epub' | 'snapshot';
    sha256: string;
  } | null> {
    await this.ensureAttachmentReady(id);
    return this.commands.run(async () => {
      const project = this.commands.active();
      const source = findById(project.data.sources, id, 'Source');
      const attachment = source.attachment;
      if (
        !attachment ||
        (attachment.kind !== 'epub' && attachment.kind !== 'snapshot')
      ) {
        return null;
      }
      if (expectedSha256 && attachment.sha256 !== expectedSha256) {
        return null;
      }
      const filePath = await projectPath(
        project.path,
        attachment.path,
        'sources',
      );
      if (!(await fileInfo(filePath))?.isFile()) return null;
      return {
        projectId: project.data.meta.id,
        filePath,
        kind: attachment.kind,
        sha256: attachment.sha256,
      };
    });
  }

  async getReaderManifest(id: string): Promise<ReaderManifest | null> {
    const resolved = await this.resolveDomAttachment(id);
    if (!resolved) return null;
    try {
      const manifest = await this.publications.getManifest(
        resolved.filePath,
        resolved.kind,
        resolved.sha256,
      );
      if (!this.isCurrentDomAttachment(resolved.projectId, id, resolved.sha256))
        return null;
      return manifest;
    } catch {
      if (!this.isCurrentDomAttachment(resolved.projectId, id, resolved.sha256))
        return null;
      throw new Error('Could not read attachment manifest.');
    }
  }

  async readReaderSection(
    id: string,
    sectionIndex: number,
    expectedSha256?: string,
  ): Promise<ReaderSectionContent | null> {
    const resolved = await this.resolveDomAttachment(id, expectedSha256);
    if (!resolved) return null;
    try {
      const section = await this.publications.readSection(
        resolved.filePath,
        resolved.kind,
        resolved.sha256,
        sectionIndex,
      );
      if (!this.isCurrentDomAttachment(resolved.projectId, id, resolved.sha256))
        return null;
      return section;
    } catch {
      if (!this.isCurrentDomAttachment(resolved.projectId, id, resolved.sha256))
        return null;
      throw new Error('Could not read attachment section.');
    }
  }

  async searchReaderDocument(
    id: string,
    query: string,
    expectedSha256?: string,
  ): Promise<ReaderSearchHit[]> {
    this.activeSearches.get(id)?.abort();
    const controller = new AbortController();
    this.activeSearches.set(id, controller);
    try {
      const resolved = await this.resolveDomAttachment(id, expectedSha256);
      if (!resolved || controller.signal.aborted) return [];
      const hits = await this.publications.searchDocument(
        resolved.filePath,
        resolved.kind,
        resolved.sha256,
        query,
        { signal: controller.signal },
      );
      if (
        controller.signal.aborted ||
        !this.isCurrentDomAttachment(resolved.projectId, id, resolved.sha256)
      ) {
        return [];
      }
      return hits;
    } finally {
      if (this.activeSearches.get(id) === controller) {
        this.activeSearches.delete(id);
      }
    }
  }

  async resolveAttachmentPath(sourceId: string): Promise<string> {
    await this.ensureAttachmentReady(sourceId);
    return this.commands.run(async () => {
      const project = this.commands.active();
      const source = findById(project.data.sources, sourceId, 'Source');
      if (!source.attachment)
        throw new Error('No file attached to this source.');
      const absolute = await projectPath(
        project.path,
        source.attachment.path,
        'sources',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error('The attached file could not be found.');
      return absolute;
    });
  }

  async prepareExternalAttachmentPath(sourceId: string): Promise<string> {
    await this.ensureAttachmentReady(sourceId);
    const target = await this.commands.run(async () => {
      const project = this.commands.active();
      const source = findById(project.data.sources, sourceId, 'Source');
      if (!source.attachment)
        throw new Error('No file attached to this source.');
      const absolute = await projectPath(
        project.path,
        source.attachment.path,
        'sources',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error('The attached file could not be found.');
      return { absolute, kind: source.attachment.kind };
    });
    if (target.kind !== 'snapshot') return target.absolute;
    // Always open a freshly sanitized copy externally so synced/modified HTML cannot run scripts.
    const raw = await readBoundedSnapshotBytes(target.absolute);
    const sanitized = validateAndSanitizeSnapshotBytes(raw);
    const hash = createHash('sha256').update(sanitized.bytes).digest('hex');
    const dir = join(this.options.registryDir(), 'external-snapshots');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const safePath = join(dir, `${hash}.html`);
    const temporary = sibling(safePath, '.html');
    try {
      await writeFile(temporary, sanitized.bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, safePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return safePath;
  }
}
