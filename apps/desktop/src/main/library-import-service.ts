import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  attachmentKindForFilePath,
  type ImportedReferenceEntry,
  parseBibtex,
  parseCslJson,
  parseRis,
} from '@ziegel/shared';
import type {
  BulkImportDuplicatePolicy,
  ImportProgressEvent,
  ReferenceFileFormat,
  ReferenceFileImportRequest,
  ReferenceFileImportSummary,
  ZoteroCollectionGranularity,
  ZoteroCollectionNode,
  ZoteroDetectionResult,
  ZoteroImportMode,
  ZoteroImportRequest,
  ZoteroImportSummary,
  ZoteroInstallation,
  ZoteroLibraryInspection,
} from '../shared/ipc';
import type {
  BulkImportBatchInput,
  BulkImportCollectionInput,
  BulkImportResult,
  BulkImportSourceInput,
  BulkImportStandaloneNoteInput,
  WorkspaceManager,
} from './workspace-manager';
import { convertZoteroAnnotations } from './zotero/annotation-anchoring';
import { zoteroHtmlToMarkdown } from './zotero/note-markdown';
import {
  discoverZoteroInstallations,
  resolveZoteroDir,
} from './zotero/zotero-discovery';
import {
  createZoteroSnapshot,
  inspectZoteroLibrary,
  readZoteroSelection,
  type ZoteroRawNote,
  type ZoteroReadItem,
  type ZoteroReadLibrary,
  type ZoteroSnapshot,
} from './zotero/zotero-reader';

export type {
  BulkImportDuplicatePolicy,
  ImportProgressEvent,
  ReferenceFileFormat,
  ReferenceFileImportRequest,
  ReferenceFileImportSummary,
  ZoteroCollectionGranularity,
  ZoteroDetectionResult,
  ZoteroImportMode,
  ZoteroImportRequest,
  ZoteroImportSummary,
  ZoteroInstallation,
  ZoteroLibraryInspection,
};

export type InternalZoteroImportRequest = ZoteroImportRequest & {
  baseAttachmentPath?: string;
  openResultWorkspace?: boolean;
};

export type InternalReferenceFileImportRequest = ReferenceFileImportRequest & {
  allowExternalAttachments?: boolean;
};

interface PlannedWorkspaceBatch {
  mode: 'create' | 'existing';
  targetWorkspaceId?: string;
  workspaceName: string;
  collections: BulkImportCollectionInput[];
  items: ZoteroReadItem[];
  standaloneNotes: ZoteroRawNote[];
  collectionKeyById: Map<number, string>;
}

const MAX_REFERENCE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_REFERENCE_BYTES = 64 * 1024 * 1024;

function makeUniqueName(base: string, used: Set<string>): string {
  const trimmed = base.trim() || 'Zotero Import';
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? trimmed : `${trimmed} (${i})`;
    const lower = candidate.toLowerCase();
    if (!used.has(lower)) {
      used.add(lower);
      return candidate;
    }
  }
}

function noteTitleFromZotero(note: ZoteroRawNote, markdown: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  if (heading) return heading.slice(0, 120);
  if (note.title?.trim()) return note.title.trim().slice(0, 120);
  const firstLine = markdown
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return firstLine ? firstLine.slice(0, 80) : 'Zotero Note';
}

function mapKeys(ids: number[], keyById: Map<number, string>): string[] {
  return ids
    .map((id) => keyById.get(id))
    .filter((k): k is string => Boolean(k));
}

