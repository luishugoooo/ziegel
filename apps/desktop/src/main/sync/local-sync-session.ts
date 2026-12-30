import { COPYFILE_EXCL } from 'node:constants';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseCanvasFile } from '@ziegel/canvas';
import {
  assertValidWorkspaceFileData,
  isValidSourceItem,
  LOCAL_READ_KEY,
  type SourceItem,
  sourceAttachments,
  UnsupportedWorkspaceVersionError,
  type WorkspaceData,
} from '@ziegel/shared';
import {
  applyTextDiffToLoroText,
  CanvasCrdtDoc,
  type DurableDocument,
  type FileRevisionAuthor,
  type FileRevisionFrontier,
  foldedName,
  isSupportedMetaDoc,
  listTextRevisions,
  MetaCrdtDoc,
  type OutboxEntry,
  type PdfIndexPointer,
  type ProjectionWarning,
  projectMetadata,
  type ReplicaCommit,
  type ReplicaCursor,
  readTextRevision,
  resolveCitekeyCollisions,
  restoreTextRevision,
  sourceFilePath,
  TextCrdtDoc,
  validateOutboxEntry,
  WORKSPACE_FILE_PATH,
} from '@ziegel/sync-core';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import { decodeImportBlobMeta, LoroMap, VersionVector } from 'loro-crdt';
import {
  rewriteMarkdownCitations,
  rewriteTypstCitations,
} from '../../shared/citation-rewrite';
import type {
  FileHistoryListResult,
  FileHistoryPreview,
  FileHistoryRestoreResult,
} from '../../shared/ipc';
import { mapWithConcurrency } from '../workspace/workspace-store';
import type {
  SyncProjectionUpdate,
  WorkspaceCommand,
} from '../workspace-events';
import {
  atomicWrite,
  computeFileSha256,
  fileInfo,
  sibling,
  workspacePath,
} from '../workspace-files';
import type { WorkspaceManager } from '../workspace-manager';
import { diffSource, diffWorkspace, ManifestEditor } from './metadata';
import {
  scanSyncPaths,
  syncFileKind,
  syncPath,
  WorkspaceProjector,
} from './projector';
import type {
  DiskSyncConfig,
  DiskSyncStorage,
  ProjectedFile,
  ProjectionBaseline,
  ProjectionIntent,
  ProjectionJournal,
} from './storage';
import {
  gitCheckoutPending,
  readGitHead,
  WorkspaceSyncWatcher,
} from './watcher';

export type LocalSyncEvent =
  | { type: 'outbox-changed'; workspaceId: string }
  | {
      type: 'text-delta';
      workspaceId: string;
      docId: string;
      delta: Uint8Array;
      reset?: boolean;
    }
  | { type: 'warning'; workspaceId: string; warning: ProjectionWarning }
  | {
      type: 'citekey-collision';
      workspaceId: string;
      sourceId: string;
      previous: string;
      next: string;
    }
  | {
      type: 'git-branch-switched';
      workspaceId: string;
      previous: string | null;
      next: string | null;
    };

type SyncDoc = MetaCrdtDoc | TextCrdtDoc | CanvasCrdtDoc;
type Versions = Map<SyncDoc, ReturnType<SyncDoc['versionVector']>>;

function hashContent(content: string | Uint8Array) {
  return createHash('sha256').update(content).digest('hex');
}

function parseWorkspace(
  contents: string,
  workspaceId?: string,
): Omit<WorkspaceData, 'sources'> {
  return assertValidWorkspaceFileData(JSON.parse(contents), {
    expectedWorkspaceId: workspaceId,
  });
}

function parseSource(contents: string, path: string): SourceItem {
  const source = JSON.parse(contents);
  const expectedId = sourceIdFor(path);
  if (!expectedId || !isValidSourceItem(source, { expectedId })) {
    throw new Error('Invalid source metadata');
  }
  return source;
}

function sourceIdFor(path: string) {
  if (!path.startsWith('.ziegel/sources/') || !path.endsWith('.json')) return;
  const id = posix.basename(path, '.json');
  if (sourceFilePath(id) === path) return id;
}

type Frontiers = NonNullable<ProjectedFile['frontiers']>;
type WorkspaceProjection = ReturnType<typeof projectMetadata>;
type ProjectedEntry = WorkspaceProjection['entries'][number];
type ManifestNodeId = ReturnType<MetaCrdtDoc['createManifestEntry']>;

interface CachedMetaProjection {
  doc: MetaCrdtDoc;
  frontiers: Frontiers;
  projection: WorkspaceProjection;
  entriesByPath: Map<string, ProjectedEntry>;
  entriesByDocId: Map<string, ProjectedEntry>;
  sourcesById: Map<string, SourceItem>;
  manifestNodeIds?: Map<string, ManifestNodeId>;
}

class ActiveSourceIds {
  readonly ids = new Set<string>();
  private readonly folded = new Map<string, Set<string>>();

  constructor(meta: MetaCrdtDoc) {
    // Include quarantined records, which are absent from the projection.
    for (const id of meta.sources.keys()) this.add(id);
  }

  collides(id: string) {
    const matches = this.folded.get(foldedName(id));
    return matches && (matches.size > 1 || !matches.has(id));
  }

  add(id: string) {
    this.ids.add(id);
    const key = foldedName(id);
    const matches = this.folded.get(key);
    if (matches) matches.add(id);
    else this.folded.set(key, new Set([id]));
  }
}

function sameFrontiers(a: Frontiers, b: Frontiers): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].peer !== b[i].peer || a[i].counter !== b[i].counter) return false;
  }
  return true;
}

function hasDocChanged(
  doc: SyncDoc,
  before: ReturnType<SyncDoc['versionVector']>,
): boolean {
  const after = doc.versionVector();
  try {
    return after.compare(before) !== 0;
  } finally {
    after.free();
  }
}

export class LocalSyncSession {
  private readonly pendingSources = new Map<string, string>();
  private closed = false;
  private readonly texts = new Map<string, TextCrdtDoc>();
  private readonly canvases = new Map<string, CanvasCrdtDoc>();
  private metadata: MetaCrdtDoc;
  private metaCache?: CachedMetaProjection;
  private readonly projector: WorkspaceProjector;
  private readonly warnings = new Set<string>();
  private watcher?: WorkspaceSyncWatcher;
  private managerData?: WorkspaceData;
  private statCache?: Map<
    string,
    { mtimeMs: number; size: number; sha256: string }
  >;
  private readonly cursors = new Map<
    string,
    Omit<DurableDocument, 'snapshot'>
  >();

  private constructor(
    readonly storage: DiskSyncStorage,
    private readonly config: DiskSyncConfig,
    meta: MetaCrdtDoc,
    readonly workspaceId: string,
    private readonly emit: (event: LocalSyncEvent) => void,
    private readonly getAuthor?: () => Promise<FileRevisionAuthor | undefined>,
  ) {
    this.metadata = meta;
    this.projector = new WorkspaceProjector(storage, (warning) =>
      this.warn(warning),
    );
  }

  static async open(
    storage: DiskSyncStorage,
    config: DiskSyncConfig,
    emit: (event: LocalSyncEvent) => void,
    getAuthor?: () => Promise<FileRevisionAuthor | undefined>,
  ) {
    await storage.listOutbox('', true);
    const record = await storage.loadDocument('', META_DOC_ID);
    if (!record)
      return LocalSyncSession.bootstrapFromDisk(
        storage,
        config,
        emit,
        getAuthor,
      );
    const meta = new MetaCrdtDoc();
    try {
      meta.import(record.snapshot);
      const id = meta.meta.get('id');
      if (typeof id !== 'string' || !id)
        throw new Error('Invalid durable sync workspace ID');
      const session = new LocalSyncSession(
        storage,
        config,
        meta,
        id,
        emit,
        getAuthor,
      );
      session.rememberCursor(META_DOC_ID, record);
      return session;
    } catch (error) {
      meta.free();
      throw error;
    }
  }

  static async bootstrapFromDisk(
    storage: DiskSyncStorage,
    config: DiskSyncConfig,
    emit: (event: LocalSyncEvent) => void,
    getAuthor?: () => Promise<FileRevisionAuthor | undefined>,
    bootstrapAuthorId?: string,
  ) {
    const paths = await scanSyncPaths(storage.root);
    const workspace = parseWorkspace(
      await readFile(
        await workspacePath(storage.root, WORKSPACE_FILE_PATH),
        'utf8',
      ),
    );
    const meta = MetaCrdtDoc.bootstrap({ ...workspace, sources: [] }, []);
    const session = new LocalSyncSession(
      storage,
      config,
      meta,
      workspace.meta.id,
      emit,
      getAuthor,
    );
    const versions: Versions = new Map([[meta, new VersionVector(null)]]);
    try {
      await session.checkGitHead();
      const ingested = await session.ingest(
        versions,
        [...paths.keys(), WORKSPACE_FILE_PATH],
        true,
        bootstrapAuthorId,
      );
      await session.recordTextPeerAuthors(versions);
      await session.persist(versions, ingested, true);
      await session.project(true);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    } finally {
      for (const version of versions.values()) version.free();
    }
  }

