import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type AttachmentImportResult,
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
  detectDuplicateOrPreprint,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractMetadataFromHtml,
  isBookCompatibleIsbnMatch,
  isValidCitekey,
  listOpenAccessPdfCandidates,
  type MetadataConsolidationOptions,
  type MetadataConsolidationResult,
  type MetadataLookupResult,
  type NoscoInspectResult,
  type NoteSummary,
  normalizeOpenAlexId,
  normalizeTitle,
  noscoBibItemToSourceFields,
  noscoInspectToSourceFields,
  resolveIdentifierOrUrl,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  sourceIdentifiers,
  sourceOpenUrl,
  type WorkspaceData,
  type WorkspaceRegistryEntry,
} from '@ziegel/shared';
import { watch } from 'chokidar';
import type {
  CollectionInput,
  CopySourcesFromWorkspaceInput,
  CopySourcesFromWorkspaceResult,
  CopyToWorkspaceInput,
  CopyToWorkspaceResult,
  ImportAttachmentOptions,
  NoteUpdatedEvent,
  PdfFetchStatusEvent,
  PromoteGraphNodeInput,
  PromoteGraphNodeResult,
  SourceFields,
  SourceInput,
  SourceUpgradedEvent,
  WorkspaceChangeEvent,
  WorkspaceCollectionsSummary,
  WorkspaceMutationOrigin,
  WorkspaceSnapshot,
} from '../shared/ipc';
import type { NoscoService } from './nosco-service';
import { type DnsLookup, discoverPdfUrlFromLandingPage } from './pdf-download';
import { readBoundedSnapshotBytes } from './publications';
import {
  AttachmentStore,
  type StagedAttachment,
  stageAttachment,
} from './workspace/attachment-store';
import {
  type BulkImportBatchInput,
  type BulkImportOptions,
  type BulkImportResult,
  bulkImportIntoWorkspace,
} from './workspace/import-planner';
import { NoteService } from './workspace/note-service';
import { copySourcesFromWorkspace } from './workspace/source-copy';
import {
  applySourceFields,
  availableCitekey,
  editableSourceKeys,
  mergeMissingMetadata,
  SourceService,
  sourceFields,
  sourceIdentityFingerprint,
  validateSource,
} from './workspace/source-service';
import { copyToWorkspace } from './workspace/workspace-copy';
import type {
  SyncProjectionUpdate,
  WorkspaceMutationObserver,
  WorkspaceMutationPayload,
} from './workspace-events';
import {
  atomicWrite,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  recoverWorkspaceFiles,
  workspacePath,
} from './workspace-files';

export type {
  BulkImportBatchInput,
  BulkImportCollectionInput,
  BulkImportResult,
  BulkImportSourceInput,
  BulkImportStandaloneNoteInput,
} from './workspace/import-planner';
export { slugifyWorkspaceName } from './workspace/workspace-store';

import { type TypstEntries, TypstWorkspace } from './workspace/typst-service';
import {
  bibFieldsChanged,
  ensureWorkspaceAgentsMd,
  findById,
  json,
  mapWithConcurrency,
  now,
  type OpenWorkspace,
  readIfPresent,
  requiredName,
  sortedUniqueIds,
  type WorkspaceCommands,
  type WorkspaceCommitOptions,
  WorkspaceDraft,
  WorkspaceStore,
  workspaceFileData,
} from './workspace/workspace-store';

interface WorkspaceManagerOptions {
  registryDir: string;
  getWorkspacesDir?: () => Promise<string | undefined> | string | undefined;
  nosco?: NoscoService;
  onSourceUpgraded?: (event: SourceUpgradedEvent) => void;
  onPdfAttached?: (workspaceId: string, sourceId: string) => void;
  onPdfFetchStatus?: (event: PdfFetchStatusEvent) => void;
  fetchImpl?: typeof globalThis.fetch;
  allowPrivatePdfHosts?: boolean;
  dnsLookup?: DnsLookup;
  onWorkspaceChange?: (event: WorkspaceChangeEvent) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
  onTypstFilesCreated?: (
    workspaceId: string,
    workspacePath: string,
    absolutePaths: string[],
  ) => void;
}