function toBulkSourceInput(
  item: ZoteroReadItem,
  collectionKeyById: Map<number, string>,
  includeHighlights: boolean,
): BulkImportSourceInput {
  const childNoteSections = item.notes.flatMap((note) => {
    const markdown = zoteroHtmlToMarkdown(note.html, { headingOffset: 2 });
    return markdown
      ? [
          {
            stableKey: `zotero-note:${note.libraryId}:${note.key}`,
            title: note.title,
            markdown,
          },
        ]
      : [];
  });
  const toFallbackQuotes = (annotations: ZoteroReadItem['annotations']) =>
    annotations
      .map((ann) => ({
        text: ann.text?.trim() || undefined,
        comment: ann.comment?.trim() || undefined,
      }))
      .filter((q) => Boolean(q.text || q.comment));
  const additionalFiles: BulkImportSourceInput['additionalFiles'] = (
    item.additionalAttachments ?? []
  ).map((file) => {
    if (!file.localPath) throw new Error('Zotero attachment has no file path.');
    const annotations = item.secondaryAnnotations.filter(
      (ann) => ann.attachmentItemId === file.itemId,
    );
    return {
      attachment: {
        kind: file.kind,
        localFilePath: file.localPath,
        sourceUrl: file.sourceUrl,
        name: file.title,
      },
      primaryAnnotationFallbacks: includeHighlights
        ? toFallbackQuotes(annotations)
        : [],
      resolveHighlights:
        includeHighlights && annotations.length
          ? (ctx) =>
              convertZoteroAnnotations({
                ...ctx,
                attachmentPath: ctx.stagedPath,
                annotations,
              })
          : undefined,
    };
  });
  const secondaryQuotes = includeHighlights
    ? toFallbackQuotes(
        item.secondaryAnnotations.filter(
          (ann) =>
            !item.additionalAttachments?.some(
              (file) => file.itemId === ann.attachmentItemId,
            ),
        ),
      )
    : [];
  const primaryFallbacks = includeHighlights
    ? toFallbackQuotes(item.annotations)
    : [];

  return {
    fields: item.source,
    additionalFiles,
    originKey: `zotero-item:${item.libraryId}:${item.key}`,
    citekey: item.source.citekey,
    createdAt: item.createdAt,
    collectionKeys: mapKeys(item.collectionIds, collectionKeyById),
    ...(item.attachment?.localPath
      ? {
          attachment: {
            kind: item.attachment.kind,
            name: item.attachment.title,
            localFilePath: item.attachment.localPath,
            sourceUrl: item.attachment.sourceUrl ?? item.source.url,
          },
        }
      : {}),
    ...(includeHighlights && item.annotations.length > 0
      ? {
          resolveHighlights: (ctx) =>
            convertZoteroAnnotations({
              sourceId: ctx.sourceId,
              attachmentKind: ctx.attachmentKind,
              attachmentPath: ctx.stagedPath,
              attachmentSha256: ctx.attachmentSha256,
              annotations: item.annotations,
              snapshotCanonicalText: ctx.snapshotCanonicalText,
              fallbackTimestamp: ctx.fallbackTimestamp,
            }),
        }
      : {}),
    ...(secondaryQuotes.length ? { fallbackNoteQuotes: secondaryQuotes } : {}),
    ...(primaryFallbacks.length
      ? { primaryAnnotationFallbacks: primaryFallbacks }
      : {}),
    ...(childNoteSections.length ? { childNoteSections } : {}),
  };
}

function toBulkStandaloneNotes(
  notes: ZoteroRawNote[],
): BulkImportStandaloneNoteInput[] {
  return notes.flatMap((note) => {
    const markdown = zoteroHtmlToMarkdown(note.html, { headingOffset: 0 });
    if (!markdown.trim()) return [];
    return [
      {
        stableKey: `zotero-note:${note.libraryId}:${note.key}`,
        title: noteTitleFromZotero(note, markdown),
        markdown,
      },
    ];
  });
}

function collectDescendantIds(
  rootId: number,
  collections: ZoteroCollectionNode[],
): Set<number> {
  const result = new Set<number>([rootId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const col of collections) {
      if (
        col.parentCollectionId !== null &&
        result.has(col.parentCollectionId) &&
        !result.has(col.collectionId)
      ) {
        result.add(col.collectionId);
        grew = true;
      }
    }
  }
  return result;
}

function buildCollectionInputs(
  nodes: ZoteroCollectionNode[],
  resolveParentKey: (col: ZoteroCollectionNode) => string | null,
) {
  const collections: BulkImportCollectionInput[] = [];
  const collectionKeyById = new Map<number, string>();
  for (const col of nodes) {
    const key = `col:${col.collectionId}`;
    collectionKeyById.set(col.collectionId, key);
    collections.push({ key, name: col.name, parentKey: resolveParentKey(col) });
  }
  return { collections, collectionKeyById };
}