  static async fromRemote(
    storage: DiskSyncStorage,
    config: DiskSyncConfig,
    docIds: ReadonlySet<string>,
    emit: (event: LocalSyncEvent) => void,
    getAuthor?: () => Promise<FileRevisionAuthor | undefined>,
  ) {
    const metadata = await storage.loadDocument(
      config.remoteWorkspaceId,
      META_DOC_ID,
    );
    if (!metadata) throw new Error('Hosted workspace has no metadata.');
    const meta = new MetaCrdtDoc();
    let session: LocalSyncSession | undefined;
    try {
      meta.import(metadata.snapshot);
      const { workspace } = projectMetadata(meta);
      const id = workspace.meta.id;
      if (!id) throw new Error('Hosted workspace has no local workspace ID.');
      session = new LocalSyncSession(
        storage,
        config,
        meta,
        id,
        emit,
        getAuthor,
      );
      await mkdir(await workspacePath(storage.root, 'notes'), {
        recursive: true,
      });
      await mkdir(await workspacePath(storage.root, 'sources'), {
        recursive: true,
      });
      await mkdir(await workspacePath(storage.root, 'typst'), {
        recursive: true,
      });
      const documents = new Map<string, DurableDocument>();
      const normalizations: OutboxEntry[] = [];
      for (const docId of docIds) {
        if (docId === META_DOC_ID) continue;
        const cursor = await storage.loadDocument(id, docId);
        if (!cursor) continue;
        if (session.docKind(docId) === 'canvas') {
          const doc = new CanvasCrdtDoc(docId);
          session.canvases.set(docId, doc);
          doc.import(cursor.snapshot);
          continue;
        }
        const doc = new TextCrdtDoc(docId);
        session.texts.set(docId, doc);
        const normalization = doc.importWithNormalization(cursor.snapshot);
        if (normalization) {
          normalizations.push(session.outboxEntry(docId, normalization));
          documents.set(docId, { ...cursor, snapshot: doc.exportSnapshot() });
        }
      }
      await storage.commit(
        documents,
        normalizations,
        session.projectionIntents(undefined, docIds).values(),
      );
      await session.project(true);
      await storage.saveConfig(config);
    } finally {
      if (session) await session.close();
      else meta.free();
    }
  }

  private async getStatCache() {
    if (this.statCache) return this.statCache;
    const cache = new Map<
      string,
      { mtimeMs: number; size: number; sha256: string }
    >();
    try {
      const path = await this.storage.statCachePath();
      const raw = JSON.parse(await readFile(path, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [key, entry] of Object.entries(raw)) {
          const item = entry as {
            mtimeMs?: unknown;
            size?: unknown;
            sha256?: unknown;
          };
          if (
            typeof item?.mtimeMs === 'number' &&
            typeof item?.size === 'number' &&
            typeof item?.sha256 === 'string'
          ) {
            cache.set(key, {
              mtimeMs: item.mtimeMs,
              size: item.size,
              sha256: item.sha256,
            });
          }
        }
      }
    } catch {
      // Missing or invalid stat cache rebuilds transparently.
    }
    this.statCache = cache;
    return cache;
  }

  private async saveStatCache() {
    if (!this.statCache) return;
    try {
      const path = await this.storage.statCachePath();
      await atomicWrite(
        path,
        JSON.stringify(Object.fromEntries(this.statCache)),
      );
    } catch {
      // Rebuildable cache; ignore persistence failures.
    }
  }

  private updateManagerData(update: SyncProjectionUpdate) {
    if (!update.data) return;
    if (
      this.managerData &&
      update.changedSourceIds?.size === 0 &&
      update.data.sources.length === this.managerData.sources.length &&
      update.data.sources.every(
        (source, index) => source.id === this.managerData?.sources[index]?.id,
      )
    ) {
      const { sources: _sources, ...rest } = update.data;
      this.managerData = {
        ...structuredClone(rest),
        sources: this.managerData.sources,
      };
      return;
    }
    this.managerData = structuredClone(update.data);
  }

  async workspaceCachedBlobs() {
    if (
      (await this.checkGitHead()) ||
      this.config.updateRequired ||
      !isSupportedMetaDoc(this.meta)
    )
      return;
    if (await gitCheckoutPending(this.storage.root))
      throw new Error('Git is still updating this workspace.');
    if (this.canPush) {
      const paths = await this.dirtyExternalPaths();
      if (paths.size) {
        const update = await this.ingestExternal(paths);
        if (update) {
          this.updateManagerData(update);
          return update;
        }
      }
    }
    const update = await this.project();
    this.updateManagerData(update);
    return update;
  }

  private async dirtyExternalPaths() {
    const dirty = await this.storage.dirtyPaths();
    const previous = await this.storage.loadProjectedHashes();
    const journal = await this.storage.loadProjectionJournal();
    const paths = new Set<string>();
    for (const [path, expected] of dirty) {
      const file = previous.files[path];
      if (!file || file.kind === 'references') continue;
      const absolute = await (path === WORKSPACE_FILE_PATH
        ? workspacePath(this.storage.root, path)
        : syncPath(this.storage.root, path)
      ).catch(() => undefined);
      if (!absolute) continue;
      const journaled =
        journal?.files && Object.hasOwn(journal.files, path)
          ? journal.files[path]
          : undefined;
      if (!(await fileInfo(absolute))) {
        const expectedHash = expected?.hash ?? file.sha256;
        if (
          expectedHash &&
          !(
            journaled &&
            (journaled.previous === undefined || journaled.next === undefined)
          )
        )
          paths.add(path);
        continue;
      }
      const actual = await computeFileSha256(absolute);
      if (
        actual !== (expected?.hash ?? file.sha256) &&
        actual !== journaled?.next
      )
        paths.add(path);
    }
    return paths;
  }

  get projectionNeedsRetry() {
    return this.projector.needsRetry;
  }

  get syncConfig() {
    return this.config;
  }

  get meta() {
    return this.metadata;
  }

  get paused() {
    return this.config.paused === true;
  }

  get canPush() {
    return (
      !this.paused &&
      !this.config.updateRequired &&
      this.config.role !== 'viewer' &&
      isSupportedMetaDoc(this.meta)
    );
  }

  get isReadOnly() {
    return !this.canPush;
  }

  private buildMetaCache(
    doc: MetaCrdtDoc,
    frontiers: Frontiers,
  ): CachedMetaProjection {
    const projection = projectMetadata(doc);
    const entriesByPath = new Map<string, ProjectedEntry>();
    const entriesByDocId = new Map<string, ProjectedEntry>();
    for (const entry of projection.entries) {
      entriesByPath.set(entry.path, entry);
      entriesByDocId.set(entry.docId, entry);
    }
    const sourcesById = new Map<string, SourceItem>();
    for (const source of projection.workspace.sources) {
      sourcesById.set(source.id, source);
    }
    return {
      doc,
      frontiers,
      projection,
      entriesByPath,
      entriesByDocId,
      sourcesById,
    };
  }

  private metaCacheEntry(): CachedMetaProjection {
    const doc = this.metadata;
    if (doc.loro.getPendingTxnLength() > 0) {
      return this.buildMetaCache(doc, doc.loro.frontiers());
    }
    const frontiers = doc.loro.frontiers();
    if (
      this.metaCache &&
      this.metaCache.doc === doc &&
      sameFrontiers(this.metaCache.frontiers, frontiers)
    ) {
      return this.metaCache;
    }
    this.metaCache = this.buildMetaCache(doc, frontiers);
    return this.metaCache;
  }

  getProjection(): WorkspaceProjection {
    return this.metaCacheEntry().projection;
  }

  pdfHashes() {
    return new Set(
      this.getProjection().workspace.sources.flatMap((source) =>
        sourceAttachments(source)
          .filter((file) => file.kind === 'pdf')
          .map((file) => file.sha256),
      ),
    );
  }

  // Called on the workspace queue after the server has the compressed blobs.
  async publishPdfIndexes(indexes: Map<string, PdfIndexPointer>) {
    if (!indexes.size || !this.canPush || (await this.checkGitHead())) return;
    const before = this.getProjection();
    const hashes = this.pdfHashes();
    const version = this.meta.versionVector();
    try {
      for (const [hash, pointer] of indexes) {
        if (
          !hashes.has(hash) ||
          this.meta.pdfIndexBlob(hash) === pointer.blobId
        )
          continue;
        this.meta.pdfIndexes.set(hash, { ...pointer });
      }
      await this.persist(
        new Map([[this.meta, version]]),
        undefined,
        false,
        before,
      );
    } finally {
      version.free();
    }
  }

  private createManifestEditor(): ManifestEditor {
    const cached = this.metaCacheEntry();
    if (!cached.manifestNodeIds) {
      cached.manifestNodeIds = new Map(
        this.metadata.manifest
          .nodes()
          .filter((node) => !node.isDeleted())
          .map((node) => [String(node.data.get('docId')), node.id]),
      );
    }
    return new ManifestEditor(
      this.metadata,
      cached.projection,
      cached.manifestNodeIds,
    );
  }

  findTextDocId(path: string): string | undefined {
    const entry = this.metaCacheEntry().entriesByPath.get(path);
    return entry?.kind === 'text' ? entry.docId : undefined;
  }

  findTextPath(docId: string): string | undefined {
    const entry = this.metaCacheEntry().entriesByDocId.get(docId);
    return entry?.kind === 'text' ? entry.path : undefined;
  }

  assertWritable() {
    if (this.config.updateRequired || !isSupportedMetaDoc(this.meta))
      throw new Error('Workspace is read-only until Ziegel is updated.');
    if (this.config.role === 'viewer')
      throw new Error('This synced workspace is read-only.');
  }

  async checkGitHead() {
    const next = await readGitHead(this.storage.root);
    const previous = this.config.lastGitHead;
    if (previous === undefined) {
      this.config.lastGitHead = next;
      await this.storage.saveConfig(this.config);
    } else if (!this.paused && previous !== next) {
      this.config.paused = true;
      this.config.pausedReason = 'git-branch-switched';
      this.config.lastGitHead = next;
      await this.storage.saveConfig(this.config);
      this.emit({
        type: 'git-branch-switched',
        workspaceId: this.workspaceId,
        previous,
        next,
      });
    }
    return this.paused;
  }

