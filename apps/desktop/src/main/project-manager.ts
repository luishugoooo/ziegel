import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, type Stats } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  type AttachmentImportResult,
  type AttachmentKind,
  attachmentExtensionForKind,
  attachmentKindForFilePath,
  type Collection,
  type ConnectorImportPayload,
  type ConnectorImportResponse,
  type ConnectorMatchRequest,
  type ConnectorMatchResponse,
  type ConnectorPendingJob,
  type ConnectorStatusResponse,
  consolidateMetadata,
  createSourceNoteTemplate,
  detectDuplicateOrPreprint,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractMetadataFromHtml,
  extractPmcid,
  extractPmid,
  firstAuthorKey,
  generateBibtex,
  generateCitekey,
  isBookCompatibleIsbnMatch,
  isValidSourceHighlight,
  listOpenAccessPdfCandidates,
  type MetadataConsolidationOptions,
  type MetadataConsolidationResult,
  type MetadataLookupResult,
  type NoscoHeader,
  type NoteSummary,
  normalizeTitle,
  noscoBibItemToSourceFields,
  noscoHeaderToSourceFields,
  type ProjectData,
  type ProjectFileData,
  type ProjectRegistryEntry,
  parseZiegelLink,
  removeHighlightFromMarkdown,
  resolveIdentifierOrUrl,
  type SourceHighlight,
  type SourceItem,
  shouldSyncHighlightToNote,
  sourceIdentifiers,
  sourceOpenUrl,
  syncSourceNoteMetadata,
  type TypstAssetSummary,
  type TypstEntryKind,
  type TypstFileSummary,
  type TypstFolderSummary,
  upsertHighlightInMarkdown,
} from '@ziegel/shared';
import { watch } from 'chokidar';
import type {
  ClipFigureResult,
  CollectionInput,
  CopySourcesFromProjectInput,
  CopySourcesFromProjectResult,
  HighlightIdentity,
  HighlightInput,
  HighlightUpdateFields,
  ImportAttachmentOptions,
  NoteUpdatedEvent,
  PdfFetchStatusEvent,
  ProjectMutationOrigin,
  ProjectSnapshot,
  ProjectUpdatedEvent,
  PromoteGraphNodeInput,
  PromoteGraphNodeResult,
  ReaderManifest,
  ReaderSearchHit,
  ReaderSectionContent,
  SkippedCopySource,
  SourceFields,
  SourceInput,
  SourceUpdateFields,
  SourceUpgradedEvent,
  TypstImportItem,
  TypstMoveResult,
} from '../shared/ipc';
import { renameLeadingNoteHeading } from '../shared/note-heading';
import { copySourceEmbeddingShard } from './embedding-cache';
import type { NoscoService } from './nosco-service';
import {
  type DnsLookup,
  discoverPdfUrlFromLandingPage,
  fetchSafeRemotePdf,
} from './pdf-download';
import { extractPdfFallback, usablePdfTitle } from './pdf-fallback';
import { validatePdfStream, verifyPdfHeader } from './pdf-header';
import type {
  ProjectMutationObserver,
  ProjectMutationPayload,
  SyncProjectionUpdate,
} from './project-events';
import {
  assertNoSymlinksInTree,
  atomicWrite,
  canonicalJson,
  commitFiles,
  computeFileSha256,
  type FileChange,
  fileInfo,
  isMissing,
  projectPath,
  sibling,
} from './project-files';
import {
  extractEpubMetadata,
  PublicationService,
  readBoundedSnapshotBytes,
  validateAndSanitizeSnapshotBytes,
} from './publications';

const projectFile = '.ziegel/project.json';

interface OpenProject {
  path: string;
  data: ProjectData;
}

interface ProjectManagerOptions {
  registryDir: string;
  getProjectsDir?: () => Promise<string | undefined> | string | undefined;
  nosco?: NoscoService;
  onSourceUpgraded?: (event: SourceUpgradedEvent) => void;
  onPdfAttached?: (projectId: string, sourceId: string) => void;
  onPdfFetchStatus?: (event: PdfFetchStatusEvent) => void;
  fetchImpl?: typeof globalThis.fetch;
  allowPrivatePdfHosts?: boolean;
  dnsLookup?: DnsLookup;
  onProjectUpdated?: (event: ProjectUpdatedEvent) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
}

const now = () => new Date().toISOString();
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

interface ProjectListener {
  onProjectUpdated?: (
    event: ProjectUpdatedEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
}

export function slugifyProjectName(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64)
      .replace(/-$/, '') || 'project'
  );
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const path = relative(rootDir, targetPath);
  return Boolean(
    path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path),
  );
}

function requiredName(value: string): string {
  if (!value.trim()) throw new Error('A name is required.');
  return value.trim();
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function findById<T extends { id: string }>(
  items: T[],
  id: string,
  label: string,
): T {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`${label} not found.`);
  return item;
}

const editableSourceKeys = [
  'type',
  'title',
  'authors',
  'year',
  'venue',
  'volume',
  'issue',
  'pages',
  'publisher',
  'doi',
  'arxivId',
  'pmid',
  'pmcid',
  'isbn',
  'url',
  'abstract',
  'tags',
  'collectionIds',
] as const satisfies readonly (keyof SourceFields)[];

function sourceFields(input: Partial<SourceFields>): Partial<SourceFields> {
  return Object.fromEntries(
    editableSourceKeys
      .filter((key) => Object.hasOwn(input, key))
      .map((key) => [key, input[key]]),
  );
}

function applySourceFields(source: SourceItem, changes: Partial<SourceFields>) {
  Object.assign(source, sourceFields(changes));
  source.title = requiredName(source.title);
  source.updatedAt = now();
}