function planCombinedLibraryCollections(libraries: ZoteroReadLibrary[]) {
  const groupByLibrary = libraries.length > 1;
  const collections: BulkImportCollectionInput[] = [];
  const collectionKeyById = new Map<number, string>();
  const items: ZoteroReadItem[] = [];
  const standaloneNotes: ZoteroRawNote[] = [];
  const usedLibRootNames = new Set<string>();

  for (const lib of libraries) {
    const libRootKey = groupByLibrary ? `lib:${lib.libraryId}` : undefined;
    if (libRootKey) {
      collections.push({
        key: libRootKey,
        name: makeUniqueName(lib.name, usedLibRootNames),
        parentKey: null,
      });
    }
    const mapped = buildCollectionInputs(lib.collections, (col) =>
      col.parentCollectionId !== null
        ? `col:${col.parentCollectionId}`
        : (libRootKey ?? null),
    );
    collections.push(...mapped.collections);
    for (const [id, key] of mapped.collectionKeyById)
      collectionKeyById.set(id, key);
    const assignRootIfUnfiled = <T extends { collectionIds: number[] }>(
      entry: T,
    ): T => {
      if (!libRootKey || entry.collectionIds.length > 0) return entry;
      collectionKeyById.set(-lib.libraryId, libRootKey);
      return { ...entry, collectionIds: [-lib.libraryId] };
    };
    items.push(...lib.items.map(assignRootIfUnfiled));
    standaloneNotes.push(...lib.standaloneNotes);
  }

  return { collections, collectionKeyById, items, standaloneNotes };
}

function planZoteroBatches(
  libraries: ZoteroReadLibrary[],
  request: ZoteroImportRequest,
  activeWorkspaceId?: string,
): PlannedWorkspaceBatch[] {
  const usedNames = new Set<string>();

  if (
    request.mode === 'current-workspace' ||
    request.mode === 'monoworkspace'
  ) {
    if (request.mode === 'current-workspace' && !activeWorkspaceId) {
      throw new Error(
        'Open a workspace first to import into the current workspace.',
      );
    }
    const combined = planCombinedLibraryCollections(libraries);
    if (
      !combined.items.length &&
      !combined.standaloneNotes.length &&
      !combined.collections.length
    ) {
      return [];
    }
    const monoName =
      request.monoworkspaceName?.trim() ||
      (libraries.length === 1 ? libraries[0].name : 'Zotero Library');
    return [
      {
        mode: request.mode === 'current-workspace' ? 'existing' : 'create',
        ...(request.mode === 'current-workspace'
          ? { targetWorkspaceId: activeWorkspaceId }
          : {}),
        workspaceName:
          request.mode === 'current-workspace'
            ? 'Current workspace'
            : makeUniqueName(monoName, usedNames),
        ...combined,
      },
    ];
  }

  if (request.mode === 'per-library') {
    return libraries
      .filter((lib) => lib.items.length > 0 || lib.standaloneNotes.length > 0)
      .map((lib) => ({
        mode: 'create' as const,
        workspaceName: makeUniqueName(lib.name, usedNames),
        ...buildCollectionInputs(lib.collections, (col) =>
          col.parentCollectionId !== null
            ? `col:${col.parentCollectionId}`
            : null,
        ),
        items: lib.items,
        standaloneNotes: lib.standaloneNotes,
      }));
  }

  const granularity: ZoteroCollectionGranularity =
    request.collectionGranularity ?? 'top-level';
  const batches: PlannedWorkspaceBatch[] = [];
  const multiLibrary = libraries.length > 1;

  for (const lib of libraries) {
    const explicitForLib = !request.allCollections
      ? new Set(request.collectionIdsByLibrary?.[lib.libraryId] ?? [])
      : undefined;
    const colIds = new Set(lib.collections.map((c) => c.collectionId));
    const targetCollections =
      granularity === 'top-level'
        ? lib.collections.filter(
            (c) =>
              c.parentCollectionId === null ||
              !colIds.has(c.parentCollectionId),
          )
        : lib.collections;

    for (const rootCol of targetCollections) {
      const scopeIds =
        granularity === 'top-level'
          ? collectDescendantIds(rootCol.collectionId, lib.collections)
          : new Set<number>([rootCol.collectionId]);
      const scopedItems = lib.items
        .filter((e) => e.collectionIds.some((id) => scopeIds.has(id)))
        .map((e) => ({
          ...e,
          collectionIds:
            granularity === 'top-level'
              ? e.collectionIds.filter(
                  (id) => id !== rootCol.collectionId && scopeIds.has(id),
                )
              : [],
        }));
      const scopedNotes = lib.standaloneNotes.filter((e) =>
        e.collectionIds.some((id) => scopeIds.has(id)),
      );
      if (
        !scopedItems.length &&
        !scopedNotes.length &&
        !explicitForLib?.has(rootCol.collectionId)
      ) {
        continue;
      }

      const subNodes =
        granularity === 'top-level'
          ? lib.collections.filter(
              (c) =>
                c.collectionId !== rootCol.collectionId &&
                scopeIds.has(c.collectionId),
            )
          : [];
      batches.push({
        mode: 'create',
        workspaceName: makeUniqueName(
          multiLibrary ? `${rootCol.name} (${lib.name})` : rootCol.name,
          usedNames,
        ),
        ...buildCollectionInputs(subNodes, (col) =>
          col.parentCollectionId !== null &&
          col.parentCollectionId !== rootCol.collectionId &&
          scopeIds.has(col.parentCollectionId)
            ? `col:${col.parentCollectionId}`
            : null,
        ),
        items: scopedItems,
        standaloneNotes: scopedNotes,
      });
    }

    if (request.includeUnfiled ?? true) {
      const unfiledItems = lib.items.filter(
        (i) => i.collectionIds.length === 0,
      );
      const unfiledNotes = lib.standaloneNotes.filter(
        (n) => n.collectionIds.length === 0,
      );
      if (unfiledItems.length || unfiledNotes.length) {
        batches.push({
          mode: 'create',
          workspaceName: makeUniqueName(
            multiLibrary ? `${lib.name} (Unfiled)` : 'Unfiled Items',
            usedNames,
          ),
          collections: [],
          items: unfiledItems,
          standaloneNotes: unfiledNotes,
          collectionKeyById: new Map(),
        });
      }
    }
  }

  return batches;
}