  private warn(warning: ProjectionWarning) {
    const key = JSON.stringify(warning);
    if (this.warnings.has(key)) return;
    this.warnings.add(key);
    this.emit({ type: 'warning', workspaceId: this.workspaceId, warning });
  }

  private docKind(docId: string): 'text' | 'canvas' {
    return this.metaCacheEntry().entriesByDocId.get(docId)?.kind === 'canvas'
      ? 'canvas'
      : 'text';
  }

  private async canvas(
    docId: string,
    create = false,
  ): Promise<CanvasCrdtDoc | undefined> {
    let doc = this.canvases.get(docId);
    if (doc) return doc;
    const record = await this.storage.loadDocument(this.workspaceId, docId);
    doc = this.canvases.get(docId);
    if (doc) return doc;
    if (!record && !create) return;
    doc = new CanvasCrdtDoc(docId);
    try {
      if (record) {
        doc.import(record.snapshot);
        this.rememberCursor(docId, record);
      }
      this.canvases.set(docId, doc);
      return doc;
    } catch (error) {
      doc.free();
      throw error;
    }
  }

  private async text(
    docId: string,
    create = false,
  ): Promise<TextCrdtDoc | undefined> {
    let doc = this.texts.get(docId);
    if (doc) return doc;
    const record = await this.storage.loadDocument(this.workspaceId, docId);
    doc = this.texts.get(docId);
    if (doc) return doc;
    if (!record && !create) return;
    doc = new TextCrdtDoc(docId);
    try {
      if (record) {
        doc.import(record.snapshot);
        this.rememberCursor(docId, record);
      }
      this.texts.set(docId, doc);
      return doc;
    } catch (error) {
      doc.free();
      throw error;
    }
  }

  async exportTextSnapshot(docId: string) {
    return (await this.storage.loadDocument(this.workspaceId, docId))?.snapshot;
  }

  async applyLocalMirrorDelta(
    manager: WorkspaceManager,
    docId: string,
    delta: Uint8Array,
    onBroadcast?: (delta: Uint8Array) => void,
  ): Promise<void> {
    if (docId === META_DOC_ID) throw new Error('Expected a text document ID');
    let applied = false;
    await manager.applySyncProjection(this.workspaceId, async ({ path }) => {
      if (path !== this.storage.root)
        throw new Error('Workspace is no longer active.');
      if (await this.checkGitHead())
        throw new Error('Sync is paused for this workspace.');
      this.assertWritable();
      if (this.paused) throw new Error('Sync is paused for this workspace.');
      if (await gitCheckoutPending(path))
        throw new Error('Git is still updating this workspace.');
      const entryPath = this.findTextPath(docId);
      if (!entryPath) throw new Error('Document is not tracked by sync.');
      const doc = await this.text(docId, true);
      if (!doc) throw new Error('Document is unavailable.');
      const before = doc.versionVector();
      const versions: Versions = new Map([[doc, before]]);
      const beforeMeta = this.getProjection();
      try {
        // Ingest any concurrent external filesystem edit before importing the
        // mirror delta so an external save within the watcher debounce window is
        // CRDT-merged rather than overwritten.
        const ingested = await this.ingest(versions, [entryPath]);
        versions.set(doc, before);
        try {
          doc.import(delta);
        } catch (error) {
          this.rollback(versions, true);
          throw error;
        }
        if (!hasDocChanged(doc, before)) {
          applied = true;
          return;
        }
        await this.recordTextPeerAuthors(versions);
        if (!(await this.confirmGitState(versions, [entryPath]))) {
          throw new Error('Sync is paused for this workspace.');
        }
        const outDelta = doc.exportUpdates(before);
        await this.persist(versions, ingested, false, beforeMeta);
        applied = true;
        onBroadcast?.(outDelta);
        const update = await this.workspaceCachedBlobs();
        return (
          update && {
            ...update,
            updatedNotes: update.updatedNotes?.filter(
              ({ path }) => path !== entryPath,
            ),
            refreshNotePaths: entryPath.startsWith('notes/')
              ? [entryPath]
              : undefined,
          }
        );
      } finally {
        for (const version of versions.values()) version.free();
      }
    });
    if (!applied) throw new Error('Workspace is no longer active.');
  }

  async listFileHistory(path: string): Promise<FileHistoryListResult> {
    const docId = this.findTextDocId(path);
    if (!docId) return { revisions: [], readOnly: this.isReadOnly };
    const doc = await this.text(docId);
    if (!doc) return { revisions: [], readOnly: this.isReadOnly };
    return {
      revisions: listTextRevisions(doc, this.meta.getPeerAuthors()),
      readOnly: this.isReadOnly,
    };
  }

  async previewFileRevision(
    path: string,
    frontiers: readonly FileRevisionFrontier[],
    previousFrontiers?: readonly FileRevisionFrontier[] | null,
  ): Promise<FileHistoryPreview> {
    const docId = this.findTextDocId(path);
    if (!docId) throw new Error('File is not tracked by sync.');
    const doc = await this.text(docId);
    if (!doc) throw new Error('File history is unavailable.');
    const content = readTextRevision(doc, frontiers);
    const currentContent = doc.text.toString();
    let previousContent: string | null;
    if (previousFrontiers !== undefined) {
      previousContent =
        previousFrontiers !== null
          ? readTextRevision(doc, previousFrontiers)
          : null;
    } else {
      const revisions = listTextRevisions(doc, this.meta.getPeerAuthors());
      const targetKey = [...frontiers]
        .sort((a, b) =>
          a.peer !== b.peer
            ? a.peer < b.peer
              ? -1
              : 1
            : a.counter - b.counter,
        )
        .map((f) => `${f.peer}:${f.counter}`)
        .join(',');
      const index = revisions.findIndex((rev) => rev.id === targetKey);
      const previousRevision =
        index >= 0 && index + 1 < revisions.length
          ? revisions[index + 1]
          : undefined;
      previousContent = previousRevision
        ? readTextRevision(doc, previousRevision.frontiers)
        : null;
    }
    return { content, previousContent, currentContent };
  }

  async restoreFileRevision(
    manager: WorkspaceManager,
    entryPath: string,
    frontiers: readonly FileRevisionFrontier[],
  ): Promise<FileHistoryRestoreResult> {
    let result: FileHistoryRestoreResult = { restored: false, content: '' };
    let applied = false;
    await manager.applySyncProjection(this.workspaceId, async ({ path }) => {
      if (path !== this.storage.root)
        throw new Error('Workspace is no longer active.');
      if (await this.checkGitHead())
        throw new Error('Sync is paused for this workspace.');
      this.assertWritable();
      if (this.paused) throw new Error('Sync is paused for this workspace.');
      if (await gitCheckoutPending(path))
        throw new Error('Git is still updating this workspace.');
      const docId = this.findTextDocId(entryPath);
      if (!docId) throw new Error('File is not tracked by sync.');
      const doc = await this.text(docId);
      if (!doc) throw new Error('File history is unavailable.');
      const before = doc.versionVector();
      const versions: Versions = new Map([[doc, before]]);
      try {
        const ingested = await this.ingest(versions, [entryPath]);
        versions.set(doc, before);
        const { changed, content } = restoreTextRevision(doc, frontiers);
        if (!changed && !hasDocChanged(doc, before)) {
          result = { restored: false, content };
          applied = true;
          return undefined;
        }
        await this.recordTextPeerAuthors(versions);
        if (!(await this.confirmGitState(versions, [entryPath]))) {
          throw new Error('Sync is paused for this workspace.');
        }
        const delta = doc.exportUpdates(before);
        await this.persist(versions, ingested);
        this.emit({
          type: 'text-delta',
          workspaceId: this.workspaceId,
          docId,
          delta,
        });
        result = { restored: changed, content };
        applied = true;
        const update = await this.workspaceCachedBlobs();
        return (
          update && {
            ...update,
            updatedNotes: update.updatedNotes?.filter(
              ({ path }) => path !== entryPath,
            ),
            refreshNotePaths: entryPath.startsWith('notes/')
              ? [entryPath]
              : undefined,
          }
        );
      } finally {
        for (const version of versions.values()) version.free();
      }
    });
    if (!applied) throw new Error('Workspace is no longer active.');
    return result;
  }

  private async recordTextPeerAuthors(versions: Versions): Promise<void> {
    if (!this.getAuthor) return;
    const newPeers = new Set<string>();
    for (const [doc, before] of versions) {
      if (!(doc instanceof TextCrdtDoc)) continue;
      const after = doc.versionVector();
      try {
        if (after.compare(before) === 0) continue;
        const beforeMap = before.toJSON();
        const afterMap = after.toJSON();
        for (const [peerId, counter] of afterMap.entries()) {
          if (counter > (beforeMap.get(peerId) ?? 0)) {
            newPeers.add(peerId);
          }
        }
      } finally {
        after.free();
      }
    }
    if (newPeers.size === 0) return;
    const author = await this.getAuthor().catch(() => undefined);
    if (!author) return;
    if (!versions.has(this.meta))
      versions.set(this.meta, this.meta.versionVector());
    for (const peerId of newPeers) this.meta.recordPeerAuthor(peerId, author);
  }

