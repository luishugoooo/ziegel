import { COPYFILE_EXCL, COPYFILE_FICLONE } from 'node:constants';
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
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  type AttachmentKind,
  appendAttachment,
  attachmentExtensionForKind,
  attachmentKindForFilePath,
  type NoscoInspectResult,
  noscoInspectToSourceFields,
  promoteAttachment,
  removeAttachment,
  renameAttachment,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  type WorkspaceData,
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
  extractEpubMetadata,
  PublicationService,
  readBoundedSnapshotBytes,
  validateAndSanitizeSnapshotBytes,
} from '../publications';
import {
  computeFileSha256,
  type FileChange,
  fileInfo,
  sibling,
  workspacePath,
} from '../workspace-files';
import {
  findById,
  now,
  type OpenWorkspace,
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

export async function copyFileWithReflink(
  source: string,
  destination: string,
  exclusive = false,
): Promise<void> {
  const exclFlag = exclusive ? COPYFILE_EXCL : 0;
  try {
    await copyFile(source, destination, exclFlag | COPYFILE_FICLONE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (
      code === 'ENOSYS' ||
      code === 'ENOTSUP' ||
      code === 'EOPNOTSUPP' ||
      code === 'EXDEV' ||
      code === 'EINVAL' ||
      code === 'EPERM'
    ) {
      await copyFile(source, destination, exclFlag);
      return;
    }
    throw error;
  }
}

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
        await copyFileWithReflink(input.localFilePath, temporary, true);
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
      await copyFileWithReflink(input.localFilePath, temporary, true);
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

  static async create(workspaceRoot: string) {
    return new AttachmentImportStage(
      await mkdtemp(join(workspaceRoot, '.ziegel-import-')),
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

export async function unreferencedAttachmentFiles(
  workspace: OpenWorkspace,
  data: WorkspaceData,
  source: SourceItem | SourceItem[],
): Promise<FileChange[]> {
  const used = new Set(
    data.sources.flatMap((entry) =>
      sourceAttachments(entry).map((file) => file.path),
    ),
  );
  const unused = (Array.isArray(source) ? source : [source])
    .flatMap(sourceAttachments)
    .filter((file) => {
      if (used.has(file.path)) return false;
      used.add(file.path);
      return true;
    });
  return Promise.all(
    unused.map(async (file) => ({
      path: await workspacePath(workspace.path, file.path, 'sources'),
    })),
  );
}

interface AttachmentOptions {
  nosco(): NoscoService | undefined;
  registryDir(): string;
  pdfOptions(): {
    fetchImpl?: typeof globalThis.fetch;
    allowPrivateHosts?: boolean;
    lookupImpl?: DnsLookup;
  };
  ensureAvailable(workspacePath: string, attachmentPath: string): Promise<void>;
  pdfAttached(workspaceId: string, sourceId: string): void;
}

export class AttachmentStore {
  private readonly publications = new PublicationService();
  private readonly activeSearches = new Map<string, AbortController>();

  constructor(
    private readonly commands: WorkspaceCommands,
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

  private async installFiles(
    workspace: OpenWorkspace,
    draft: WorkspaceDraft,
    source: SourceItem,
    stagedFiles: Array<{ staged: StagedAttachment; name?: string }>,
  ) {
    const referenced = new Set(
      stagedFiles.length
        ? draft.data.sources.flatMap((entry) =>
            sourceAttachments(entry).map((file) => file.path.toLowerCase()),
          )
        : [],
    );
    const files: FileChange[] = [];
    let addedPdf = false;
    for (const { staged, name } of stagedFiles) {
      if (sourceAttachment(source, staged.sha256)) continue;
      const ext = attachmentExtensionForKind(staged.kind);
      for (let attempt = 1; ; attempt++) {
        const suffix = attempt === 1 ? '' : `-${attempt}`;
        const relative = `sources/${source.citekey}${suffix}${ext}`;
        if (referenced.has(relative.toLowerCase())) continue;
        const path = await workspacePath(workspace.path, relative, 'sources');
        if (await fileInfo(path)) continue;
        referenced.add(relative.toLowerCase());
        const pageLabels =
          staged.kind === 'pdf'
            ? (await this.inspectStagedPdf(staged))?.page_labels
            : undefined;
        appendAttachment(source, {
          kind: staged.kind,
          path: relative,
          sha256: staged.sha256,
          ...(name && { name }),
          ...(pageLabels && { pageLabels }),
        });
        files.push({ path, staged: staged.path });
        if (staged.kind === 'pdf') addedPdf = true;
        break;
      }
    }
    await this.commands.commit(workspace, draft, files, {
      mutations: [
        {
          type: 'source:upserted',
          source: structuredClone(source),
          ...(files.length > 0 && { attachmentChanged: true }),
        },
      ],
    });
    if (addedPdf) this.options.pdfAttached(draft.data.meta.id, source.id);
  }

  async saveSourceWithAttachment(
    workspace: OpenWorkspace,
    draft: WorkspaceDraft,
    source: SourceItem,
    input: Pick<SourceInput, 'localFilePath' | 'pdfUrl'> & {
      displayName?: string;
    },
    stagedAttachment?: StagedAttachment,
  ) {
    let staged = stagedAttachment;
    try {
      this.commands.assertWritable(workspace);
      if (!staged && (input.localFilePath || input.pdfUrl)) {
        const kind = input.localFilePath
          ? attachmentKindForFilePath(input.localFilePath)
          : 'pdf';
        if (!kind) throw new Error('Choose a local PDF, EPUB, or HTML file.');
        const pdf = this.options.pdfOptions();
        const path = await workspacePath(
          workspace.path,
          `sources/${randomUUID()}${attachmentExtensionForKind(kind)}`,
          'sources',
        );
        staged = await stageAttachment(
          path,
          kind,
          { ...input, title: source.title, sourceUrl: source.url },
          pdf.fetchImpl,
          pdf,
        );
      }
      const name = input.localFilePath
        ? (input.displayName ?? basename(input.localFilePath))
        : undefined;
      await this.installFiles(
        workspace,
        draft,
        source,
        staged ? [{ staged, name }] : [],
      );
    } finally {
      if (staged) await rm(staged.path, { force: true }).catch(console.warn);
    }
  }

  attachFile(id: string, path: string) {
    return this.attachFiles(id, [path]);
  }

  async attachFiles(
    id: string,
    paths: string[],
    workspaceId?: string,
    displayName?: string,
  ): Promise<SourceItem> {
    const { workspace, title, url } = await this.commands.run(() => {
      const workspace = this.commands.active();
      if (workspaceId && workspace.data.meta.id !== workspaceId)
        throw new Error('The active workspace has changed.');
      this.commands.assertWritable(workspace);
      const { title, url } = findById(workspace.data.sources, id, 'Source');
      return { workspace, title, url };
    });
    const staging = await AttachmentImportStage.create(workspace.path);
    try {
      const files: Array<{ staged: StagedAttachment; name: string }> = [];
      for (const localFilePath of new Set(paths)) {
        const kind = isAbsolute(localFilePath)
          ? attachmentKindForFilePath(localFilePath)
          : undefined;
        if (!kind || !(await fileInfo(localFilePath))?.isFile())
          throw new Error('Choose a local PDF, EPUB, or HTML file.');
        const staged = await staging.stage(
          kind,
          { localFilePath, title, sourceUrl: url },
          randomUUID(),
        );
        if (kind === 'pdf') await this.inspectStagedPdf(staged);
        files.push({ staged, name: displayName ?? basename(localFilePath) });
      }
      return await this.commands.run(async () => {
        if (this.commands.current() !== workspace)
          throw new Error('The active workspace has changed.');
        this.commands.assertWritable(workspace);
        const previous = findById(workspace.data.sources, id, 'Source');
        if (
          files.every(({ staged }) => sourceAttachment(previous, staged.sha256))
        )
          return structuredClone(previous);
        const draft = new WorkspaceDraft(workspace);
        const source = draft.update(previous);
        source.updatedAt = now();
        this.commands.bumpSourceGeneration(workspace.data.meta.id, id);
        await this.installFiles(workspace, draft, source, files);
        return structuredClone(source);
      });
    } finally {
      await staging.dispose();
    }
  }

  detachAttachment(id: string, hash?: string) {
    return this.changeAttachment(id, hash, 'detach');
  }

  changeAttachment(
    id: string,
    hash: string | undefined,
    action: 'primary' | 'rename' | 'detach',
    name?: string,
  ): Promise<SourceItem> {
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      this.commands.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const previous = findById(workspace.data.sources, id, 'Source');
      const source = draft.update(previous);
      const file =
        action === 'rename'
          ? renameAttachment(source, hash, name ?? '')
          : action === 'primary'
            ? promoteAttachment(source, hash)
            : action === 'detach'
              ? removeAttachment(source, hash)
              : (() => {
                  throw new Error('Unknown attachment operation.');
                })();
      if (!file) throw new Error('Attachment unavailable.');
      source.updatedAt = now();
      this.commands.bumpSourceGeneration(workspace.data.meta.id, id);
      const files =
        action === 'detach'
          ? await unreferencedAttachmentFiles(workspace, draft.data, previous)
          : [];
      await this.commands.commit(workspace, draft, files, {
        mutations: [
          {
            type: 'source:upserted',
            source: structuredClone(source),
            attachmentChanged: action !== 'rename',
          },
        ],
      });
      if (action === 'detach') this.publications.clearCache(file.sha256);
      return structuredClone(source);
    });
  }

  private async ensureAttachmentReady(id: string, hash?: string) {
    const target = await this.commands.runRead(() => {
      const workspace = this.commands.active();
      const source = findById(workspace.data.sources, id, 'Source');
      const file = sourceAttachment(source, hash);
      return file ? { path: workspace.path, attachmentPath: file.path } : null;
    });
    if (!target) return;
    await this.options.ensureAvailable(target.path, target.attachmentPath);
  }

  async storePdfPageLabels(root: string, sha256: string, pageLabels: string[]) {
    await this.commands.run(async () => {
      const workspace = this.commands.current();
      if (
        !workspace ||
        workspace.path !== root ||
        !this.commands.isWritable(workspace)
      )
        return;
      const needsLabels = (source: SourceItem) =>
        sourceAttachments(source).some(
          (attachment) =>
            attachment?.kind === 'pdf' &&
            attachment.sha256 === sha256 &&
            !isDeepStrictEqual(attachment.pageLabels, pageLabels),
        );
      if (!workspace.data.sources.some(needsLabels)) return;
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const updated = data.sources
        .filter(needsLabels)
        .map((source) => draft.update(source));
      for (const source of updated) {
        const file = sourceAttachment(source, sha256);
        if (file) file.pageLabels = pageLabels;
      }
      await this.commands.commit(workspace, draft);
    });
  }

  async readPdf(
    id: string,
    expectedSha256?: string,
  ): Promise<Uint8Array | null> {
    await this.ensureAttachmentReady(id, expectedSha256);
    return this.commands.runRead(async () => {
      const workspace = this.commands.active();
      const source = findById(workspace.data.sources, id, 'Source');
      const file = sourceAttachment(source, expectedSha256);
      if (file?.kind !== 'pdf') return null;
      const buf = await readFile(
        await workspacePath(workspace.path, file.path, 'pdfSources'),
      );
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });
  }

  private isCurrentDomAttachment(
    workspaceId: string,
    sourceId: string,
    sha256: string,
  ): boolean {
    const workspace = this.commands.current();
    if (!workspace || workspace.data.meta.id !== workspaceId) return false;
    const source = workspace.data.sources.find(
      (entry) => entry.id === sourceId,
    );
    return !!source && !!sourceAttachment(source, sha256);
  }

  private async resolveDomAttachment(
    id: string,
    expectedSha256?: string,
  ): Promise<{
    workspaceId: string;
    filePath: string;
    kind: 'epub' | 'snapshot';
    sha256: string;
  } | null> {
    await this.ensureAttachmentReady(id, expectedSha256);
    return this.commands.runRead(async () => {
      const workspace = this.commands.active();
      const source = findById(workspace.data.sources, id, 'Source');
      const attachment = sourceAttachment(source, expectedSha256);
      if (
        !attachment ||
        (attachment.kind !== 'epub' && attachment.kind !== 'snapshot')
      ) {
        return null;
      }
      if (expectedSha256 && attachment.sha256 !== expectedSha256) {
        return null;
      }
      const filePath = await workspacePath(
        workspace.path,
        attachment.path,
        'sources',
      );
      if (!(await fileInfo(filePath))?.isFile()) return null;
      return {
        workspaceId: workspace.data.meta.id,
        filePath,
        kind: attachment.kind,
        sha256: attachment.sha256,
      };
    });
  }

  async getReaderManifest(
    id: string,
    hash?: string,
  ): Promise<ReaderManifest | null> {
    const resolved = await this.resolveDomAttachment(id, hash);
    if (!resolved) return null;
    try {
      const manifest = await this.publications.getManifest(
        resolved.filePath,
        resolved.kind,
        resolved.sha256,
      );
      if (
        !this.isCurrentDomAttachment(resolved.workspaceId, id, resolved.sha256)
      )
        return null;
      return manifest;
    } catch {
      if (
        !this.isCurrentDomAttachment(resolved.workspaceId, id, resolved.sha256)
      )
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
      if (
        !this.isCurrentDomAttachment(resolved.workspaceId, id, resolved.sha256)
      )
        return null;
      return section;
    } catch {
      if (
        !this.isCurrentDomAttachment(resolved.workspaceId, id, resolved.sha256)
      )
        return null;
      throw new Error('Could not read attachment section.');
    }
  }

  async searchReaderDocument(
    id: string,
    query: string,
    expectedSha256?: string,
  ): Promise<ReaderSearchHit[]> {
    const key = `${id}:${expectedSha256 ?? ''}`;
    this.activeSearches.get(key)?.abort();
    const controller = new AbortController();
    this.activeSearches.set(key, controller);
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
        !this.isCurrentDomAttachment(resolved.workspaceId, id, resolved.sha256)
      ) {
        return [];
      }
      return hits;
    } finally {
      if (this.activeSearches.get(key) === controller) {
        this.activeSearches.delete(key);
      }
    }
  }

  async resolveAttachmentPath(
    sourceId: string,
    hash?: string,
  ): Promise<string> {
    await this.ensureAttachmentReady(sourceId, hash);
    return this.commands.run(async () => {
      const workspace = this.commands.active();
      const source = findById(workspace.data.sources, sourceId, 'Source');
      const file = sourceAttachment(source, hash);
      if (!file) throw new Error('No file attached to this source.');
      const absolute = await workspacePath(
        workspace.path,
        file.path,
        'sources',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error('The attached file could not be found.');
      return absolute;
    });
  }

  async prepareExternalAttachmentPath(
    sourceId: string,
    hash?: string,
  ): Promise<string> {
    await this.ensureAttachmentReady(sourceId, hash);
    const target = await this.commands.run(async () => {
      const workspace = this.commands.active();
      const source = findById(workspace.data.sources, sourceId, 'Source');
      const file = sourceAttachment(source, hash);
      if (!file) throw new Error('No file attached to this source.');
      const absolute = await workspacePath(
        workspace.path,
        file.path,
        'sources',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error('The attached file could not be found.');
      return { absolute, kind: file.kind };
    });
    if (target.kind !== 'snapshot') return target.absolute;
    // Always open a freshly sanitized copy externally so synced/modified HTML cannot run scripts.
    const raw = await readBoundedSnapshotBytes(target.absolute);
    const sanitized = validateAndSanitizeSnapshotBytes(raw);
    const snapshotHash = createHash('sha256')
      .update(sanitized.bytes)
      .digest('hex');
    const dir = join(this.options.registryDir(), 'external-snapshots');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const safePath = join(dir, `${snapshotHash}.html`);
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