function isInsideRoot(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  return Boolean(
    rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel),
  );
}

async function resolveReferenceAttachment(
  filePaths: string[] | undefined,
  baseDir: string | undefined,
  allowExternalAttachments: boolean,
): Promise<
  { kind: 'pdf' | 'epub' | 'snapshot'; localFilePath: string } | undefined
> {
  if (!filePaths?.length) return undefined;
  const realBaseDir = baseDir
    ? await realpath(baseDir).catch(() => undefined)
    : undefined;
  let best:
    | { kind: 'pdf' | 'epub' | 'snapshot'; localFilePath: string; rank: number }
    | undefined;

  for (const raw of filePaths) {
    const kind = attachmentKindForFilePath(raw);
    if (!kind) continue;
    const candidatePath = isAbsolute(raw)
      ? allowExternalAttachments
        ? resolve(raw)
        : undefined
      : baseDir
        ? resolve(baseDir, raw)
        : undefined;
    if (!candidatePath) continue;
    const realCandidate = await realpath(candidatePath).catch(() => undefined);
    if (!realCandidate) continue;
    if (
      !allowExternalAttachments &&
      (!realBaseDir || !isInsideRoot(realCandidate, realBaseDir))
    ) {
      continue;
    }
    if (!(await stat(realCandidate).catch(() => undefined))?.isFile()) continue;
    const rank = kind === 'pdf' ? 3 : kind === 'epub' ? 2 : 1;
    if (!best || rank > best.rank)
      best = { kind, localFilePath: realCandidate, rank };
  }
  return best
    ? { kind: best.kind, localFilePath: best.localFilePath }
    : undefined;
}

function parseReferenceContent(
  content: string,
  format: ReferenceFileFormat,
): ImportedReferenceEntry[] {
  if (format === 'ris') return parseRis(content);
  if (format === 'csl-json') return parseCslJson(content);
  return parseBibtex(content);
}

function formatForFilePath(filePath: string): ReferenceFileFormat | undefined {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.bib' || ext === '.bibtex') return 'bibtex';
  if (ext === '.ris') return 'ris';
  if (ext === '.json') return 'csl-json';
  return undefined;
}