  async reconcileOnStartup(): Promise<{
    repaired: boolean;
    data?: WorkspaceData;
  }> {
    if (
      (await this.checkGitHead()) ||
      this.config.updateRequired ||
      !isSupportedMetaDoc(this.meta)
    )
      return { repaired: false };
    for (const hash of await this.storage.waitingBlobs()) {
      if ((await fileInfo(await this.storage.blobPath(hash)))?.isFile())
        await this.storage.blobAvailable(hash);
    }
    const paths = await scanSyncPaths(this.storage.root, true);
    const hashes = await this.storage.loadProjectedHashes();
    const journal = await this.storage.loadProjectionJournal();
    const diskMeta = await readFile(
      await workspacePath(this.storage.root, WORKSPACE_FILE_PATH),
      'utf8',
    )
      .then((value) => parseWorkspace(value).meta)
      .catch((error) => {
        if (error instanceof UnsupportedWorkspaceVersionError) throw error;
        return undefined;
      });
    if (!journal && diskMeta && diskMeta.id !== this.workspaceId)
      throw new Error('Sync state belongs to a different workspace.');
    if (journal || !diskMeta) {
      if (journal?.all) {
        const update = await this.project(true);
        return { repaired: true, data: update.data };
      }
      const repairJournal: ProjectionJournal = {
        files: {
          ...(!diskMeta ? { [WORKSPACE_FILE_PATH]: {} } : {}),
          ...journal?.files,
        },
      };
      // Ingest unrelated offline edits outside the interrupted journal paths so
      // crash recovery never overwrites offline edits to other files.
      if (this.canPush && !(await gitCheckoutPending(this.storage.root))) {
        const candidatePaths = new Set([
          ...paths.keys(),
          ...Object.keys(hashes.files),
          ...(diskMeta ? [WORKSPACE_FILE_PATH] : []),
        ]);
        for (const journalPath of Object.keys(repairJournal.files ?? {})) {
          candidatePaths.delete(journalPath);
        }
        const versions: Versions = new Map();
        try {
          const ingested = await this.ingest(versions, candidatePaths);
          await this.recordTextPeerAuthors(versions);
          if (await this.confirmGitState(versions, candidatePaths)) {
            await this.persist(versions, ingested);
          }
        } finally {
          for (const version of versions.values()) version.free();
        }
      }
      const update = await this.project(repairJournal);
      return { repaired: true, data: update.data };
    }
    if (!this.canPush || (await gitCheckoutPending(this.storage.root))) {
      return { repaired: false, data: projectMetadata(this.meta).workspace };
    }
    const changed = await this.ingestExternal(
      new Set([
        ...paths.keys(),
        ...Object.keys(hashes.files),
        WORKSPACE_FILE_PATH,
      ]),
    );
    const update = changed ?? (await this.project());
    return { repaired: changed !== undefined, data: update.data };
  }

  async start(manager: WorkspaceManager, data: WorkspaceData) {
    this.managerData = structuredClone(data);
    const watcher = new WorkspaceSyncWatcher(
      this.storage.root,
      async (paths) => {
        await manager.applySyncProjection(
          this.workspaceId,
          async ({ path }) => {
            if (path !== this.storage.root || this.watcher !== watcher) return;
            if (
              (await this.checkGitHead()) ||
              !this.canPush ||
              paths.size === 0
            )
              return;
            if (await gitCheckoutPending(path)) {
              watcher.retry(paths);
              return;
            }
            const result = await this.ingestExternal(paths);
            if (result?.data) this.managerData = structuredClone(result.data);
            return result;
          },
        );
        if (this.watcher !== watcher) return;
        const typst = new Set(
          [...paths].filter(
            (path) => path === 'typst' || path.startsWith('typst/'),
          ),
        );
        if (typst.size)
          await manager.notifyTypstFsChanges(this.workspaceId, {
            paths: typst,
          });
      },
      (error) =>
        this.warn({
          kind: 'manifest',
          id: this.workspaceId,
          reason: String(error),
        }),
    );
    this.watcher = watcher;
    await watcher.start();
  }

  async close(flush = false) {
    if (this.closed) return;
    this.closed = true;
    try {
      const watcher = this.watcher;
      this.watcher = undefined;
      const paths = await watcher?.close();
      if (
        flush &&
        paths?.size &&
        !(await this.checkGitHead()) &&
        this.canPush &&
        !(await gitCheckoutPending(this.storage.root))
      )
        await this.ingestExternal(paths);
    } finally {
      this.metadata.free();
      this.metaCache = undefined;
      for (const text of this.texts.values()) text.free();
      this.texts.clear();
      for (const canvas of this.canvases.values()) canvas.free();
      this.canvases.clear();
      this.pendingSources.clear();
    }
  }

  async resume(manager: WorkspaceManager) {
    await manager.applySyncProjection(this.workspaceId, async ({ path }) => {
      if (path !== this.storage.root || !this.paused) return;
      if (await gitCheckoutPending(path))
        throw new Error('Git is still updating this workspace.');
      const hashes = await this.storage.loadProjectedHashes();
      const paths = await scanSyncPaths(path);
      this.config.paused = false;
      delete this.config.pausedReason;
      this.config.lastGitHead = await readGitHead(path);
      await this.storage.saveConfig(this.config);
      if (!this.canPush) return;
      const update = await this.ingestExternal(
        new Set([
          ...paths.keys(),
          ...Object.keys(hashes.files),
          WORKSPACE_FILE_PATH,
        ]),
      );
      if (update?.data) this.managerData = structuredClone(update.data);
      return update;
    });
  }

  async commitCommand(command: WorkspaceCommand, data: WorkspaceData) {
    this.assertWritable();
    if (
      (await this.checkGitHead()) ||
      (await gitCheckoutPending(this.storage.root))
    )
      throw new Error('Git is updating this workspace.');
    const paths = command.files.map(({ path }) =>
      relative(this.storage.root, path).split(sep).join('/'),
    );
    const projected = await this.storage.materializedHashes(paths);
    for (const [index, path] of paths.entries()) {
      const expected = projected.get(path);
      const file = command.files[index];
      const info = await fileInfo(file.path);
      if (
        info &&
        (!info.isFile() || (await computeFileSha256(file.path)) !== expected)
      ) {
        throw new Error(`Workspace file changed outside Ziegel: ${path}`);
      }
    }
    const versions: Versions = new Map([
      [this.meta, this.meta.versionVector()],
    ]);
    try {
      await this.ingestCommand(command, data, versions);
    } catch (error) {
      this.rollback(versions);
      throw error;
    } finally {
      for (const version of versions.values()) version.free();
    }
  }