interface WorkspaceListener {
  onWorkspaceChange?: (
    event: WorkspaceChangeEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
}

function connectorMatch(candidate: Partial<SourceItem>, sources: SourceItem[]) {
  const match = detectDuplicateOrPreprint(candidate, sources);
  return match?.kind === 'duplicate' && match.confidence !== 'fuzzy'
    ? match
    : undefined;
}

const supplementaryPdfTitle =
  /\b(?:supplement(?:ary|al)?|appendix|supporting\s+information|erratum|corrigendum)\b/i;

function verifyStagedPdfForSource(
  extracted: NoscoInspectResult | undefined,
  source: Partial<SourceItem>,
): boolean {
  if (!extracted) return true;
  const fields = noscoInspectToSourceFields(extracted);
  const sourceDoi = extractDoi(source.doi ?? '')?.toLowerCase();
  const pdfDoi = fields.doi?.toLowerCase();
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
  const pdfArxiv = fields.arxivId?.toLowerCase().replace(/v\d+$/, '');
  if (sourceArxiv && pdfArxiv && sourceArxiv !== pdfArxiv) return false;
  const sourceIsbn = extractIsbn(source.isbn ?? '');
  const pdfIsbn = fields.isbn;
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

type PendingBrowserJob = {
  jobId: string;
  workspaceId: string;
  workspacePath: string;
  sourceId: string;
  title: string;
  fingerprint: string;
  generation: number;
  source: Partial<SourceItem> & { title: string };
  openUrl?: string;
  expiresAt: number;
  fulfilledSha256?: string;
};

export class WorkspaceManager {
  private active?: OpenWorkspace;
  private stopLocalWatcher?: () => void;
  private externalWatcherManaged = false;
  private activating = false;
  private publishedTypstEntries?: TypstEntries;
  private readonly store = new WorkspaceStore({
    registryDir: () => this.options.registryDir,
    getWorkspacesDir: () => this.options.getWorkspacesDir?.(),
  });
  private readonly listeners = new Set<WorkspaceListener>();
  private readonly mutationObservers = new Set<WorkspaceMutationObserver>();
  private readonly commands: WorkspaceCommands = {
    run: (work) => this.run(work),
    runRead: (work) => this.store.runRead(work),
    active: (expectedWorkspaceId) => this.requireActive(expectedWorkspaceId),
    current: () => this.active,
    assertWritable: (workspace) => this.assertWritable(workspace),
    isWritable: (workspace) => this.isWritable(workspace),
    commit: (workspace, draft, files, options) =>
      this.commit(workspace, draft, files, options),
    notifyNote: (workspace, path, content) =>
      this.notifyNote(workspace, path, content),
    typstFilesCreated: (workspace, paths) =>
      this.deliver(() =>
        this.options.onTypstFilesCreated?.(
          workspace.data.meta.id,
          workspace.path,
          paths,
        ),
      ),
    bumpSourceGeneration: (workspaceId, sourceId) =>
      this.bumpSourceGeneration(workspaceId, sourceId),
  };
  private readonly typst = new TypstWorkspace(this.commands);
  private readonly notes = new NoteService(this.commands);
  private readonly attachments = new AttachmentStore(this.commands, {
    nosco: () => this.options.nosco,
    registryDir: () => this.options.registryDir,
    pdfOptions: () => ({
      fetchImpl: this.options.fetchImpl,
      allowPrivateHosts: this.options.allowPrivatePdfHosts,
      lookupImpl: this.options.dnsLookup,
    }),
    ensureAvailable: async (workspacePath, attachmentPath) => {
      for (const observer of this.mutationObservers)
        await observer.ensureAttachmentAvailable?.(
          workspacePath,
          attachmentPath,
        );
    },
    pdfAttached: (id, sourceId) =>
      this.deliver(() => this.options.onPdfAttached?.(id, sourceId)),
  });
  private readonly sources = new SourceService(this.commands);
  private readonly sourceGenerations = new Map<string, number>();
  private readonly activePdfJobs = new Map<
    string,
    Promise<PdfFetchStatusEvent>
  >();
  private readonly stagedImportWorkspaces = new Map<
    string,
    { root: string; path: string; name: string }
  >();
  private readonly pendingBrowserJobs = new Map<string, PendingBrowserJob>();
  private activePdfFetchCount = 0;
  private readonly pdfFetchWaiters: Array<() => void> = [];

  private sourceKey(workspaceId: string, sourceId: string) {
    return `${workspaceId}:${sourceId}`;
  }

  private getSourceGeneration(workspaceId: string, sourceId: string): number {
    return (
      this.sourceGenerations.get(this.sourceKey(workspaceId, sourceId)) ?? 0
    );
  }

  private bumpSourceGeneration(workspaceId: string, sourceId: string): void {
    const key = this.sourceKey(workspaceId, sourceId);
    this.sourceGenerations.set(key, (this.sourceGenerations.get(key) ?? 0) + 1);
    for (const [jobId, job] of this.pendingBrowserJobs) {
      if (job.workspaceId === workspaceId && job.sourceId === sourceId) {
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
    workspace: OpenWorkspace,
    source: SourceItem,
    openUrl?: string,
  ): ConnectorPendingJob {
    this.prunePendingBrowserJobs();
    const workspaceId = workspace.data.meta.id;
    const ttlMs = 15 * 60 * 1000;
    const expiresAt = Date.now() + ttlMs;
    for (const job of this.pendingBrowserJobs.values()) {
      if (
        job.workspaceId === workspaceId &&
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
          workspaceId: job.workspaceId,
          title: job.title,
          expiresAt: new Date(job.expiresAt).toISOString(),
        };
      }
    }
    const jobId = randomUUID();
    this.pendingBrowserJobs.set(jobId, {
      jobId,
      workspaceId,
      workspacePath: workspace.path,
      sourceId: source.id,
      title: source.title,
      fingerprint: sourceIdentityFingerprint(source),
      generation: this.getSourceGeneration(workspaceId, source.id),
      source: structuredClone(source),
      openUrl,
      expiresAt,
    });
    return {
      jobId,
      sourceId: source.id,
      workspaceId,
      title: source.title,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private findMatchingPendingJob(
    candidate: Partial<SourceItem> & { title: string },
    workspaceId?: string,
    pageUrl?: string,
  ): ConnectorPendingJob | undefined {
    this.prunePendingBrowserJobs();
    let found: ConnectorPendingJob | undefined;
    for (const job of this.pendingBrowserJobs.values()) {
      if (job.fulfilledSha256) continue;
      if (workspaceId && job.workspaceId !== workspaceId) continue;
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
          workspaceId: job.workspaceId,
          title: job.title,
          expiresAt: new Date(job.expiresAt).toISOString(),
        };
      }
    }
    return found;
  }

  addListener(listener: WorkspaceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  addMutationObserver(observer: WorkspaceMutationObserver): () => void {
    this.mutationObservers.add(observer);
    return () => this.mutationObservers.delete(observer);
  }

  private assertWritable(workspace: OpenWorkspace): void {
    const workspaceId = workspace.data.meta.id;
    for (const observer of this.mutationObservers) {
      observer.assertWritable?.(workspaceId, workspace.path);
    }
  }

  private isWritable(workspace: OpenWorkspace): boolean {
    try {
      this.assertWritable(workspace);
      return true;
    } catch {
      return false;
    }
  }

  private async emitMutation(
    workspace: OpenWorkspace,
    payload: WorkspaceMutationPayload,
  ): Promise<void> {
    const event = {
      workspaceId: workspace.data.meta.id,
      workspacePath: workspace.path,
      ...payload,
    };
    for (const observer of this.mutationObservers) {
      try {
        await observer.onWorkspaceMutation?.(event, workspace.data);
      } catch (error) {
        console.warn('Ziegel workspace mutation observer:', error);
      }
    }
  }

  setExternalWatcherManaged(managed: boolean): void {
    if (this.externalWatcherManaged === managed) return;
    this.externalWatcherManaged = managed;
    if (managed) {
      this.stopLocalWatcher?.();
    } else if (this.active && !this.activating) {
      this.watchLocalWorkspace(this.active);
    }
  }

  notifyTypstFsChanges(
    workspaceId: string,
    changes: { paths?: ReadonlySet<string>; fullScan?: boolean },
  ): Promise<void> {
    return this.run(async () => {
      const workspace = this.active;
      if (!workspace || workspace.data.meta.id !== workspaceId) return;
      if (!this.wantsWorkspaceUpdates) return;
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
          ? await this.typst.entries(workspace)
          : await this.typst.refreshFiles(workspace, previous, filtered);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      this.publishedTypstEntries = entries;
      this.publish({
        workspaceId,
        activeWorkspaceId: workspaceId,
        revision: this.store.nextRevision(workspaceId),
        kind: 'delta',
        typstChanged: true,
        typstEntries: entries,
      });
    });
  }

  applySyncProjection(
    workspaceId: string,
    updateOrProjector:
      | SyncProjectionUpdate
      | ((context: {
          path: string;
          data: WorkspaceData;
        }) =>
          | Promise<SyncProjectionUpdate | undefined>
          | SyncProjectionUpdate
          | undefined),
  ): Promise<void> {
    return this.run(async () => {
      const workspace = this.active;
      if (!workspace || workspace.data.meta.id !== workspaceId) return;
      let clonedData: WorkspaceData | undefined;
      const update =
        typeof updateOrProjector === 'function'
          ? await updateOrProjector({
              path: workspace.path,
              get data() {
                if (!clonedData) clonedData = structuredClone(workspace.data);
                return clonedData;
              },
            })
          : updateOrProjector;
      if (!update) return;
      const previous = workspace.data;
      if (update.reloadFromDisk) {
        const reloaded = await this.store.load(workspace.path);
        if (reloaded.data.meta.id !== workspaceId) return;
        workspace.data = reloaded.data;
        workspace.bibVersion++;
        this.notes.reset();
        this.publishSnapshot(
          workspace,
          await this.snapshot(workspace),
          'sync',
          update.updatedPdfHashes,
        );
      } else {
        const next = update.data ?? previous;
        const metadataChanged =
          next !== previous &&
          !isDeepStrictEqual(
            workspaceFileData(previous),
            workspaceFileData(next),
          );
        const affected =
          update.changedSourceIds ??
          (next !== previous
            ? new Set(
                [...previous.sources, ...next.sources].map(({ id }) => id),
              )
            : new Set<string>());
        const upsertedSources: SourceItem[] = [];
        const deletedSourceIds: string[] = [];
        if (affected.size || update.updatedPdfHashes?.size) {
          const before = new Map(
            previous.sources
              .filter(({ id }) => affected.has(id))
              .map((source) => [source.id, source]),
          );
          for (const source of next.sources) {
            if (
              (affected.has(source.id) &&
                !isDeepStrictEqual(before.get(source.id), source)) ||
              sourceAttachments(source).some((file) =>
                update.updatedPdfHashes?.has(file.sha256),
              )
            ) {
              upsertedSources.push(source);
            }
            before.delete(source.id);
          }
          deletedSourceIds.push(...before.keys());
        }
        const mutations: WorkspaceMutationPayload[] = [];
        for (const { path, content } of update.updatedNotes ?? []) {
          mutations.push(
            content === null
              ? { type: 'note:deleted', path }
              : { type: 'note:written', path, content, created: false },
          );
        }
        for (const path of update.refreshNotePaths ?? []) {
          if (!update.updatedNotes?.some((note) => note.path === path)) {
            mutations.push({
              type: 'note:collectionsUpdated',
              path,
              collectionIds: next.noteCollectionIds[path] ?? [],
            });
          }
        }
        if (update.typstChanged)
          mutations.push({ type: 'typst:filesImported', items: [] });
        if (
          metadataChanged ||
          upsertedSources.length ||
          deletedSourceIds.length ||
          mutations.length
        ) {
          let bibChanged = deletedSourceIds.length > 0;
          if (!bibChanged && upsertedSources.length > 0) {
            const previousById = new Map(
              previous.sources.map((source) => [source.id, source]),
            );
            for (const source of upsertedSources) {
              if (bibFieldsChanged(previousById.get(source.id), source)) {
                bibChanged = true;
                break;
              }
            }
          }
          workspace.data = next;
          if (bibChanged) workspace.bibVersion++;
          await this.publishCommit(
            workspace,
            mutations,
            { upsertedSources, deletedSourceIds, metadataChanged },
            { origin: 'sync', updatedPdfHashes: update.updatedPdfHashes },
            previous,
          );
        }
      }
      if (update.updatedNotes?.length) {
        for (const note of update.updatedNotes) {
          this.notifyNote(workspace, note.path, note.content, 'sync');
        }
      }
    });
  }

  private get wantsWorkspaceUpdates() {
    return this.options.onWorkspaceChange || this.listeners.size > 0;
  }

  constructor(private readonly options: WorkspaceManagerOptions) {}

  private run<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.store.run(operation);
  }

  private requireActive(expectedWorkspaceId?: string): OpenWorkspace {
    if (!this.active) throw new Error('Open a workspace first.');
    if (expectedWorkspaceId && expectedWorkspaceId !== this.active.data.meta.id)
      throw new Error('The active workspace has changed.');
    return this.active;
  }

  private async snapshot(
    workspace: OpenWorkspace,
    entries?: TypstEntries,
  ): Promise<WorkspaceSnapshot> {
    const [notes, typst] = await Promise.all([
      this.notes.current(workspace) ??
        this.notes.list(workspace, workspace === this.active),
      entries ?? this.typst.entries(workspace),
    ]);
    return {
      workspace: structuredClone(workspace.data),
      path: workspace.path,
      revision: this.store.revision(workspace.data.meta.id),
      notes,
      ...typst,
    };
  }

  private watchLocalWorkspace(workspace: OpenWorkspace) {
    this.stopLocalWatcher?.();
    // The parent watch also detects a missing or restored Typst directory.
    const watcher = watch(workspace.path, {
      followSymlinks: false,
      ignoreInitial: true,
      persistent: false,
      ignored: (path, stats) => {
        const child = relative(workspace.path, path);
        if (!child) return false;
        const parts = child.split(sep);
        return (
          (parts[0] !== 'typst' && parts[0] !== 'notes') ||
          (parts[0] === 'notes' &&
            stats?.isFile() &&
            extname(child).toLowerCase() !== '.zcanvas') ||
          parts.some((part) => part.startsWith('.ziegel-')) ||
          stats?.isSymbolicLink() === true
        );
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paths = new Set<string>();
    let canvases = new Set<string>();
    let scanTree = false;
    let refreshing = false;
    const stop = () => {
      clearTimeout(timer);
      this.stopLocalWatcher = undefined;
      void watcher.close().catch(console.warn);
    };
    this.stopLocalWatcher = stop;

    const scheduleRefresh = () => {
      if (refreshing || this.stopLocalWatcher !== stop) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        refreshing = true;
        void refresh()
          .catch(console.warn)
          .finally(() => {
            refreshing = false;
            if (scanTree || paths.size || canvases.size) scheduleRefresh();
          });
      }, 75);
      timer.unref();
    };

    const refresh = async () => {
      const batch = paths;
      paths = new Set();
      const fullScan = scanTree;
      scanTree = false;
      const canvasBatch = canvases;
      canvases = new Set();
      if (!this.wantsWorkspaceUpdates) return;
      if (canvasBatch.size) {
        await this.run(async () => {
          if (this.stopLocalWatcher !== stop || this.active !== workspace)
            return;
          const mutations: WorkspaceMutationPayload[] = [];
          for (const path of canvasBatch) {
            try {
              const absolute = await workspacePath(
                workspace.path,
                path,
                'canvas',
              );
              const cached = this.notes.cached(workspace, path);
              const info = await fileInfo(absolute);
              if (info && info.mtime.toISOString() === cached?.updatedAt)
                continue;
              const content = info ? await readIfPresent(absolute) : undefined;
              if (content !== undefined)
                mutations.push({
                  type: 'note:written',
                  path,
                  content,
                  created: !cached,
                });
              else if (cached) mutations.push({ type: 'note:deleted', path });
            } catch (error) {
              console.warn('Ziegel could not refresh canvas:', error);
            }
          }
          if (!mutations.length || this.stopLocalWatcher !== stop) return;
          await this.publishCommit(workspace, mutations, {
            upsertedSources: [],
            deletedSourceIds: [],
            metadataChanged: false,
          });
          for (const mutation of mutations) {
            if (mutation.type === 'note:written')
              this.notifyNote(workspace, mutation.path, mutation.content);
            if (mutation.type === 'note:deleted')
              this.notifyNote(workspace, mutation.path, null);
          }
        });
      }
      const previous = this.publishedTypstEntries;
      if (!fullScan && !batch.size) return;
      const entries =
        fullScan || !previous
          ? await this.typst.entries(workspace)
          : await this.typst.refreshFiles(workspace, previous, batch);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      await this.run(async () => {
        if (this.stopLocalWatcher !== stop || !this.wantsWorkspaceUpdates)
          return;
        if (this.publishedTypstEntries !== previous) {
          // A workspace command published newer state while the scan was running.
          scanTree ||= fullScan;
          for (const path of batch) paths.add(path);
          return;
        }
        const workspaceId = workspace.data.meta.id;
        this.publishedTypstEntries = entries;
        this.publish({
          workspaceId,
          activeWorkspaceId: workspaceId,
          revision: this.store.nextRevision(workspaceId),
          kind: 'delta',
          typstChanged: true,
          typstEntries: entries,
        });
      });
    };

    watcher.on('all', (event, path) => {
      const child = relative(workspace.path, path).split(sep).join('/');
      if (child === 'notes' || child.startsWith('notes/')) {
        if (extname(child).toLowerCase() !== '.zcanvas') return;
        canvases.add(child);
      } else if (
        event === 'addDir' ||
        event === 'unlinkDir' ||
        child === 'typst'
      )
        scanTree = true;
      else paths.add(child);
      scheduleRefresh();
    });
    // Reconcile changes made before Chokidar finished attaching.
    watcher.on('ready', () => {
      for (const note of this.notes.current(workspace) ?? [])
        if (note.kind === 'canvas') canvases.add(note.path);
      for (const [dir, names] of Object.entries(watcher.getWatched())) {
        const folder = relative(workspace.path, dir).split(sep).join('/');
        if (folder !== 'notes' && !folder.startsWith('notes/')) continue;
        for (const name of names)
          if (extname(name).toLowerCase() === '.zcanvas')
            canvases.add(`${folder}/${name}`);
      }
      scanTree = true;
      scheduleRefresh();
    });
    watcher.on('error', console.warn);
  }

  private publishClosed(previous: OpenWorkspace | undefined) {
    this.publishedTypstEntries = undefined;
    if (!previous) return;
    const workspaceId = previous.data.meta.id;
    this.publish({
      workspaceId,
      activeWorkspaceId: null,
      revision: this.store.nextRevision(workspaceId),
      kind: 'closed',
      snapshot: null,
    });
  }

  private notifyNote(
    workspace: OpenWorkspace,
    path: string,
    content: string | null,
    origin?: WorkspaceMutationOrigin,
  ) {
    const event: NoteUpdatedEvent = {
      workspaceId: workspace.data.meta.id,
      path,
      content,
      ...(origin === 'sync' ? { origin } : {}),
    };
    this.deliver(() => this.options.onNoteUpdated?.(event));
    for (const listener of this.listeners)
      this.deliver(() => listener.onNoteUpdated?.(event));
  }

  private deliver(callback: () => void) {
    try {
      void Promise.resolve(callback()).catch((error: unknown) =>
        console.warn('Ziegel workspace listener:', error),
      );
    } catch (error) {
      console.warn('Ziegel workspace listener:', error);
    }
  }

  private publish(
    event: WorkspaceChangeEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    this.deliver(() => this.options.onWorkspaceChange?.(event));
    for (const listener of this.listeners)
      this.deliver(() => listener.onWorkspaceChange?.(event, updatedPdfHashes));
  }

  private publishSnapshot(
    workspace: OpenWorkspace,
    snapshot: WorkspaceSnapshot,
    origin?: WorkspaceMutationOrigin,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    const workspaceId = workspace.data.meta.id;
    this.publishedTypstEntries = {
      typstFiles: snapshot.typstFiles,
      typstAssets: snapshot.typstAssets,
      typstFolders: snapshot.typstFolders,
    };
    snapshot.revision = this.store.nextRevision(workspaceId);
    this.publish(
      {
        workspaceId,
        activeWorkspaceId: this.active?.data.meta.id ?? null,
        revision: snapshot.revision,
        kind: 'activated',
        snapshot,
        origin,
      },
      updatedPdfHashes,
    );
  }

  private async publishCommit(
    workspace: OpenWorkspace,
    mutations: WorkspaceMutationPayload[],
    scope: {
      upsertedSources: SourceItem[];
      deletedSourceIds: string[];
      metadataChanged: boolean;
    },
    changes?: {
      origin?: WorkspaceMutationOrigin;
      updatedPdfHashes?: ReadonlySet<string>;
    },
    previous?: WorkspaceData,
  ) {
    const workspaceId = workspace.data.meta.id;
    const revision = this.store.nextRevision(workspaceId);
    if (workspace !== this.active) {
      this.publish({
        workspaceId,
        activeWorkspaceId: this.active?.data.meta.id ?? null,
        kind: 'delta',
        revision,
        upsertedSources: structuredClone(scope.upsertedSources),
        deletedSourceIds: scope.deletedSourceIds,
        collectionsChanged: scope.metadataChanged,
        metadata: scope.metadataChanged
          ? structuredClone(workspaceFileData(workspace.data))
          : undefined,
      });

      return;
    }
    const noteWrites = new Map<string, string | undefined>();
    const deletedNotePaths = new Set<string>();
    const renamedPaths: NonNullable<WorkspaceChangeEvent['renamedPaths']> = [];
    const updatedTypstFiles: NonNullable<
      WorkspaceChangeEvent['updatedTypstFiles']
    > = [];
    let typstChanged = false;
    let typstScan = false;
    const typstPaths = new Set<string>();
    const hasTypstMove = mutations.some(
      (command) => command.type === 'typst:entryMoved',
    );
    for (const command of mutations) {
      if (command.type.startsWith('typst:')) {
        typstChanged = true;
        if (command.type === 'typst:fileWritten') typstPaths.add(command.path);
        else typstScan = true;
      }
      switch (command.type) {
        case 'typst:fileWritten':
          if (hasTypstMove) {
            updatedTypstFiles.push({
              path: command.path,
              content: command.content,
            });
          }
          break;
        case 'note:written':
          noteWrites.set(command.path, command.content);
          break;
        case 'note:collectionsUpdated':
          noteWrites.set(command.path, undefined);
          break;
        case 'note:deleted':
          deletedNotePaths.add(command.path);
          break;
        case 'note:moved':
          deletedNotePaths.add(command.path);
          noteWrites.set(command.newPath, command.content);
          renamedPaths.push({
            kind: 'note',
            from: command.path,
            to: command.newPath,
          });
          break;
        case 'typst:entryMoved':
          renamedPaths.push({
            kind: 'typst',
            from: command.path,
            to: command.newPath,
          });
          break;
        case 'workspace:bulkImported':
          for (const note of command.notes)
            noteWrites.set(note.path, note.content);
          break;
        case 'source:citekeyChanged':
        case 'source:merged':
          for (const note of command.notes)
            noteWrites.set(note.path, note.content);
          for (const file of command.typstFiles ?? []) {
            typstChanged = true;
            typstPaths.add(file.path);
            updatedTypstFiles.push(file);
          }
          break;
      }
    }
    if (scope.metadataChanged && previous) {
      for (const path of new Set([
        ...Object.keys(previous.noteCollectionIds),
        ...Object.keys(workspace.data.noteCollectionIds),
      ])) {
        if (
          !isDeepStrictEqual(
            previous.noteCollectionIds[path],
            workspace.data.noteCollectionIds[path],
          ) &&
          !deletedNotePaths.has(path) &&
          !noteWrites.has(path)
        )
          noteWrites.set(path, undefined);
      }
    }
    for (const path of deletedNotePaths) this.notes.forget(path);
    const noteWriteEntries = [...noteWrites.entries()];
    const upsertedNotes = (
      await mapWithConcurrency(
        noteWriteEntries,
        32,
        async ([path, content]) => {
          try {
            return await this.notes.summary(workspace, path, content);
          } catch (error) {
            console.warn('Ziegel could not refresh note summary:', error);
            return undefined;
          }
        },
      )
    ).filter((entry): entry is NoteSummary => entry !== undefined);
    let entries: TypstEntries | undefined;
    if (typstChanged) {
      try {
        const current = this.publishedTypstEntries;
        entries =
          current && !typstScan
            ? await this.typst.refreshFiles(workspace, current, typstPaths)
            : await this.typst.entries(workspace);
        this.publishedTypstEntries = entries;
      } catch (error) {
        console.warn('Ziegel could not refresh Typst summaries:', error);
      }
    }
    const upsertedSources = new Map(
      scope.upsertedSources.map((source) => [source.id, source]),
    );
    if (changes?.updatedPdfHashes?.size) {
      for (const source of workspace.data.sources) {
        if (
          sourceAttachments(source).some((file) =>
            changes.updatedPdfHashes?.has(file.sha256),
          )
        )
          upsertedSources.set(source.id, source);
      }
    }
    this.publish(
      {
        kind: 'delta',
        workspaceId,
        activeWorkspaceId: workspaceId,
        revision,
        upsertedSources: structuredClone([...upsertedSources.values()]),
        deletedSourceIds: scope.deletedSourceIds,
        upsertedNotes,
        deletedNotePaths: [...deletedNotePaths],
        collectionsChanged: scope.metadataChanged,
        metadata: scope.metadataChanged
          ? structuredClone(workspaceFileData(workspace.data))
          : undefined,
        typstChanged,
        typstEntries: entries,
        ...(updatedTypstFiles.length ? { updatedTypstFiles } : {}),
        renamedPaths,
        origin: changes?.origin,
      },
      changes?.updatedPdfHashes,
    );
  }

  private async commit(
    workspace: OpenWorkspace,
    draft: WorkspaceDraft,
    files: FileChange[] = [],
    changes?: WorkspaceCommitOptions,
  ) {
    this.assertWritable(workspace);
    const { data } = draft;
    for (const source of draft.upserts.values())
      source.collectionIds = sortedUniqueIds(source.collectionIds);
    const { pending, metadataChanged } = await draft.files(files);
    const mutations = changes?.mutations ?? [];
    const scope = {
      upsertedSources: [...draft.upserts.values()],
      deletedSourceIds: [...draft.deletions],
      previousSources: draft.previousSources,
      metadataChanged,
    };
    const cacheDir = join(workspace.path, '.ziegel', 'cache') + sep;
    // Derived files participate in plain file transactions, but never enter Loro.
    const bibliography = join(workspace.path, 'references.bib');
    const auxiliary = ({ path }: FileChange) =>
      path.startsWith(cacheDir) || path === bibliography;
    const workspaceFiles = pending.filter((file) => !auxiliary(file));
    let synced = false;
    for (const observer of this.mutationObservers) {
      if (
        await observer.commit?.(
          {
            workspaceId: data.meta.id,
            workspacePath: workspace.path,
            mutations,
            files: workspaceFiles,
            ...scope,
          },
          data,
        )
      ) {
        synced = true;
        break;
      }
    }
    if (synced) {
      const auxiliaryFiles = pending.filter(auxiliary);
      await commitFiles(workspace.path, auxiliaryFiles).catch(console.warn);
    } else if (changes?.writePlain) await changes.writePlain();
    else await commitFiles(workspace.path, pending);
    const previous = workspace.data;
    let bibChanged = draft.deletions.size > 0;
    if (!bibChanged && draft.upserts.size > 0) {
      for (const [id, source] of draft.upserts) {
        if (bibFieldsChanged(draft.previousSources.get(id), source)) {
          bibChanged = true;
          break;
        }
      }
    }
    workspace.data = data;
    if (bibChanged) workspace.bibVersion++;
    for (const mutation of mutations)
      await this.emitMutation(workspace, mutation);
    await this.publishCommit(workspace, mutations, scope, changes, previous);
  }

  createWorkspace(path: string, name: string): Promise<WorkspaceSnapshot> {
    return this.run(() => this.create(path, requiredName(name)));
  }

  createManagedWorkspace(name: string): Promise<WorkspaceSnapshot> {
    return this.run(async () => {
      const workspaceName = requiredName(name);
      const root = await this.store.ensureManagedRoot();
      const path = await this.store.allocateManagedDirectory(
        root,
        workspaceName,
        mkdir,
      );
      return this.create(path, workspaceName);
    });
  }

  stageManagedImportWorkspace(
    name: string,
  ): Promise<{ id: string; path: string }> {
    return this.run(async () => {
      const workspaceName = requiredName(name);
      const root = await this.store.ensureManagedRoot();
      const stagingRoot = join(root, '.ziegel-imports');
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
      if ((await realpath(stagingRoot)) !== stagingRoot)
        throw new Error('Invalid managed import directory.');
      const path = await mkdtemp(join(stagingRoot, 'workspace-'));
      try {
        const workspace = await this.store.createUnactivated(
          path,
          workspaceName,
          false,
        );
        const id = workspace.data.meta.id;
        this.stagedImportWorkspaces.set(id, {
          root,
          path,
          name: workspaceName,
        });
        return { id, path };
      } catch (error) {
        try {
          await rm(path, { recursive: true, force: true });
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'Could not clean up the unfinished import.',
          );
        }
        throw error;
      }
    });
  }

  discardManagedImportWorkspace(workspaceId: string): Promise<void> {
    return this.run(async () => {
      const workspace = this.stagedImportWorkspaces.get(workspaceId);
      if (!workspace) return;
      await rm(workspace.path, { recursive: true, force: true });
      this.stagedImportWorkspaces.delete(workspaceId);
    });
  }

  private async resolveImportWorkspace(
    workspaceId: string,
  ): Promise<OpenWorkspace> {
    const staged = this.stagedImportWorkspaces.get(workspaceId);
    return staged
      ? this.store.load(staged.path)
      : this.resolveWorkspace(workspaceId);
  }

  private async create(path: string, workspaceName: string) {
    const workspace = await this.store.createUnactivated(path, workspaceName);
    return this.activate(workspace, false);
  }

  private async activate(workspace: OpenWorkspace, remember = true) {
    const previous = this.active;
    const isSameWorkspace =
      previous !== undefined &&
      previous.path === workspace.path &&
      previous.data.meta.id === workspace.data.meta.id;
    this.activating = true;
    try {
      if (previous && !isSameWorkspace) {
        this.stopLocalWatcher?.();
        this.active = undefined;
        this.notes.reset();
        await this.emitMutation(previous, { type: 'workspace:closed' });
      }
      this.active = workspace;
      if (workspace !== previous) this.notes.reset();
      let snapshot: WorkspaceSnapshot;
      try {
        snapshot = await this.snapshot(workspace);
        if (remember) {
          await atomicWrite(
            this.store.registryPath,
            await this.store.registryWithWorkspace(
              workspace.path,
              workspace.data.meta,
            ),
          );
        }
      } catch (error) {
        this.active = previous;
        this.notes.reset();
        if (previous && !isSameWorkspace) {
          if (!this.externalWatcherManaged) this.watchLocalWorkspace(previous);
          await this.emitMutation(previous, {
            type: 'workspace:activated',
            data: structuredClone(previous.data),
          });
        }
        throw error;
      }
      if (!isSameWorkspace) {
        await this.emitMutation(workspace, {
          type: 'workspace:activated',
          data: snapshot.workspace,
        });
        if (this.isWritable(workspace)) {
          await ensureWorkspaceAgentsMd(workspace.path, {
            createIfMissing: false,
          }).catch((error) =>
            console.warn('Could not refresh workspace AGENTS.md:', error),
          );
        }
      }
      if (
        !this.externalWatcherManaged &&
        (!isSameWorkspace || !this.stopLocalWatcher)
      ) {
        this.watchLocalWorkspace(workspace);
      }
      this.publishSnapshot(workspace, snapshot);
      return snapshot;
    } finally {
      this.activating = false;
    }
  }

  openWorkspace(path: string): Promise<WorkspaceSnapshot> {
    return this.run(async () => this.activate(await this.loadForOpening(path)));
  }

  openRecent(workspaceId: string): Promise<WorkspaceSnapshot> {
    return this.run(async () =>
      this.activate(await this.resolveWorkspace(workspaceId, 'open')),
    );
  }

  reopenLastWorkspace(workspaceId?: string): Promise<WorkspaceSnapshot | null> {
    return this.run(async () => {
      const targetId = workspaceId ?? (await this.store.registry())[0]?.id;
      if (!targetId) return null;
      return this.activate(await this.resolveWorkspace(targetId, 'open'));
    });
  }

  private async loadForOpening(
    path: string,
    workspaceId?: string,
  ): Promise<OpenWorkspace> {
    const root = await realpath(path);
    await recoverWorkspaceFiles(root);
    const current = this.active?.path === root ? this.active : undefined;
    for (const observer of this.mutationObservers) {
      const outcome = await observer.onWorkspaceOpening?.({
        workspaceId,
        workspacePath: root,
        currentData: current?.data,
      });
      if (outcome?.data) {
        if (current && current.data === outcome.data) return current;
        return { path: root, data: outcome.data, bibVersion: 0 };
      }
    }
    return this.store.load(root);
  }

  private async resolveWorkspace(
    workspaceId?: string,
    access: 'read' | 'open' | 'write' = 'read',
  ): Promise<OpenWorkspace> {
    if (!workspaceId || this.active?.data.meta.id === workspaceId)
      return this.requireActive();
    const entry = (await this.store.registry()).find(
      ({ id }) => id === workspaceId,
    );
    const load = async (path: string) => {
      if (access === 'open') return this.loadForOpening(path, workspaceId);
      if (access === 'write') {
        const root = await realpath(path);
        for (const observer of this.mutationObservers)
          await observer.beforeInactiveWrite?.(root);
        return this.store.load(root);
      }
      return this.store.load(path);
    };
    let workspace: OpenWorkspace | undefined;
    let loadError: unknown;
    if (entry) {
      try {
        workspace = await load(entry.path);
        if (workspace.data.meta.id === workspaceId) return workspace;
      } catch (error) {
        loadError = error;
      }
    }
    const discovered = (await this.store.discoverManagedWorkspaces()).find(
      ({ data }) => data.meta.id === workspaceId,
    );
    if (discovered) return load(discovered.path);
    if (workspace) throw new Error('The workspace in this folder has changed.');
    if (loadError && !isMissing(loadError)) throw loadError;
    throw new Error('Recent workspace not found.');
  }

  getActiveWorkspace(): Promise<WorkspaceSnapshot | null> {
    return this.store.runRead(() =>
      this.active
        ? this.snapshot(this.active, this.publishedTypstEntries)
        : null,
    );
  }

  getActivePath(): Promise<string> {
    return this.store.runRead(() => this.requireActive().path);
  }

  getLastOpenedWorkspaceId(): Promise<string | undefined> {
    return this.store.runRead(async () => (await this.store.registry())[0]?.id);
  }

  listRecentWorkspaces(): Promise<WorkspaceRegistryEntry[]> {
    return this.store.runRead(() => this.store.mergedRegistry());
  }

  renameWorkspace(name: string): Promise<WorkspaceSnapshot> {
    return this.run(async () => {
      const workspace = this.requireActive();
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      data.meta.name = requiredName(name);
      const registry = await this.store.registryWithWorkspace(
        workspace.path,
        data.meta,
      );
      await this.commit(workspace, draft, [], {
        mutations: [{ type: 'workspace:renamed', name: data.meta.name }],
      });
      await atomicWrite(this.store.registryPath, registry).catch(console.warn);
      return this.snapshot(workspace, this.publishedTypstEntries);
    });
  }

  closeWorkspace(): Promise<void> {
    return this.run(async () => {
      const previous = this.active;
      this.stopLocalWatcher?.();
      this.active = undefined;
      this.notes.reset();
      if (previous) {
        await this.emitMutation(previous, { type: 'workspace:closed' });
      }
      this.publishClosed(previous);
    });
  }

  forgetWorkspace(workspaceId: string): Promise<void> {
    return this.run(async () => {
      const entries = await this.store.registry();
      await atomicWrite(
        this.store.registryPath,
        json(entries.filter(({ id }) => id !== workspaceId)),
      );
    });
  }

  deleteWorkspace(
    workspaceId: string,
    dispose: (path: string) => Promise<boolean>,
  ): Promise<void> {
    return this.run(async () => {
      const workspace = await this.resolveWorkspace(workspaceId, 'write');
      const entries = (await this.store.registry()).filter(
        ({ id }) => id !== workspaceId,
      );
      const deletingActive = this.active?.data.meta.id === workspaceId;
      const activeBeforeDelete = deletingActive ? this.active : undefined;
      if (activeBeforeDelete) {
        this.stopLocalWatcher?.();
        await this.emitMutation(activeBeforeDelete, {
          type: 'workspace:closed',
        });
      }
      let disposed = false;
      try {
        disposed = await dispose(workspace.path);
      } catch (error) {
        if (activeBeforeDelete) {
          await this.emitMutation(activeBeforeDelete, {
            type: 'workspace:activated',
            data: structuredClone(activeBeforeDelete.data),
          });
          if (!this.externalWatcherManaged)
            this.watchLocalWorkspace(activeBeforeDelete);
        }
        throw error;
      }
      if (!disposed) {
        if (activeBeforeDelete) {
          await this.emitMutation(activeBeforeDelete, {
            type: 'workspace:activated',
            data: structuredClone(activeBeforeDelete.data),
          });
          if (!this.externalWatcherManaged)
            this.watchLocalWorkspace(activeBeforeDelete);
        }
        return;
      }
      if (activeBeforeDelete) {
        this.active = undefined;
        this.notes.reset();
        this.publishClosed(activeBeforeDelete);
      }
      await atomicWrite(this.store.registryPath, json(entries));
      for (const observer of this.mutationObservers) {
        try {
          await observer.onWorkspaceDeleted?.(workspaceId);
        } catch (error) {
          console.warn('Workspace deletion observer failed:', error);
        }
      }
    });
  }

  getConnectorStatus(
    version: string,
    ok = true,
  ): Promise<ConnectorStatusResponse> {
    return this.store.runRead(async () => {
      const { entries, discoveredById } =
        await this.store.mergedRegistryWithWorkspaces();
      const workspaces: ConnectorStatusResponse['workspaces'] = [];
      if (this.active) {
        const { path, data } = this.active;
        workspaces.push({
          id: data.meta.id,
          name: data.meta.name,
          path,
          collections: data.collections.map(({ id, name }) => ({ id, name })),
        });
      }
      const otherEntries = entries.filter(
        (entry) => entry.id !== this.active?.data.meta.id,
      );
      const loadedOthers = await mapWithConcurrency(
        otherEntries,
        16,
        async (entry) => {
          const workspace =
            discoveredById.get(entry.id) ??
            (await this.store.load(entry.path, false).catch(() => undefined));
          if (workspace?.data.meta.id !== entry.id) return undefined;
          return {
            id: entry.id,
            name: workspace.data.meta.name,
            path: workspace.path,
            collections: workspace.data.collections.map(({ id, name }) => ({
              id,
              name,
            })),
          };
        },
      );
      for (const workspace of loadedOthers) {
        if (workspace) workspaces.push(workspace);
      }
      return {
        ok,
        app: 'ziegel',
        version,
        authenticated: true,
        activeWorkspaceId: this.active?.data.meta.id,
        workspaces,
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

  private removeNoteCollectionRefs(data: WorkspaceData, id: string) {
    for (const [notePath, ids] of Object.entries(data.noteCollectionIds)) {
      if (!ids.includes(id)) continue;
      const next = ids.filter((collectionId) => collectionId !== id);
      if (next.length) data.noteCollectionIds[notePath] = next;
      else delete data.noteCollectionIds[notePath];
    }
  }

  addCollection(
    input: CollectionInput,
    workspaceId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      this.validateParent(data.collections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.collections.push(collection);
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:upserted',
            kind: 'source',
            collection: structuredClone(collection),
          },
        ],
      });
      return structuredClone(collection);
    });
  }

  updateCollection(
    id: string,
    changes: Partial<CollectionInput>,
    workspaceId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const collection = findById(data.collections, id, 'Collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.collections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:upserted',
            kind: 'source',
            collection: structuredClone(collection),
          },
        ],
      });
      return structuredClone(collection);
    });
  }

  deleteCollection(id: string, workspaceId?: string): Promise<void> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const collection = findById(data.collections, id, 'Collection');
      data.collections = data.collections.filter((entry) => entry.id !== id);
      for (const child of data.collections)
        if (child.parentId === id) child.parentId = collection.parentId;
      for (const original of data.sources) {
        if (original.collectionIds.includes(id)) {
          const source = draft.update(original);
          source.collectionIds = source.collectionIds.filter(
            (collectionId) => collectionId !== id,
          );
          source.updatedAt = now();
        }
      }
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:deleted',
            kind: 'source',
            id,
            reparentedTo: collection.parentId,
          },
        ],
      });
    });
  }

  addNoteCollection(
    input: CollectionInput,
    workspaceId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      this.validateParent(data.noteCollections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.noteCollections.push(collection);
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:upserted',
            kind: 'note',
            collection: structuredClone(collection),
          },
        ],
      });
      return structuredClone(collection);
    });
  }

  updateNoteCollection(
    id: string,
    changes: Partial<CollectionInput>,
    workspaceId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const collection = findById(data.noteCollections, id, 'Note collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.noteCollections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:upserted',
            kind: 'note',
            collection: structuredClone(collection),
          },
        ],
      });
      return structuredClone(collection);
    });
  }

  deleteNoteCollection(id: string, workspaceId?: string): Promise<void> {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const collection = findById(data.noteCollections, id, 'Note collection');
      data.noteCollections = data.noteCollections.filter(
        (entry) => entry.id !== id,
      );
      for (const child of data.noteCollections)
        if (child.parentId === id) child.parentId = collection.parentId;
      this.removeNoteCollectionRefs(data, id);
      await this.commit(workspace, draft, [], {
        mutations: [
          {
            type: 'collection:deleted',
            kind: 'note',
            id,
            reparentedTo: collection.parentId,
          },
        ],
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
        /^(?:https?:|@[a-z]+\s*[{(])/i.test(input.trim())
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
    expectedWorkspaceId?: string,
  ): Promise<AttachmentImportResult> {
    const workspace = await this.run(() => {
      const active = this.requireActive(expectedWorkspaceId);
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
      const stagingDest = await workspacePath(
        workspace.path,
        `sources/${randomUUID()}${ext}`,
        'sources',
      );
      if (kind === 'pdf') {
        staged = await stageAttachment(stagingDest, 'pdf', { localFilePath });
        const parsed = await this.attachments.readPdfMetadata(staged, stem);
        fields = parsed.fields;
        identifiers = parsed.options;
      } else if (kind === 'epub') {
        staged = await stageAttachment(stagingDest, 'epub', { localFilePath });
        const meta = staged.epubMetadata;
        if (!meta) throw new Error('Missing staged EPUB metadata.');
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
          if (this.active !== workspace)
            throw new Error('The active workspace has changed.');
          this.assertWritable(workspace);
          if (options.replaceSourceId) {
            const draft = new WorkspaceDraft(workspace);
            const { data } = draft;
            const source = draft.update(
              findById(data.sources, options.replaceSourceId, 'Source'),
            );
            const changes = {
              ...candidate,
              title: candidate.title === stem ? source.title : candidate.title,
              type: candidate.type === 'misc' ? source.type : candidate.type,
              authors: candidate.authors?.length
                ? candidate.authors
                : source.authors,
            };
            if (options.keepMetadata)
              mergeMissingMetadata(source, changes, options.collectionId);
            else applySourceFields(source, changes);
            const stagedToCommit = staged;
            staged = undefined;
            await this.attachments.saveSourceWithAttachment(
              workspace,
              draft,
              source,
              { localFilePath },
              stagedToCommit,
            );
            return { status: 'upgraded', source: structuredClone(source) };
          }
          if (!options.forceDuplicate) {
            const exact = workspace.data.sources.find(
              (source) => !!sourceAttachment(source, attachmentSha256),
            );
            const match = exact
              ? {
                  kind: 'duplicate' as const,
                  existingSourceId: exact.id,
                  reason: 'Identical attachment content',
                  confidence: 'exact' as const,
                }
              : detectDuplicateOrPreprint(candidate, workspace.data.sources);
            if (match) {
              const existing = findById(
                workspace.data.sources,
                match.existingSourceId,
                'Source',
              );
              if (
                !exact &&
                !existing.attachments.length &&
                match.kind === 'duplicate' &&
                (match.confidence === 'exact' || match.confidence === 'high')
              ) {
                const draft = new WorkspaceDraft(workspace);
                const { data } = draft;
                const target = draft.update(
                  findById(data.sources, existing.id, 'Source'),
                );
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
                await this.attachments.saveSourceWithAttachment(
                  workspace,
                  draft,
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
            workspace,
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
        void this.consolidate(workspace, result.source, {
          ...identifiers,
          titleIsFallback:
            Boolean(identifiers.titleIsFallback) &&
            result.source.title === stem,
          refreshImportedCitekey:
            kind === 'pdf' && result.status === 'imported',
        }).catch(console.warn);
      }
      return result;
    } finally {
      if (staged) await rm(staged.path, { force: true }).catch(() => undefined);
    }
  }

  async addReferenceSource(input: SourceInput): Promise<SourceItem> {
    const created = await this.run(async () => {
      const workspace = this.requireActive();
      const source = await this.insertSource(workspace, {
        ...input,
        localFilePath: undefined,
      });
      return {
        workspace,
        source,
      };
    });
    void this.enqueuePdfRetrieval(created.workspace, created.source, {
      consolidateFirst: true,
    }).catch(() => undefined);
    return created.source;
  }

  async promoteGraphSource(
    input: PromoteGraphNodeInput,
  ): Promise<PromoteGraphNodeResult> {
    const outcome = await this.run(async () => {
      const workspace = this.requireActive(input.workspaceId);
      const sources = workspace.data.sources;
      const { pdfUrl, ...fields } = input.payload;
      const openAlexId = normalizeOpenAlexId(fields.openAlexId);
      fields.openAlexId = openAlexId;
      const candIds = sourceIdentifiers(fields);
      const exactExisting = sources.find((existing) => {
        const ids = sourceIdentifiers(existing);
        if (
          openAlexId &&
          openAlexId === normalizeOpenAlexId(existing.openAlexId)
        )
          return true;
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
      const reuseSource = async (existing: SourceItem) => {
        let source = existing;
        if (openAlexId && !existing.openAlexId) {
          const draft = new WorkspaceDraft(workspace);
          const { data } = draft;
          const updated = draft.update(
            findById(data.sources, existing.id, 'Source'),
          );
          updated.openAlexId = openAlexId;
          updated.updatedAt = now();
          await this.sources.saveSourceEdit(workspace, draft, updated);
          source = updated;
        }
        return {
          workspace,
          source: structuredClone(source),
          created: false as const,
        };
      };
      if (exactExisting) return reuseSource(exactExisting);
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
        if (matched) return reuseSource(matched);
      }
      const source = await this.insertSource(workspace, {
        ...fields,
        pdfUrl: undefined,
        localFilePath: undefined,
      });
      return {
        workspace,
        source,
        created: true as const,
        initialPdfUrl: pdfUrl,
      };
    });
    if (outcome.created) {
      void this.enqueuePdfRetrieval(outcome.workspace, outcome.source, {
        consolidateFirst: true,
        initialPdfUrl: outcome.initialPdfUrl,
      }).catch(() => undefined);
    }
    return { source: outcome.source, created: outcome.created };
  }

  async findPdfForSource(
    id: string,
    workspaceId?: string,
  ): Promise<PdfFetchStatusEvent> {
    const target = await this.run(() => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const source = findById(workspace.data.sources, id, 'Source');
      return {
        workspace,
        source: structuredClone(source),
      };
    });
    if (sourceAttachments(target.source).some((file) => file.kind === 'pdf')) {
      return {
        workspaceId: target.workspace.data.meta.id,
        sourceId: target.source.id,
        status: 'attached',
      };
    }
    return this.enqueuePdfRetrieval(target.workspace, target.source, {
      consolidateFirst: true,
    });
  }

  async prepareBrowserPdfFetch(
    id: string,
    workspaceId?: string,
  ): Promise<{ url: string; jobId: string } | null> {
    return this.run(() => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const source = findById(workspace.data.sources, id, 'Source');
      const url = sourceOpenUrl(source);
      if (!url) return null;
      const job = this.registerPendingBrowserJob(workspace, source, url);
      return { url, jobId: job.jobId };
    });
  }

  private enqueuePdfRetrieval(
    workspace: OpenWorkspace,
    initial: SourceItem,
    options: { consolidateFirst?: boolean; initialPdfUrl?: string } = {},
  ): Promise<PdfFetchStatusEvent> {
    const workspaceId = workspace.data.meta.id;
    const key = this.sourceKey(workspaceId, initial.id);
    const existing = this.activePdfJobs.get(key);
    if (existing) return existing;

    const generation = this.getSourceGeneration(workspaceId, initial.id);
    const initialFingerprint = sourceIdentityFingerprint(initial);
    const emit = (event: PdfFetchStatusEvent) => {
      this.deliver(() => this.options.onPdfFetchStatus?.(event));
      return event;
    };

    const job = this.withPdfFetchSlot(
      async (): Promise<PdfFetchStatusEvent> => {
        emit({ workspaceId, sourceId: initial.id, status: 'fetching' });
        const deadline = AbortSignal.timeout(45_000);
        let working: SourceItem = structuredClone(initial);
        let consolidationPdfUrl: string | undefined = options.initialPdfUrl;
        let consolidationPdfUrls: string[] | undefined = options.initialPdfUrl
          ? [options.initialPdfUrl]
          : undefined;
        let skipOpenAlexLookup = false;

        try {
          if (options.consolidateFirst) {
            const consolidated = await this.consolidate(
              workspace,
              working,
            ).catch(() => undefined);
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
            if (
              !current ||
              sourceAttachments(current).some((file) => file.kind === 'pdf')
            )
              return false;
            if (
              this.getSourceGeneration(workspaceId, initial.id) !== generation
            )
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
              this.getSourceGeneration(workspaceId, initial.id) !==
                generation ||
              !this.isWritable(workspace)
            ) {
              return 'stale';
            }
            if (triedUrls.has(url)) return 'failed';
            triedUrls.add(url);
            let staged: StagedAttachment | undefined;
            try {
              const destination = await workspacePath(
                workspace.path,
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
              const verified = verifyStagedPdfForSource(
                await this.attachments.inspectStagedPdf(staged),
                working,
              );
              if (!verified) return 'failed';

              const committed = await this.run(async () => {
                const targetWorkspace =
                  this.active?.path === workspace.path &&
                  this.active.data.meta.id === workspaceId
                    ? this.active
                    : await this.store
                        .load(workspace.path)
                        .catch(() => undefined);
                if (
                  !targetWorkspace ||
                  targetWorkspace.data.meta.id !== workspaceId
                )
                  return false;
                const draft = new WorkspaceDraft(targetWorkspace);
                const { data } = draft;
                const original = data.sources.find(
                  ({ id }) => id === initial.id,
                );
                const source = original && draft.update(original);
                if (!isStillValid(source) || !source) return false;
                source.updatedAt = now();
                const stagedToCommit = staged;
                staged = undefined;
                await this.attachments.saveSourceWithAttachment(
                  targetWorkspace,
                  draft,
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
                workspaceId,
                sourceId: initial.id,
                status: 'attached',
              });
            }
            if (outcome === 'stale') {
              return emit({
                workspaceId,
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
                  workspaceId,
                  sourceId: initial.id,
                  status: 'attached',
                });
              }
            }
          }

          const openUrl = sourceOpenUrl(working);

          return emit({
            workspaceId,
            sourceId: initial.id,
            status: 'not_found',
            openUrl,
          });
        } catch (error) {
          return emit({
            workspaceId,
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
      const workspace = this.requireActive();
      const source = workspace.data.sources.find((entry) => entry.id === id);
      return source ? { workspace, source: structuredClone(source) } : null;
    });
    return target ? this.consolidate(target.workspace, target.source) : null;
  }

  private async consolidate(
    workspace: OpenWorkspace,
    initial: SourceItem,
    {
      refreshImportedCitekey,
      ...options
    }: MetadataConsolidationOptions & { refreshImportedCitekey?: boolean } = {},
  ): Promise<MetadataConsolidationResult> {
    const result = await consolidateMetadata(
      initial,
      this.options.fetchImpl,
      options,
    );
    if (!result.upgraded) return result;
    return this.run(async () => {
      const target =
        this.active?.path === workspace.path &&
        this.active.data.meta.id === workspace.data.meta.id
          ? this.active
          : await this.store.load(workspace.path).catch(() => undefined);
      if (!target || target.data.meta.id !== workspace.data.meta.id)
        return { ...result, upgraded: false };
      const draft = new WorkspaceDraft(target);
      const { data } = draft;
      const original = data.sources.find(({ id }) => id === initial.id);
      const source = original && draft.update(original);
      if (
        !source ||
        (!source.attachments.length &&
          sourceIdentityFingerprint(source) !==
            sourceIdentityFingerprint(initial)) ||
        source.attachments[0]?.path !== initial.attachments[0]?.path ||
        source.attachments[0]?.sha256 !== initial.attachments[0]?.sha256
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
      if (
        refreshImportedCitekey &&
        before.citekey === initial.citekey &&
        before.title === initial.title &&
        before.year === initial.year &&
        isDeepStrictEqual(before.authors, initial.authors) &&
        availableCitekey(before, []) !== availableCitekey(source, [])
      ) {
        source.citekey = availableCitekey(
          source,
          data.sources.filter(({ id }) => id !== source.id),
        );
      }
      await this.sources.saveSourceEdit(target, draft, source);
      this.deliver(() =>
        this.options.onSourceUpgraded?.({
          workspaceId: data.meta.id,
          source: structuredClone(source),
          provider: result.provider ?? 'metadata',
        }),
      );
      return { ...result, source: structuredClone(source) };
    });
  }

  getActiveWorkspaceLocation() {
    return this.store.runRead(() =>
      this.active
        ? { workspaceId: this.active.data.meta.id, path: this.active.path }
        : null,
    );
  }

  getActiveWorkspaceContext() {
    return this.store.runRead(() =>
      this.active
        ? {
            workspaceId: this.active.data.meta.id,
            path: this.active.path,
            sources: structuredClone(this.active.data.sources),
          }
        : null,
    );
  }

  /** Read-only active workspace view for trusted internal main-process services (no deep clone). */
  getActiveWorkspaceReadonly() {
    return this.store.runRead(() =>
      this.active
        ? {
            workspaceId: this.active.data.meta.id,
            path: this.active.path,
            sources: this.active.data.sources as readonly SourceItem[],
          }
        : null,
    );
  }

  listWorkspaceSources(workspaceId: string): Promise<SourceItem[]> {
    return this.store.runRead(async () =>
      structuredClone((await this.resolveWorkspace(workspaceId)).data.sources),
    );
  }

  listWorkspaceCollections(
    workspaceId: string,
  ): Promise<WorkspaceCollectionsSummary> {
    return this.store.runRead(async () => {
      if (this.active?.data.meta.id === workspaceId) {
        return {
          workspaceId,
          collections: structuredClone(this.active.data.collections),
          noteCollections: structuredClone(this.active.data.noteCollections),
        };
      }
      const entry = (await this.store.registry()).find(
        ({ id }) => id === workspaceId,
      );
      let loaded: OpenWorkspace | undefined;
      if (entry) {
        loaded = await this.store
          .load(entry.path, false)
          .catch(() => undefined);
        if (loaded && loaded.data.meta.id !== workspaceId) loaded = undefined;
      }
      if (!loaded) {
        loaded = (await this.store.discoverManagedWorkspaces()).find(
          ({ data }) => data.meta.id === workspaceId,
        );
      }
      if (!loaded) throw new Error('Recent workspace not found.');
      return {
        workspaceId: loaded.data.meta.id,
        collections: structuredClone(loaded.data.collections),
        noteCollections: structuredClone(loaded.data.noteCollections),
      };
    });
  }

  copyToWorkspace(input: CopyToWorkspaceInput): Promise<CopyToWorkspaceResult> {
    return copyToWorkspace(
      this.commands,
      {
        resolve: (id) => this.resolveWorkspace(id, 'write'),
        createManagedUnactivated: async (name) => {
          const root = await this.store.ensureManagedRoot();
          const path = await this.store.allocateManagedDirectory(
            root,
            name,
            mkdir,
          );
          try {
            return await this.store.createUnactivated(path, name, false);
          } catch (error) {
            await rm(path, { recursive: true, force: true });
            throw error;
          }
        },
        registerManagedWorkspace: (workspace) =>
          this.store.rememberNewWorkspace(
            workspace.path,
            workspace.data.meta,
            false,
          ),
        assertDestinationWritable: async (workspace) => {
          for (const observer of this.mutationObservers) {
            const state = await observer.assertInactiveWritable?.(
              workspace.data.meta.id,
              workspace.path,
            );
            if (state) {
              workspace.data = state.data;
              return state.reservedPaths;
            }
          }
        },
        cachedCopyBlob: async (workspacePath, relative) => {
          for (const observer of this.mutationObservers) {
            const cached = await observer.cachedCopyBlob?.(
              workspacePath,
              relative,
            );
            if (cached) return cached;
          }
        },
        pdfAttached: (id, sourceId) =>
          this.deliver(() => this.options.onPdfAttached?.(id, sourceId)),
      },
      input,
    );
  }

  copySourcesFromWorkspace(
    input: CopySourcesFromWorkspaceInput,
  ): Promise<CopySourcesFromWorkspaceResult> {
    return copySourcesFromWorkspace(
      this.commands,
      {
        resolve: (id) => this.resolveWorkspace(id),
        ensureAvailable: async (workspacePath, attachmentPath) => {
          for (const observer of this.mutationObservers)
            await observer.ensureAttachmentAvailable?.(
              workspacePath,
              attachmentPath,
            );
        },
        pdfAttached: (id, sourceId) =>
          this.deliver(() => this.options.onPdfAttached?.(id, sourceId)),
      },
      input,
    );
  }

  /**
   * Atomically bulk-import nested collections, sources, attachments (PDF/EPUB/HTML),
   * highlights/freehand ink, and notes into a target workspace.
   *
   * Heavy attachment staging and annotation anchoring run outside the global
   * `WorkspaceManager` queue so UI actions stay responsive; the target workspace is
   * revalidated (including `requireActive` and Sync `assertWritable`) immediately
   * before committing atomically with a single `workspace:bulkImported` Sync delta.
   */
  bulkImportIntoWorkspace(
    workspaceId: string,
    batch: BulkImportBatchInput,
    options?: BulkImportOptions,
  ): Promise<BulkImportResult> {
    return bulkImportIntoWorkspace(
      {
        run: (work) => this.run(work),
        resolveTarget: (id, requireActive) =>
          requireActive
            ? Promise.resolve(this.requireActive(id))
            : this.resolveImportWorkspace(id),
        assertWritable: (workspace) => this.assertWritable(workspace),
        isActive: (workspace) => this.active === workspace,
        commit: (workspace, draft, files, mutations) =>
          this.commit(workspace, draft, files, { mutations }),
        notifyNote: (workspace, path, content) =>
          this.notifyNote(workspace, path, content),
        notifyPdf: (id, sourceId) =>
          this.deliver(() => this.options.onPdfAttached?.(id, sourceId)),
        publishStagedWorkspace: (id, target, data) =>
          this.publishStagedWorkspace(id, target, data),
      },
      workspaceId,
      batch,
      options,
    );
  }

  private async publishStagedWorkspace(
    workspaceId: string,
    target: OpenWorkspace,
    data: WorkspaceData,
  ) {
    const staged = this.stagedImportWorkspaces.get(workspaceId);
    if (!staged) return target.path;
    const publishedPath = await this.store.allocateManagedDirectory(
      staged.root,
      staged.name,
      (path) => rename(staged.path, path),
    );
    this.stagedImportWorkspaces.delete(workspaceId);
    await this.store
      .rememberNewWorkspace(publishedPath, data.meta)
      .catch(console.warn);
    return publishedPath;
  }

  /** Insert a validated CLI batch in one workspace transaction, preserving requested citation keys. */
  addCliSources(
    workspaceId: string,
    inputs: Array<SourceInput & { citekey: string }>,
    uploadedPdf?: string,
    displayName?: string,
  ) {
    return this.run(async () => {
      const workspace = this.requireActive(workspaceId);
      this.assertWritable(workspace);
      const draft = new WorkspaceDraft(workspace);
      const keys = new Set(
        workspace.data.sources.map((source) => source.citekey),
      );
      const sources = inputs.map((input) => {
        const citekey = input.citekey;
        if (!isValidCitekey(citekey) || keys.has(citekey))
          throw new Error(`Invalid or duplicate citation key: ${citekey}`);
        keys.add(citekey);
        const source: SourceItem = {
          id: randomUUID(),
          citekey,
          type: 'misc',
          title: input.title,
          authors: [],
          tags: [],
          collectionIds: [],
          attachments: [],
          highlights: [],
          createdAt: now(),
          updatedAt: now(),
        };
        applySourceFields(source, input);
        validateSource(draft.data, source);
        draft.insert(source);
        return source;
      });
      if (uploadedPdf) {
        if (sources.length !== 1)
          throw new Error('A PDF requires a single source.');
        await this.attachments.saveSourceWithAttachment(
          workspace,
          draft,
          sources[0],
          { localFilePath: uploadedPdf, displayName },
        );
      } else {
        await this.commit(workspace, draft, [], {
          mutations: sources.map((source) => ({
            type: 'source:upserted' as const,
            source: structuredClone(source),
          })),
        });
      }
      return structuredClone(sources);
    });
  }

  addSource(input: SourceInput, workspaceId?: string): Promise<SourceItem> {
    return this.run(async () =>
      this.insertSource(
        await this.resolveWorkspace(workspaceId, 'write'),
        input,
      ),
    );
  }

  async matchConnectorSource(
    payload: ConnectorMatchRequest,
  ): Promise<ConnectorMatchResponse> {
    return this.store.runRead(async () => {
      const pendingJob = this.findMatchingPendingJob(
        payload.source,
        payload.workspaceId,
        payload.pageUrl,
      );
      const targetWorkspaceId = payload.workspaceId ?? pendingJob?.workspaceId;
      let workspace: OpenWorkspace;
      try {
        workspace = await this.resolveWorkspace(targetWorkspaceId);
      } catch {
        return { ok: true, status: 'none' };
      }
      if (pendingJob && pendingJob.workspaceId === workspace.data.meta.id) {
        const pendingSource = workspace.data.sources.find(
          (item) => item.id === pendingJob.sourceId,
        );
        if (
          pendingSource &&
          !sourceAttachments(pendingSource).some(
            (file) => file.kind === 'pdf',
          ) &&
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
      const match = connectorMatch(payload.source, workspace.data.sources);
      if (!match) return { ok: true, status: 'none' };
      const existing = workspace.data.sources.find(
        (item) => item.id === match.existingSourceId,
      );
      if (!existing) return { ok: true, status: 'none' };
      return {
        ok: true,
        status: existing.attachments.length
          ? 'exists_with_attachment'
          : 'exists_without_attachment',
        source: structuredClone(existing),
        reason: match.reason,
        confidence: match.confidence,
      };
    });
  }

  async importSource(
    payload: ConnectorImportPayload,
    upload?: { path: string; kind: 'pdf' | 'snapshot' },
  ): Promise<Omit<ConnectorImportResponse, 'ok'>> {
    const workspace = await this.run(async () => {
      const resolved = await this.resolveWorkspace(
        payload.workspaceId,
        'write',
      );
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
        const destination = await workspacePath(
          workspace.path,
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
            const destination = await workspacePath(
              workspace.path,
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
        const parsed = await this.attachments.readPdfMetadata(staged, stem);
        identifiers = {
          ...parsed.options,
          titleIsFallback: thinTitle && parsed.options.titleIsFallback,
        };
        const extractedTitle = parsed.options.titleIsFallback
          ? undefined
          : parsed.fields.title;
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
          const target = await this.resolveWorkspace(
            workspace.data.meta.id,
            'write',
          );
          this.assertWritable(target);
          const draft = new WorkspaceDraft(target);
          const { data } = draft;

          let existing: SourceItem | undefined;
          let pendingJob: PendingBrowserJob | undefined;
          if (payload.pendingJobId) {
            this.prunePendingBrowserJobs();
            const job = this.pendingBrowserJobs.get(payload.pendingJobId);
            existing = data.sources.find((item) => item.id === job?.sourceId);
            if (!job || job.workspaceId !== data.meta.id || !existing) {
              throw new Error(
                'The pending attachment changed. Reopen the connector.',
              );
            }
            if (
              stagedSha256 &&
              job.fulfilledSha256 === stagedSha256 &&
              sourceAttachment(existing, stagedSha256)
            )
              return { source: structuredClone(existing), status: 'upgraded' };
            if (
              sourceAttachments(existing).some((file) => file.kind === 'pdf') ||
              job.generation !==
                this.getSourceGeneration(data.meta.id, existing.id) ||
              job.fingerprint !== sourceIdentityFingerprint(existing)
            ) {
              throw new Error(
                'The pending attachment changed. Reopen the connector.',
              );
            }
            if (staged?.kind !== 'pdf')
              throw new Error(
                attachmentError ?? 'No usable PDF was available.',
              );
            pendingJob = job;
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
                !(isSnapshot && (sameUrl || sameTitle)))
            ) {
              throw new Error(
                'The matched source changed. Reopen the connector.',
              );
            }
            existing = candidateTarget;
          }
          if (!existing && stagedSha256) {
            existing = data.sources.find(
              (candidate) => !!sourceAttachment(candidate, stagedSha256),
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
            existing = draft.update(existing);
            if (
              existing.attachments.length &&
              (!staged || sourceAttachment(existing, staged.sha256))
            ) {
              if (
                payload.collectionId &&
                !existing.collectionIds.includes(payload.collectionId)
              ) {
                existing.collectionIds = [
                  ...existing.collectionIds,
                  payload.collectionId,
                ];
                existing.updatedAt = now();
                validateSource(data, existing);
                await this.sources.saveSourceEdit(target, draft, existing);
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
            await this.attachments.saveSourceWithAttachment(
              target,
              draft,
              existing,
              {},
              stagedToCommit,
            );
            if (pendingJob) {
              pendingJob.fulfilledSha256 = stagedSha256;
              this.pendingBrowserJobs.set(pendingJob.jobId, pendingJob);
            }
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
          // Stage and validate outside the workspace queue, then commit with the source.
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
          void this.consolidate(workspace, source, {
            ...identifiers,
            trustedIdentifier: !!payload.source.doi && !payload.isDirectPdf,
          }).catch(console.warn);
      }
      return {
        workspaceId: workspace.data.meta.id,
        source,
        attachedKind: sourceAttachment(source, stagedSha256)?.kind ?? null,
        status,
        ...(attachmentError ? { attachmentError } : {}),
      };
    } finally {
      if (staged) await rm(staged.path, { force: true });
    }
  }

  private async insertSource(
    workspace: OpenWorkspace,
    input: SourceInput,
    stagedAttachment?: StagedAttachment,
  ): Promise<SourceItem> {
    let ownedStaged = stagedAttachment;
    try {
      const draft = new WorkspaceDraft(workspace);
      const { data } = draft;
      const source: SourceItem = {
        id: randomUUID(),
        citekey: '',
        type: 'misc',
        title: input.title,
        authors: [],
        tags: [],
        collectionIds: [],
        attachments: [],
        highlights: [],
        createdAt: now(),
        updatedAt: now(),
      };
      applySourceFields(source, input);
      validateSource(data, source);
      source.citekey = availableCitekey(source, data.sources);
      draft.insert(source);
      const stagedToCommit = ownedStaged;
      ownedStaged = undefined;
      await this.attachments.saveSourceWithAttachment(
        workspace,
        draft,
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

  bulkSources = this.sources.bulk.bind(this.sources);
  updateSource = this.sources.updateSource.bind(this.sources);

  setSourceRead = this.sources.setSourceRead.bind(this.sources);

  localizeSourceReadBy = this.sources.localizeSourceReadBy.bind(this.sources);

  findDuplicates = this.sources.findDuplicates.bind(this.sources);

  mergeSources = this.sources.mergeSources.bind(this.sources);

  deleteSource = this.sources.deleteSource.bind(this.sources);

  attachFile = this.attachments.attachFile.bind(this.attachments);
  attachFiles = this.attachments.attachFiles.bind(this.attachments);

  changeAttachment = this.attachments.changeAttachment.bind(this.attachments);
  detachAttachment = this.attachments.detachAttachment.bind(this.attachments);

  storePdfPageLabels = this.attachments.storePdfPageLabels.bind(
    this.attachments,
  );

  readPdf = this.attachments.readPdf.bind(this.attachments);

  getReaderManifest = this.attachments.getReaderManifest.bind(this.attachments);

  readReaderSection = this.attachments.readReaderSection.bind(this.attachments);

  searchReaderDocument = this.attachments.searchReaderDocument.bind(
    this.attachments,
  );

  resolveAttachmentPath = this.attachments.resolveAttachmentPath.bind(
    this.attachments,
  );

  prepareExternalAttachmentPath =
    this.attachments.prepareExternalAttachmentPath.bind(this.attachments);

  addHighlight = this.sources.addHighlight.bind(this.sources);

  updateHighlight = this.sources.updateHighlight.bind(this.sources);

  deleteHighlight = this.sources.deleteHighlight.bind(this.sources);

  listNotes = this.notes.listNotes.bind(this.notes);

  isBibliographyStale(): boolean {
    if (!this.active) return false;
    return this.typst.cachedBibliography(this.active) === undefined;
  }

  async deriveBibliography(
    expectedWorkspaceId?: string,
    ifStale = false,
  ): Promise<string> {
    if (ifStale) {
      const cached = await this.store.runRead(() =>
        this.typst.cachedBibliography(this.requireActive(expectedWorkspaceId)),
      );
      if (cached !== undefined) return cached;
    }
    return this.run(() =>
      this.typst.bibliography(this.requireActive(expectedWorkspaceId), ifStale),
    );
  }

  listTypstFiles = this.typst.listTypstFiles.bind(this.typst);

  readNote = this.notes.readNote.bind(this.notes);

  readNoteImage = this.notes.readNoteImage.bind(this.notes);

  importNoteImage = this.notes.importNoteImage.bind(this.notes);

  readTypstFile = this.typst.readTypstFile.bind(this.typst);

  createNote = this.notes.createNote.bind(this.notes);

  writeNote = this.notes.writeNote.bind(this.notes);

  appendNote = this.notes.appendNote.bind(this.notes);

  updateNoteCollections = this.notes.updateNoteCollections.bind(this.notes);

  createTypstFile = this.typst.createTypstFile.bind(this.typst);

  writeTypstFile = this.typst.writeTypstFile.bind(this.typst);

  renameNote = this.notes.renameNote.bind(this.notes);

  deleteNote = this.notes.deleteNote.bind(this.notes);

  resolveNotePath = this.notes.resolveNotePath.bind(this.notes);

  createTypstFolder = this.typst.createTypstFolder.bind(this.typst);

  readTypstAsset = this.typst.readTypstAsset.bind(this.typst);

  resolveTypstPath = this.typst.resolveTypstPath.bind(this.typst);

  moveTypstEntry = this.typst.moveTypstEntry.bind(this.typst);

  renameTypstFile = this.typst.renameTypstFile.bind(this.typst);

  deleteTypstFile = this.typst.deleteTypstFile.bind(this.typst);

  importTypstImage = this.typst.importTypstImage.bind(this.typst);

  importTypstFiles = this.typst.importTypstFiles.bind(this.typst);
}