async function readBoundedUtf8File(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ content: string; bytesRead: number }> {
  const fh = await open(
    filePath,
    fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await fh.stat();
    if (!info.isFile())
      throw new Error(`Reference path is not a regular file: ${filePath}`);
    const limitLabel = `${Math.round(maxBytes / (1024 * 1024))} MB`;
    if (info.size > maxBytes) {
      throw new Error(
        `Reference file exceeds the ${limitLabel} limit: ${filePath}`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.alloc(64 * 1024);
    while (true) {
      if (signal.aborted) throw new Error('Import cancelled.');
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `Reference file exceeds the ${limitLabel} limit: ${filePath}`,
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return {
      content: Buffer.concat(chunks, total).toString('utf8'),
      bytesRead: total,
    };
  } finally {
    await fh.close();
  }
}

export class LibraryImportService {
  private readonly activeJobs = new Map<string, AbortController>();
  private readonly activePromises = new Set<Promise<unknown>>();
  private readonly zoteroSessions = new Map<
    string,
    {
      snapshot: ZoteroSnapshot;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private inspectionChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly workspaces: WorkspaceManager,
    private readonly onProgress?: (event: ImportProgressEvent) => void,
    private readonly onAfterOpenWorkspace?: () => void,
  ) {}

  private serializeInspection<T>(work: () => Promise<T>): Promise<T> {
    const run = this.inspectionChain.then(work, work);
    this.inspectionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private trackJob<T>(promise: Promise<T>): Promise<T> {
    this.activePromises.add(promise);
    const done = () => {
      this.activePromises.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  private registerJob(requestedJobId?: string) {
    if (this.disposed) throw new Error('Import service is shutting down.');
    const jobId = requestedJobId ?? randomUUID();
    if (this.activeJobs.has(jobId)) {
      throw new Error('An import with this job ID is already running.');
    }
    if (this.activeJobs.size > 0)
      throw new Error('Another import is already in progress.');
    const controller = new AbortController();
    this.activeJobs.set(jobId, controller);
    return { jobId, controller };
  }

  private unregisterJob(jobId: string, controller: AbortController) {
    if (this.activeJobs.get(jobId) === controller)
      this.activeJobs.delete(jobId);
  }

  cancel(jobId: string): boolean {
    const controller = this.activeJobs.get(jobId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const controller of this.activeJobs.values()) controller.abort();
  }

  async dispose(timeoutMs = 5000): Promise<void> {
    this.disposed = true;
    this.cancelAll();
    await Promise.allSettled(
      [...this.zoteroSessions.keys()].map((id) => this.cancelInspection(id)),
    );
    if (!this.activePromises.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.activePromises]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelInspection(sessionId: string): Promise<void> {
    await this.takeSnapshot(sessionId)?.close();
  }

  private takeSnapshot(sessionId: string) {
    const session = this.zoteroSessions.get(sessionId);
    if (!session) return;
    this.zoteroSessions.delete(sessionId);
    clearTimeout(session.timer);
    return session.snapshot;
  }

  private async inspect(
    installation: ZoteroInstallation,
  ): Promise<ZoteroLibraryInspection> {
    if (this.disposed) throw new Error('Import service is shutting down.');
    const snapshot = await createZoteroSnapshot(installation);
    try {
      const result = await inspectZoteroLibrary(installation, snapshot);
      if (this.disposed) throw new Error('Import service is shutting down.');
      const sessionId = randomUUID();
      const timer = setTimeout(
        () => {
          void this.cancelInspection(sessionId).catch(console.warn);
        },
        30 * 60 * 1000,
      );
      timer.unref();
      this.zoteroSessions.set(sessionId, { snapshot, timer });
      return { ...result, sessionId };
    } catch (error) {
      await snapshot.close();
      throw error;
    }
  }

  detectZotero(): Promise<ZoteroDetectionResult> {
    return this.serializeInspection(async () => {
      const installations = await discoverZoteroInstallations();
      if (!installations.length) return { installations: [], inspection: null };
      const preferred =
        installations.find((item) => item.isDefault) ?? installations[0];
      const inspection = await this.inspect(preferred).catch(() => null);
      return { installations, inspection };
    });
  }

  inspectZoteroPath(
    selectedPath: string,
    baseAttachmentPath?: string,
  ): Promise<ZoteroLibraryInspection> {
    return this.serializeInspection(async () =>
      this.inspect(
        await resolveZoteroDir(selectedPath, { baseAttachmentPath }),
      ),
    );
  }

  runZoteroImport(
    request: InternalZoteroImportRequest,
  ): Promise<ZoteroImportSummary> {
    return this.trackJob(this.executeZoteroImport(request));
  }

  private async executeZoteroImport(
    request: InternalZoteroImportRequest,
  ): Promise<ZoteroImportSummary> {
    const { jobId, controller } = this.registerJob(request.jobId);
    let lastEmitAt = 0;
    const emit = (event: Omit<ImportProgressEvent, 'jobId'>, force = false) => {
      const nowMs = Date.now();
      if (!force && nowMs - lastEmitAt < 50) return;
      lastEmitAt = nowMs;
      this.onProgress?.({ jobId, ...event });
    };
    let snapshot: ZoteroSnapshot | undefined;
    const committedWorkspaces: ZoteroImportSummary['workspaces'] = [];

    try {
      if (request.sessionId) {
        snapshot = this.takeSnapshot(request.sessionId);
        if (!snapshot)
          throw new Error(
            'This Zotero inspection expired. Inspect the library again.',
          );
      }
      const initialActiveContext =
        request.mode === 'current-workspace'
          ? await this.workspaces.getActiveWorkspaceContext()
          : undefined;
      if (request.mode === 'current-workspace' && !initialActiveContext) {
        throw new Error(
          'Open a workspace first to import into the current workspace.',
        );
      }
      if (
        request.mode === 'current-workspace' &&
        request.targetWorkspaceId &&
        initialActiveContext?.workspaceId !== request.targetWorkspaceId
      ) {
        throw new Error('Active workspace changed before import started.');
      }

      emit(
        {
          stage: 'reading',
          current: 0,
          total: 0,
          message: 'Reading local Zotero database…',
        },
        true,
      );
      const installation =
        snapshot?.installation ??
        (await resolveZoteroDir(request.dataDir, {
          baseAttachmentPath: request.baseAttachmentPath,
        }));
      if (controller.signal.aborted) throw new Error('Import cancelled.');

      const read = await readZoteroSelection(
        installation,
        {
          libraryIds: request.libraryIds,
          collectionIdsByLibrary: request.collectionIdsByLibrary,
          allCollections: request.allCollections,
          includeSubcollections: request.includeSubcollections ?? true,
          includeUnfiled: request.includeUnfiled ?? true,
          includeAttachments: request.includeAttachments ?? true,
          includeHighlights: request.includeHighlights ?? true,
          includeNotes: request.includeNotes ?? true,
          includeAutomaticTags: request.includeAutomaticTags ?? false,
          includeStandaloneAttachments:
            request.includeStandaloneAttachments ?? true,
          useBetterBibtexCitekeys: request.useBetterBibtexCitekeys ?? true,
        },
        snapshot,
      );
      if (controller.signal.aborted) throw new Error('Import cancelled.');

      const batches = planZoteroBatches(
        read.libraries,
        request,
        initialActiveContext?.workspaceId,
      );
      if (!batches.length)
        throw new Error('No Zotero items matched the current selection.');

      const includeHighlights = request.includeHighlights ?? true;
      const duplicatePolicy: BulkImportDuplicatePolicy =
        request.duplicatePolicy ?? 'skip';
      const totals: ZoteroImportSummary['totals'] = {
        workspacesCreated: 0,
        collectionsCreated: 0,
        importedSources: 0,
        mergedSources: 0,
        skippedDuplicates: 0,
        attachmentsImported: 0,
        failedAttachments: 0,
        missingAttachments: 0,
        highlightsImported: 0,
        notesImported: 0,
      };
      const totalItems = batches.reduce(
        (sum, b) => sum + b.items.length + b.standaloneNotes.length,
        0,
      );
      let completed = 0;

      for (const [index, batch] of batches.entries()) {
        if (controller.signal.aborted) throw new Error('Import cancelled.');
        let targetWorkspaceId = batch.targetWorkspaceId;
        let createdWorkspace: { id: string; path: string } | undefined;

        if (batch.mode === 'create') {
          emit(
            {
              stage: 'creating',
              current: completed,
              total: totalItems,
              workspaceIndex: index + 1,
              workspaceCount: batches.length,
              workspaceName: batch.workspaceName,
              message: `Creating ${batch.workspaceName}…`,
            },
            true,
          );
          createdWorkspace = await this.workspaces.stageManagedImportWorkspace(
            batch.workspaceName,
          );
          targetWorkspaceId = createdWorkspace.id;
        }

        const bulkInput: BulkImportBatchInput = {
          collections: batch.collections,
          sources: batch.items.map((item) =>
            toBulkSourceInput(item, batch.collectionKeyById, includeHighlights),
          ),
          standaloneNotes: toBulkStandaloneNotes(batch.standaloneNotes),
          duplicatePolicy,
        };

        const batchOffset = completed;
        let result: BulkImportResult;
        try {
          result = await this.workspaces.bulkImportIntoWorkspace(
            targetWorkspaceId as string,
            bulkInput,
            {
              requireActive: batch.mode === 'existing',
              signal: controller.signal,
              onProgress: ({ current, label }) => {
                const overall = batchOffset + current;
                emit(
                  {
                    stage: 'importing',
                    current: overall,
                    total: totalItems,
                    workspaceIndex: index + 1,
                    workspaceCount: batches.length,
                    workspaceName: batch.workspaceName,
                    label,
                  },
                  overall === 1 || overall === totalItems,
                );
              },
            },
          );
        } catch (error) {
          if (createdWorkspace) {
            try {
              await this.workspaces.discardManagedImportWorkspace(
                createdWorkspace.id,
              );
            } catch (cleanupError) {
              throw new Error(
                'Import failed and the unfinished workspace could not be removed.',
                {
                  cause: new AggregateError([error, cleanupError]),
                },
              );
            }
          }
          throw error;
        }

        if (createdWorkspace) totals.workspacesCreated++;
        totals.missingAttachments += batch.items.reduce(
          (total, item) => total + item.missingAttachmentCount,
          0,
        );
        completed += batch.items.length + batch.standaloneNotes.length;
        committedWorkspaces.push({
          id: result.workspaceId,
          name: result.workspaceName,
          path: result.workspacePath,
          importedSources: result.importedSources,
          mergedSources: result.mergedSources,
          skippedDuplicates: result.skippedDuplicates,
          attachmentsImported: result.attachmentsImported,
          highlightsImported: result.highlightsImported,
          notesImported: result.notesImported,
        });
        totals.collectionsCreated += result.collectionsCreated;
        totals.importedSources += result.importedSources;
        totals.mergedSources += result.mergedSources;
        totals.skippedDuplicates += result.skippedDuplicates;
        totals.attachmentsImported += result.attachmentsImported;
        totals.failedAttachments += result.failedAttachments;
        totals.highlightsImported += result.highlightsImported;
        totals.notesImported += result.notesImported;
      }

      let openedWorkspaceId: string | undefined;
      if (
        !controller.signal.aborted &&
        request.mode !== 'current-workspace' &&
        (request.openResultWorkspace ?? true) &&
        committedWorkspaces.length > 0
      ) {
        openedWorkspaceId = committedWorkspaces[0].id;
        await this.workspaces.openWorkspace(committedWorkspaces[0].path);
        this.onAfterOpenWorkspace?.();
      } else if (request.mode === 'current-workspace') {
        openedWorkspaceId = initialActiveContext?.workspaceId;
      }

      emit(
        {
          stage: 'done',
          current: totalItems,
          total: totalItems,
          workspaceCount: batches.length,
        },
        true,
      );
      return {
        jobId,
        mode: request.mode,
        workspaces: committedWorkspaces,
        totals,
        openedWorkspaceId,
      };
    } catch (error) {
      const baseMessage =
        error instanceof Error ? error.message : 'Zotero import failed.';
      const partialNote =
        committedWorkspaces.length > 0
          ? ` (${committedWorkspaces.length} earlier ${committedWorkspaces.length === 1 ? 'workspace' : 'workspaces'} already imported)`
          : '';
      const message = `${baseMessage}${partialNote}`;
      emit(
        {
          stage: controller.signal.aborted ? 'cancelled' : 'error',
          current: 0,
          total: 0,
          message,
        },
        true,
      );
      throw new Error(message);
    } finally {
      await snapshot?.close();
      this.unregisterJob(jobId, controller);
    }
  }

  importReferenceFiles(
    request: InternalReferenceFileImportRequest,
  ): Promise<ReferenceFileImportSummary> {
    return this.trackJob(this.executeReferenceFileImport(request));
  }

  private async executeReferenceFileImport(
    request: InternalReferenceFileImportRequest,
  ): Promise<ReferenceFileImportSummary> {
    const { jobId, controller } = this.registerJob(request.jobId);

    try {
      const active = await this.workspaces.getActiveWorkspaceContext();
      if (!active) throw new Error('Open a workspace first.');
      if (
        request.targetWorkspaceId &&
        active.workspaceId !== request.targetWorkspaceId
      ) {
        throw new Error('Active workspace changed before import started.');
      }

      const parsedBatches: Array<{
        baseDir?: string;
        entries: ImportedReferenceEntry[];
      }> = [];
      let totalBytesRead = 0;

      if (request.inline) {
        if (controller.signal.aborted) throw new Error('Import cancelled.');
        const inlineBytes = Buffer.byteLength(request.inline.content, 'utf8');
        if (inlineBytes > MAX_REFERENCE_FILE_BYTES) {
          throw new Error('Reference text exceeds the 32 MB import limit.');
        }
        totalBytesRead += inlineBytes;
        const inlineEntries = parseReferenceContent(
          request.inline.content,
          request.inline.format,
        );
        if (!inlineEntries.some((e) => e.source.title?.trim())) {
          throw new Error(
            'No valid reference entries with titles were found in the pasted text.',
          );
        }
        parsedBatches.push({ entries: inlineEntries });
      }

      for (const filePath of request.filePaths ?? []) {
        if (controller.signal.aborted) throw new Error('Import cancelled.');
        const format = formatForFilePath(filePath);
        if (!format) {
          throw new Error(
            `Unsupported reference file format: ${extname(filePath) || filePath}`,
          );
        }
        const remaining = MAX_TOTAL_REFERENCE_BYTES - totalBytesRead;
        if (remaining <= 0)
          throw new Error(
            'Reference files exceed the 64 MB total import limit.',
          );
        const { content, bytesRead } = await readBoundedUtf8File(
          filePath,
          Math.min(MAX_REFERENCE_FILE_BYTES, remaining),
          controller.signal,
        );
        totalBytesRead += bytesRead;
        const fileEntries = parseReferenceContent(content, format);
        if (!fileEntries.some((e) => e.source.title?.trim())) {
          throw new Error(
            `No valid reference entries with titles were found in ${basename(filePath)}.`,
          );
        }
        parsedBatches.push({
          baseDir: dirname(filePath),
          entries: fileEntries,
        });
      }

      const collectionsMap = new Map<string, BulkImportCollectionInput>();
      const sources: BulkImportSourceInput[] = [];
      const allowExternal = request.allowExternalAttachments ?? false;

      for (const batch of parsedBatches) {
        for (const entry of batch.entries) {
          if (controller.signal.aborted) throw new Error('Import cancelled.');
          const title = entry.source.title?.trim();
          if (!title) continue;
          const collectionKeys: string[] = [];
          for (const colName of entry.collections ?? []) {
            const key = `grp:${colName.toLowerCase()}`;
            if (!collectionsMap.has(key))
              collectionsMap.set(key, { key, name: colName, parentKey: null });
            collectionKeys.push(key);
          }
          const attachment = await resolveReferenceAttachment(
            entry.filePaths,
            batch.baseDir,
            allowExternal,
          );
          sources.push({
            fields: { ...entry.source, title },
            citekey: entry.source.citekey,
            collectionKeys,
            ...(request.targetCollectionId
              ? { existingCollectionIds: [request.targetCollectionId] }
              : {}),
            ...(attachment ? { attachment } : {}),
          });
        }
      }

      if (!sources.length)
        throw new Error('No valid reference entries with titles were found.');

      const result = await this.workspaces.bulkImportIntoWorkspace(
        active.workspaceId,
        {
          collections: [...collectionsMap.values()],
          sources,
          duplicatePolicy: request.duplicatePolicy ?? 'skip',
        },
        { requireActive: true, signal: controller.signal },
      );

      return {
        jobId,
        importedSources: result.importedSources,
        mergedSources: result.mergedSources,
        skippedDuplicates: result.skippedDuplicates,
        collectionsCreated: result.collectionsCreated,
        attachmentsImported: result.attachmentsImported,
        failedAttachments: result.failedAttachments,
      };
    } finally {
      this.unregisterJob(jobId, controller);
    }
  }
}