  private async ingestCommand(
    command: WorkspaceCommand,
    data: WorkspaceData,
    versions: Versions,
  ) {
    const { mutations } = command;
    const beforeMeta = this.getProjection();
    const previous = this.managerData ?? beforeMeta.workspace;
    const manifest = this.createManifestEditor();
    const paths = new Set<string>();
    const files = new Map(command.files.map((file) => [file.path, file]));
    const fileContent = async (path: string) => {
      const absolute = await syncPath(this.storage.root, path);
      const file = files.get(absolute);
      if (typeof file?.content === 'string') return file.content;
      if (file?.content) return new TextDecoder().decode(file.content);
      return readFile(file?.staged ?? absolute, 'utf8');
    };

    const text = async (path: string, content: string) => {
      const node = manifest.ensure(path, 'text');
      const doc = await this.text(node.docId, true);
      if (!doc) return;
      if (!versions.has(doc)) versions.set(doc, doc.versionVector());
      doc.markInitialized();
      applyTextDiffToLoroText(doc.text, content);
      paths.add(path);
    };
    const asset = async (path: string) => {
      const absolute = await syncPath(this.storage.root, path);
      const file = files.get(absolute);
      let blob: Awaited<ReturnType<LocalSyncSession['cacheBlob']>>;
      if (file?.content instanceof Uint8Array) {
        const sha256 = hashContent(file.content);
        const destination = await this.storage.blobPath(sha256);
        await atomicWrite(destination, file.content);
        blob = { sha256, size: file.content.byteLength };
      } else {
        blob = await this.cacheBlob(path, file?.staged ?? absolute);
      }
      manifest.ensure(path, 'blob', blob.sha256, blob.size);
      paths.add(path);
    };
    for (const event of mutations)
      switch (event.type) {
        case 'note:imageImported':
          await asset(event.path);
          break;
        case 'note:written':
        case 'typst:fileWritten':
          if (
            event.type === 'note:written' &&
            event.path.toLowerCase().endsWith('.zcanvas')
          ) {
            const node = manifest.ensure(event.path, 'canvas');
            const doc = await this.canvas(node.docId, true);
            if (!doc) throw new Error('Canvas unavailable.');
            if (!versions.has(doc)) versions.set(doc, doc.versionVector());
            doc.importCanvasFile(parseCanvasFile(event.content));
            paths.add(event.path);
          } else await text(event.path, event.content);
          if (event.type === 'note:written' && event.collectionIds)
            manifest.noteMemberships(
              event.path,
              previous.noteCollectionIds[event.path] ?? [],
              event.collectionIds,
            );
          break;
        case 'note:moved':
        case 'typst:entryMoved':
          manifest.move(event.path, event.newPath);
          for (const entry of projectMetadata(this.meta).entries)
            if (
              entry.path === event.newPath ||
              entry.path.startsWith(`${event.newPath}/`)
            )
              paths.add(entry.path);
          if (event.type === 'note:moved') {
            if (!event.newPath.toLowerCase().endsWith('.zcanvas')) {
              await text(event.newPath, event.content);
            }
          } else if (
            event.kind === 'typst' &&
            manifest.get(event.newPath)?.kind !== 'text'
          ) {
            await text(event.newPath, await fileContent(event.path));
          } else if (
            event.kind === 'asset' &&
            manifest.get(event.newPath)?.kind !== 'blob'
          ) {
            const blob = await this.cacheBlob(
              event.path,
              await syncPath(this.storage.root, event.path),
            );
            manifest.ensure(event.newPath, 'blob', blob.sha256, blob.size);
            paths.add(event.newPath);
          }
          break;
        case 'note:deleted':
        case 'typst:entryDeleted':
          manifest.remove(event.path);
          break;
        case 'typst:folderCreated':
          manifest.ensure(event.path, 'folder');
          break;
        case 'typst:filesImported':
          for (const { path, kind } of event.items) {
            if (kind === 'asset') await asset(path);
            else await text(path, await fileContent(path));
          }
          break;
        case 'workspace:bulkImported':
          for (const note of event.notes) {
            await text(note.path, note.content);
          }
          break;
        case 'source:citekeyChanged':
        case 'source:merged':
          for (const note of event.notes) {
            await text(note.path, note.content);
          }
          for (const file of event.typstFiles ?? []) {
            await text(file.path, file.content);
          }
          break;
      }
    const { sources: _oldSources, ...oldWorkspace } = previous;
    const { sources: _sources, ...newWorkspace } = data;
    if (command.metadataChanged) {
      const event = mutations.find((event) => event?.type === 'note:moved');
      if (
        event?.type === 'note:moved' &&
        oldWorkspace.noteCollectionIds[event.path]
      ) {
        const { [event.path]: moved, ...memberships } =
          oldWorkspace.noteCollectionIds;
        oldWorkspace.noteCollectionIds = {
          ...memberships,
          [event.newPath]: moved,
        };
      }
      diffWorkspace(this.meta, manifest, oldWorkspace, newWorkspace);
      paths.add(WORKSPACE_FILE_PATH);
    }
    const sourceIds = new Set([
      ...command.deletedSourceIds,
      ...command.upsertedSources.map(({ id }) => id),
    ]);
    if (sourceIds.size) {
      const old = command.previousSources;
      for (const sourceId of command.deletedSourceIds)
        diffSource(this.meta, manifest, old.get(sourceId), undefined);
      for (const source of command.upsertedSources) {
        const previous = old.get(source.id);
        for (const attachment of sourceAttachments(source)) {
          if (
            previous &&
            sourceAttachments(previous).some(
              (old) =>
                old.path === attachment.path &&
                old.sha256 === attachment.sha256,
            )
          )
            continue;
          const absolute = await syncPath(this.storage.root, attachment.path);
          if (
            files.get(absolute)?.staged ||
            (await fileInfo(absolute))?.isFile()
          )
            await asset(attachment.path);
        }
        diffSource(this.meta, manifest, previous, source);
      }
      for (const file of command.files) {
        if (file.content !== undefined || file.staged) continue;
        const path = relative(this.storage.root, file.path)
          .split(sep)
          .join('/');
        if (!path.startsWith('sources/')) continue;
        if (
          data.sources.some((source) =>
            source.attachments.some((attachment) => attachment.path === path),
          )
        )
          continue;
        const previousHash = this.managerData?.sources
          .flatMap((source) => source.attachments)
          .find((attachment) => attachment.path === path)?.sha256;
        const currentNode = manifest.get(path);
        if (
          previousHash &&
          currentNode?.kind === 'blob' &&
          currentNode.blobId &&
          currentNode.blobId !== previousHash
        )
          continue;
        manifest.remove(path);
      }
    }
    await this.recordTextPeerAuthors(versions);
    if (
      (await this.checkGitHead()) ||
      (await gitCheckoutPending(this.storage.root))
    )
      throw new Error('Git is updating this workspace.');
    const textDeltas = this.collectTextDeltas(versions);
    const changed = await this.persist(versions, new Map(), false, beforeMeta);
    for (const version of versions.values()) version.free();
    versions.clear();
    this.managerData = data;
    if (changed) {
      // The durable projection intents survive a failed filesystem installation.
      try {
        await this.project();
        if (this.projector.needsRetry)
          this.watcher?.retry(
            await this.storage.dirtyPaths().then((dirty) => dirty.keys()),
          );
      } catch (error) {
        this.watcher?.retry(paths);
        console.warn('Ziegel could not finish sync projection:', error);
      }
      try {
        this.emitTextDeltas(textDeltas);
      } catch (error) {
        console.warn('Ziegel sync listener:', error);
      }
    }
  }

  private collectTextDeltas(versions: Versions) {
    const textDeltas: Array<{ docId: string; delta: Uint8Array }> = [];
    for (const [doc, version] of versions) {
      if (doc instanceof TextCrdtDoc && hasDocChanged(doc, version)) {
        textDeltas.push({
          docId: doc.docId,
          delta: doc.exportUpdates(version),
        });
      }
    }
    return textDeltas;
  }

  private emitTextDeltas(
    textDeltas: ReadonlyArray<{ docId: string; delta: Uint8Array }>,
  ) {
    for (const item of textDeltas) {
      this.emit({
        type: 'text-delta',
        workspaceId: this.workspaceId,
        docId: item.docId,
        delta: item.delta,
      });
    }
  }

  async applyRemoteMetaUpdate(
    manager: WorkspaceManager,
    payload: Uint8Array,
    current?: () => boolean,
  ) {
    return this.applyRemote(manager, META_DOC_ID, payload, current);
  }

  async applyRemoteTextUpdate(
    manager: WorkspaceManager,
    docId: string,
    payload: Uint8Array,
    current?: () => boolean,
    onDelta?: (_delta: Uint8Array) => void,
  ) {
    if (docId === META_DOC_ID) throw new Error('Expected a text document ID');
    return this.applyRemote(manager, docId, payload, current, onDelta);
  }

  private async applyRemote(
    manager: WorkspaceManager,
    docId: string,
    payload: Uint8Array,
    current?: () => boolean,
    onDelta?: (_delta: Uint8Array) => void,
  ) {
    await manager.applySyncProjection(this.workspaceId, async ({ path }) => {
      if (current?.() === false || path !== this.storage.root) return;
      await this.commitRemote(docId, payload, undefined, onDelta);
      return this.workspaceCachedBlobs();
    });
  }

  // Only the pre-merge library can establish which source an existing
  // @key meant. Never globally retarget an ambiguous incoming reference.
  private async preserveCollisionReferences(
    previous: WorkspaceProjection,
    incoming: WorkspaceProjection,
    renames: ReturnType<typeof resolveCitekeyCollisions>,
    versions: Versions,
  ) {
    const known = renames.filter((rename) => {
      const owners = previous.workspace.sources.filter(
        (source) => source.citekey === rename.previous,
      );
      return owners.length === 1 && owners[0].id === rename.sourceId;
    });
    if (!known.length) return;
    const sources = new Map(
      previous.workspace.sources.map((source) => [source.citekey, source]),
    );
    const rewrite = (text: string, typst = false) =>
      known.reduce(
        (value, { previous, next }) =>
          typst
            ? rewriteTypstCitations(value, previous, next)
            : rewriteMarkdownCitations(value, previous, next, sources),
        text,
      );
    const oldComments = new Map(
      previous.workspace.sources.flatMap((source) =>
        source.highlights.map((h) => [h.id, h.annotation] as const),
      ),
    );
    for (const source of incoming.workspace.sources) {
      for (const h of source.highlights) {
        if (!h.annotation || oldComments.get(h.id) !== h.annotation) continue;
        const annotation = rewrite(h.annotation);
        if (annotation !== h.annotation)
          this.meta.setHighlight({ ...h, annotation });
      }
    }
    const existing = new Set(previous.entries.map((entry) => entry.docId));
    for (const entry of incoming.entries) {
      if (
        entry.kind !== 'text' ||
        !existing.has(entry.docId) ||
        !/\.(md|typ)$/i.test(entry.path)
      )
        continue;
      const doc = await this.text(entry.docId);
      if (!doc) continue;
      const content = doc.text.toString();
      const next = rewrite(content, /\.typ$/i.test(entry.path));
      if (content === next) continue;
      versions.set(doc, doc.versionVector());
      applyTextDiffToLoroText(doc.text, next);
    }
  }