async function listFiles(root: string, prefix = 'notes'): Promise<string[]> {
  const info = await fileInfo(join(root, prefix));
  if (!info?.isDirectory()) return [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.ziegel-')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, path)));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      files.push(path);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function sortedUniqueIds(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

function normalizeNoteCollectionIds(
  map: Record<string, string[]>,
): Record<string, string[]> {
  const normalized: Record<string, string[]> = {};
  for (const path of Object.keys(map).sort()) {
    const ids = sortedUniqueIds(map[path] ?? []);
    if (ids.length) normalized[path] = ids;
  }
  return normalized;
}

function projectFileData(data: ProjectData): ProjectFileData {
  return {
    meta: data.meta,
    collections: data.collections,
    noteCollections: data.noteCollections,
    noteCollectionIds: normalizeNoteCollectionIds(data.noteCollectionIds),
  };
}

function sourceDataPath(id: string): string {
  return `.ziegel/sources/${id}.json`;
}

function validateNoteCollectionId(project: ProjectData, id: string) {
  if (
    !project.noteCollections.some((entry) => entry.id === id) &&
    !project.collections.some((entry) => entry.id === id)
  ) {
    throw new Error('Collection not found.');
  }
}

function validateNoteCollectionIds(
  project: ProjectData,
  collectionIds: string[],
): string[] {
  if (!Array.isArray(collectionIds))
    throw new Error('Collections must be an array.');
  for (const id of collectionIds) validateNoteCollectionId(project, id);
  return sortedUniqueIds(collectionIds);
}

function validateSource(project: ProjectData, source: SourceItem) {
  if (
    !Array.isArray(source.authors) ||
    !Array.isArray(source.tags) ||
    !Array.isArray(source.collectionIds)
  ) {
    throw new Error('Authors, tags, and collections must be arrays.');
  }
  for (const id of source.collectionIds)
    findById(project.collections, id, 'Collection');
  source.collectionIds = sortedUniqueIds(source.collectionIds);
}

function validateHighlight(highlight: SourceHighlight, source: SourceItem) {
  if (highlight.author !== undefined) {
    if (
      typeof highlight.author !== 'object' ||
      highlight.author === null ||
      Array.isArray(highlight.author) ||
      typeof highlight.author.id !== 'string' ||
      !highlight.author.id.trim() ||
      typeof highlight.author.name !== 'string' ||
      !highlight.author.name.trim()
    ) {
      throw new Error('Highlight author must include a non-empty id and name.');
    }
    highlight.author = {
      id: highlight.author.id.trim(),
      name: highlight.author.name.trim(),
    };
  }
  if (
    highlight.anchor.kind === 'pdf' &&
    highlight.anchor.strokes?.some((stroke) => stroke.width > 0.2)
  ) {
    throw new Error('Highlight strokes must use normalized coordinates.');
  }
  if (!isValidSourceHighlight(highlight, source.id)) {
    throw new Error('Invalid highlight payload.');
  }
}

interface StagedAttachment {
  path: string;
  kind: AttachmentKind;
  sha256: string;
}

async function stageAttachment(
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
    if (kind === 'pdf') {
      if (input.localFilePath) {
        await copyFile(input.localFilePath, temporary);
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
      await verifyPdfHeader(temporary);
    } else if (kind === 'epub') {
      if (!input.localFilePath) throw new Error('Missing EPUB file.');
      await copyFile(input.localFilePath, temporary);
      await extractEpubMetadata(temporary);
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
      await writeFile(temporary, sanitized.bytes, { flag: 'wx' });
    }
    const sha256 = await computeFileSha256(temporary);
    return { path: temporary, kind, sha256 };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function sourceIdentityFingerprint(source: Partial<SourceItem>): string {
  return JSON.stringify({
    doi: extractDoi(source.doi ?? '')?.toLowerCase() ?? null,
    arxivId:
      extractArxivId(source.arxivId ?? '')
        ?.toLowerCase()
        .replace(/v\d+$/, '') ?? null,
    pmid: extractPmid(source.pmid ?? '') ?? null,
    pmcid: extractPmcid(source.pmcid ?? '') ?? null,
    isbn: extractIsbn(source.isbn ?? '') ?? null,
    title: normalizeTitle(source.title ?? ''),
    author: firstAuthorKey(source.authors) ?? null,
    year: source.year ?? null,
  });
}

function connectorMatch(candidate: Partial<SourceItem>, sources: SourceItem[]) {
  const match = detectDuplicateOrPreprint(candidate, sources);
  return match?.kind === 'duplicate' && match.confidence !== 'fuzzy'
    ? match
    : undefined;
}

function mergeMissingMetadata(
  target: SourceItem,
  incoming: Partial<SourceItem>,
  collectionId?: string,
) {
  const fillKeys = [
    'year',
    'venue',
    'volume',
    'issue',
    'pages',
    'publisher',
    'doi',
    'arxivId',
    'pmid',
    'pmcid',
    'isbn',
    'url',
    'abstract',
  ] as const;
  const changes: Partial<SourceFields> = {};
  for (const key of fillKeys) {
    if (!target[key] && incoming[key]) changes[key] = incoming[key];
  }
  if (!target.authors.length && incoming.authors?.length) {
    changes.authors = incoming.authors;
  }
  if (
    target.type === 'misc' &&
    incoming.type &&
    incoming.type !== 'misc' &&
    incoming.type !== 'webpage'
  ) {
    changes.type = incoming.type;
  }
  if (collectionId && !target.collectionIds.includes(collectionId)) {
    changes.collectionIds = [...target.collectionIds, collectionId];
  }
  if (Object.keys(changes).length) applySourceFields(target, changes);
}

const supplementaryPdfTitle =
  /\b(?:supplement(?:ary|al)?|appendix|supporting\s+information|erratum|corrigendum)\b/i;

async function verifyStagedPdfForSource(
  stagedPath: string,
  source: Partial<SourceItem>,
): Promise<boolean> {
  const extracted = await extractPdfFallback(stagedPath).catch(() => undefined);
  if (!extracted) return true;
  const sourceDoi = extractDoi(source.doi ?? '')?.toLowerCase();
  const pdfDoi = extractDoi(extracted.header.doi ?? '')?.toLowerCase();
  const arxivDoiPattern = /^10\.48550\/arxiv\./i;
  if (
    sourceDoi &&
    pdfDoi &&
    !arxivDoiPattern.test(sourceDoi) &&
    !arxivDoiPattern.test(pdfDoi) &&
    sourceDoi !== pdfDoi
  ) {
    return false;
  }
  const sourceArxiv = extractArxivId(source.arxivId ?? '')
    ?.toLowerCase()
    .replace(/v\d+$/, '');
  const pdfArxiv = extractArxivId(extracted.header.arxiv_id ?? '')
    ?.toLowerCase()
    .replace(/v\d+$/, '');
  if (sourceArxiv && pdfArxiv && sourceArxiv !== pdfArxiv) return false;
  const sourceIsbn = extractIsbn(source.isbn ?? '');
  const pdfIsbn = extractIsbn(extracted.header.isbn ?? '');
  if (sourceIsbn && pdfIsbn && sourceIsbn !== pdfIsbn) return false;
  if (
    extracted.header.title &&
    supplementaryPdfTitle.test(extracted.header.title) &&
    !supplementaryPdfTitle.test(source.title ?? '')
  ) {
    return false;
  }
  return true;
}

function availableCitekey(source: SourceItem, sources: SourceItem[]) {
  // Keep filenames bounded even when imported titles or author names are unusually long.
  return generateCitekey(
    {
      ...source,
      title: source.title.slice(0, 80),
      authors: source.authors.slice(0, 1).map(({ first, last, literal }) => ({
        first,
        last: last.slice(0, 80),
        literal: literal?.slice(0, 80),
      })),
    },
    sources.map(({ citekey }) => citekey),
  );
}

async function availableCopyPath(
  root: string,
  path: string,
  kind: 'sources' | 'notes' | 'assets',
  used: Set<string>,
  suffix: string,
) {
  const extension = posix.extname(path);
  const stem = path.slice(0, -extension.length);
  for (let attempt = 0; ; attempt++) {
    const candidate =
      attempt === 0
        ? path
        : `${stem}-${suffix}${attempt === 1 ? '' : `-${attempt}`}${extension}`;
    const absolute = await projectPath(root, candidate, kind);
    if (used.has(absolute) || (await fileInfo(absolute))) continue;
    used.add(absolute);
    return { path: candidate, absolute };
  }
}

async function copyNoteAssets(
  content: string,
  fromRoot: string,
  fromNote: string,
  toRoot: string,
  toNote: string,
  files: FileChange[],
  usedPaths: Set<string>,
  copiedAssetPaths?: string[],
) {
  const images =
    /(!?\[[^\]\r\n]*\]\(\s*)(?:<([^<>\r\n]+)>|([^\s<>()]+))(?=\s|\))|(<img\b[^>]*?\s+src\s*=\s*)(["'])([^"']+)\5/gi;
  const replacements = new Map<string, string>();
  const assets = new Map<string, string>();
  for (const match of content.matchAll(images)) {
    const target = match[2] ?? match[3] ?? match[6];
    if (replacements.has(target) || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target))
      continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      continue;
    }
    const path = decoded.startsWith('notes/assets/')
      ? posix.normalize(decoded)
      : posix.join(posix.dirname(fromNote), decoded);
    if (!/^notes\/assets\/[^/]+\.png$/i.test(path)) continue;
    let copied = assets.get(path);
    if (!copied) {
      const absolute = await projectPath(fromRoot, path, 'assets');
      const bytes = await readFile(absolute).catch((error) => {
        if (!isMissing(error)) throw error;
      });
      if (!bytes) continue;
      const destination = await availableCopyPath(
        toRoot,
        path,
        'assets',
        usedPaths,
        randomUUID().slice(0, 8),
      );
      files.push({ path: destination.absolute, content: bytes });
      copied = destination.path;
      assets.set(path, copied);
      copiedAssetPaths?.push(copied);
    }
    replacements.set(
      target,
      posix
        .relative(posix.dirname(toNote), copied)
        .split('/')
        .map((part) =>
          encodeURIComponent(part).replace(
            /[()']/g,
            (char) => `%${char.charCodeAt(0).toString(16)}`,
          ),
        )
        .join('/'),
    );
  }
  return content.replace(
    images,
    (image, markdown, angleHref, href, html, quote, src) => {
      const replacement = replacements.get(angleHref ?? href ?? src);
      if (!replacement) return image;
      return markdown
        ? `${markdown}${angleHref ? `<${replacement}>` : replacement}`
        : `${html}${quote}${replacement}${quote}`;
    },
  );
}

type TypstEntries = Pick<
  ProjectSnapshot,
  'typstFiles' | 'typstAssets' | 'typstFolders'
>;

function typstFileEntry(
  path: string,
  info: Stats,
): TypstFileSummary | TypstAssetSummary {
  const name = posix.basename(path);
  const extension = posix.extname(name).toLowerCase();
  const updatedAt = info.mtime.toISOString();
  return extension === '.typ'
    ? { path, name: posix.basename(name, posix.extname(name)), updatedAt }
    : { path, name, extension, sizeBytes: info.size, updatedAt };
}

function byTypstPath(left: { path: string }, right: { path: string }) {
  return left.path.localeCompare(right.path);
}

export class ProjectManager {
  private readonly publications = new PublicationService();
  private active?: OpenProject;
  private stopTypstWatcher?: () => void;
  private externalWatcherManaged = false;
  private activating = false;
  private publishedTypstEntries?: TypstEntries;
  private readonly listeners = new Set<ProjectListener>();
  private readonly mutationObservers = new Set<ProjectMutationObserver>();
  private readonly noteSummaryCache = new Map<
    string,
    { mtimeMs: number; title: string; updatedAt: string }
  >();
  private readonly sourceGenerations = new Map<string, number>();
  private readonly activePdfJobs = new Map<
    string,
    Promise<PdfFetchStatusEvent>
  >();
  private readonly pendingBrowserJobs = new Map<
    string,
    {
      jobId: string;
      projectId: string;
      projectPath: string;
      sourceId: string;
      title: string;
      fingerprint: string;
      generation: number;
      source: Partial<SourceItem> & { title: string };
      openUrl?: string;
      expiresAt: number;
      fulfilledSha256?: string;
    }
  >();
  private activePdfFetchCount = 0;
  private readonly pdfFetchWaiters: Array<() => void> = [];

  private sourceKey(projectId: string, sourceId: string) {
    return `${projectId}:${sourceId}`;
  }

  private getSourceGeneration(projectId: string, sourceId: string): number {
    return this.sourceGenerations.get(this.sourceKey(projectId, sourceId)) ?? 0;
  }

  private bumpSourceGeneration(projectId: string, sourceId: string): void {
    const key = this.sourceKey(projectId, sourceId);
    this.sourceGenerations.set(key, (this.sourceGenerations.get(key) ?? 0) + 1);
    for (const [jobId, job] of this.pendingBrowserJobs) {
      if (job.projectId === projectId && job.sourceId === sourceId) {
        this.pendingBrowserJobs.delete(jobId);
      }
    }
  }

  private async withPdfFetchSlot<T>(work: () => Promise<T>): Promise<T> {
    const maxConcurrent = 3;
    if (this.activePdfFetchCount >= maxConcurrent) {
      await new Promise<void>((resolve) => this.pdfFetchWaiters.push(resolve));
    }
    this.activePdfFetchCount++;
    try {
      return await work();
    } finally {
      this.activePdfFetchCount--;
      const next = this.pdfFetchWaiters.shift();
      next?.();
    }
  }

  private prunePendingBrowserJobs() {
    const current = Date.now();
    for (const [jobId, job] of this.pendingBrowserJobs) {
      if (job.expiresAt <= current) this.pendingBrowserJobs.delete(jobId);
    }
  }

  private registerPendingBrowserJob(
    project: OpenProject,
    source: SourceItem,
    openUrl?: string,
  ): ConnectorPendingJob {
    this.prunePendingBrowserJobs();
    const projectId = project.data.meta.id;
    const ttlMs = 15 * 60 * 1000;
    const expiresAt = Date.now() + ttlMs;
    for (const job of this.pendingBrowserJobs.values()) {
      if (
        job.projectId === projectId &&
        job.sourceId === source.id &&
        !job.fulfilledSha256
      ) {
        if (job.fingerprint !== sourceIdentityFingerprint(source)) {
          this.pendingBrowserJobs.delete(job.jobId);
          continue;
        }
        job.expiresAt = expiresAt;
        job.title = source.title;
        job.source = structuredClone(source);
        job.openUrl = openUrl ?? job.openUrl;
        return {
          jobId: job.jobId,
          sourceId: job.sourceId,
          projectId: job.projectId,
          title: job.title,
          expiresAt: new Date(job.expiresAt).toISOString(),
        };
      }
    }
    const jobId = randomUUID();
    this.pendingBrowserJobs.set(jobId, {
      jobId,
      projectId,
      projectPath: project.path,
      sourceId: source.id,
      title: source.title,
      fingerprint: sourceIdentityFingerprint(source),
      generation: this.getSourceGeneration(projectId, source.id),
      source: structuredClone(source),
      openUrl,
      expiresAt,
    });
    return {
      jobId,
      sourceId: source.id,
      projectId,
      title: source.title,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private findMatchingPendingJob(
    candidate: Partial<SourceItem> & { title: string },
    projectId?: string,
    pageUrl?: string,
  ): ConnectorPendingJob | undefined {
    this.prunePendingBrowserJobs();
    let found: ConnectorPendingJob | undefined;
    for (const job of this.pendingBrowserJobs.values()) {
      if (job.fulfilledSha256) continue;
      if (projectId && job.projectId !== projectId) continue;
      const match = detectDuplicateOrPreprint(candidate, [
        job.source as SourceItem,
      ]);
      if (
        match?.confidence === 'exact' ||
        (pageUrl === job.openUrl && !!pageUrl)
      ) {
        if (found) return undefined;
        found = {
          jobId: job.jobId,
          sourceId: job.sourceId,
          projectId: job.projectId,
          title: job.title,
          expiresAt: new Date(job.expiresAt).toISOString(),
        };
      }
    }
    return found;
  }

  addListener(listener: ProjectListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  addMutationObserver(observer: ProjectMutationObserver): () => void {
    this.mutationObservers.add(observer);
    return () => this.mutationObservers.delete(observer);
  }

  private assertWritable(project: OpenProject): void {
    const projectId = project.data.meta.id;
    for (const observer of this.mutationObservers) {
      observer.assertWritable?.(projectId, project.path);
    }
  }

  private isWritable(project: OpenProject): boolean {
    try {
      this.assertWritable(project);
      return true;
    } catch {
      return false;
    }
  }

  private async emitMutation(
    project: OpenProject,
    payload: ProjectMutationPayload,
  ): Promise<void> {
    const event = {
      projectId: project.data.meta.id,
      projectPath: project.path,
      ...payload,
    };
    for (const observer of this.mutationObservers) {
      try {
        await observer.onProjectMutation?.(event, project.data);
      } catch (error) {
        console.warn('Ziegel project mutation observer:', error);
      }
    }
  }

  setExternalWatcherManaged(managed: boolean): void {
    if (this.externalWatcherManaged === managed) return;
    this.externalWatcherManaged = managed;
    if (managed) {
      this.stopTypstWatcher?.();
    } else if (this.active && !this.activating) {
      this.watchTypstWorkspace(this.active);
    }
  }

  notifyTypstFsChanges(
    projectId: string,
    changes: { paths?: ReadonlySet<string>; fullScan?: boolean },
  ): Promise<void> {
    return this.run(async () => {
      const project = this.active;
      if (!project || project.data.meta.id !== projectId) return;
      if (!this.wantsProjectUpdates) return;
      const previous = this.publishedTypstEntries;
      let fullScan = changes.fullScan === true || !previous;
      const filtered = new Set<string>();
      for (const rawPath of changes.paths ?? []) {
        const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
        if (normalized === 'typst') {
          fullScan = true;
          continue;
        }
        if (!normalized.startsWith('typst/')) continue;
        const parts = normalized.split('/');
        if (parts.some((part) => !part || part.startsWith('.ziegel-')))
          continue;
        filtered.add(normalized);
      }
      if (!fullScan && !filtered.size) return;
      const entries =
        fullScan || !previous
          ? await this.typstEntries(project)
          : await this.refreshTypstFiles(project, previous, filtered);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      this.notifyProject(project, await this.snapshot(project, entries));
    });
  }

  applySyncProjection(
    projectId: string,
    updateOrProjector:
      | SyncProjectionUpdate
      | ((context: {
          path: string;
          data: ProjectData;
        }) =>
          | Promise<SyncProjectionUpdate | undefined>
          | SyncProjectionUpdate
          | undefined),
  ): Promise<void> {
    return this.run(async () => {
      const project = this.active;
      if (!project || project.data.meta.id !== projectId) return;
      let clonedData: ProjectData | undefined;
      const update =
        typeof updateOrProjector === 'function'
          ? await updateOrProjector({
              path: project.path,
              get data() {
                if (!clonedData) clonedData = structuredClone(project.data);
                return clonedData;
              },
            })
          : updateOrProjector;
      if (!update) return;
      let dataChanged = false;
      if (update.reloadFromDisk) {
        const reloaded = await this.load(project.path);
        if (reloaded.data.meta.id !== projectId) return;
        project.data = reloaded.data;
        this.noteSummaryCache.clear();
        dataChanged = true;
      } else if (update.data) {
        dataChanged = !isDeepStrictEqual(project.data, update.data);
        if (dataChanged) project.data = structuredClone(update.data);
      }
      if (update.updatedNotes?.length) {
        for (const note of update.updatedNotes) {
          this.noteSummaryCache.delete(note.path);
        }
      }
      if (update.refreshNotePaths?.length) {
        for (const notePath of update.refreshNotePaths) {
          this.noteSummaryCache.delete(notePath);
        }
      }
      if (
        this.wantsProjectUpdates &&
        (update.reloadFromDisk ||
          dataChanged ||
          update.typstChanged ||
          Boolean(update.updatedNotes?.length) ||
          Boolean(update.refreshNotePaths?.length) ||
          Boolean(update.updatedPdfHashes?.size))
      ) {
        this.notifyProject(
          project,
          await this.snapshot(project),
          update.updatedPdfHashes,
          'sync',
        );
      }
      if (update.updatedNotes?.length) {
        for (const note of update.updatedNotes) {
          this.notifyNote(project, note.path, note.content, 'sync');
        }
      }
    });
  }

  private get wantsProjectUpdates() {
    return this.options.onProjectUpdated || this.listeners.size > 0;
  }
  private queue = Promise.resolve();
  private readonly registryPath: string;
  private readonly activeSearches = new Map<string, AbortController>();

  constructor(private readonly options: ProjectManagerOptions) {
    this.registryPath = join(options.registryDir, 'recent-projects.json');
  }

  private run<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private requireActive(expectedProjectId?: string): OpenProject {
    if (!this.active) throw new Error('Open a project first.');
    if (expectedProjectId && expectedProjectId !== this.active.data.meta.id)
      throw new Error('The active project has changed.');
    return this.active;
  }

  private async registry(): Promise<ProjectRegistryEntry[]> {
    const stored = await readIfPresent(this.registryPath);
    return stored === undefined ? [] : JSON.parse(stored);
  }

  private async load(
    path: string,
    includeSources = true,
  ): Promise<OpenProject> {
    const root = await realpath(path);
    const file = JSON.parse(
      await readFile(await projectPath(root, projectFile), 'utf8'),
    ) as Partial<ProjectFileData>;
    if (
      typeof file.meta?.id !== 'string' ||
      !file.meta.id ||
      typeof file.meta.name !== 'string' ||
      typeof file.meta.createdAt !== 'string' ||
      !Array.isArray(file.collections) ||
      !Array.isArray(file.noteCollections) ||
      !file.noteCollectionIds ||
      typeof file.noteCollectionIds !== 'object' ||
      Array.isArray(file.noteCollectionIds) ||
      Object.values(file.noteCollectionIds).some(
        (ids) =>
          !Array.isArray(ids) || ids.some((id) => typeof id !== 'string'),
      )
    ) {
      throw new Error('Invalid Ziegel project.');
    }
    const sources: SourceItem[] = [];
    if (includeSources) {
      const sourcesDir = join(root, '.ziegel/sources');
      const dirInfo = await fileInfo(sourcesDir);
      if (dirInfo?.isSymbolicLink())
        throw new Error('Symbolic links are unsupported: .ziegel/sources');
      if (dirInfo?.isDirectory()) {
        const entries = await readdir(sourcesDir, { withFileTypes: true });
        const loaded = await Promise.all(
          entries
            .filter(
              (entry) =>
                !entry.name.startsWith('.ziegel-') &&
                extname(entry.name).toLowerCase() === '.json',
            )
            .map(async (entry) => {
              const absolute = await projectPath(
                root,
                `.ziegel/sources/${entry.name}`,
                'sourceData',
              );
              const source = JSON.parse(
                await readFile(absolute, 'utf8'),
              ) as Partial<SourceItem>;
              if (
                typeof source.id !== 'string' ||
                source.id !== basename(entry.name, '.json') ||
                typeof source.title !== 'string' ||
                !Array.isArray(source.authors) ||
                !Array.isArray(source.tags) ||
                !Array.isArray(source.collectionIds) ||
                !Array.isArray(source.highlights)
              ) {
                throw new Error(`Invalid source metadata: ${entry.name}`);
              }
              return {
                ...(source as SourceItem),
                collectionIds: sortedUniqueIds(source.collectionIds),
              };
            }),
        );
        loaded.sort((left, right) =>
          left.createdAt < right.createdAt
            ? -1
            : left.createdAt > right.createdAt
              ? 1
              : left.id < right.id
                ? -1
                : left.id > right.id
                  ? 1
                  : 0,
        );
        sources.push(...loaded);
      }
    }
    return {
      path: root,
      data: {
        meta: file.meta,
        collections: file.collections,
        noteCollections: file.noteCollections,
        noteCollectionIds: normalizeNoteCollectionIds(file.noteCollectionIds),
        sources,
      },
    };
  }

  private async registryWithProject(
    path: string,
    { id, name }: ProjectData['meta'],
  ) {
    const entries = await this.registry();
    return json([
      { id, name, path, lastOpenedAt: now() },
      ...entries.filter((entry) => entry.id !== id && entry.path !== path),
    ]);
  }

  private async noteSummary(
    project: OpenProject,
    path: string,
    content?: string,
    sourcesByNotePath?: Map<string, SourceItem>,
    validIds?: { citation: Set<string>; all: Set<string> },
  ): Promise<NoteSummary> {
    const absolute = await projectPath(project.path, path, 'notes');
    const info = await fileInfo(absolute);
    if (!info) throw new Error(`Note not found: ${path}`);
    const name = basename(path, extname(path));
    let cached =
      project === this.active ? this.noteSummaryCache.get(path) : undefined;
    if (content !== undefined || cached?.mtimeMs !== info.mtimeMs) {
      const text = content ?? (await readFile(absolute, 'utf8'));
      cached = {
        mtimeMs: info.mtimeMs,
        title: /^#[ \t]+(.+)$/m.exec(text)?.[1].trim() ?? name,
        updatedAt: info.mtime.toISOString(),
      };
      if (project === this.active) this.noteSummaryCache.set(path, cached);
    }
    const citationIds =
      validIds?.citation ??
      new Set(project.data.collections.map(({ id }) => id));
    const allIds =
      validIds?.all ??
      new Set([
        ...citationIds,
        ...project.data.noteCollections.map(({ id }) => id),
      ]);
    const linkedSource = sourcesByNotePath
      ? sourcesByNotePath.get(path)
      : project.data.sources.find((source) => source.notePath === path);
    const mirroredCollectionIds = linkedSource
      ? sortedUniqueIds(
          linkedSource.collectionIds.filter((id) => citationIds.has(id)),
        )
      : [];
    const collectionIds = sortedUniqueIds(
      (project.data.noteCollectionIds[path] ?? []).filter((id) =>
        allIds.has(id),
      ),
    );
    return {
      path,
      name,
      title: cached.title,
      updatedAt: cached.updatedAt,
      sourceId: linkedSource?.id,
      collectionIds,
      mirroredCollectionIds,
    };
  }

  private async noteSummaries(project: OpenProject) {
    const paths = await listFiles(project.path);
    if (project === this.active) {
      const existing = new Set(paths);
      for (const path of this.noteSummaryCache.keys()) {
        if (!existing.has(path)) this.noteSummaryCache.delete(path);
      }
    }
    const sourcesByNotePath = new Map<string, SourceItem>();
    for (const source of project.data.sources) {
      if (source.notePath && !sourcesByNotePath.has(source.notePath))
        sourcesByNotePath.set(source.notePath, source);
    }
    const citation = new Set(project.data.collections.map(({ id }) => id));
    const all = new Set([
      ...citation,
      ...project.data.noteCollections.map(({ id }) => id),
    ]);
    return Promise.all(
      paths.map((path) =>
        this.noteSummary(project, path, undefined, sourcesByNotePath, {
          citation,
          all,
        }),
      ),
    );
  }

  private async typstSummary(
    project: OpenProject,
    path: string,
  ): Promise<TypstFileSummary> {
    const info = await fileInfo(await projectPath(project.path, path, 'typst'));
    if (!info) throw new Error(`Typst file not found: ${path}`);
    return {
      path,
      name: basename(path, extname(path)),
      updatedAt: info.mtime.toISOString(),
    };
  }

  private async typstEntries(project: OpenProject): Promise<TypstEntries> {
    const typstFiles: ProjectSnapshot['typstFiles'] = [];
    const typstAssets: ProjectSnapshot['typstAssets'] = [];
    const typstFolders: ProjectSnapshot['typstFolders'] = [];

    async function walk(prefix: string) {
      const absolute = join(project.path, prefix);
      const entries = await readdir(absolute, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (isMissing(error) || error.code === 'ENOTDIR') return [];
          throw error;
        },
      );
      for (const entry of entries) {
        const { name } = entry;
        if (name.startsWith('.ziegel-')) continue;
        const path = `${prefix}/${name}`;
        if (entry.isDirectory()) {
          typstFolders.push({ path, name });
          await walk(path);
        } else if (entry.isFile()) {
          const info = await fileInfo(join(absolute, name));
          if (!info?.isFile()) continue;
          const summary = typstFileEntry(path, info);
          if ('sizeBytes' in summary) typstAssets.push(summary);
          else typstFiles.push(summary);
        }
      }
    }

    if ((await fileInfo(join(project.path, 'typst')))?.isDirectory())
      await walk('typst');
    for (const entries of [typstFiles, typstAssets, typstFolders])
      entries.sort(byTypstPath);
    return { typstFiles, typstAssets, typstFolders };
  }

  private async refreshTypstFiles(
    project: OpenProject,
    previous: TypstEntries,
    paths: Set<string>,
  ): Promise<TypstEntries> {
    const files = new Map<string, TypstFileSummary | TypstAssetSummary>(
      [...previous.typstFiles, ...previous.typstAssets].map((entry) => [
        entry.path,
        entry,
      ]),
    );
    const checkedParents = new Set<string>();
    let changed = false;
    for (const path of paths) {
      const absolute = join(project.path, path);
      const parent = dirname(absolute);
      if (!checkedParents.has(parent)) {
        // A queued event can outlive its parent directory.
        const actual = await realpath(parent).catch((error) => {
          if (isMissing(error) || error.code === 'ENOTDIR') return undefined;
          throw error;
        });
        if (!actual || relative(parent, actual))
          return this.typstEntries(project);
        checkedParents.add(parent);
      }
      const info = await fileInfo(absolute);
      if (info?.isDirectory()) return this.typstEntries(project);
      const entry = info?.isFile() ? typstFileEntry(path, info) : undefined;
      if (isDeepStrictEqual(entry, files.get(path))) continue;
      if (entry) files.set(path, entry);
      else files.delete(path);
      changed = true;
    }
    if (!changed) return previous;
    const typstFiles: TypstEntries['typstFiles'] = [];
    const typstAssets: TypstEntries['typstAssets'] = [];
    for (const entry of files.values()) {
      if ('sizeBytes' in entry) typstAssets.push(entry);
      else typstFiles.push(entry);
    }
    return {
      typstFiles: typstFiles.sort(byTypstPath),
      typstAssets: typstAssets.sort(byTypstPath),
      typstFolders: previous.typstFolders,
    };
  }

  private async snapshot(
    project: OpenProject,
    entries?: TypstEntries,
  ): Promise<ProjectSnapshot> {
    const [notes, typst] = await Promise.all([
      this.noteSummaries(project),
      entries ?? this.typstEntries(project),
    ]);
    return {
      project: structuredClone(project.data),
      path: project.path,
      notes,
      ...typst,
    };
  }

  private watchTypstWorkspace(project: OpenProject) {
    this.stopTypstWatcher?.();
    // The parent watch also detects a missing or restored Typst directory.
    const watcher = watch(project.path, {
      followSymlinks: false,
      ignoreInitial: true,
      persistent: false,
      ignored: (path, stats) => {
        const child = relative(project.path, path);
        if (!child) return false;
        const parts = child.split(sep);
        return (
          parts[0] !== 'typst' ||
          parts.some((part) => part.startsWith('.ziegel-')) ||
          stats?.isSymbolicLink() === true
        );
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paths = new Set<string>();
    let scanTree = false;
    let refreshing = false;
    const stop = () => {
      clearTimeout(timer);
      this.stopTypstWatcher = undefined;
      void watcher.close().catch(console.warn);
    };
    this.stopTypstWatcher = stop;

    const scheduleRefresh = () => {
      if (refreshing || this.stopTypstWatcher !== stop) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        refreshing = true;
        void refresh()
          .catch(console.warn)
          .finally(() => {
            refreshing = false;
            if (scanTree || paths.size) scheduleRefresh();
          });
      }, 75);
      timer.unref();
    };

    const refresh = async () => {
      const batch = paths;
      paths = new Set();
      const fullScan = scanTree;
      scanTree = false;
      const previous = this.publishedTypstEntries;
      if (!this.wantsProjectUpdates || (!fullScan && !batch.size)) return;
      const entries =
        fullScan || !previous
          ? await this.typstEntries(project)
          : await this.refreshTypstFiles(project, previous, batch);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      await this.run(async () => {
        if (this.stopTypstWatcher !== stop || !this.wantsProjectUpdates) return;
        if (this.publishedTypstEntries !== previous) {
          // A project command published newer state while the scan was running.
          scanTree ||= fullScan;
          for (const path of batch) paths.add(path);
          return;
        }
        this.notifyProject(project, await this.snapshot(project, entries));
      });
    };

    watcher.on('all', (event, path) => {
      const child = relative(project.path, path).split(sep).join('/');
      if (event === 'addDir' || event === 'unlinkDir' || child === 'typst')
        scanTree = true;
      else paths.add(child);
      scheduleRefresh();
    });
    // Reconcile changes made before Chokidar finished attaching.
    watcher.on('ready', () => {
      scanTree = true;
      scheduleRefresh();
    });
    watcher.on('error', console.warn);
  }

  private notifyProject(
    project: OpenProject | undefined,
    snapshot: ProjectSnapshot | null,
    updatedPdfHashes?: ReadonlySet<string>,
    origin?: ProjectMutationOrigin,
  ) {
    if (!snapshot) this.publishedTypstEntries = undefined;
    else if (project === this.active) {
      const { typstFiles, typstAssets, typstFolders } = snapshot;
      this.publishedTypstEntries = { typstFiles, typstAssets, typstFolders };
    }
    const event: ProjectUpdatedEvent = {
      projectId: project?.data.meta.id ?? null,
      activeProjectId: this.active?.data.meta.id ?? null,
      snapshot,
      ...(origin === 'sync' ? { origin } : {}),
    };
    this.options.onProjectUpdated?.(event);
    for (const listener of this.listeners)
      listener.onProjectUpdated?.(event, updatedPdfHashes);
  }

  private notifyNote(
    project: OpenProject,
    path: string,
    content: string | null,
    origin?: ProjectMutationOrigin,
  ) {
    const event: NoteUpdatedEvent = {
      projectId: project.data.meta.id,
      path,
      content,
      ...(origin === 'sync' ? { origin } : {}),
    };
    this.options.onNoteUpdated?.(event);
    for (const listener of this.listeners) listener.onNoteUpdated?.(event);
  }

  private async save(
    project: OpenProject,
    data: ProjectData,
    files: FileChange[] = [],
    sourcesChanged = false,
    changes?: {
      note?: { path: string; content: string };
      updatedPdfHashes?: ReadonlySet<string>;
      onCommitted?: () => Promise<void> | void;
    },
  ) {
    data.noteCollectionIds = normalizeNoteCollectionIds(data.noteCollectionIds);
    for (const source of data.sources)
      source.collectionIds = sortedUniqueIds(source.collectionIds);

    const previousFile = projectFileData(project.data);
    const nextFile = projectFileData(data);
    const projectFileChanged = !isDeepStrictEqual(
      { ...previousFile, meta: { ...previousFile.meta, updatedAt: '' } },
      { ...nextFile, meta: { ...nextFile.meta, updatedAt: '' } },
    );
    const pending: FileChange[] = [...files];
    if (projectFileChanged) {
      data.meta.updatedAt = now();
      pending.push({
        path: await projectPath(project.path, projectFile),
        content: canonicalJson(projectFileData(data)),
      });
    }

    const previousSources = new Map(
      project.data.sources.map((source) => [source.id, source]),
    );
    const nextSources = new Map(
      data.sources.map((source) => [source.id, source]),
    );
    for (const [id, source] of nextSources) {
      if (!isDeepStrictEqual(previousSources.get(id), source)) {
        pending.push({
          path: await projectPath(
            project.path,
            sourceDataPath(id),
            'sourceData',
          ),
          content: canonicalJson(source),
        });
      }
    }
    for (const id of previousSources.keys()) {
      if (!nextSources.has(id)) {
        pending.push({
          path: await projectPath(
            project.path,
            sourceDataPath(id),
            'sourceData',
          ),
        });
      }
    }
    if (sourcesChanged)
      pending.push({
        path: await projectPath(project.path, 'references.bib'),
        content: generateBibtex(data.sources),
      });
    if (pending.length) await commitFiles(pending);
    project.data = data;
    await changes?.onCommitted?.();
    if (changes?.note)
      await this.noteSummary(project, changes.note.path, changes.note.content);
    if (this.wantsProjectUpdates)
      this.notifyProject(
        project,
        await this.snapshot(project),
        changes?.updatedPdfHashes,
      );
  }

  createProject(path: string, name: string): Promise<ProjectSnapshot> {
    return this.run(() => this.create(path, requiredName(name)));
  }

  createManagedProject(name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const projectName = requiredName(name);
      const dir = await this.options.getProjectsDir?.();
      if (!dir) throw new Error('No managed projects folder is configured.');
      await mkdir(dir, { recursive: true });
      const slug = slugifyProjectName(projectName);
      for (let suffix = 1; ; suffix++) {
        const candidate = join(dir, suffix === 1 ? slug : `${slug}-${suffix}`);
        if (await fileInfo(candidate)) continue;
        try {
          await mkdir(candidate);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        return this.create(candidate, projectName);
      }
    });
  }

  private async create(path: string, projectName: string) {
    const location = resolve(path);
    await mkdir(location, { recursive: true });
    const root = await realpath(location);
    if (await fileInfo(await projectPath(root, projectFile)))
      throw new Error('A Ziegel project already exists in this folder.');
    const createdAt = now();
    const project: OpenProject = {
      path: root,
      data: {
        meta: {
          id: randomUUID(),
          name: projectName,
          createdAt,
          updatedAt: createdAt,
          version: 1,
        },
        collections: [],
        noteCollections: [],
        noteCollectionIds: {},
        sources: [],
      },
    };
    const paths = await Promise.all([
      projectPath(root, 'references.bib'),
      projectPath(root, 'typst/.ziegel-init'),
      projectPath(root, projectFile),
      projectPath(root, '.ziegel/sources/.ziegel-init'),
      projectPath(root, 'sources/.ziegel-init'),
      projectPath(root, 'notes/.ziegel-init'),
    ]);
    const [bib, typstDir, metadata, sourceDataDir, sources, notes] = paths;
    if (await fileInfo(bib)) {
      throw new Error('The folder already contains references.bib.');
    }
    await Promise.all([
      mkdir(dirname(sourceDataDir), { recursive: true }),
      mkdir(dirname(sources), { recursive: true }),
      mkdir(dirname(notes), { recursive: true }),
      mkdir(dirname(typstDir), { recursive: true }),
    ]);
    await commitFiles([
      { path: bib, content: generateBibtex([]) },
      {
        path: metadata,
        content: canonicalJson(projectFileData(project.data)),
      },
      {
        path: this.registryPath,
        content: await this.registryWithProject(root, project.data.meta),
      },
    ]);
    return this.activate(project, false);
  }

  private async activate(project: OpenProject, remember = true) {
    const previous = this.active;
    const isSameProject =
      previous !== undefined &&
      previous.path === project.path &&
      previous.data.meta.id === project.data.meta.id;
    this.activating = true;
    try {
      if (previous && !isSameProject) {
        this.stopTypstWatcher?.();
        this.active = undefined;
        this.noteSummaryCache.clear();
        await this.emitMutation(previous, { type: 'project:closed' });
      }
      this.active = project;
      let snapshot: ProjectSnapshot;
      try {
        snapshot = await this.snapshot(project);
        if (remember) {
          await atomicWrite(
            this.registryPath,
            await this.registryWithProject(project.path, project.data.meta),
          );
        }
      } catch (error) {
        this.active = previous;
        this.noteSummaryCache.clear();
        if (previous && !isSameProject) {
          if (!this.externalWatcherManaged) this.watchTypstWorkspace(previous);
          await this.emitMutation(previous, {
            type: 'project:activated',
            data: structuredClone(previous.data),
          });
        }
        throw error;
      }
      if (!isSameProject) {
        await this.emitMutation(project, {
          type: 'project:activated',
          data: structuredClone(project.data),
        });
      }
      if (
        !this.externalWatcherManaged &&
        (!isSameProject || !this.stopTypstWatcher)
      ) {
        this.watchTypstWorkspace(project);
      }
      this.notifyProject(project, snapshot);
      return snapshot;
    } finally {
      this.activating = false;
    }
  }

  openProject(path: string): Promise<ProjectSnapshot> {
    return this.run(async () => this.activate(await this.loadForOpening(path)));
  }

  openRecent(projectId: string): Promise<ProjectSnapshot> {
    return this.run(async () =>
      this.activate(await this.resolveProject(projectId, true)),
    );
  }

  private async loadForOpening(
    path: string,
    projectId?: string,
  ): Promise<OpenProject> {
    const root = await realpath(path);
    if (this.active?.path === root) return this.load(root);
    for (const observer of this.mutationObservers) {
      const outcome = await observer.onProjectOpening?.({
        projectId,
        projectPath: root,
      });
      if (outcome?.data) {
        if (!outcome.reload) return { path: root, data: outcome.data };
        const reloaded = await this.load(root, false);
        reloaded.data.sources = outcome.data.sources;
        return reloaded;
      }
    }
    return this.load(root);
  }

  private async resolveProject(
    projectId?: string,
    opening = false,
  ): Promise<OpenProject> {
    if (!projectId || this.active?.data.meta.id === projectId)
      return this.requireActive();
    const entry = (await this.registry()).find(({ id }) => id === projectId);
    let project: OpenProject | undefined;
    let loadError: unknown;
    if (entry) {
      try {
        project = await (opening
          ? this.loadForOpening(entry.path, projectId)
          : this.load(entry.path));
        if (project.data.meta.id === projectId) return project;
      } catch (error) {
        loadError = error;
      }
    }
    const discovered = (await this.discoverManagedProjects()).find(
      ({ data }) => data.meta.id === projectId,
    );
    if (discovered)
      return opening
        ? this.loadForOpening(discovered.path, projectId)
        : this.load(discovered.path);
    if (project) throw new Error('The project in this folder has changed.');
    if (loadError && !isMissing(loadError)) throw loadError;
    throw new Error('Recent project not found.');
  }

  private async managedRoot() {
    const dir = await this.options.getProjectsDir?.();
    return dir ? realpath(dir).catch(() => resolve(dir)) : undefined;
  }

  private async discoverManagedProjects(root?: string): Promise<OpenProject[]> {
    root ??= await this.managedRoot();
    if (!root) return [];
    const children = await readdir(root, { withFileTypes: true }).catch(
      () => [],
    );
    const projects: OpenProject[] = [];
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const project = await this.load(join(root, child.name), false).catch(
        () => undefined,
      );
      if (project && isInsideDir(project.path, root)) projects.push(project);
    }
    return projects;
  }

  private async mergedRegistry(): Promise<ProjectRegistryEntry[]> {
    const root = await this.managedRoot();
    const entries = await this.registry();
    const discovered = await this.discoverManagedProjects(root);
    const merged = new Map<string, ProjectRegistryEntry>();
    const paths = new Set<string>();
    const recentById = new Map(entries.map((entry) => [entry.id, entry]));
    for (const {
      path,
      data: { meta },
    } of discovered) {
      if (merged.has(meta.id) || paths.has(path)) continue;
      merged.set(meta.id, {
        id: meta.id,
        name: meta.name,
        path,
        managed: true,
        lastOpenedAt:
          recentById.get(meta.id)?.lastOpenedAt ??
          ((typeof meta.updatedAt === 'string' && meta.updatedAt) ||
            meta.createdAt),
      });
      paths.add(path);
    }
    for (const entry of entries) {
      if (merged.has(entry.id)) continue;
      const canonical = await realpath(entry.path).catch(() => undefined);
      const path = canonical ?? resolve(entry.path);
      const managed = Boolean(root && isInsideDir(path, root));
      if ((!canonical && managed) || paths.has(path)) continue;
      merged.set(entry.id, { ...entry, path, managed });
      paths.add(path);
    }
    return [...merged.values()].sort(
      (a, b) =>
        b.lastOpenedAt.localeCompare(a.lastOpenedAt) ||
        a.name.localeCompare(b.name),
    );
  }

  getActiveProject(): Promise<ProjectSnapshot | null> {
    return this.run(() => (this.active ? this.snapshot(this.active) : null));
  }

  getActivePath(): Promise<string> {
    return this.run(() => this.requireActive().path);
  }

  listRecentProjects(): Promise<ProjectRegistryEntry[]> {
    return this.run(() => this.mergedRegistry());
  }

  renameProject(name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      data.meta.name = requiredName(name);
      await this.save(
        project,
        data,
        [
          {
            path: this.registryPath,
            content: await this.registryWithProject(project.path, data.meta),
          },
        ],
        false,
        {
          onCommitted: () =>
            this.emitMutation(project, {
              type: 'project:renamed',
              name: data.meta.name,
            }),
        },
      );
      return this.snapshot(project);
    });
  }

  closeProject(): Promise<void> {
    return this.run(async () => {
      const previous = this.active;
      this.stopTypstWatcher?.();
      this.active = undefined;
      this.noteSummaryCache.clear();
      if (previous) {
        await this.emitMutation(previous, { type: 'project:closed' });
      }
      this.notifyProject(undefined, null);
    });
  }

  forgetProject(projectId: string): Promise<void> {
    return this.run(async () => {
      const entries = await this.registry();
      await atomicWrite(
        this.registryPath,
        json(entries.filter(({ id }) => id !== projectId)),
      );
    });
  }

  deleteProject(
    projectId: string,
    dispose: (path: string) => Promise<boolean>,
  ): Promise<void> {
    return this.run(async () => {
      const project = await this.resolveProject(projectId);
      const entries = (await this.registry()).filter(
        ({ id }) => id !== projectId,
      );
      const deletingActive = this.active?.data.meta.id === projectId;
      const activeBeforeDelete = deletingActive ? this.active : undefined;
      if (activeBeforeDelete) {
        this.stopTypstWatcher?.();
        await this.emitMutation(activeBeforeDelete, { type: 'project:closed' });
      }
      let disposed = false;
      try {
        disposed = await dispose(project.path);
      } catch (error) {
        if (activeBeforeDelete) {
          await this.emitMutation(activeBeforeDelete, {
            type: 'project:activated',
            data: structuredClone(activeBeforeDelete.data),
          });
          if (!this.externalWatcherManaged)
            this.watchTypstWorkspace(activeBeforeDelete);
        }
        throw error;
      }
      if (!disposed) {
        if (activeBeforeDelete) {
          await this.emitMutation(activeBeforeDelete, {
            type: 'project:activated',
            data: structuredClone(activeBeforeDelete.data),
          });
          if (!this.externalWatcherManaged)
            this.watchTypstWorkspace(activeBeforeDelete);
        }
        return;
      }
      if (activeBeforeDelete) {
        this.active = undefined;
        this.noteSummaryCache.clear();
        this.notifyProject(undefined, null);
      }
      await atomicWrite(this.registryPath, json(entries));
    });
  }

  getConnectorStatus(
    version: string,
    ok = true,
  ): Promise<ConnectorStatusResponse> {
    return this.run(async () => {
      const entries = await this.mergedRegistry();
      const projects: ConnectorStatusResponse['projects'] = [];
      if (this.active) {
        const { path, data } = this.active;
        projects.push({
          id: data.meta.id,
          name: data.meta.name,
          path,
          collections: data.collections.map(({ id, name }) => ({ id, name })),
        });
      }
      for (const entry of entries) {
        if (entry.id === this.active?.data.meta.id) continue;
        const project = await this.load(entry.path, false).catch(
          () => undefined,
        );
        if (project?.data.meta.id !== entry.id) continue;
        projects.push({
          id: entry.id,
          name: project.data.meta.name,
          path: project.path,
          collections: project.data.collections.map(({ id, name }) => ({
            id,
            name,
          })),
        });
      }
      return {
        ok,
        app: 'ziegel',
        version,
        activeProjectId: this.active?.data.meta.id,
        projects,
      };
    });
  }

  private validateParent(
    collections: Collection[],
    parentId?: string | null,
    childId?: string,
  ) {
    const visited = new Set(childId ? [childId] : []);
    while (parentId) {
      if (visited.has(parentId))
        throw new Error('A collection cannot contain itself.');
      visited.add(parentId);
      parentId = findById(collections, parentId, 'Parent collection').parentId;
    }
  }

  private removeNoteCollectionRefs(data: ProjectData, id: string) {
    for (const [notePath, ids] of Object.entries(data.noteCollectionIds)) {
      if (!ids.includes(id)) continue;
      const next = ids.filter((collectionId) => collectionId !== id);
      if (next.length) data.noteCollectionIds[notePath] = next;
      else delete data.noteCollectionIds[notePath];
    }
  }

  addCollection(input: CollectionInput): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      this.validateParent(data.collections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.collections.push(collection);
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:upserted',
            kind: 'source',
            collection: structuredClone(collection),
          }),
      });
      return structuredClone(collection);
    });
  }

  updateCollection(
    id: string,
    changes: Partial<CollectionInput>,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const collection = findById(data.collections, id, 'Collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.collections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:upserted',
            kind: 'source',
            collection: structuredClone(collection),
          }),
      });
      return structuredClone(collection);
    });
  }

  deleteCollection(id: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const collection = findById(data.collections, id, 'Collection');
      data.collections = data.collections.filter((entry) => entry.id !== id);
      for (const child of data.collections)
        if (child.parentId === id) child.parentId = collection.parentId;
      for (const source of data.sources) {
        if (source.collectionIds.includes(id)) {
          source.collectionIds = source.collectionIds.filter(
            (collectionId) => collectionId !== id,
          );
          source.updatedAt = now();
        }
      }
      this.removeNoteCollectionRefs(data, id);
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:deleted',
            kind: 'source',
            id,
            reparentedTo: collection.parentId,
          }),
      });
    });
  }

  addNoteCollection(input: CollectionInput): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      this.validateParent(data.noteCollections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.noteCollections.push(collection);
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:upserted',
            kind: 'note',
            collection: structuredClone(collection),
          }),
      });
      return structuredClone(collection);
    });
  }

  updateNoteCollection(
    id: string,
    changes: Partial<CollectionInput>,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const collection = findById(data.noteCollections, id, 'Note collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.noteCollections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:upserted',
            kind: 'note',
            collection: structuredClone(collection),
          }),
      });
      return structuredClone(collection);
    });
  }

  deleteNoteCollection(id: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const collection = findById(data.noteCollections, id, 'Note collection');
      data.noteCollections = data.noteCollections.filter(
        (entry) => entry.id !== id,
      );
      for (const child of data.noteCollections)
        if (child.parentId === id) child.parentId = collection.parentId;
      this.removeNoteCollectionRefs(data, id);
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'collection:deleted',
            kind: 'note',
            id,
            reparentedTo: collection.parentId,
          }),
      });
    });
  }

  async lookupMetadata(input: string): Promise<MetadataLookupResult> {
    const { nosco, fetchImpl } = this.options;
    try {
      return await resolveIdentifierOrUrl(input, fetchImpl);
    } catch (error) {
      if (
        !nosco ||
        input.trim().length < 8 ||
        extractDoi(input) ||
        extractArxivId(input) ||
        extractIsbn(input) ||
        /^(?:https?:|@[a-z]+\s*[{(])/i.test(input.trim()) ||
        !(await nosco.checkAvailability().catch(() => null))?.available
      )
        throw error;
      const bib = await nosco.parseCitation(input.trim()).catch(() => null);
      if (!bib?.title?.trim()) throw error;
      const local = noscoBibItemToSourceFields(bib);
      const { source, pdfUrl } = await consolidateMetadata(local, fetchImpl);
      return { source, pdfUrl, resolvedFrom: 'citation' };
    }
  }

  async importAttachmentFromPath(
    localFilePath: string,
    options: ImportAttachmentOptions = {},
    expectedProjectId?: string,
  ): Promise<AttachmentImportResult> {
    const project = await this.run(() => {
      const active = this.requireActive(expectedProjectId);
      this.assertWritable(active);
      return active;
    });
    const kind = isAbsolute(localFilePath)
      ? attachmentKindForFilePath(localFilePath)
      : undefined;
    if (!kind || !(await fileInfo(localFilePath))?.isFile())
      throw new Error('Choose a local PDF, EPUB, or HTML file.');

    const stem = basename(localFilePath, extname(localFilePath)) || 'Untitled';
    let fields: Partial<SourceFields> & { title: string };
    let identifiers: MetadataConsolidationOptions = {};
    let staged: StagedAttachment | undefined;

    try {
      const ext = attachmentExtensionForKind(kind);
      const stagingDest = await projectPath(
        project.path,
        `sources/${randomUUID()}${ext}`,
        'sources',
      );
      if (kind === 'pdf') {
        staged = await stageAttachment(stagingDest, 'pdf', { localFilePath });
        const parsed = await this.readPdfMetadata(staged.path, stem);
        fields = parsed.fields;
        identifiers = parsed.options;
      } else if (kind === 'epub') {
        staged = await stageAttachment(stagingDest, 'epub', { localFilePath });
        const meta = await extractEpubMetadata(staged.path);
        fields = {
          title: meta.title || stem,
          type: 'book',
          authors: meta.authors,
          ...(meta.year ? { year: meta.year } : {}),
          ...(meta.publisher ? { publisher: meta.publisher } : {}),
          ...(meta.isbn ? { isbn: meta.isbn } : {}),
          ...(meta.doi ? { doi: meta.doi } : {}),
          ...(meta.abstract ? { abstract: meta.abstract } : {}),
        };
        identifiers = {
          ...(meta.isbn ? { candidateIsbns: [meta.isbn] } : {}),
          ...(meta.doi ? { candidateDois: [meta.doi] } : {}),
          titleIsFallback: !meta.title,
        };
      } else {
        const rawBytes = await readBoundedSnapshotBytes(localFilePath);
        const rawHtml = new TextDecoder('utf-8', { fatal: true }).decode(
          rawBytes,
        );
        const htmlMeta = extractMetadataFromHtml(
          rawHtml,
          'https://snapshot.invalid/',
        );
        staged = await stageAttachment(stagingDest, 'snapshot', {
          snapshotBytes: rawBytes,
          title: htmlMeta.source.title,
        });
        const cleanUrl =
          htmlMeta.source.url &&
          !htmlMeta.source.url.startsWith('https://snapshot.invalid/')
            ? htmlMeta.source.url
            : undefined;
        fields = {
          ...sourceFields({
            ...htmlMeta.source,
            url: cleanUrl,
            type: htmlMeta.source.type ?? 'webpage',
          }),
          title: htmlMeta.source.title || stem,
        };
        identifiers = { titleIsFallback: fields.title === stem };
      }

      const attachmentSha256 = staged.sha256;
      const candidate: Partial<SourceItem> & { title: string } = {
        ...Object.fromEntries(
          Object.entries(fields).filter(([, value]) => value !== undefined),
        ),
        title: fields.title,
      };
      const result = await this.run(
        async (): Promise<AttachmentImportResult> => {
          if (this.active !== project)
            throw new Error('The active project has changed.');
          this.assertWritable(project);
          if (options.replaceSourceId) {
            const data = structuredClone(project.data);
            const source = findById(
              data.sources,
              options.replaceSourceId,
              'Source',
            );
            const changes = {
              ...candidate,
              title: candidate.title === stem ? source.title : candidate.title,
              type: candidate.type === 'misc' ? source.type : candidate.type,
              authors: candidate.authors?.length
                ? candidate.authors
                : source.authors,
            };
            applySourceFields(source, changes);
            const stagedToCommit = staged;
            staged = undefined;
            await this.saveSourceWithAttachment(
              project,
              data,
              source,
              {},
              stagedToCommit,
            );
            return { status: 'upgraded', source: structuredClone(source) };
          }
          if (!options.forceDuplicate) {
            const exact = project.data.sources.find(
              (source) => source.attachment?.sha256 === attachmentSha256,
            );
            const match = exact
              ? {
                  kind: 'duplicate' as const,
                  existingSourceId: exact.id,
                  reason: 'Identical attachment content',
                  confidence: 'exact' as const,
                }
              : detectDuplicateOrPreprint(candidate, project.data.sources);
            if (match) {
              const existing = findById(
                project.data.sources,
                match.existingSourceId,
                'Source',
              );
              if (
                !exact &&
                !existing.attachment &&
                match.kind === 'duplicate' &&
                (match.confidence === 'exact' || match.confidence === 'high')
              ) {
                const data = structuredClone(project.data);
                const target = findById(data.sources, existing.id, 'Source');
                mergeMissingMetadata(
                  target,
                  {
                    ...candidate,
                    title:
                      candidate.title === stem ? target.title : candidate.title,
                  },
                  options.collectionId,
                );
                this.bumpSourceGeneration(data.meta.id, target.id);
                const stagedToCommit = staged;
                staged = undefined;
                await this.saveSourceWithAttachment(
                  project,
                  data,
                  target,
                  {},
                  stagedToCommit,
                );
                return { status: 'upgraded', source: structuredClone(target) };
              }
              return {
                status: 'conflict',
                match,
                candidate,
                localFilePath,
                attachmentKind: kind,
                existingSource: structuredClone(existing),
              };
            }
          }
          const stagedToCommit = staged;
          staged = undefined;
          const source = await this.insertSource(
            project,
            {
              ...candidate,
              collectionIds: options.collectionId ? [options.collectionId] : [],
            },
            stagedToCommit,
          );
          return { status: 'imported', source };
        },
      );
      if (
        (result.status === 'imported' ||
          (result.status === 'upgraded' && options.replaceSourceId)) &&
        (kind === 'pdf' ||
          kind === 'epub' ||
          result.source.doi ||
          result.source.arxivId ||
          result.source.pmid)
      ) {
        void this.consolidate(project, result.source, {
          ...identifiers,
          titleIsFallback:
            Boolean(identifiers.titleIsFallback) &&
            result.source.title === stem,
        }).catch(console.warn);
      }
      return result;
    } finally {
      if (staged) await rm(staged.path, { force: true }).catch(() => undefined);
    }
  }

  private async readPdfMetadata(localPdfPath: string, stem: string) {
    const nosco = this.options.nosco;
    const header: NoscoHeader | undefined =
      nosco && (await nosco.checkAvailability().catch(() => null))?.available
        ? await nosco.processHeader(localPdfPath).catch(() => undefined)
        : undefined;
    const coversheet =
      /\s(?:Author\(s\)|Source|Published by|Stable URL|HAL Id|To cite this version):/i;
    const noscoTitle =
      header?.title && !coversheet.test(header.title)
        ? usablePdfTitle(header.title, stem)
        : undefined;
    // Skip pdfjs-dist when Nosco already returned a clean header.
    const pdf =
      !header || !noscoTitle
        ? await extractPdfFallback(localPdfPath)
        : undefined;
    const fallback = pdf?.header;
    const title =
      pdf?.bookTitle ??
      noscoTitle ??
      pdf?.embeddedTitle ??
      usablePdfTitle(fallback?.title, stem) ??
      stem;
    const doi = extractDoi(header?.doi ?? '');
    const fields = noscoHeaderToSourceFields(
      {
        ...fallback,
        ...Object.fromEntries(
          Object.entries(header ?? {}).filter(
            ([, value]) => value !== undefined,
          ),
        ),
        title,
        doi: pdf?.bookTitle ? pdf.bookDoi : (doi ?? fallback?.doi),
        arxiv_id: pdf?.bookTitle
          ? undefined
          : (extractArxivId(header?.arxiv_id ?? '') ?? fallback?.arxiv_id),
        isbn: header?.isbn ?? fallback?.isbn,
        authors: header?.authors?.length ? header.authors : fallback?.authors,
      },
      stem,
    );
    if (
      fields.type === 'preprint' &&
      fields.doi &&
      !/^10\.48550\/arxiv\./i.test(fields.doi)
    )
      fields.type = 'article';
    return {
      fields: Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ) as typeof fields,
      options: {
        candidateDois: pdf?.candidateDois,
        candidateIsbns: pdf?.candidateIsbns,
        titleIsFallback: title === stem,
      },
    };
  }

  async addReferenceSource(input: SourceInput): Promise<SourceItem> {
    const created = await this.run(async () => {
      const project = this.requireActive();
      const source = await this.insertSource(project, {
        ...input,
        localFilePath: undefined,
      });
      return {
        project: { path: project.path, data: structuredClone(project.data) },
        source,
      };
    });
    void this.enqueuePdfRetrieval(created.project, created.source, {
      consolidateFirst: true,
    }).catch(() => undefined);
    return created.source;
  }

  async promoteGraphSource(
    input: PromoteGraphNodeInput,
    knownSourceId?: string,
    onCommitted?: (projectRoot: string, source: SourceItem) => Promise<void>,
  ): Promise<PromoteGraphNodeResult> {
    const outcome = await this.run(async () => {
      const project = this.requireActive(input.projectId);
      const sources = project.data.sources;
      if (knownSourceId) {
        const byAlias = sources.find((item) => item.id === knownSourceId);
        if (byAlias) {
          await onCommitted?.(project.path, byAlias);
          return {
            project: {
              path: project.path,
              data: structuredClone(project.data),
            },
            source: structuredClone(byAlias),
            created: false,
          };
        }
      }
      const { openAlexId: _openAlexId, pdfUrl, ...fields } = input.payload;
      const candIds = sourceIdentifiers(fields);
      const exactExisting = sources.find((existing) => {
        const ids = sourceIdentifiers(existing);
        if (candIds.DOI && ids.DOI === candIds.DOI) return true;
        if (candIds.arXiv && ids.arXiv === candIds.arXiv) return true;
        if (candIds.PMID && ids.PMID === candIds.PMID) return true;
        if (candIds.PMCID && ids.PMCID === candIds.PMCID) return true;
        if (
          candIds.ISBN &&
          ids.ISBN === candIds.ISBN &&
          isBookCompatibleIsbnMatch(fields, existing)
        ) {
          return true;
        }
        return false;
      });
      if (exactExisting) {
        await onCommitted?.(project.path, exactExisting);
        return {
          project: { path: project.path, data: structuredClone(project.data) },
          source: structuredClone(exactExisting),
          created: false,
        };
      }
      // ISBN was already checked with book-level compatibility above; omit it here
      // so distinct proceedings chapters sharing an ISBN cannot falsely match.
      const dup = detectDuplicateOrPreprint(
        { ...fields, isbn: undefined },
        sources,
      );
      if (dup && (dup.confidence === 'exact' || dup.confidence === 'high')) {
        const matched = sources.find(
          (item) => item.id === dup.existingSourceId,
        );
        if (matched) {
          await onCommitted?.(project.path, matched);
          return {
            project: {
              path: project.path,
              data: structuredClone(project.data),
            },
            source: structuredClone(matched),
            created: false,
          };
        }
      }
      const source = await this.insertSource(project, {
        ...fields,
        pdfUrl: undefined,
        localFilePath: undefined,
      });
      await onCommitted?.(project.path, source);
      return {
        project: { path: project.path, data: structuredClone(project.data) },
        source,
        created: true,
        initialPdfUrl: pdfUrl,
      };
    });
    if (outcome.created) {
      void this.enqueuePdfRetrieval(outcome.project, outcome.source, {
        consolidateFirst: true,
        initialPdfUrl: outcome.initialPdfUrl,
      }).catch(() => undefined);
    }
    return { source: outcome.source, created: outcome.created };
  }

  async findPdfForSource(
    id: string,
    projectId?: string,
  ): Promise<PdfFetchStatusEvent> {
    const target = await this.run(() => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const source = findById(project.data.sources, id, 'Source');
      return {
        project: { path: project.path, data: structuredClone(project.data) },
        source: structuredClone(source),
      };
    });
    if (target.source.attachment) {
      return {
        projectId: target.project.data.meta.id,
        sourceId: target.source.id,
        status: 'attached',
      };
    }
    return this.enqueuePdfRetrieval(target.project, target.source, {
      consolidateFirst: true,
    });
  }

  async prepareBrowserPdfFetch(
    id: string,
    projectId?: string,
  ): Promise<{ url: string; jobId: string } | null> {
    return this.run(() => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const source = findById(project.data.sources, id, 'Source');
      const url = sourceOpenUrl(source);
      if (!url) return null;
      const job = this.registerPendingBrowserJob(project, source, url);
      return { url, jobId: job.jobId };
    });
  }

  private enqueuePdfRetrieval(
    project: OpenProject,
    initial: SourceItem,
    options: { consolidateFirst?: boolean; initialPdfUrl?: string } = {},
  ): Promise<PdfFetchStatusEvent> {
    const projectId = project.data.meta.id;
    const key = this.sourceKey(projectId, initial.id);
    const existing = this.activePdfJobs.get(key);
    if (existing) return existing;

    const generation = this.getSourceGeneration(projectId, initial.id);
    const initialFingerprint = sourceIdentityFingerprint(initial);
    const emit = (event: PdfFetchStatusEvent) => {
      this.options.onPdfFetchStatus?.(event);
      return event;
    };

    const job = this.withPdfFetchSlot(
      async (): Promise<PdfFetchStatusEvent> => {
        emit({ projectId, sourceId: initial.id, status: 'fetching' });
        const deadline = AbortSignal.timeout(45_000);
        let working: SourceItem = structuredClone(initial);
        let consolidationPdfUrl: string | undefined = options.initialPdfUrl;
        let consolidationPdfUrls: string[] | undefined = options.initialPdfUrl
          ? [options.initialPdfUrl]
          : undefined;
        let skipOpenAlexLookup = false;

        try {
          if (options.consolidateFirst) {
            const consolidated = await this.consolidate(project, working).catch(
              () => undefined,
            );
            if (consolidated) {
              consolidationPdfUrl =
                consolidated.pdfUrl ?? options.initialPdfUrl;
              const mergedUrls = [
                ...(consolidated.pdfUrls ?? []),
                ...(options.initialPdfUrl ? [options.initialPdfUrl] : []),
              ];
              consolidationPdfUrls = mergedUrls.length ? mergedUrls : undefined;
              skipOpenAlexLookup = consolidated.provider === 'openalex';
              if (consolidated.upgraded) {
                working = { ...working, ...consolidated.source };
              }
            }
          }

          const expectedFingerprint = sourceIdentityFingerprint(working);
          const isStillValid = (current: SourceItem | undefined): boolean => {
            if (!current || current.attachment) return false;
            if (this.getSourceGeneration(projectId, initial.id) !== generation)
              return false;
            const fp = sourceIdentityFingerprint(current);
            return fp === initialFingerprint || fp === expectedFingerprint;
          };

          const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
          const triedUrls = new Set<string>();
          const tryAttachCandidate = async (
            url: string,
            pageUrl?: string,
          ): Promise<'attached' | 'stale' | 'failed'> => {
            if (
              this.getSourceGeneration(projectId, initial.id) !== generation ||
              !this.isWritable(project)
            ) {
              return 'stale';
            }
            if (triedUrls.has(url)) return 'failed';
            triedUrls.add(url);
            let staged: StagedAttachment | undefined;
            try {
              const destination = await projectPath(
                project.path,
                `sources/${randomUUID()}.pdf`,
                'sources',
              );
              staged = await stageAttachment(
                destination,
                'pdf',
                { pdfUrl: url, pageUrl },
                this.options.fetchImpl,
                {
                  allowPrivateHosts: this.options.allowPrivatePdfHosts,
                  lookupImpl: this.options.dnsLookup,
                  signal: deadline,
                },
              );
              const verified = await verifyStagedPdfForSource(
                staged.path,
                working,
              );
              if (!verified) return 'failed';

              const committed = await this.run(async () => {
                const targetProject =
                  this.active?.path === project.path &&
                  this.active.data.meta.id === projectId
                    ? this.active
                    : await this.load(project.path).catch(() => undefined);
                if (!targetProject || targetProject.data.meta.id !== projectId)
                  return false;
                const data = structuredClone(targetProject.data);
                const source = data.sources.find(({ id }) => id === initial.id);
                if (!isStillValid(source) || !source) return false;
                source.updatedAt = now();
                const stagedToCommit = staged;
                staged = undefined;
                await this.saveSourceWithAttachment(
                  targetProject,
                  data,
                  source,
                  {},
                  stagedToCommit,
                );
                return true;
              });
              return committed ? 'attached' : 'stale';
            } catch {
              return 'failed';
            } finally {
              if (staged)
                await rm(staged.path, { force: true }).catch(() => {});
            }
          };

          for await (const candidate of listOpenAccessPdfCandidates(
            working,
            fetchImpl,
            {
              consolidationPdfUrl,
              consolidationPdfUrls,
              skipOpenAlexLookup,
              signal: deadline,
            },
          )) {
            const outcome = await tryAttachCandidate(
              candidate.url,
              working.url,
            );
            if (outcome === 'attached') {
              return emit({
                projectId,
                sourceId: initial.id,
                status: 'attached',
              });
            }
            if (outcome === 'stale') {
              return emit({
                projectId,
                sourceId: initial.id,
                status: 'not_found',
              });
            }
          }

          if (working.url && !deadline.aborted) {
            const discovered = await discoverPdfUrlFromLandingPage(
              working.url,
              {
                fetchImpl: this.options.fetchImpl,
                allowPrivateHosts: this.options.allowPrivatePdfHosts,
                lookupImpl: this.options.dnsLookup,
                signal: deadline,
              },
            ).catch(() => undefined);
            if (discovered) {
              const outcome = await tryAttachCandidate(discovered, working.url);
              if (outcome === 'attached') {
                return emit({
                  projectId,
                  sourceId: initial.id,
                  status: 'attached',
                });
              }
            }
          }

          const openUrl = sourceOpenUrl(working);

          return emit({
            projectId,
            sourceId: initial.id,
            status: 'not_found',
            openUrl,
          });
        } catch (error) {
          return emit({
            projectId,
            sourceId: initial.id,
            status: 'error',
            message:
              error instanceof Error ? error.message : 'PDF lookup failed.',
            openUrl: sourceOpenUrl(working),
          });
        }
      },
    ).finally(() => {
      if (this.activePdfJobs.get(key) === job) {
        this.activePdfJobs.delete(key);
      }
    });

    this.activePdfJobs.set(key, job);
    return job;
  }

  async consolidateSource(
    id: string,
  ): Promise<MetadataConsolidationResult | null> {
    const target = await this.run(() => {
      const project = this.requireActive();
      const source = project.data.sources.find((entry) => entry.id === id);
      return source ? { project, source: structuredClone(source) } : null;
    });
    return target ? this.consolidate(target.project, target.source) : null;
  }

  private async consolidate(
    project: OpenProject,
    initial: SourceItem,
    options?: MetadataConsolidationOptions,
  ): Promise<MetadataConsolidationResult> {
    const result = await consolidateMetadata(
      initial,
      this.options.fetchImpl,
      options,
    );
    if (!result.upgraded) return result;
    return this.run(async () => {
      const target =
        this.active?.path === project.path &&
        this.active.data.meta.id === project.data.meta.id
          ? this.active
          : await this.load(project.path).catch(() => undefined);
      if (!target || target.data.meta.id !== project.data.meta.id)
        return { ...result, upgraded: false };
      const data = structuredClone(target.data);
      const source = data.sources.find(({ id }) => id === initial.id);
      if (
        !source ||
        (!source.attachment &&
          sourceIdentityFingerprint(source) !==
            sourceIdentityFingerprint(initial)) ||
        source.attachment?.path !== initial.attachment?.path ||
        source.attachment?.sha256 !== initial.attachment?.sha256
      )
        return { ...result, upgraded: false };
      const changes = Object.fromEntries(
        editableSourceKeys
          .filter((key) => key !== 'collectionIds')
          .filter(
            (key) =>
              result.source[key] !== undefined &&
              isDeepStrictEqual(source[key], initial[key]) &&
              !isDeepStrictEqual(source[key], result.source[key]),
          )
          .map((key) => [key, result.source[key]]),
      );
      if (!Object.keys(changes).length)
        return { ...result, source, upgraded: false };
      const before = structuredClone(source);
      applySourceFields(source, changes);
      await this.saveSourceEdit(target, data, before, source);
      this.options.onSourceUpgraded?.({
        projectId: data.meta.id,
        source: structuredClone(source),
        provider: result.provider ?? 'metadata',
      });
      return { ...result, source: structuredClone(source) };
    });
  }

  getActiveProjectLocation() {
    return this.run(() =>
      this.active
        ? { projectId: this.active.data.meta.id, path: this.active.path }
        : null,
    );
  }

  getActiveProjectContext() {
    return this.run(() =>
      this.active
        ? {
            projectId: this.active.data.meta.id,
            path: this.active.path,
            sources: structuredClone(this.active.data.sources),
          }
        : null,
    );
  }

  listProjectSources(projectId: string): Promise<SourceItem[]> {
    return this.run(async () =>
      structuredClone((await this.resolveProject(projectId)).data.sources),
    );
  }

  copySourcesFromProject(
    input: CopySourcesFromProjectInput,
  ): Promise<CopySourcesFromProjectResult> {
    return this.run(async () => {
      const destination = this.requireActive();
      this.assertWritable(destination);
      if (input.fromProjectId === destination.data.meta.id)
        throw new Error('Choose a different source project.');
      const fromProject = await this.resolveProject(input.fromProjectId);
      const { targetCollectionId } = input;
      const includeHighlights = input.includeHighlights ?? true;
      const includeNote = input.includeNote ?? true;
      const forceDuplicate = input.forceDuplicate ?? false;
      const data = structuredClone(destination.data);
      if (targetCollectionId !== undefined)
        findById(data.collections, targetCollectionId, 'Collection');
      const files: FileChange[] = [];
      const stagedPaths: string[] = [];
      const copiedNotes: Array<{
        path: string;
        content: string;
        assetPaths: string[];
      }> = [];
      const copiedPdfSourceIdsWithoutCache: string[] = [];
      const copied: SourceItem[] = [];
      const skipped: SkippedCopySource[] = [];
      const usedPaths = new Set<string>();
      for (const existing of data.sources) {
        if (existing.attachment?.path) {
          usedPaths.add(
            await projectPath(
              destination.path,
              existing.attachment.path,
              'sources',
            ),
          );
        }
        if (existing.notePath) {
          usedPaths.add(
            await projectPath(destination.path, existing.notePath, 'notes'),
          );
        }
      }
      const hashes = new Map<string, string | undefined>();
      const updatedPdfHashes = new Set<string>();

      try {
        for (const sourceId of new Set(input.sourceIds)) {
          const original = findById(
            fromProject.data.sources,
            sourceId,
            'Source',
          );
          const originalAttachment = original.attachment;
          const originalFilePath =
            originalAttachment &&
            (await projectPath(
              fromProject.path,
              originalAttachment.path,
              'sources',
            ));
          const attachmentFile =
            originalFilePath && (await fileInfo(originalFilePath))
              ? originalFilePath
              : undefined;
          const originalHash = originalAttachment?.sha256;
          if (!forceDuplicate) {
            let exact: SourceItem | undefined;
            if (originalHash) {
              for (const source of data.sources) {
                if (!hashes.has(source.id)) {
                  hashes.set(source.id, source.attachment?.sha256);
                }
                if (hashes.get(source.id) === originalHash) {
                  exact = source;
                  break;
                }
              }
            }
            const match = exact
              ? {
                  reason: 'Identical attachment content',
                  existingSourceId: exact.id,
                }
              : detectDuplicateOrPreprint(original, data.sources);
            if (match) {
              skipped.push({
                sourceId,
                title: original.title,
                reason: match.reason,
                existingSourceId: match.existingSourceId,
              });
              continue;
            }
          }

          const timestamp = now();
          const source: SourceItem = {
            ...structuredClone(sourceFields(original)),
            id: randomUUID(),
            citekey: '',
            title: original.title,
            type: original.type,
            authors: structuredClone(original.authors),
            tags: [...original.tags],
            collectionIds:
              targetCollectionId === undefined ? [] : [targetCollectionId],
            highlights: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          source.citekey = availableCitekey(source, data.sources);
          if (attachmentFile && originalAttachment) {
            const ext = attachmentExtensionForKind(originalAttachment.kind);
            const target = await availableCopyPath(
              destination.path,
              `sources/${source.citekey}${ext}`,
              'sources',
              usedPaths,
              source.id,
            );
            const staged = await stageAttachment(
              target.absolute,
              originalAttachment.kind,
              {
                localFilePath: attachmentFile,
                ...(originalAttachment.kind === 'snapshot'
                  ? { preserveSnapshotMetadata: true }
                  : { title: source.title, sourceUrl: source.url }),
              },
            );
            stagedPaths.push(staged.path);
            if (
              originalAttachment.kind !== 'snapshot' &&
              originalHash &&
              staged.sha256 !== originalHash
            )
              throw new Error('The source attachment changed during copying.');
            source.attachment = {
              kind: originalAttachment.kind,
              path: target.path,
              sha256: staged.sha256,
            };
            files.push({ path: target.absolute, staged: staged.path });
            if (originalAttachment.kind === 'pdf') {
              const relative = `.ziegel/cache/${staged.sha256}.json`;
              const cached = await readIfPresent(
                await projectPath(fromProject.path, relative, 'cache'),
              ).catch((error) => {
                if (
                  (error as NodeJS.ErrnoException).code !== 'EACCES' &&
                  (error as NodeJS.ErrnoException).code !== 'EPERM'
                )
                  throw error;
                return undefined;
              });
              if (cached === undefined) {
                copiedPdfSourceIdsWithoutCache.push(source.id);
              } else {
                const cache = await projectPath(
                  destination.path,
                  relative,
                  'cache',
                );
                const ignore = await projectPath(
                  destination.path,
                  '.ziegel/cache/.gitignore',
                );
                if (!usedPaths.has(ignore) && !(await fileInfo(ignore))) {
                  usedPaths.add(ignore);
                  files.push({ path: ignore, content: '*\n' });
                }
                if (!usedPaths.has(cache)) {
                  usedPaths.add(cache);
                  files.push({ path: cache, content: cached });
                  updatedPdfHashes.add(staged.sha256);
                }
              }
            }
          }

          await copySourceEmbeddingShard(
            fromProject.path,
            destination.path,
            original.id,
            source.attachment?.kind === 'pdf'
              ? source.attachment.sha256
              : undefined,
            source.id,
          ).catch(() => false);
          const highlightIds = new Map<string, string>();
          if (includeHighlights) {
            const remappedSnapshotHash =
              originalAttachment?.kind === 'snapshot' &&
              originalHash &&
              source.attachment?.kind === 'snapshot' &&
              source.attachment.sha256 !== originalHash
                ? source.attachment.sha256
                : undefined;
            source.highlights = original.highlights.map((highlight) => {
              const id = randomUUID();
              highlightIds.set(highlight.id, id);
              return {
                ...structuredClone(highlight),
                id,
                sourceId: source.id,
                ...(remappedSnapshotHash &&
                highlight.attachmentSha256 === originalHash
                  ? { attachmentSha256: remappedSnapshotHash }
                  : {}),
              };
            });
          }

          if (includeNote && original.notePath) {
            const originalNote = await readIfPresent(
              await projectPath(fromProject.path, original.notePath, 'notes'),
            );
            if (originalNote !== undefined) {
              const target = await availableCopyPath(
                destination.path,
                `notes/${source.citekey}.md`,
                'notes',
                usedPaths,
                source.id.slice(0, 8),
              );
              let content = syncSourceNoteMetadata(
                originalNote,
                original,
                source,
              );
              for (const { id } of original.highlights) {
                const replacement = highlightIds.get(id);
                content = replacement
                  ? content
                      .replaceAll(
                        `<!-- ziegel:hl:${id} -->`,
                        `<!-- ziegel:hl:${replacement} -->`,
                      )
                      .replaceAll(
                        `<!-- /ziegel:hl:${id} -->`,
                        `<!-- /ziegel:hl:${replacement} -->`,
                      )
                  : removeHighlightFromMarkdown(content, id);
              }
              content = content.replace(
                /ziegel:\/\/source\/[^\s<>"')]+/gi,
                (link) => {
                  const parsed = parseZiegelLink(link);
                  if (parsed?.sourceId !== original.id) return link;
                  const query = new URLSearchParams(
                    link.slice(link.indexOf('?') + 1),
                  );
                  const highlight =
                    parsed.highlightId && highlightIds.get(parsed.highlightId);
                  if (highlight) query.set('hl', highlight);
                  else query.delete('hl');
                  return `ziegel://source/${encodeURIComponent(source.id)}?${query}`;
                },
              );
              const assetPaths: string[] = [];
              content = await copyNoteAssets(
                content,
                fromProject.path,
                original.notePath,
                destination.path,
                target.path,
                files,
                usedPaths,
                assetPaths,
              );
              source.notePath = target.path;
              files.push({ path: target.absolute, content });
              copiedNotes.push({ path: target.path, content, assetPaths });
            }
          }

          data.sources.push(source);
          copied.push(structuredClone(source));
        }
        if (copied.length) {
          const copiedNoteMap = new Map(
            copiedNotes.map((note) => [note.path, note]),
          );
          await this.save(destination, data, files, true, {
            updatedPdfHashes,
            onCommitted: async () => {
              for (const source of copied) {
                const note = source.notePath
                  ? copiedNoteMap.get(source.notePath)
                  : undefined;
                await this.emitMutation(destination, {
                  type: 'source:upserted',
                  source: structuredClone(source),
                  attachmentChanged: Boolean(source.attachment),
                  ...(note
                    ? {
                        noteUpdated: {
                          path: note.path,
                          content: note.content,
                          created: true,
                          ...(note.assetPaths.length
                            ? { assetPaths: [...note.assetPaths] }
                            : {}),
                        },
                      }
                    : {}),
                });
              }
            },
          });
          for (const note of copiedNotes)
            this.notifyNote(destination, note.path, note.content);
          for (const sourceId of copiedPdfSourceIdsWithoutCache)
            this.options.onPdfAttached?.(destination.data.meta.id, sourceId);
        }
        return { copied, skipped };
      } finally {
        await Promise.allSettled(
          stagedPaths.map((path) => rm(path, { force: true })),
        );
      }
    });
  }

  addSource(input: SourceInput, projectId?: string): Promise<SourceItem> {
    return this.run(async () =>
      this.insertSource(await this.resolveProject(projectId), input),
    );
  }

  async matchConnectorSource(
    payload: ConnectorMatchRequest,
  ): Promise<ConnectorMatchResponse> {
    return this.run(async () => {
      const pendingJob = this.findMatchingPendingJob(
        payload.source,
        payload.projectId,
        payload.pageUrl,
      );
      const targetProjectId = payload.projectId ?? pendingJob?.projectId;
      let project: OpenProject;
      try {
        project = await this.resolveProject(targetProjectId);
      } catch {
        return { ok: true, status: 'none' };
      }
      if (pendingJob && pendingJob.projectId === project.data.meta.id) {
        const pendingSource = project.data.sources.find(
          (item) => item.id === pendingJob.sourceId,
        );
        if (
          pendingSource &&
          !pendingSource.attachment &&
          this.pendingBrowserJobs.get(pendingJob.jobId)?.fingerprint ===
            sourceIdentityFingerprint(pendingSource)
        ) {
          return {
            ok: true,
            status: 'exists_without_attachment',
            source: structuredClone(pendingSource),
            reason: 'Pending PDF attachment',
            confidence: 'exact',
            pendingJob,
          };
        }
      }
      const match = connectorMatch(payload.source, project.data.sources);
      if (!match) return { ok: true, status: 'none' };
      const existing = project.data.sources.find(
        (item) => item.id === match.existingSourceId,
      );
      if (!existing) return { ok: true, status: 'none' };
      return {
        ok: true,
        status: existing.attachment
          ? 'exists_with_attachment'
          : 'exists_without_attachment',
        source: structuredClone(existing),
        reason: match.reason,
        confidence: match.confidence,
      };
    });
  }

  async attachPdfToPendingJob(
    jobId: string,
    localPdfPath: string,
  ): Promise<Omit<ConnectorImportResponse, 'ok'>> {
    this.prunePendingBrowserJobs();
    const job = this.pendingBrowserJobs.get(jobId);
    if (!job) {
      throw new Error(
        'The pending PDF attachment job has expired or was not found.',
      );
    }
    await verifyPdfHeader(localPdfPath);
    const sha256 = await computeFileSha256(localPdfPath);
    return this.run(async () => {
      const currentJob = this.pendingBrowserJobs.get(jobId);
      if (!currentJob || currentJob.expiresAt <= Date.now()) {
        throw new Error(
          'The pending PDF attachment job has expired or was not found.',
        );
      }
      const project = await this.resolveProject(currentJob.projectId);
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const source = data.sources.find(
        (entry) => entry.id === currentJob.sourceId,
      );
      if (!source) {
        this.pendingBrowserJobs.delete(jobId);
        throw new Error('The target source no longer exists.');
      }
      if (source.attachment) {
        if (
          source.attachment.kind === 'pdf' &&
          source.attachment.sha256 === sha256
        ) {
          return {
            source: structuredClone(source),
            attachedKind: 'pdf' as const,
            status: 'upgraded' as const,
          };
        }
        throw new Error('This source already has an attachment.');
      }
      if (
        this.getSourceGeneration(currentJob.projectId, currentJob.sourceId) !==
          currentJob.generation ||
        sourceIdentityFingerprint(source) !== currentJob.fingerprint
      ) {
        this.pendingBrowserJobs.delete(jobId);
        throw new Error(
          'The target source changed before the PDF was attached.',
        );
      }
      source.updatedAt = now();
      const destination = await projectPath(
        project.path,
        `sources/${randomUUID()}.pdf`,
        'sources',
      );
      const staged = await stageAttachment(destination, 'pdf', {
        localFilePath: localPdfPath,
      });
      try {
        await this.saveSourceWithAttachment(project, data, source, {}, staged);
      } catch (error) {
        await rm(staged.path, { force: true }).catch(() => undefined);
        throw error;
      }
      currentJob.fulfilledSha256 = sha256;
      return {
        source: structuredClone(source),
        attachedKind: 'pdf' as const,
        status: 'upgraded' as const,
      };
    });
  }

  async importSource(
    payload: ConnectorImportPayload,
    upload?: { path: string; kind: 'pdf' | 'snapshot' },
  ): Promise<Omit<ConnectorImportResponse, 'ok'>> {
    const project = await this.run(async () => {
      const resolved = await this.resolveProject(payload.projectId);
      this.assertWritable(resolved);
      return resolved;
    });
    const metadata = {
      ...sourceFields(payload.source),
      title: payload.source.title,
    };
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const isSnapshot =
      upload?.kind === 'snapshot' || payload.attachmentKind === 'snapshot';
    const urls = isSnapshot
      ? new Set<string>()
      : new Set(
          [
            payload.pdfUrl ??
              (payload.isDirectPdf ? payload.pageUrl : undefined),
            ...(payload.pdfFallbackUrls ?? []),
          ].filter((url): url is string => !!url),
        );
    const wantsPdf =
      !isSnapshot &&
      !!(
        payload.attachmentUploadId ||
        upload?.kind === 'pdf' ||
        urls.size ||
        payload.isDirectPdf
      );
    let staged: StagedAttachment | undefined;
    let attachmentError: string | undefined;
    const stagePdfCandidate = async (input: {
      localFilePath?: string;
      pdfUrl?: string;
    }) => {
      try {
        const destination = await projectPath(
          project.path,
          `sources/${randomUUID()}.pdf`,
          'sources',
        );
        staged = await stageAttachment(
          destination,
          'pdf',
          { ...input, pageUrl: payload.pageUrl },
          this.options.fetchImpl,
          {
            allowPrivateHosts: this.options.allowPrivatePdfHosts,
            lookupImpl: this.options.dnsLookup,
          },
        );
        attachmentError = undefined;
      } catch (error) {
        attachmentError =
          error instanceof Error ? error.message : 'PDF attachment failed.';
      }
    };
    try {
      if (isSnapshot) {
        if (upload?.path) {
          try {
            const destination = await projectPath(
              project.path,
              `sources/${randomUUID()}.html`,
              'sources',
            );
            staged = await stageAttachment(destination, 'snapshot', {
              localFilePath: upload.path,
              title: metadata.title,
              sourceUrl: metadata.url ?? payload.pageUrl,
              pageUrl: payload.pageUrl,
            });
            attachmentError = undefined;
          } catch (error) {
            attachmentError =
              error instanceof Error
                ? error.message
                : 'Snapshot attachment failed.';
          }
        } else if (payload.attachmentUploadId) {
          attachmentError =
            'The snapshot upload has expired or was already used.';
        }
      } else {
        if (upload?.path)
          await stagePdfCandidate({ localFilePath: upload.path });
        else if (payload.attachmentUploadId)
          attachmentError = 'The PDF upload has expired or was already used.';
        for (const pdfUrl of urls) {
          if (staged) break;
          await stagePdfCandidate({ pdfUrl });
        }
        if (!staged && wantsPdf) {
          for await (const candidate of listOpenAccessPdfCandidates(
            metadata,
            fetchImpl,
            { tried: urls },
          )) {
            await stagePdfCandidate({ pdfUrl: candidate.url });
            if (staged) break;
          }
          attachmentError ??= staged
            ? undefined
            : 'No usable PDF was available.';
        }
      }

      const thinTitle =
        /\.(?:pdf|docx?|tex)$/i.test(metadata.title) ||
        /^(?:https?:\/\/|[\w.-]+\.[a-z]{2,}$)/i.test(metadata.title) ||
        metadata.title === 'Untitled';
      let identifiers: MetadataConsolidationOptions | undefined;
      if (
        staged?.kind === 'pdf' &&
        (payload.isDirectPdf || (!metadata.authors?.length && thinTitle))
      ) {
        const stem = metadata.title.replace(/\.pdf$/i, '');
        const parsed = await this.readPdfMetadata(staged.path, stem);
        identifiers = {
          ...parsed.options,
          titleIsFallback: thinTitle && parsed.options.titleIsFallback,
        };
        const extractedTitle = usablePdfTitle(parsed.fields.title, stem);
        const merged = { ...parsed.fields, ...metadata };
        if (extractedTitle && (thinTitle || payload.isDirectPdf))
          merged.title = extractedTitle;
        if (!metadata.authors?.length && parsed.fields.authors?.length)
          merged.authors = parsed.fields.authors;
        if (metadata.type === 'webpage' || metadata.type === 'misc')
          merged.type = parsed.fields.type ?? metadata.type;
        Object.assign(metadata, merged);
      }
      const stagedSha256 = staged?.sha256;
      const committed = await this.run(
        async (): Promise<{
          source: SourceItem;
          status: 'imported' | 'upgraded' | 'duplicate';
        }> => {
          const target = await this.resolveProject(project.data.meta.id);
          this.assertWritable(target);
          const data = structuredClone(target.data);

          let existing: SourceItem | undefined;
          if (payload.pendingJobId) {
            this.prunePendingBrowserJobs();
            const job = this.pendingBrowserJobs.get(payload.pendingJobId);
            existing = data.sources.find((item) => item.id === job?.sourceId);
            if (
              !job ||
              job.projectId !== data.meta.id ||
              !existing ||
              job.generation !==
                this.getSourceGeneration(data.meta.id, existing.id) ||
              job.fingerprint !== sourceIdentityFingerprint(existing)
            ) {
              throw new Error(
                'The pending attachment changed. Reopen the connector.',
              );
            }
          }
          if (
            payload.targetSourceId &&
            existing?.id !== payload.targetSourceId
          ) {
            const candidateTarget = data.sources.find(
              (item) => item.id === payload.targetSourceId,
            );
            const match = connectorMatch(payload.source, data.sources);
            const sameUrl =
              candidateTarget &&
              ((payload.pageUrl && candidateTarget.url === payload.pageUrl) ||
                (payload.source.url &&
                  candidateTarget.url === payload.source.url));
            const sameTitle =
              candidateTarget &&
              normalizeTitle(candidateTarget.title) ===
                normalizeTitle(payload.source.title);
            if (
              !candidateTarget ||
              (existing && existing.id !== payload.targetSourceId) ||
              (match?.existingSourceId !== payload.targetSourceId &&
                !(
                  isSnapshot &&
                  !candidateTarget.attachment &&
                  (sameUrl || sameTitle)
                ))
            ) {
              throw new Error(
                'The matched source changed. Reopen the connector.',
              );
            }
            existing = candidateTarget;
          }
          if (!existing && stagedSha256) {
            existing = data.sources.find(
              (candidate) => candidate.attachment?.sha256 === stagedSha256,
            );
          }
          if (!existing) {
            const match = connectorMatch(metadata, data.sources);
            if (match) {
              existing = data.sources.find(
                (item) => item.id === match.existingSourceId,
              );
            }
          }

          if (existing) {
            if (existing.attachment) {
              if (
                payload.collectionId &&
                !existing.collectionIds.includes(payload.collectionId)
              ) {
                const before = structuredClone(existing);
                existing.collectionIds = [
                  ...existing.collectionIds,
                  payload.collectionId,
                ];
                existing.updatedAt = now();
                validateSource(data, existing);
                await this.saveSourceEdit(target, data, before, existing);
              }
              return {
                source: structuredClone(existing),
                status: 'duplicate',
              };
            }
            // Upgrade metadata-only source in place, preserving citekey/notes/collections/edits.
            mergeMissingMetadata(existing, metadata, payload.collectionId);
            existing.updatedAt = now();
            validateSource(data, existing);
            this.bumpSourceGeneration(target.data.meta.id, existing.id);
            const stagedToCommit = staged;
            staged = undefined;
            await this.saveSourceWithAttachment(
              target,
              data,
              existing,
              {},
              stagedToCommit,
            );
            return {
              source: structuredClone(existing),
              status: 'upgraded',
            };
          }

          if (payload.collectionId)
            metadata.collectionIds = [
              ...(metadata.collectionIds ?? []),
              payload.collectionId,
            ];
          const stagedToCommit = staged;
          staged = undefined;
          // Stage and validate outside the project queue, then commit with the source.
          const source = await this.insertSource(
            target,
            metadata,
            stagedToCommit,
          );
          return { source, status: 'imported' };
        },
      );
      const { source, status } = committed;
      if (
        status === 'imported' &&
        (source.type !== 'webpage' ||
          source.doi ||
          source.arxivId ||
          source.pmid)
      ) {
        if (
          !source.authors.length ||
          !source.year ||
          !source.venue ||
          !source.abstract
        )
          void this.consolidate(project, source, {
            ...identifiers,
            trustedIdentifier: !!payload.source.doi && !payload.isDirectPdf,
          }).catch(console.warn);
      }
      return {
        source,
        attachedKind: source.attachment?.kind ?? null,
        status,
        ...(attachmentError ? { attachmentError } : {}),
      };
    } finally {
      if (staged) await rm(staged.path, { force: true });
    }
  }

  private async insertSource(
    project: OpenProject,
    input: SourceInput,
    stagedAttachment?: StagedAttachment,
  ): Promise<SourceItem> {
    let ownedStaged = stagedAttachment;
    try {
      const data = structuredClone(project.data);
      const source: SourceItem = {
        id: randomUUID(),
        citekey: '',
        type: 'misc',
        title: input.title,
        authors: [],
        tags: [],
        collectionIds: [],
        highlights: [],
        createdAt: now(),
        updatedAt: now(),
      };
      applySourceFields(source, input);
      validateSource(data, source);
      source.citekey = availableCitekey(source, data.sources);
      const note = `notes/${source.citekey}.md`;
      if (await fileInfo(await projectPath(project.path, note, 'notes')))
        source.notePath = note;
      data.sources.push(source);
      const stagedToCommit = ownedStaged;
      ownedStaged = undefined;
      await this.saveSourceWithAttachment(
        project,
        data,
        source,
        input,
        stagedToCommit,
      );
      return structuredClone(source);
    } finally {
      if (ownedStaged)
        await rm(ownedStaged.path, { force: true }).catch(() => undefined);
    }
  }

  private async saveSourceEdit(
    project: OpenProject,
    data: ProjectData,
    before: SourceItem,
    source: SourceItem,
  ) {
    this.assertWritable(project);
    const relative = source.notePath;
    if (
      relative &&
      (before.title !== source.title ||
        before.year !== source.year ||
        before.citekey !== source.citekey ||
        !isDeepStrictEqual(before.authors, source.authors))
    ) {
      const path = await projectPath(project.path, relative, 'notes');
      const existing = await readIfPresent(path);
      if (existing !== undefined) {
        const content = syncSourceNoteMetadata(existing, before, source);
        if (content !== existing) {
          await this.save(project, data, [{ path, content }], true, {
            note: { path: relative, content },
            onCommitted: () =>
              this.emitMutation(project, {
                type: 'source:upserted',
                source: structuredClone(source),
                noteUpdated: { path: relative, content },
              }),
          });
          this.notifyNote(project, relative, content);
          return;
        }
      }
    }
    await this.save(project, data, [], true, {
      onCommitted: () =>
        this.emitMutation(project, {
          type: 'source:upserted',
          source: structuredClone(source),
        }),
    });
  }

  updateSource(id: string, changes: SourceUpdateFields): Promise<SourceItem> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      const before = structuredClone(source);
      applySourceFields(source, changes);
      if (changes.citekey !== undefined) {
        const citekey =
          typeof changes.citekey === 'string' ? changes.citekey.trim() : '';
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(citekey))
          throw new Error(
            'Citation key must start with a letter or number and contain only letters, numbers, periods, underscores, colons, or hyphens.',
          );
        if (
          data.sources.some(
            (item) => item.id !== id && item.citekey === citekey,
          )
        )
          throw new Error(`Citation key “${citekey}” is already in use.`);
        source.citekey = citekey;
      }
      validateSource(data, source);
      if (
        sourceIdentityFingerprint(before) !== sourceIdentityFingerprint(source)
      ) {
        this.bumpSourceGeneration(data.meta.id, source.id);
      }
      await this.saveSourceEdit(project, data, before, source);
      return structuredClone(source);
    });
  }

  private async removeAttachment(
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

  deleteSource(id: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      this.bumpSourceGeneration(data.meta.id, source.id);
      data.sources = data.sources.filter((entry) => entry.id !== id);
      const removedFiles = await this.removeAttachment(project, data, source);
      const removedPath = removedFiles.length
        ? source.attachment?.path
        : undefined;
      await this.save(project, data, removedFiles, true, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'source:deleted',
            sourceId: id,
            ...(removedPath ? { removedAttachmentPath: removedPath } : {}),
          }),
      });
    });
  }

  private async saveSourceWithAttachment(
    project: OpenProject,
    data: ProjectData,
    source: SourceItem,
    input: Pick<SourceInput, 'localFilePath' | 'pdfUrl'>,
    stagedAttachment?: StagedAttachment,
  ) {
    let staged = stagedAttachment;
    const previousAttachment = source.attachment;
    try {
      this.assertWritable(project);
      if (!staged && !input.localFilePath && !input.pdfUrl) {
        await this.save(project, data, [], true, {
          onCommitted: () =>
            this.emitMutation(project, {
              type: 'source:upserted',
              source: structuredClone(source),
            }),
        });
        return;
      }
      const kind =
        staged?.kind ??
        (input.localFilePath
          ? attachmentKindForFilePath(input.localFilePath)
          : 'pdf');
      if (!kind) throw new Error('Choose a local PDF, EPUB, or HTML file.');
      const previous = await this.removeAttachment(project, data, source);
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
      staged ??= await stageAttachment(
        path,
        kind,
        {
          ...input,
          title: source.title,
          sourceUrl: source.url,
        },
        this.options.fetchImpl,
        {
          allowPrivateHosts: this.options.allowPrivatePdfHosts,
          lookupImpl: this.options.dnsLookup,
        },
      );
      source.attachment = {
        kind: staged.kind,
        path: relative,
        sha256: staged.sha256,
      };
      await this.save(
        project,
        data,
        [
          ...previous.filter((change) => change.path !== path),
          { path, staged: staged.path },
        ],
        true,
        {
          onCommitted: () =>
            this.emitMutation(project, {
              type: 'source:upserted',
              source: structuredClone(source),
              attachmentChanged: true,
            }),
        },
      );
    } finally {
      if (staged) await rm(staged.path, { force: true });
    }
    if (
      previousAttachment &&
      previousAttachment.sha256 !== source.attachment?.sha256
    ) {
      this.publications.clearCache(previousAttachment.sha256);
    }
    if (source.attachment?.kind === 'pdf') {
      this.options.onPdfAttached?.(data.meta.id, source.id);
    }
  }

  async attachFile(id: string, localFilePath: string): Promise<SourceItem> {
    const kind = isAbsolute(localFilePath)
      ? attachmentKindForFilePath(localFilePath)
      : undefined;
    if (!kind || !(await fileInfo(localFilePath))?.isFile()) {
      throw new Error('Choose a local PDF, EPUB, or HTML file.');
    }
    const project = await this.run(() => {
      const active = this.requireActive();
      this.assertWritable(active);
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
      return await this.run(async () => {
        if (this.active !== project)
          throw new Error('The active project has changed.');
        this.assertWritable(project);
        const data = structuredClone(project.data);
        const source = findById(data.sources, id, 'Source');
        source.updatedAt = now();
        this.bumpSourceGeneration(data.meta.id, source.id);
        const commit = stagedToCommit;
        stagedToCommit = undefined;
        await this.saveSourceWithAttachment(project, data, source, {}, commit);
        return structuredClone(source);
      });
    } finally {
      if (stagedToCommit)
        await rm(stagedToCommit.path, { force: true }).catch(() => undefined);
    }
  }

  detachAttachment(id: string): Promise<SourceItem> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      const previous = source.attachment;
      const files = await this.removeAttachment(project, data, source);
      delete source.attachment;
      source.updatedAt = now();
      this.bumpSourceGeneration(data.meta.id, source.id);
      await this.save(project, data, files, true, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'source:upserted',
            source: structuredClone(source),
            attachmentChanged: true,
          }),
      });
      if (previous) this.publications.clearCache(previous.sha256);
      return structuredClone(source);
    });
  }

  private async ensureAttachmentReady(id: string) {
    const target = await this.run(() => {
      const project = this.requireActive();
      const source = findById(project.data.sources, id, 'Source');
      return source.attachment
        ? { path: project.path, attachmentPath: source.attachment.path }
        : null;
    });
    if (!target) return;
    for (const observer of this.mutationObservers) {
      await observer.ensureAttachmentAvailable?.(
        target.path,
        target.attachmentPath,
      );
    }
  }

  async readPdf(id: string): Promise<Uint8Array | null> {
    await this.ensureAttachmentReady(id);
    return this.run(async () => {
      const project = this.requireActive();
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
    if (!this.active || this.active.data.meta.id !== projectId) return false;
    const source = this.active.data.sources.find(
      (entry) => entry.id === sourceId,
    );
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
    return this.run(async () => {
      const project = this.requireActive();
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
    return this.run(async () => {
      const project = this.requireActive();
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
    const target = await this.run(async () => {
      const project = this.requireActive();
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
    const dir = join(this.options.registryDir, 'external-snapshots');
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

  ensureLinkedNote(
    sourceId: string,
  ): Promise<{ path: string; source: SourceItem }> {
    return this.run(() => this.saveLinkedNote(this.requireActive(), sourceId));
  }

  appendSourceFigure(
    sourceId: string,
    png: Uint8Array,
    slug: string,
    figureBlock: (source: SourceItem, link: string) => string,
  ): Promise<ClipFigureResult> {
    return this.run(async () => {
      const { path, imagePath } = await this.saveLinkedNote(
        this.requireActive(),
        sourceId,
        { png, slug, figureBlock },
      );
      if (!imagePath) throw new Error('Figure image path is missing.');
      return { notePath: path, imagePath };
    });
  }

  private async saveLinkedNote(
    project: OpenProject,
    sourceId: string,
    figure?: {
      png: Uint8Array;
      slug: string;
      figureBlock: (source: SourceItem, link: string) => string;
    },
  ) {
    const data = structuredClone(project.data);
    const source = findById(data.sources, sourceId, 'Source');
    const relative = source.notePath ?? `notes/${source.citekey}.md`;
    const path = await projectPath(project.path, relative, 'notes');
    const existing = await readIfPresent(path);
    if (!figure && existing !== undefined && source.notePath === relative)
      return { path: relative, source };
    this.assertWritable(project);

    const files: FileChange[] = [];
    let content =
      existing ??
      source.highlights.reduce(
        (markdown, highlight) =>
          shouldSyncHighlightToNote(highlight)
            ? upsertHighlightInMarkdown(markdown, source, highlight)
            : markdown,
        createSourceNoteTemplate(source),
      );
    let imagePath: string | undefined;
    if (figure) {
      const citekey = source.citekey
        .replace(/[^a-z0-9_-]+/gi, '-')
        .slice(0, 80);
      imagePath = `notes/assets/${citekey}-${figure.slug}-${randomUUID().slice(0, 8)}.png`;
      const asset = await projectPath(project.path, imagePath, 'assets');
      await mkdir(dirname(asset), { recursive: true });
      files.push({ path: asset, content: figure.png });
      const link = posix.relative(posix.dirname(relative), imagePath);
      content = `${content.trimEnd()}\n\n${figure.figureBlock(source, link)}\n`;
    }
    if (content !== existing) files.push({ path, content });
    const noteLinkChanged = source.notePath !== relative;
    source.notePath = relative;
    source.updatedAt = now();
    await this.save(project, data, files, false, {
      onCommitted: async () => {
        if (noteLinkChanged) {
          await this.emitMutation(project, {
            type: 'source:upserted',
            source: structuredClone(source),
          });
        }
        if (content !== existing) {
          await this.emitMutation(project, {
            type: 'note:written',
            path: relative,
            content,
            created: existing === undefined,
            ...(imagePath ? { assetPath: imagePath } : {}),
            linkedSourceId: source.id,
          });
        }
      },
    });
    if (content !== existing) this.notifyNote(project, relative, content);
    return { path: relative, source, imagePath };
  }

  private editHighlight<T>(
    sourceId: string,
    edit: (source: SourceItem) => {
      highlight: SourceHighlight;
      result: T;
      created?: boolean;
      removed?: boolean;
      insertInNote?: boolean;
    },
  ): Promise<T> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const data = structuredClone(project.data);
      const source = findById(data.sources, sourceId, 'Source');
      const {
        highlight,
        result,
        created = false,
        removed,
        insertInNote = created,
      } = edit(source);
      const syncToNote = shouldSyncHighlightToNote(highlight);
      const relative = source.notePath ?? `notes/${source.citekey}.md`;
      const path = await projectPath(project.path, relative, 'notes');
      const previous = await readIfPresent(path);
      let noteCreated = false;
      let noteTouched = false;
      let content = previous;
      if (removed) {
        if (previous !== undefined) {
          content = removeHighlightFromMarkdown(previous, highlight.id);
          noteTouched = content !== previous;
        }
      } else if (syncToNote) {
        noteCreated = previous === undefined;
        let nextContent = previous ?? createSourceNoteTemplate(source);
        nextContent = upsertHighlightInMarkdown(
          nextContent,
          source,
          highlight,
          {
            onlyIfPresent: !insertInNote && !noteCreated,
          },
        );
        if (noteCreated) {
          for (const entry of source.highlights) {
            if (entry.id !== highlight.id && shouldSyncHighlightToNote(entry))
              nextContent = upsertHighlightInMarkdown(
                nextContent,
                source,
                entry,
              );
          }
        }
        content = nextContent;
        noteTouched = content !== previous || noteCreated;
        source.notePath = relative;
      } else if (previous !== undefined) {
        content = upsertHighlightInMarkdown(previous, source, highlight, {
          onlyIfPresent: true,
        });
        noteTouched = content !== previous;
      }
      source.updatedAt = now();
      const files =
        noteTouched && content !== undefined ? [{ path, content }] : [];
      const noteEvent =
        noteTouched && content !== undefined
          ? { notePath: relative, noteContent: content, noteCreated }
          : {};
      await this.save(project, data, files, false, {
        onCommitted: () =>
          removed
            ? this.emitMutation(project, {
                type: 'highlight:deleted',
                sourceId,
                highlightId: highlight.id,
                ...noteEvent,
              })
            : this.emitMutation(project, {
                type: 'highlight:upserted',
                sourceId,
                highlight: structuredClone(highlight),
                created: insertInNote,
                ...noteEvent,
              }),
      });
      if (files.length && content !== undefined)
        this.notifyNote(project, relative, content);
      return structuredClone(result);
    });
  }

  addHighlight(
    sourceId: string,
    input: HighlightInput,
    restore?: HighlightIdentity,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      if (
        restore &&
        (typeof restore.id !== 'string' ||
          !/^[\w-]+$/.test(restore.id) ||
          !Number.isFinite(Date.parse(restore.createdAt)) ||
          source.highlights.some(({ id }) => id === restore.id))
      ) {
        throw new Error('Could not restore the highlight identity.');
      }
      if (!restore) {
        if (!source.attachment) {
          throw new Error('Cannot create a highlight without an attachment.');
        }
        if (
          source.attachment.sha256 !== input.attachmentSha256 ||
          source.attachment.kind !== input.anchor.kind
        ) {
          throw new Error(
            'The attachment changed before the highlight was saved.',
          );
        }
      }
      const timestamp = now();
      const highlight: SourceHighlight = {
        ...input,
        id: restore?.id ?? randomUUID(),
        sourceId,
        createdAt: restore?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      validateHighlight(highlight, source);
      source.highlights.push(highlight);
      return { highlight, result: highlight, created: true };
    });
  }

  updateHighlight(
    sourceId: string,
    id: string,
    changes: HighlightUpdateFields,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      const wasSynced = shouldSyncHighlightToNote(highlight);
      const { text, annotation, section, color } = {
        ...highlight,
        ...changes,
      };
      Object.assign(highlight, {
        text,
        annotation,
        section,
        color,
        updatedAt: now(),
      });
      if (
        Object.hasOwn(changes, 'annotation') &&
        changes.annotation === undefined
      ) {
        delete highlight.annotation;
      }
      if (Object.hasOwn(changes, 'section') && changes.section === undefined) {
        delete highlight.section;
      }
      validateHighlight(highlight, source);
      return {
        highlight,
        result: highlight,
        insertInNote: !wasSynced && shouldSyncHighlightToNote(highlight),
      };
    });
  }

  deleteHighlight(sourceId: string, id: string): Promise<void> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      source.highlights = source.highlights.filter((entry) => entry.id !== id);
      return { highlight, result: undefined, removed: true };
    });
  }

  listNotes(): Promise<NoteSummary[]> {
    return this.run(() => this.noteSummaries(this.requireActive()));
  }

  listTypstFiles(): Promise<TypstFileSummary[]> {
    return this.run(
      async () => (await this.typstEntries(this.requireActive())).typstFiles,
    );
  }

  private readDocument(path: string, kind: 'notes' | 'typst'): Promise<string> {
    return this.run(async () =>
      readFile(
        await projectPath(this.requireActive().path, path, kind),
        'utf8',
      ),
    );
  }

  readNote(path: string) {
    return this.readDocument(path, 'notes');
  }

  readTypstFile(path: string) {
    return this.readDocument(path, 'typst');
  }

  private async writeDocument(
    project: OpenProject,
    kind: 'notes' | 'typst',
    path: string,
    content: string,
    create: boolean,
    collectionId?: string,
  ) {
    this.assertWritable(project);
    const absolute = await projectPath(project.path, path, kind);
    const exists = Boolean(await fileInfo(absolute));
    if (create === exists)
      throw new Error(
        create ? `File already exists: ${path}` : `File not found: ${path}`,
      );
    if (create && kind === 'notes' && collectionId)
      validateNoteCollectionId(project.data, collectionId);
    const sourceIndex =
      kind === 'notes'
        ? project.data.sources.findIndex(
            (entry) => !entry.notePath && `notes/${entry.citekey}.md` === path,
          )
        : -1;
    const files = [{ path: absolute, content }];
    let linkedSource: SourceItem | undefined;
    let assignedNoteCollections: string[] | undefined;
    const emitDocMutation = async () => {
      if (kind === 'notes') {
        if (linkedSource) {
          await this.emitMutation(project, {
            type: 'source:upserted',
            source: structuredClone(linkedSource),
          });
        }
        await this.emitMutation(project, {
          type: 'note:written',
          path,
          content,
          created: create,
          ...(linkedSource ? { linkedSourceId: linkedSource.id } : {}),
          ...(assignedNoteCollections
            ? { collectionIds: [...assignedNoteCollections] }
            : {}),
        });
      } else {
        await this.emitMutation(project, {
          type: 'typst:fileWritten',
          path,
          content,
          created: create,
        });
      }
    };
    if (sourceIndex >= 0 || (create && kind === 'notes' && collectionId)) {
      const data = structuredClone(project.data);
      if (sourceIndex >= 0) {
        data.sources[sourceIndex].notePath = path;
        linkedSource = data.sources[sourceIndex];
      }
      if (create && kind === 'notes' && collectionId) {
        const isCitationCollection = data.collections.some(
          (entry) => entry.id === collectionId,
        );
        if (sourceIndex >= 0 && isCitationCollection) {
          data.sources[sourceIndex].collectionIds = sortedUniqueIds([
            ...data.sources[sourceIndex].collectionIds,
            collectionId,
          ]);
          data.sources[sourceIndex].updatedAt = now();
          linkedSource = data.sources[sourceIndex];
        } else {
          assignedNoteCollections = sortedUniqueIds([
            ...(data.noteCollectionIds[path] ?? []),
            collectionId,
          ]);
          data.noteCollectionIds[path] = assignedNoteCollections;
        }
      }
      await this.save(project, data, files, false, {
        note: { path, content },
        onCommitted: emitDocMutation,
      });
    } else {
      await commitFiles(files);
      await emitDocMutation();
      if (kind === 'notes') await this.noteSummary(project, path, content);
      if (this.wantsProjectUpdates)
        this.notifyProject(project, await this.snapshot(project));
    }
    if (kind === 'notes') this.notifyNote(project, path, content);
  }

  private writeNoteFile(
    path: string,
    content: string,
    create: boolean,
    collectionId?: string,
  ): Promise<NoteSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.writeDocument(
        project,
        'notes',
        path,
        content,
        create,
        collectionId,
      );
      return this.noteSummary(project, path, content);
    });
  }

  createNote(path: string, content = '', collectionId?: string) {
    return this.writeNoteFile(path, content, true, collectionId);
  }

  writeNote(path: string, content: string) {
    return this.writeNoteFile(path, content, false);
  }

  updateNoteCollections(
    path: string,
    collectionIds: string[],
  ): Promise<NoteSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const absolute = await projectPath(project.path, path, 'notes');
      if (!(await fileInfo(absolute)))
        throw new Error(`Note not found: ${path}`);
      const data = structuredClone(project.data);
      const validIds = validateNoteCollectionIds(data, collectionIds);
      if (validIds.length) data.noteCollectionIds[path] = validIds;
      else delete data.noteCollectionIds[path];
      await this.save(project, data, [], false, {
        onCommitted: () =>
          this.emitMutation(project, {
            type: 'note:collectionsUpdated',
            path,
            collectionIds: [...validIds],
          }),
      });
      return this.noteSummary(project, path);
    });
  }

  createTypstFile(
    path: string,
    content = '',
    components: { path: string; content: string }[] = [],
  ): Promise<TypstFileSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const files: FileChange[] = [];
      const createdFiles = [...components, { path, content }];
      const seen = new Set<string>();
      for (const file of createdFiles) {
        const absolute = await projectPath(project.path, file.path, 'typst');
        const key = absolute.toLowerCase();
        if (seen.has(key) || (await fileInfo(absolute)))
          throw new Error(`File already exists: ${file.path}`);
        seen.add(key);
        files.push({ path: absolute, content: file.content });
      }
      await commitFiles(files);
      for (const file of createdFiles) {
        await this.emitMutation(project, {
          type: 'typst:fileWritten',
          path: file.path,
          content: file.content,
          created: true,
        });
      }
      await this.notifyTypstUpdated(project);
      return this.typstSummary(project, path);
    });
  }

  writeTypstFile(path: string, content: string): Promise<TypstFileSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.writeDocument(project, 'typst', path, content, false);
      return this.typstSummary(project, path);
    });
  }

  private async moveNote(project: OpenProject, path: string, newPath?: string) {
    this.assertWritable(project);
    const absolute = await projectPath(project.path, path, 'notes');
    if (!(await fileInfo(absolute))) throw new Error(`File not found: ${path}`);
    const files: FileChange[] = [{ path: absolute }];
    let content: string | undefined;
    if (newPath !== undefined) {
      const destination = await projectPath(project.path, newPath, 'notes');
      if (await fileInfo(destination))
        throw new Error(`File already exists: ${newPath}`);
      content = renameLeadingNoteHeading(
        await readFile(absolute, 'utf8'),
        basename(path, extname(path)),
        basename(newPath, extname(newPath)),
      );
      files.push({ path: destination, content });
    }
    const data = structuredClone(project.data);
    const updatedSources: SourceItem[] = [];
    for (const source of data.sources) {
      if (source.notePath === path) {
        if (newPath === undefined) delete source.notePath;
        else source.notePath = newPath;
        updatedSources.push(source);
      }
    }
    if (Object.hasOwn(data.noteCollectionIds, path)) {
      const existingIds = data.noteCollectionIds[path];
      delete data.noteCollectionIds[path];
      if (newPath !== undefined && existingIds.length)
        data.noteCollectionIds[newPath] = existingIds;
    }
    await this.save(project, data, files, false, {
      onCommitted: async () => {
        for (const source of updatedSources) {
          await this.emitMutation(project, {
            type: 'source:upserted',
            source: structuredClone(source),
          });
        }
        if (newPath !== undefined && content !== undefined) {
          await this.emitMutation(project, {
            type: 'note:moved',
            path,
            newPath,
            content,
          });
        } else {
          await this.emitMutation(project, {
            type: 'note:deleted',
            path,
          });
        }
      },
    });
    this.notifyNote(project, path, null);
    if (newPath !== undefined && content !== undefined)
      this.notifyNote(project, newPath, content);
  }

  renameNote(path: string, newPath: string): Promise<NoteSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.moveNote(project, path, newPath);
      return this.noteSummary(project, newPath);
    });
  }

  deleteNote(path: string): Promise<void> {
    return this.run(() => this.moveNote(this.requireActive(), path));
  }

  resolveNotePath(path: string): Promise<string> {
    return this.run(async () => {
      const absolute = await projectPath(
        this.requireActive().path,
        path,
        'notes',
      );
      if (!(await fileInfo(absolute))?.isFile())
        throw new Error(`Note not found: ${path}`);
      return absolute;
    });
  }

  private async notifyTypstUpdated(project: OpenProject) {
    if (this.wantsProjectUpdates)
      this.notifyProject(project, await this.snapshot(project));
  }

  createTypstFolder(path: string): Promise<TypstFolderSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const absolute = await projectPath(project.path, path, 'typstFolder');
      if (await fileInfo(absolute))
        throw new Error(`Folder already exists: ${path}`);
      await mkdir(absolute, { recursive: true });
      await this.emitMutation(project, {
        type: 'typst:folderCreated',
        path,
      });
      await this.notifyTypstUpdated(project);
      return { path, name: basename(path) };
    });
  }

  readTypstAsset(path: string): Promise<Uint8Array> {
    return this.run(async () => {
      const absolute = await projectPath(
        this.requireActive().path,
        path,
        'typstFile',
      );
      if (!(await fileInfo(absolute)))
        throw new Error(`File not found: ${path}`);
      return new Uint8Array(await readFile(absolute));
    });
  }

  resolveTypstPath(path: string): Promise<string> {
    return this.run(async () => {
      const absolute = await projectPath(
        this.requireActive().path,
        path,
        path === 'typst' ? 'typstRootOrFolder' : 'typstPath',
      );
      if (!(await fileInfo(absolute)))
        throw new Error(`File not found: ${path}`);
      return absolute;
    });
  }

  private async moveTypst(
    project: OpenProject,
    path: string,
    newPath: string,
    kind: 'typst' | 'typstPath',
  ): Promise<TypstMoveResult> {
    this.assertWritable(project);
    const source = await projectPath(project.path, path, kind);
    const info = await fileInfo(source);
    if (!info) throw new Error(`File not found: ${path}`);
    const isDir = info.isDirectory();
    const destination = await projectPath(project.path, newPath, kind);
    if (isDir && newPath.toLowerCase().startsWith(`${path.toLowerCase()}/`)) {
      const ancestor = await fileInfo(
        join(project.path, newPath.slice(0, path.length)),
      );
      if (ancestor?.dev === info.dev && ancestor.ino === info.ino)
        throw new Error('Cannot move a folder into itself or a subfolder.');
    }
    const entryKind: TypstEntryKind = isDir
      ? 'folder'
      : extname(newPath).toLowerCase() === '.typ'
        ? 'typst'
        : 'asset';
    if (path === newPath) return { path, kind: entryKind };
    if (isDir) await assertNoSymlinksInTree(source, path);

    const caseOnly = path.toLowerCase() === newPath.toLowerCase();
    const existing = await fileInfo(destination);
    if (existing) {
      const aliasesSource =
        caseOnly &&
        existing.dev === info.dev &&
        existing.ino === info.ino &&
        (basename(source) === basename(destination) ||
          !(await readdir(dirname(destination))).includes(
            basename(destination),
          ));
      if (!aliasesSource)
        throw new Error(
          `${isDir ? 'Folder' : 'File'} already exists: ${newPath}`,
        );
    }
    await mkdir(dirname(destination), { recursive: true });
    if (caseOnly) {
      const temporary = sibling(source);
      await rename(source, temporary);
      try {
        await rename(temporary, destination);
      } catch (error) {
        await rename(temporary, source);
        throw error;
      }
    } else {
      await rename(source, destination);
    }
    await this.emitMutation(project, {
      type: 'typst:entryMoved',
      path,
      newPath,
      kind: entryKind,
    });
    await this.notifyTypstUpdated(project);
    return { path: newPath, kind: entryKind };
  }

  moveTypstEntry(path: string, newPath: string): Promise<TypstMoveResult> {
    return this.run(() =>
      this.moveTypst(this.requireActive(), path, newPath, 'typstPath'),
    );
  }

  renameTypstFile(path: string, newPath: string): Promise<TypstFileSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.moveTypst(project, path, newPath, 'typst');
      return this.typstSummary(project, newPath);
    });
  }

  deleteTypstFile(path: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const absolute = await projectPath(project.path, path, 'typstPath');
      const info = await fileInfo(absolute);
      if (!info) throw new Error(`File not found: ${path}`);
      if (info.isDirectory()) await assertNoSymlinksInTree(absolute, path);
      const isDirectory = info.isDirectory();
      await rm(absolute, { recursive: isDirectory });
      await this.emitMutation(project, {
        type: 'typst:entryDeleted',
        path,
        isDirectory,
      });
      await this.notifyTypstUpdated(project);
    });
  }

  importTypstFiles(
    sourcePaths: string[],
    targetFolder = 'typst',
  ): Promise<TypstImportItem[]> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const folder = await projectPath(
        project.path,
        targetFolder,
        'typstRootOrFolder',
      );
      for (const source of sourcePaths) {
        if (!(await stat(source)).isFile())
          throw new Error('Only files can be imported into Typst folders.');
      }
      const imported: TypstImportItem[] = [];
      if (sourcePaths.length === 0) return imported;
      await mkdir(folder, { recursive: true });
      try {
        for (const source of sourcePaths) {
          let name = basename(source).replace(/[\\:<>"|?*]/g, '_');
          name =
            Array.from(name, (char) => (char.charCodeAt(0) < 32 ? '_' : char))
              .join('')
              .replace(/[. ]+$/, '') || '_';
          if (
            name.startsWith('.ziegel-') ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
          )
            name = `_${name}`;
          const extension = extname(name);
          const stem = basename(name, extension);
          let path = `${targetFolder}/${name}`;
          let suffix = 2;
          while (
            await fileInfo(await projectPath(project.path, path, 'typstPath'))
          ) {
            path = `${targetFolder}/${stem}-${suffix++}${extension}`;
          }
          const destination = await projectPath(
            project.path,
            path,
            'typstFile',
          );
          const temporary = sibling(destination);
          try {
            await copyFile(source, temporary);
            await rename(temporary, destination);
          } finally {
            await rm(temporary, { force: true });
          }
          imported.push({
            path,
            kind: extension.toLowerCase() === '.typ' ? 'typst' : 'asset',
          });
        }
      } finally {
        if (imported.length) {
          await this.emitMutation(project, {
            type: 'typst:filesImported',
            items: structuredClone(imported),
          });
          await this.notifyTypstUpdated(project);
        }
      }
      return imported;
    });
  }
}