  async commitRemote(
    docId: string,
    payload?: Uint8Array,
    frame?: ReplicaCommit,
    onDelta?: (_delta: Uint8Array) => void,
  ): Promise<ReplicaCursor> {
    const isCanvasDoc =
      docId !== META_DOC_ID && this.docKind(docId) === 'canvas';
    const originalDoc =
      docId === META_DOC_ID
        ? this.meta
        : isCanvasDoc
          ? await this.canvas(docId, true)
          : await this.text(docId, true);
    if (!originalDoc) throw new Error('Missing sync document');
    let doc = originalDoc;
    const before = originalDoc.versionVector();
    const versions: Versions = new Map([[originalDoc, before]]);
    const previous =
      originalDoc instanceof MetaCrdtDoc && isSupportedMetaDoc(originalDoc)
        ? this.getProjection()
        : undefined;
    const oldCursor = this.cursors.get(docId) ?? { seq: 0 };
    const cursor = { ...oldCursor };
    const resetReplica = Boolean(
      frame?.resetHistory &&
        (oldCursor.seq > 0 ||
          (oldCursor.historyGeneration !== undefined &&
            oldCursor.historyGeneration !== frame.historyGeneration)),
    );
    let delta: Uint8Array | undefined;
    let deltaReset = false;
    const correctedTexts = new Map<string, Uint8Array>();
    let renames: ReturnType<typeof resolveCitekeyCollisions> = [];
    const entries: OutboxEntry[] = [];
    try {
      if (frame) {
        cursor.seq = frame.seq;
        cursor.historyGeneration = frame.historyGeneration;
        if (frame.resetHistory) {
          if (resetReplica) {
            if (frame.role === 'viewer') {
              cursor.recoverySnapshot = undefined;
            } else {
              const recovery =
                docId === META_DOC_ID
                  ? new MetaCrdtDoc()
                  : isCanvasDoc
                    ? new CanvasCrdtDoc(docId)
                    : new TextCrdtDoc(docId);
              try {
                recovery.import(originalDoc.exportSnapshot());
                if (oldCursor.recoverySnapshot)
                  recovery.import(oldCursor.recoverySnapshot);
                cursor.recoverySnapshot = recovery.exportSnapshot();
              } finally {
                recovery.free();
              }
            }
            doc =
              docId === META_DOC_ID
                ? new MetaCrdtDoc()
                : isCanvasDoc
                  ? new CanvasCrdtDoc(docId)
                  : new TextCrdtDoc(docId);
            if (doc instanceof MetaCrdtDoc) {
              this.metadata = doc;
              this.metaCache = undefined;
            } else if (doc instanceof CanvasCrdtDoc) {
              this.canvases.set(docId, doc);
            } else this.texts.set(docId, doc);
          }
          cursor.serverVersion = [];
        }
        if (frame.clearRecovery) cursor.recoverySnapshot = undefined;
      }
      if (payload) {
        const correction =
          doc instanceof TextCrdtDoc
            ? doc.importWithNormalization(payload)
            : doc.import(payload);
        if (correction) entries.push(this.outboxEntry(docId, correction));
        if (frame) {
          const known = new Map(cursor.serverVersion);
          const { partialStartVersionVector, partialEndVersionVector } =
            decodeImportBlobMeta(payload, false);
          try {
            for (const [peer, counter] of partialEndVersionVector.toJSON())
              known.set(peer, Math.max(counter, known.get(peer) ?? 0));
            cursor.serverVersion = [...known];
          } finally {
            partialStartVersionVector.free();
            partialEndVersionVector.free();
          }
        }
        if (doc instanceof MetaCrdtDoc) {
          if (doc.meta.get('id') !== this.workspaceId)
            throw new Error('Incoming metadata changes the workspace ID');
          if (
            this.canPush &&
            frame?.role !== 'viewer' &&
            isSupportedMetaDoc(doc)
          ) {
            const projection = this.getProjection();
            renames = resolveCitekeyCollisions(
              projection.workspace.sources.filter((source) =>
                isValidSourceItem(source),
              ),
            );
            if (renames.length) {
              const from = doc.versionVector();
              try {
                if (previous && !resetReplica)
                  await this.preserveCollisionReferences(
                    previous,
                    projection,
                    renames,
                    versions,
                  );
                for (const { sourceId, next } of renames)
                  doc.setSourceCitekey(sourceId, next);
                entries.push(this.outboxEntry(docId, doc.exportUpdates(from)));
              } finally {
                from.free();
              }
            }
          }
        }
      }
      const changed = resetReplica || hasDocChanged(doc, before);
      if (resetReplica && doc instanceof TextCrdtDoc) {
        delta = doc.exportSnapshot();
        deltaReset = true;
      } else if (changed && doc instanceof TextCrdtDoc) {
        delta = doc.exportUpdates(before);
      }
      const documents = new Map<string, DurableDocument>();
      for (const [text, version] of versions) {
        if (text === originalDoc) continue;
        const update = text.exportUpdates(version);
        correctedTexts.set(text.docId, update);
        entries.push(this.outboxEntry(text.docId, update));
        documents.set(text.docId, {
          seq: 0,
          ...this.cursors.get(text.docId),
          snapshot: text.exportSnapshot(),
        });
      }
      const intents =
        changed && isSupportedMetaDoc(this.meta)
          ? this.projectionIntents(
              previous,
              new Set([docId, ...documents.keys()]),
            ).values()
          : [];
      if (
        changed ||
        frame?.resetHistory ||
        frame?.clearRecovery ||
        (payload && frame)
      ) {
        const cursorOnly =
          !changed &&
          !resetReplica &&
          entries.length === 0 &&
          this.cursors.has(docId);
        if (
          !cursorOnly ||
          !(await this.storage.updateDocumentCursor(docId, cursor))
        ) {
          documents.set(docId, { ...cursor, snapshot: doc.exportSnapshot() });
          await this.storage.commit(documents, entries, intents);
        }
        this.cursors.set(docId, cursor);
      }
      if (doc !== originalDoc) originalDoc.free();
    } catch (error) {
      if (resetReplica) {
        if (doc !== originalDoc) doc.free();
        if (originalDoc instanceof MetaCrdtDoc) {
          this.metadata = originalDoc;
          this.metaCache = undefined;
        } else if (originalDoc instanceof CanvasCrdtDoc) {
          this.canvases.set(docId, originalDoc);
        } else this.texts.set(docId, originalDoc);
      } else {
        this.rollback(versions, true);
      }
      throw error;
    } finally {
      for (const version of versions.values()) version.free();
    }
    for (const [textId, update] of correctedTexts)
      this.emit({
        type: 'text-delta',
        workspaceId: this.workspaceId,
        docId: textId,
        delta: update,
      });
    if (entries.length) {
      try {
        this.emit({ type: 'outbox-changed', workspaceId: this.workspaceId });
      } catch (error) {
        console.warn('Ziegel sync listener:', error);
      }
    }
    if (delta) {
      if (onDelta) onDelta(delta);
      else
        this.emit({
          type: 'text-delta',
          workspaceId: this.workspaceId,
          docId,
          delta,
          ...(deltaReset ? { reset: true } : {}),
        });
    }
    for (const rename of renames)
      this.emit({
        type: 'citekey-collision',
        workspaceId: this.workspaceId,
        ...rename,
      });
    return {
      ...cursor,
      schemaVersion: this.meta.appSchemaVersion,
      workspaceVersion: this.meta.meta.get('version'),
    };
  }

  private async ingestExternal(
    paths: ReadonlySet<string>,
  ): Promise<SyncProjectionUpdate | undefined> {
    const versions: Versions = new Map();
    try {
      const ingested = await this.ingest(versions, paths);
      await this.recordTextPeerAuthors(versions);
      if (!(await this.confirmGitState(versions, paths))) return;
      const textDeltas = this.collectTextDeltas(versions);
      const changed = await this.persist(versions, ingested);
      if (changed) this.emitTextDeltas(textDeltas);
      if (changed || ingested.size) return this.project();
    } finally {
      for (const version of versions.values()) version.free();
    }
  }

  private historicalWorkspace(frontiers: Frontiers) {
    const snapshot = this.meta.loro.forkAt(frontiers);
    const baseline = new MetaCrdtDoc();
    try {
      baseline.import(snapshot.export({ mode: 'snapshot' }));
      return projectMetadata(baseline).workspace;
    } finally {
      baseline.free();
      snapshot.free();
    }
  }

  private async ingest(
    versions: Versions,
    paths: Iterable<string>,
    bootstrap = false,
    explicitBootstrapAuthorId?: string,
  ) {
    if (!versions.has(this.meta))
      versions.set(this.meta, this.meta.versionVector());
    const hashes = await this.storage.loadProjectedHashes();
    let manifest: ManifestEditor | undefined;
    const getManifest = () => (manifest ??= this.createManifestEditor());
    const removedDocs = new Set<string>();
    const metadata = new Set<string>();
    const ingested = new Map<string, ProjectionBaseline>();
    const dirty = await this.storage.dirtyPaths();
    const statCache = await this.getStatCache();
    let statCacheDirty = false;
    const racyCutoff = Date.now() - 2000;
    const fileCandidates: Array<{
      path: string;
      kind: ReturnType<typeof syncFileKind>;
      previous: ProjectedFile | undefined;
    }> = [];
    for (const path of paths) {
      const kind = syncFileKind(path);
      const previous = Object.hasOwn(hashes.files, path)
        ? hashes.files[path]
        : undefined;
      const id = sourceIdFor(path);
      if (id || path === WORKSPACE_FILE_PATH) {
        metadata.add(path);
        continue;
      }
      if (
        !kind &&
        !path.startsWith('typst/') &&
        !['notes', 'typst', 'sources'].includes(path)
      )
        continue;
      fileCandidates.push({ path, kind, previous });
    }
    type ProbedCandidate =
      | { path: string; status: 'error'; error: unknown }
      | { path: string; status: 'directory' }
      | { path: string; status: 'ignore' }
      | {
          path: string;
          status: 'missing';
          previous: ProjectedFile | undefined;
        }
      | { path: string; status: 'unchanged' }
      | {
          path: string;
          status: 'changed';
          kind: 'text' | 'canvas' | 'blob';
          absolute: string;
          hash: string;
          bytes?: Buffer;
          previous: ProjectedFile | undefined;
        };
    const probed = await mapWithConcurrency<
      (typeof fileCandidates)[number],
      ProbedCandidate
    >(fileCandidates, 16, async ({ path, kind, previous }) => {
      try {
        const rawInfo = await fileInfo(join(this.storage.root, path));
        let absolute: string;
        let directory = false;
        let entryInfo: Awaited<ReturnType<typeof fileInfo>>;
        if (rawInfo?.isDirectory()) {
          absolute = await syncPath(this.storage.root, path, true);
          entryInfo = await fileInfo(absolute);
          directory = Boolean(entryInfo?.isDirectory());
        } else {
          absolute = await syncPath(this.storage.root, path);
          entryInfo = await fileInfo(absolute);
        }
        if (directory) return { path, status: 'directory' };
        if (!kind) return { path, status: 'ignore' };
        if (!entryInfo) return { path, status: 'missing', previous };
        const observed = dirty.get(path);
        const expectedHash = observed?.hash ?? previous?.sha256;
        if (kind === 'blob' && expectedHash) {
          const cached = statCache.get(path);
          if (
            cached &&
            cached.mtimeMs === entryInfo.mtimeMs &&
            cached.size === entryInfo.size &&
            cached.sha256 === expectedHash &&
            entryInfo.mtimeMs < racyCutoff
          ) {
            return { path, status: 'unchanged' };
          }
        }
        const bytes =
          kind === 'text' || kind === 'canvas'
            ? await readFile(absolute)
            : undefined;
        const hash = bytes
          ? hashContent(bytes)
          : await computeFileSha256(absolute);
        if (kind === 'blob') {
          const prev = statCache.get(path);
          if (
            !prev ||
            prev.mtimeMs !== entryInfo.mtimeMs ||
            prev.size !== entryInfo.size ||
            prev.sha256 !== hash
          ) {
            statCache.set(path, {
              mtimeMs: entryInfo.mtimeMs,
              size: entryInfo.size,
              sha256: hash,
            });
            statCacheDirty = true;
          }
        }
        if (hash === expectedHash) return { path, status: 'unchanged' };
        return {
          path,
          status: 'changed',
          kind,
          absolute,
          hash,
          bytes,
          previous,
        };
      } catch (error) {
        return { path, status: 'error', error };
      }
    });
    for (const item of probed) {
      if (item.status === 'error') {
        this.warn({
          kind: 'manifest',
          id: item.path,
          reason: String(item.error),
        });
        continue;
      }
      if (item.status === 'directory') {
        if (bootstrap || item.path.startsWith('typst/')) {
          getManifest().ensure(item.path, 'folder');
        }
        continue;
      }
      if (item.status === 'ignore' || item.status === 'unchanged') continue;
      if (item.status === 'missing') {
        if (statCache.delete(item.path)) statCacheDirty = true;
        // A missing folder is ignored. Missing tracked files are edits.
        const node = getManifest().get(item.path);
        if (item.previous && node && item.previous.docId === node.docId) {
          if (node.kind === 'blob') removedDocs.add(node.docId);
          getManifest().remove(item.path);
        }
        continue;
      }
      const { path, kind, absolute, hash, bytes, previous } = item;
      const observed = dirty.get(path);
      try {
        let text: ProjectionBaseline['text'];
        if (kind === 'blob') {
          const blob = await this.cacheBlob(path, absolute, hash);
          getManifest().ensure(path, kind, blob.sha256, blob.size);
          for (const [sourcePath, waitingFor] of this.pendingSources) {
            if (waitingFor === path) metadata.add(sourcePath);
          }
        } else if (kind === 'canvas') {
          const parsed = parseCanvasFile(bytes?.toString('utf8') ?? '');
          const { docId } = getManifest().ensure(path, 'canvas');
          const doc = await this.canvas(docId, true);
          if (!doc) continue;
          if (!versions.has(doc)) versions.set(doc, doc.versionVector());
          const baseline =
            observed?.text?.docId === docId
              ? observed.text.frontiers
              : previous?.docId === docId
                ? previous.frontiers
                : undefined;
          // Compute disk changes on the version the file was written from.
          // Concurrent remote inserts, moves and deletes survive the merge.
          const fork = doc.loro.forkAt(baseline ?? doc.loro.frontiers());
          const edited = new CanvasCrdtDoc(docId);
          try {
            edited.import(fork.export({ mode: 'snapshot' }));
            const from = edited.versionVector();
            try {
              edited.importCanvasFile(parsed);
              doc.import(edited.exportUpdates(from));
              text = { docId, frontiers: edited.loro.frontiers() };
            } finally {
              from.free();
            }
          } finally {
            edited.free();
            fork.free();
          }
        } else {
          const { docId } = getManifest().ensure(path, kind);
          const doc = await this.text(docId, true);
          if (!doc) continue;
          if (!versions.has(doc)) versions.set(doc, doc.versionVector());
          doc.markInitialized();
          const content = bytes?.toString('utf8') ?? '';
          const baseline =
            observed?.text?.docId === docId
              ? observed.text.frontiers
              : previous?.docId === docId
                ? previous.frontiers
                : undefined;
          if (baseline) {
            const fork = doc.loro.forkAt(baseline);
            const forkText = fork.getText('text');
            const from = fork.oplogVersion();
            try {
              applyTextDiffToLoroText(forkText, content);
              doc.import(fork.export({ mode: 'update', from }));
              text = { docId, frontiers: fork.frontiers() };
            } finally {
              from.free();
              forkText.free();
              fork.free();
            }
          } else {
            applyTextDiffToLoroText(doc.text, content);
            text = { docId, frontiers: doc.loro.frontiers() };
          }
        }
        ingested.set(path, { hash, text });
      } catch (error) {
        this.warn({ kind: 'manifest', id: path, reason: String(error) });
      }
    }
    if (statCacheDirty) {
      await this.saveStatCache();
    }
    const bootstrapAuthorId = bootstrap
      ? explicitBootstrapAuthorId?.trim() ||
        (await this.getAuthor?.())?.id?.trim() ||
        undefined
      : undefined;
    const metadataItems = await Promise.all(
      [...metadata].map(async (path) => {
        const id = sourceIdFor(path);
        const absolute = await (id
          ? syncPath(this.storage.root, path)
          : workspacePath(this.storage.root, WORKSPACE_FILE_PATH));
        const file = await fileInfo(absolute);
        return { path, id, absolute, file };
      }),
    );
    // Process source deletions before upserts so moved highlights and replaced
    // case-colliding source files do not trigger false uniqueness conflicts.
    metadataItems.sort(
      (a, b) => Number(Boolean(a.file)) - Number(Boolean(b.file)),
    );
    // Capture the current projection before the first write. Files may also
    // have been materialized at an older frontier shared by the whole batch.
    let current: CachedMetaProjection | undefined;
    let active: ActiveSourceIds | undefined;
    // Only keep the records needed at each historical frontier. A batch
    // can span many versions when sources were last edited separately.
    const requested = new Map<string, Set<string>>();
    for (const { path, id } of metadataItems) {
      const frontiers = hashes.files[path]?.frontiers;
      if (!id || !frontiers) continue;
      const key = JSON.stringify(frontiers);
      const ids = requested.get(key) ?? new Set<string>();
      ids.add(id);
      requested.set(key, ids);
    }
    const historical = new Map<
      string,
      { workspace: WorkspaceData; sourcesById: Map<string, SourceItem> }
    >();
    const baselineAt = (frontiers?: Frontiers) => {
      current ??= this.metaCacheEntry();
      if (!frontiers || sameFrontiers(frontiers, current.frontiers))
        return {
          workspace: current.projection.workspace,
          sourcesById: current.sourcesById,
        };
      const key = JSON.stringify(frontiers);
      let baseline = historical.get(key);
      if (!baseline) {
        const workspace = this.historicalWorkspace(frontiers);
        const ids = requested.get(key);
        workspace.sources = workspace.sources.filter((source) =>
          ids?.has(source.id),
        );
        baseline = {
          workspace,
          sourcesById: new Map(
            workspace.sources.map((source) => [source.id, source]),
          ),
        };
        historical.set(key, baseline);
      }
      return baseline;
    };
    for (const { path, id, absolute, file } of metadataItems) {
      const previous = hashes.files[path];
      try {
        const bytes = file ? await readFile(absolute) : undefined;
        const hash = bytes ? hashContent(bytes) : undefined;
        this.pendingSources.delete(path);
        if (hash && previous?.sha256 === hash) continue;
        const { workspace: baseline, sourcesById } = baselineAt(
          previous?.frontiers,
        );
        const m = getManifest();
        if (id) {
          const old = sourcesById.get(id);
          const next = file
            ? parseSource(bytes?.toString('utf8') ?? '', path)
            : undefined;
          if (next) {
            // Deletions have all run by the time the first upsert builds this index.
            active ??= new ActiveSourceIds(this.meta);
            if (active.collides(id))
              throw new Error(`Duplicate source ID: ${id}`);
            for (const highlight of next.highlights) {
              const existing = this.meta.highlights.get(highlight.id) as
                | { sourceId?: unknown }
                | undefined;
              if (
                existing &&
                typeof existing.sourceId === 'string' &&
                existing.sourceId !== id &&
                active.ids.has(existing.sourceId)
              ) {
                throw new Error(`Duplicate highlight ID: ${highlight.id}`);
              }
            }
          }
          if (bootstrapAuthorId && next?.readBy?.includes(LOCAL_READ_KEY)) {
            next.readBy = [
              ...new Set(
                next.readBy.map((entry) =>
                  entry === LOCAL_READ_KEY ? bootstrapAuthorId : entry,
                ),
              ),
            ].sort();
          }
          // Leave a new link on disk until its bytes arrive. Re-read the
          // source then, so later edits or deletion supersede this request.
          const missing = next?.attachments.find((file) => {
            const node = m.get(file.path);
            return (
              !(node?.kind === 'blob' && node.blobId === file.sha256) &&
              !old?.attachments.some(
                (oldFile) =>
                  oldFile.path === file.path && oldFile.sha256 === file.sha256,
              )
            );
          });
          if (missing) {
            this.pendingSources.set(path, missing.path);
            continue;
          }
          if (previous || next) {
            try {
              diffSource(this.meta, m, old, next);
            } catch (error) {
              // A failed diff may have already written some fields.
              active = undefined;
              throw error;
            }
            if (next) active?.add(id);
          }
        } else if (file) {
          const next = parseWorkspace(
            bytes?.toString('utf8') ?? '',
            this.workspaceId,
          );
          diffWorkspace(
            this.meta,
            m,
            bootstrap ? { ...baseline, noteCollectionIds: {} } : baseline,
            next,
          );
        }
        if (hash) ingested.set(path, { hash });
      } catch (error) {
        this.warn({ kind: 'source', id: path, reason: String(error) });
      }
    }
    // A blob may disappear without a simultaneous edit to its source JSON.
    if (removedDocs.size) {
      for (const id of this.meta.sources.keys()) {
        const source = this.meta.sources.get(id);
        if (!(source instanceof LoroMap)) continue;
        try {
          const files = source.get('attachmentDocs');
          if (!(files instanceof LoroMap)) continue;
          try {
            for (const docId of files.keys()) {
              if (removedDocs.has(docId)) this.meta.setAttachment(id, docId);
            }
          } finally {
            files.free();
          }
        } finally {
          source.free();
        }
      }
    }
    return ingested;
  }

  private async cacheBlob(path: string, absolute: string, hash?: string) {
    const size = (await fileInfo(absolute))?.size;
    if (size === undefined) throw new Error(`Blob disappeared: ${path}`);
    const sha256 = hash ?? (await computeFileSha256(absolute));
    const destination = await this.storage.blobPath(sha256);
    if (!(await fileInfo(destination))) {
      const temporary = sibling(destination);
      await mkdir(dirname(destination), { recursive: true });
      try {
        await this.storage.blobPath(sha256);
        await copyFile(absolute, temporary, COPYFILE_EXCL);
        if ((await computeFileSha256(temporary)) !== sha256)
          throw new Error(`Blob changed during ingestion: ${path}`);
        await rename(temporary, await this.storage.blobPath(sha256));
      } finally {
        await this.storage.blobPath(sha256);
        await rm(temporary, { force: true });
      }
    }
    return { sha256, size };
  }

  private rollback(versions: Versions, discardPending = false) {
    for (const [doc, version] of versions) {
      // A failed persist can already have rolled this document back.
      if (
        (doc instanceof MetaCrdtDoc
          ? this.metadata
          : doc instanceof CanvasCrdtDoc
            ? this.canvases.get(doc.docId)
            : this.texts.get(doc.docId)) !== doc
      )
        continue;
      if (!discardPending && !hasDocChanged(doc, version)) continue;
      const before = doc.loro.forkAt(doc.loro.vvToFrontiers(version));
      let snapshot: Uint8Array;
      try {
        snapshot = before.export({ mode: 'snapshot' });
      } finally {
        before.free();
      }
      const restored =
        doc instanceof MetaCrdtDoc
          ? new MetaCrdtDoc()
          : doc instanceof CanvasCrdtDoc
            ? new CanvasCrdtDoc(doc.docId)
            : new TextCrdtDoc(doc.docId);
      try {
        restored.import(snapshot);
      } catch (error) {
        restored.free();
        throw error;
      }
      if (restored instanceof MetaCrdtDoc) {
        this.metadata = restored;
        this.metaCache = undefined;
      } else if (restored instanceof CanvasCrdtDoc) {
        this.canvases.set(doc.docId, restored);
      } else this.texts.set(doc.docId, restored);
      doc.free();
    }
  }

  private async confirmGitState(versions: Versions, paths: Iterable<string>) {
    const locked = await gitCheckoutPending(this.storage.root);
    if (!(await this.checkGitHead()) && !locked) return true;
    // A checkout can start during a filesystem read or while hashing an asset.
    // Roll back changes that haven't reached the outbox in that window.
    this.rollback(versions);
    if (locked && !this.paused) this.watcher?.retry(paths);
    return false;
  }

  private rememberCursor(
    id: string,
    {
      seq,
      historyGeneration,
      recoverySnapshot,
      serverVersion,
    }: DurableDocument,
  ) {
    this.cursors.set(id, {
      seq,
      historyGeneration,
      recoverySnapshot,
      serverVersion,
    });
  }

  private projectionAt(
    doc: MetaCrdtDoc,
    version: ReturnType<SyncDoc['versionVector']>,
  ) {
    const before = new MetaCrdtDoc();
    const fork = doc.loro.forkAt(doc.loro.vvToFrontiers(version));
    try {
      before.import(fork.export({ mode: 'snapshot' }));
      return projectMetadata(before);
    } finally {
      before.free();
      fork.free();
    }
  }

  private projectionIntents(
    before: ReturnType<typeof projectMetadata> | undefined,
    changedDocs: ReadonlySet<string>,
    expected: ReadonlyMap<string, ProjectionBaseline> = new Map(),
  ) {
    const nextCached = this.metaCacheEntry();
    const next = nextCached.projection;
    const intents = new Map<string, ProjectionIntent>();
    const mark = (path: string, docId?: string) =>
      intents.set(path, { path, docId, baseline: expected.get(path) });
    if (changedDocs.has(META_DOC_ID)) {
      const oldEntries = new Map(
        before?.entries.map((entry) => [entry.path, entry]),
      );
      for (const entry of next.entries) {
        if (!isDeepStrictEqual(entry, oldEntries.get(entry.path)))
          mark(entry.path, entry.docId);
        oldEntries.delete(entry.path);
      }
      for (const { path } of oldEntries.values()) mark(path);
      const oldSources = new Map(
        before?.sourceFiles.map(({ path, source }) => [path, source]),
      );
      for (const { path, source } of next.sourceFiles) {
        if (!isDeepStrictEqual(source, oldSources.get(path)))
          mark(path, META_DOC_ID);
        oldSources.delete(path);
      }
      for (const path of oldSources.keys()) mark(path, META_DOC_ID);
      if (
        !before ||
        intents.size ||
        !isDeepStrictEqual(before.workspace, next.workspace)
      )
        mark(WORKSPACE_FILE_PATH, META_DOC_ID);
    }
    for (const docId of changedDocs) {
      if (docId === META_DOC_ID) continue;
      const entry = nextCached.entriesByDocId.get(docId);
      if (entry?.kind === 'text' || entry?.kind === 'canvas') {
        mark(entry.path, entry.docId);
        if (next.workspace.noteCollectionIds[entry.path]?.length)
          mark(WORKSPACE_FILE_PATH, META_DOC_ID);
      }
    }
    for (const path of expected.keys()) {
      if (!intents.has(path)) mark(path);
    }
    return intents;
  }

  private outboxEntry(
    docId: string,
    payload: Uint8Array,
    blobIds: string[] = [],
  ) {
    const entry = { docId, clientOpId: crypto.randomUUID(), payload, blobIds };
    validateOutboxEntry(entry);
    return entry;
  }

  private async persist(
    versions: Versions,
    expected: ReadonlyMap<string, ProjectionBaseline> = new Map(),
    bootstrap = false,
    beforeMeta?: WorkspaceProjection,
  ) {
    const entries: OutboxEntry[] = [];
    const documents = new Map<string, DurableDocument>();
    let before: ReturnType<typeof projectMetadata> | undefined;
    try {
      for (const [doc, version] of versions) {
        if (!hasDocChanged(doc, version)) continue;
        let blobIds: string[] = [];
        if (doc instanceof MetaCrdtDoc) {
          if (!bootstrap)
            before = beforeMeta ?? this.projectionAt(doc, version);
          const previous = new Set(
            before?.entries.flatMap((entry) =>
              'blobId' in entry ? [entry.blobId] : [],
            ),
          );
          blobIds = [
            ...new Set(
              this.getProjection().entries.flatMap((entry) =>
                'blobId' in entry &&
                syncFileKind(entry.path) === 'blob' &&
                !previous.has(entry.blobId)
                  ? [entry.blobId]
                  : [],
              ),
            ),
          ];
        }
        if (this.canPush)
          entries.push(
            this.outboxEntry(doc.docId, doc.exportUpdates(version), blobIds),
          );
        documents.set(doc.docId, {
          seq: 0,
          ...this.cursors.get(doc.docId),
          snapshot: doc.exportSnapshot(),
        });
      }
      const intents = this.projectionIntents(
        before,
        new Set(documents.keys()),
        expected,
      );
      if (documents.size || intents.size)
        await this.storage.commit(documents, entries, intents.values());
    } catch (error) {
      this.rollback(versions);
      throw error;
    }
    if (entries.length) {
      try {
        this.emit({ type: 'outbox-changed', workspaceId: this.workspaceId });
      } catch (error) {
        console.warn('Ziegel sync listener:', error);
      }
    }
    return documents.size > 0;
  }

  private project(repair: boolean | ProjectionJournal = false) {
    const cached = this.metaCacheEntry();
    return this.projector.project(
      cached.projection,
      cached.frontiers,
      async (docId) => {
        const doc = await this.text(docId);
        if (doc)
          return {
            content: doc.text.toString(),
            frontiers: doc.loro.frontiers(),
          };
      },
      repair,
      async () => {
        if (
          (await gitCheckoutPending(this.storage.root)) ||
          (await this.checkGitHead())
        )
          throw new Error('Git is updating this workspace.');
      },
      !this.canPush,
      async (docId) => {
        const doc = await this.canvas(docId);
        if (doc)
          return {
            content: doc.toCanonicalJson(),
            frontiers: doc.loro.frontiers(),
          };
      },
    );
  }
}
