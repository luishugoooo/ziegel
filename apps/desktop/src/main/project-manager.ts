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
  type ProjectData,
  type ProjectRegistryEntry,
  resolveIdentifierOrUrl,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  sourceIdentifiers,
  sourceOpenUrl,
} from '@ziegel/shared';
import { watch } from 'chokidar';
import type {
  CollectionInput,
  CopySourcesFromProjectInput,
  CopySourcesFromProjectResult,
  ImportAttachmentOptions,
  NoteUpdatedEvent,
  PdfFetchStatusEvent,
  ProjectChangeEvent,
  ProjectMutationOrigin,
  ProjectSnapshot,
  PromoteGraphNodeInput,
  PromoteGraphNodeResult,
  SourceFields,
  SourceInput,
  SourceUpgradedEvent,
} from '../shared/ipc';
import type { NoscoService } from './nosco-service';
import { type DnsLookup, discoverPdfUrlFromLandingPage } from './pdf-download';
import {
  AttachmentStore,
  type StagedAttachment,
  stageAttachment,
} from './project/attachment-store';
import {
  type BulkImportBatchInput,
  type BulkImportOptions,
  type BulkImportResult,
  bulkImportIntoProject,
} from './project/import-planner';
import { NoteService } from './project/note-service';
import { copySourcesFromProject } from './project/source-copy';
import {
  applySourceFields,
  availableCitekey,
  editableSourceKeys,
  mergeMissingMetadata,
  SourceService,
  sourceFields,
  sourceIdentityFingerprint,
  validateSource,
} from './project/source-service';
import type {
  ProjectMutationObserver,
  ProjectMutationPayload,
  SyncProjectionUpdate,
} from './project-events';
import {
  atomicWrite,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  projectPath,
  recoverProjectFiles,
} from './project-files';
import { readBoundedSnapshotBytes } from './publications';

export type {
  BulkImportBatchInput,
  BulkImportCollectionInput,
  BulkImportResult,
  BulkImportSourceInput,
  BulkImportStandaloneNoteInput,
} from './project/import-planner';
export { slugifyProjectName } from './project/project-store';

import {
  bibFieldsChanged,
  ensureProjectAgentsMd,
  findById,
  json,
  mapWithConcurrency,
  now,
  type OpenProject,
  type ProjectCommands,
  type ProjectCommitOptions,
  ProjectDraft,
  ProjectStore,
  projectFileData,
  requiredName,
  sortedUniqueIds,
} from './project/project-store';
import { type TypstEntries, TypstWorkspace } from './project/typst-service';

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
  onProjectChange?: (event: ProjectChangeEvent) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
  onTypstFilesCreated?: (
    projectId: string,
    projectPath: string,
    absolutePaths: string[],
  ) => void;
}

interface ProjectListener {
  onProjectChange?: (
    event: ProjectChangeEvent,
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
};

export class ProjectManager {
  private active?: OpenProject;
  private stopTypstWatcher?: () => void;
  private externalWatcherManaged = false;
  private activating = false;
  private publishedTypstEntries?: TypstEntries;
  private readonly store = new ProjectStore({
    registryDir: () => this.options.registryDir,
    getProjectsDir: () => this.options.getProjectsDir?.(),
  });
  private readonly listeners = new Set<ProjectListener>();
  private readonly mutationObservers = new Set<ProjectMutationObserver>();
  private readonly commands: ProjectCommands = {
    run: (work) => this.run(work),
    runRead: (work) => this.store.runRead(work),
    active: (expectedProjectId) => this.requireActive(expectedProjectId),
    current: () => this.active,
    assertWritable: (project) => this.assertWritable(project),
    isWritable: (project) => this.isWritable(project),
    commit: (project, draft, files, options) =>
      this.commit(project, draft, files, options),
    notifyNote: (project, path, content) =>
      this.notifyNote(project, path, content),
    typstFilesCreated: (project, paths) =>
      this.deliver(() =>
        this.options.onTypstFilesCreated?.(
          project.data.meta.id,
          project.path,
          paths,
        ),
      ),
    bumpSourceGeneration: (projectId, sourceId) =>
      this.bumpSourceGeneration(projectId, sourceId),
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
    ensureAvailable: async (projectPath, attachmentPath) => {
      for (const observer of this.mutationObservers)
        await observer.ensureAttachmentAvailable?.(projectPath, attachmentPath);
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
  private readonly stagedImportProjects = new Map<
    string,
    { root: string; path: string; name: string }
  >();
  private readonly pendingBrowserJobs = new Map<string, PendingBrowserJob>();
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
          ? await this.typst.entries(project)
          : await this.typst.refreshFiles(project, previous, filtered);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      this.publishedTypstEntries = entries;
      this.publish({
        projectId,
        activeProjectId: projectId,
        revision: this.store.nextRevision(projectId),
        kind: 'delta',
        typstChanged: true,
        typstEntries: entries,
      });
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
      const previous = project.data;
      if (update.reloadFromDisk) {
        const reloaded = await this.store.load(project.path);
        if (reloaded.data.meta.id !== projectId) return;
        project.data = reloaded.data;
        project.bibVersion++;
        this.notes.reset();
        this.publishSnapshot(
          project,
          await this.snapshot(project),
          'sync',
          update.updatedPdfHashes,
        );
      } else {
        const next = update.data ?? previous;
        const metadataChanged =
          next !== previous &&
          !isDeepStrictEqual(projectFileData(previous), projectFileData(next));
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
        const mutations: ProjectMutationPayload[] = [];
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
          project.data = next;
          if (bibChanged) project.bibVersion++;
          await this.publishCommit(
            project,
            mutations,
            { upsertedSources, deletedSourceIds, metadataChanged },
            { origin: 'sync', updatedPdfHashes: update.updatedPdfHashes },
            previous,
          );
        }
      }
      if (update.updatedNotes?.length) {
        for (const note of update.updatedNotes) {
          this.notifyNote(project, note.path, note.content, 'sync');
        }
      }
    });
  }

  private get wantsProjectUpdates() {
    return this.options.onProjectChange || this.listeners.size > 0;
  }

  constructor(private readonly options: ProjectManagerOptions) {}

  private run<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.store.run(operation);
  }

  private requireActive(expectedProjectId?: string): OpenProject {
    if (!this.active) throw new Error('Open a project first.');
    if (expectedProjectId && expectedProjectId !== this.active.data.meta.id)
      throw new Error('The active project has changed.');
    return this.active;
  }

  private async snapshot(
    project: OpenProject,
    entries?: TypstEntries,
  ): Promise<ProjectSnapshot> {
    const [notes, typst] = await Promise.all([
      this.notes.current(project) ??
        this.notes.list(project, project === this.active),
      entries ?? this.typst.entries(project),
    ]);
    return {
      project: structuredClone(project.data),
      path: project.path,
      revision: this.store.revision(project.data.meta.id),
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
          ? await this.typst.entries(project)
          : await this.typst.refreshFiles(project, previous, batch);
      if (previous === entries || isDeepStrictEqual(previous, entries)) return;
      await this.run(async () => {
        if (this.stopTypstWatcher !== stop || !this.wantsProjectUpdates) return;
        if (this.publishedTypstEntries !== previous) {
          // A project command published newer state while the scan was running.
          scanTree ||= fullScan;
          for (const path of batch) paths.add(path);
          return;
        }
        const projectId = project.data.meta.id;
        this.publishedTypstEntries = entries;
        this.publish({
          projectId,
          activeProjectId: projectId,
          revision: this.store.nextRevision(projectId),
          kind: 'delta',
          typstChanged: true,
          typstEntries: entries,
        });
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

  private publishClosed(previous: OpenProject | undefined) {
    this.publishedTypstEntries = undefined;
    if (!previous) return;
    const projectId = previous.data.meta.id;
    this.publish({
      projectId,
      activeProjectId: null,
      revision: this.store.nextRevision(projectId),
      kind: 'closed',
      snapshot: null,
    });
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
    this.deliver(() => this.options.onNoteUpdated?.(event));
    for (const listener of this.listeners)
      this.deliver(() => listener.onNoteUpdated?.(event));
  }

  private deliver(callback: () => void) {
    try {
      void Promise.resolve(callback()).catch((error: unknown) =>
        console.warn('Ziegel project listener:', error),
      );
    } catch (error) {
      console.warn('Ziegel project listener:', error);
    }
  }

  private publish(
    event: ProjectChangeEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    this.deliver(() => this.options.onProjectChange?.(event));
    for (const listener of this.listeners)
      this.deliver(() => listener.onProjectChange?.(event, updatedPdfHashes));
  }

  private publishSnapshot(
    project: OpenProject,
    snapshot: ProjectSnapshot,
    origin?: ProjectMutationOrigin,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    const projectId = project.data.meta.id;
    this.publishedTypstEntries = {
      typstFiles: snapshot.typstFiles,
      typstAssets: snapshot.typstAssets,
      typstFolders: snapshot.typstFolders,
    };
    snapshot.revision = this.store.nextRevision(projectId);
    this.publish(
      {
        projectId,
        activeProjectId: this.active?.data.meta.id ?? null,
        revision: snapshot.revision,
        kind: 'activated',
        snapshot,
        origin,
      },
      updatedPdfHashes,
    );
  }

  private async publishCommit(
    project: OpenProject,
    mutations: ProjectMutationPayload[],
    scope: {
      upsertedSources: SourceItem[];
      deletedSourceIds: string[];
      metadataChanged: boolean;
    },
    changes?: {
      origin?: ProjectMutationOrigin;
      updatedPdfHashes?: ReadonlySet<string>;
    },
    previous?: ProjectData,
  ) {
    const projectId = project.data.meta.id;
    const revision = this.store.nextRevision(projectId);
    if (project !== this.active) {
      this.publish({
        projectId,
        activeProjectId: this.active?.data.meta.id ?? null,
        kind: 'delta',
        revision,
        upsertedSources: structuredClone(scope.upsertedSources),
        deletedSourceIds: scope.deletedSourceIds,
        collectionsChanged: scope.metadataChanged,
        metadata: scope.metadataChanged
          ? structuredClone(projectFileData(project.data))
          : undefined,
      });

      return;
    }
    const noteWrites = new Map<string, string | undefined>();
    const deletedNotePaths = new Set<string>();
    const renamedPaths: NonNullable<ProjectChangeEvent['renamedPaths']> = [];
    const updatedTypstFiles: NonNullable<
      ProjectChangeEvent['updatedTypstFiles']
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
        case 'project:bulkImported':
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
        ...Object.keys(project.data.noteCollectionIds),
      ])) {
        if (
          !isDeepStrictEqual(
            previous.noteCollectionIds[path],
            project.data.noteCollectionIds[path],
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
            return await this.notes.summary(project, path, content);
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
            ? await this.typst.refreshFiles(project, current, typstPaths)
            : await this.typst.entries(project);
        this.publishedTypstEntries = entries;
      } catch (error) {
        console.warn('Ziegel could not refresh Typst summaries:', error);
      }
    }
    const upsertedSources = new Map(
      scope.upsertedSources.map((source) => [source.id, source]),
    );
    if (changes?.updatedPdfHashes?.size) {
      for (const source of project.data.sources) {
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
        projectId,
        activeProjectId: projectId,
        revision,
        upsertedSources: structuredClone([...upsertedSources.values()]),
        deletedSourceIds: scope.deletedSourceIds,
        upsertedNotes,
        deletedNotePaths: [...deletedNotePaths],
        collectionsChanged: scope.metadataChanged,
        metadata: scope.metadataChanged
          ? structuredClone(projectFileData(project.data))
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
    project: OpenProject,
    draft: ProjectDraft,
    files: FileChange[] = [],
    changes?: ProjectCommitOptions,
  ) {
    this.assertWritable(project);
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
    const cacheDir = join(project.path, '.ziegel', 'cache') + sep;
    const projectFiles = pending.filter(
      ({ path }) => !path.startsWith(cacheDir),
    );
    let synced = false;
    for (const observer of this.mutationObservers) {
      if (
        await observer.commit?.(
          {
            projectId: data.meta.id,
            projectPath: project.path,
            mutations,
            files: projectFiles,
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
      const auxiliaryFiles = pending.filter(({ path }) =>
        path.startsWith(cacheDir),
      );
      await commitFiles(project.path, auxiliaryFiles).catch(console.warn);
    } else if (changes?.writePlain) await changes.writePlain();
    else await commitFiles(project.path, pending);
    const previous = project.data;
    let bibChanged = draft.deletions.size > 0;
    if (!bibChanged && draft.upserts.size > 0) {
      for (const [id, source] of draft.upserts) {
        if (bibFieldsChanged(draft.previousSources.get(id), source)) {
          bibChanged = true;
          break;
        }
      }
    }
    project.data = data;
    if (bibChanged) project.bibVersion++;
    for (const mutation of mutations)
      await this.emitMutation(project, mutation);
    await this.publishCommit(project, mutations, scope, changes, previous);
  }

  createProject(path: string, name: string): Promise<ProjectSnapshot> {
    return this.run(() => this.create(path, requiredName(name)));
  }

  createManagedProject(name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const projectName = requiredName(name);
      const root = await this.store.ensureManagedRoot();
      const path = await this.store.allocateManagedDirectory(
        root,
        projectName,
        mkdir,
      );
      return this.create(path, projectName);
    });
  }

  stageManagedImportProject(
    name: string,
  ): Promise<{ id: string; path: string }> {
    return this.run(async () => {
      const projectName = requiredName(name);
      const root = await this.store.ensureManagedRoot();
      const stagingRoot = join(root, '.ziegel-imports');
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
      if ((await realpath(stagingRoot)) !== stagingRoot)
        throw new Error('Invalid managed import directory.');
      const path = await mkdtemp(join(stagingRoot, 'project-'));
      try {
        const project = await this.store.createUnactivated(
          path,
          projectName,
          false,
        );
        const id = project.data.meta.id;
        this.stagedImportProjects.set(id, { root, path, name: projectName });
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

  discardManagedImportProject(projectId: string): Promise<void> {
    return this.run(async () => {
      const project = this.stagedImportProjects.get(projectId);
      if (!project) return;
      await rm(project.path, { recursive: true, force: true });
      this.stagedImportProjects.delete(projectId);
    });
  }

  private async resolveImportProject(projectId: string): Promise<OpenProject> {
    const staged = this.stagedImportProjects.get(projectId);
    return staged
      ? this.store.load(staged.path)
      : this.resolveProject(projectId);
  }

  private async create(path: string, projectName: string) {
    const project = await this.store.createUnactivated(path, projectName);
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
        this.notes.reset();
        await this.emitMutation(previous, { type: 'project:closed' });
      }
      this.active = project;
      if (project !== previous) this.notes.reset();
      let snapshot: ProjectSnapshot;
      try {
        snapshot = await this.snapshot(project);
        if (remember) {
          await atomicWrite(
            this.store.registryPath,
            await this.store.registryWithProject(
              project.path,
              project.data.meta,
            ),
          );
        }
      } catch (error) {
        this.active = previous;
        this.notes.reset();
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
          data: snapshot.project,
        });
        if (this.isWritable(project)) {
          await ensureProjectAgentsMd(project.path, {
            createIfMissing: false,
          }).catch((error) =>
            console.warn('Could not refresh project AGENTS.md:', error),
          );
        }
      }
      if (
        !this.externalWatcherManaged &&
        (!isSameProject || !this.stopTypstWatcher)
      ) {
        this.watchTypstWorkspace(project);
      }
      this.publishSnapshot(project, snapshot);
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

  reopenLastProject(projectId?: string): Promise<ProjectSnapshot | null> {
    return this.run(async () => {
      const targetId = projectId ?? (await this.store.registry())[0]?.id;
      if (!targetId) return null;
      return this.activate(await this.resolveProject(targetId, true));
    });
  }

  private async loadForOpening(
    path: string,
    projectId?: string,
  ): Promise<OpenProject> {
    const root = await realpath(path);
    await recoverProjectFiles(root);
    const current = this.active?.path === root ? this.active : undefined;
    for (const observer of this.mutationObservers) {
      const outcome = await observer.onProjectOpening?.({
        projectId,
        projectPath: root,
        currentData: current?.data,
      });
      if (outcome?.data) {
        if (current && current.data === outcome.data) return current;
        return { path: root, data: outcome.data, bibVersion: 0 };
      }
    }
    return this.store.load(root);
  }

  private async resolveProject(
    projectId?: string,
    opening = false,
  ): Promise<OpenProject> {
    if (!projectId || this.active?.data.meta.id === projectId)
      return this.requireActive();
    const entry = (await this.store.registry()).find(
      ({ id }) => id === projectId,
    );
    let project: OpenProject | undefined;
    let loadError: unknown;
    if (entry) {
      try {
        project = await (opening
          ? this.loadForOpening(entry.path, projectId)
          : this.store.load(entry.path));
        if (project.data.meta.id === projectId) return project;
      } catch (error) {
        loadError = error;
      }
    }
    const discovered = (await this.store.discoverManagedProjects()).find(
      ({ data }) => data.meta.id === projectId,
    );
    if (discovered)
      return opening
        ? this.loadForOpening(discovered.path, projectId)
        : this.store.load(discovered.path);
    if (project) throw new Error('The project in this folder has changed.');
    if (loadError && !isMissing(loadError)) throw loadError;
    throw new Error('Recent project not found.');
  }

  getActiveProject(): Promise<ProjectSnapshot | null> {
    return this.store.runRead(() =>
      this.active
        ? this.snapshot(this.active, this.publishedTypstEntries)
        : null,
    );
  }

  getActivePath(): Promise<string> {
    return this.store.runRead(() => this.requireActive().path);
  }

  getLastOpenedProjectId(): Promise<string | undefined> {
    return this.store.runRead(async () => (await this.store.registry())[0]?.id);
  }

  listRecentProjects(): Promise<ProjectRegistryEntry[]> {
    return this.store.runRead(() => this.store.mergedRegistry());
  }

  renameProject(name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const project = this.requireActive();
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      data.meta.name = requiredName(name);
      const registry = await this.store.registryWithProject(
        project.path,
        data.meta,
      );
      await this.commit(project, draft, [], {
        mutations: [{ type: 'project:renamed', name: data.meta.name }],
      });
      await atomicWrite(this.store.registryPath, registry).catch(console.warn);
      return this.snapshot(project, this.publishedTypstEntries);
    });
  }

  closeProject(): Promise<void> {
    return this.run(async () => {
      const previous = this.active;
      this.stopTypstWatcher?.();
      this.active = undefined;
      this.notes.reset();
      if (previous) {
        await this.emitMutation(previous, { type: 'project:closed' });
      }
      this.publishClosed(previous);
    });
  }

  forgetProject(projectId: string): Promise<void> {
    return this.run(async () => {
      const entries = await this.store.registry();
      await atomicWrite(
        this.store.registryPath,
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
      const entries = (await this.store.registry()).filter(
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
        this.notes.reset();
        this.publishClosed(activeBeforeDelete);
      }
      await atomicWrite(this.store.registryPath, json(entries));
      for (const observer of this.mutationObservers) {
        try {
          await observer.onProjectDeleted?.(projectId);
        } catch (error) {
          console.warn('Project deletion observer failed:', error);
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
        await this.store.mergedRegistryWithProjects();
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
      const otherEntries = entries.filter(
        (entry) => entry.id !== this.active?.data.meta.id,
      );
      const loadedOthers = await mapWithConcurrency(
        otherEntries,
        16,
        async (entry) => {
          const project =
            discoveredById.get(entry.id) ??
            (await this.store.load(entry.path, false).catch(() => undefined));
          if (project?.data.meta.id !== entry.id) return undefined;
          return {
            id: entry.id,
            name: project.data.meta.name,
            path: project.path,
            collections: project.data.collections.map(({ id, name }) => ({
              id,
              name,
            })),
          };
        },
      );
      for (const project of loadedOthers) {
        if (project) projects.push(project);
      }
      return {
        ok,
        app: 'ziegel',
        version,
        authenticated: true,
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

  addCollection(
    input: CollectionInput,
    projectId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      this.validateParent(data.collections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.collections.push(collection);
      await this.commit(project, draft, [], {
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
    projectId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const collection = findById(data.collections, id, 'Collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.collections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.commit(project, draft, [], {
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

  deleteCollection(id: string, projectId?: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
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
      await this.commit(project, draft, [], {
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
    projectId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      this.validateParent(data.noteCollections, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.noteCollections.push(collection);
      await this.commit(project, draft, [], {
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
    projectId?: string,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const collection = findById(data.noteCollections, id, 'Note collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data.noteCollections, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.commit(project, draft, [], {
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

  deleteNoteCollection(id: string, projectId?: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const collection = findById(data.noteCollections, id, 'Note collection');
      data.noteCollections = data.noteCollections.filter(
        (entry) => entry.id !== id,
      );
      for (const child of data.noteCollections)
        if (child.parentId === id) child.parentId = collection.parentId;
      this.removeNoteCollectionRefs(data, id);
      await this.commit(project, draft, [], {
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
          if (this.active !== project)
            throw new Error('The active project has changed.');
          this.assertWritable(project);
          if (options.replaceSourceId) {
            const draft = new ProjectDraft(project);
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
              project,
              draft,
              source,
              { localFilePath },
              stagedToCommit,
            );
            return { status: 'upgraded', source: structuredClone(source) };
          }
          if (!options.forceDuplicate) {
            const exact = project.data.sources.find(
              (source) => !!sourceAttachment(source, attachmentSha256),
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
                !existing.attachments.length &&
                match.kind === 'duplicate' &&
                (match.confidence === 'exact' || match.confidence === 'high')
              ) {
                const draft = new ProjectDraft(project);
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
                  project,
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
      const project = this.requireActive();
      const source = await this.insertSource(project, {
        ...input,
        localFilePath: undefined,
      });
      return {
        project,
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
  ): Promise<PromoteGraphNodeResult> {
    const outcome = await this.run(async () => {
      const project = this.requireActive(input.projectId);
      const sources = project.data.sources;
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
          const draft = new ProjectDraft(project);
          const { data } = draft;
          const updated = draft.update(
            findById(data.sources, existing.id, 'Source'),
          );
          updated.openAlexId = openAlexId;
          updated.updatedAt = now();
          await this.sources.saveSourceEdit(project, draft, updated);
          source = updated;
        }
        return {
          project,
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
      const source = await this.insertSource(project, {
        ...fields,
        pdfUrl: undefined,
        localFilePath: undefined,
      });
      return {
        project,
        source,
        created: true as const,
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
        project,
        source: structuredClone(source),
      };
    });
    if (sourceAttachments(target.source).some((file) => file.kind === 'pdf')) {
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
      this.deliver(() => this.options.onPdfFetchStatus?.(event));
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
            if (
              !current ||
              sourceAttachments(current).some((file) => file.kind === 'pdf')
            )
              return false;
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
              const verified = verifyStagedPdfForSource(
                await this.attachments.inspectStagedPdf(staged),
                working,
              );
              if (!verified) return 'failed';

              const committed = await this.run(async () => {
                const targetProject =
                  this.active?.path === project.path &&
                  this.active.data.meta.id === projectId
                    ? this.active
                    : await this.store
                        .load(project.path)
                        .catch(() => undefined);
                if (!targetProject || targetProject.data.meta.id !== projectId)
                  return false;
                const draft = new ProjectDraft(targetProject);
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
                  targetProject,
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
        this.active?.path === project.path &&
        this.active.data.meta.id === project.data.meta.id
          ? this.active
          : await this.store.load(project.path).catch(() => undefined);
      if (!target || target.data.meta.id !== project.data.meta.id)
        return { ...result, upgraded: false };
      const draft = new ProjectDraft(target);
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
          projectId: data.meta.id,
          source: structuredClone(source),
          provider: result.provider ?? 'metadata',
        }),
      );
      return { ...result, source: structuredClone(source) };
    });
  }

  getActiveProjectLocation() {
    return this.store.runRead(() =>
      this.active
        ? { projectId: this.active.data.meta.id, path: this.active.path }
        : null,
    );
  }

  getActiveProjectContext() {
    return this.store.runRead(() =>
      this.active
        ? {
            projectId: this.active.data.meta.id,
            path: this.active.path,
            sources: structuredClone(this.active.data.sources),
          }
        : null,
    );
  }

  /** Read-only active project view for trusted internal main-process services (no deep clone). */
  getActiveProjectReadonly() {
    return this.store.runRead(() =>
      this.active
        ? {
            projectId: this.active.data.meta.id,
            path: this.active.path,
            sources: this.active.data.sources as readonly SourceItem[],
          }
        : null,
    );
  }

  listProjectSources(projectId: string): Promise<SourceItem[]> {
    return this.store.runRead(async () =>
      structuredClone((await this.resolveProject(projectId)).data.sources),
    );
  }

  copySourcesFromProject(
    input: CopySourcesFromProjectInput,
  ): Promise<CopySourcesFromProjectResult> {
    return copySourcesFromProject(
      this.commands,
      {
        resolve: (id) => this.resolveProject(id),
        ensureAvailable: async (projectPath, attachmentPath) => {
          for (const observer of this.mutationObservers)
            await observer.ensureAttachmentAvailable?.(
              projectPath,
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
   * highlights/freehand ink, and notes into a target project.
   *
   * Heavy attachment staging and annotation anchoring run outside the global
   * `ProjectManager` queue so UI actions stay responsive; the target project is
   * revalidated (including `requireActive` and Sync `assertWritable`) immediately
   * before committing atomically with a single `project:bulkImported` Sync delta.
   */
  bulkImportIntoProject(
    projectId: string,
    batch: BulkImportBatchInput,
    options?: BulkImportOptions,
  ): Promise<BulkImportResult> {
    return bulkImportIntoProject(
      {
        run: (work) => this.run(work),
        resolveTarget: (id, requireActive) =>
          requireActive
            ? Promise.resolve(this.requireActive(id))
            : this.resolveImportProject(id),
        assertWritable: (project) => this.assertWritable(project),
        isActive: (project) => this.active === project,
        commit: (project, draft, files, mutations) =>
          this.commit(project, draft, files, { mutations }),
        notifyNote: (project, path, content) =>
          this.notifyNote(project, path, content),
        notifyPdf: (id, sourceId) =>
          this.deliver(() => this.options.onPdfAttached?.(id, sourceId)),
        publishStagedProject: (id, target, data) =>
          this.publishStagedProject(id, target, data),
      },
      projectId,
      batch,
      options,
    );
  }

  private async publishStagedProject(
    projectId: string,
    target: OpenProject,
    data: ProjectData,
  ) {
    const staged = this.stagedImportProjects.get(projectId);
    if (!staged) return target.path;
    const publishedPath = await this.store.allocateManagedDirectory(
      staged.root,
      staged.name,
      (path) => rename(staged.path, path),
    );
    this.stagedImportProjects.delete(projectId);
    await this.store
      .rememberNewProject(publishedPath, data.meta)
      .catch(console.warn);
    return publishedPath;
  }

  /** Insert a validated CLI batch in one project transaction, preserving requested citation keys. */
  addCliSources(
    projectId: string,
    inputs: Array<SourceInput & { citekey: string }>,
    uploadedPdf?: string,
    displayName?: string,
  ) {
    return this.run(async () => {
      const project = this.requireActive(projectId);
      this.assertWritable(project);
      const draft = new ProjectDraft(project);
      const keys = new Set(
        project.data.sources.map((source) => source.citekey),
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
          project,
          draft,
          sources[0],
          { localFilePath: uploadedPdf, displayName },
        );
      } else {
        await this.commit(project, draft, [], {
          mutations: sources.map((source) => ({
            type: 'source:upserted' as const,
            source: structuredClone(source),
          })),
        });
      }
      return structuredClone(sources);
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
    return this.store.runRead(async () => {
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
      const match = connectorMatch(payload.source, project.data.sources);
      if (!match) return { ok: true, status: 'none' };
      const existing = project.data.sources.find(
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
          const target = await this.resolveProject(project.data.meta.id);
          this.assertWritable(target);
          const draft = new ProjectDraft(target);
          const { data } = draft;

          let existing: SourceItem | undefined;
          let pendingJob: PendingBrowserJob | undefined;
          if (payload.pendingJobId) {
            this.prunePendingBrowserJobs();
            const job = this.pendingBrowserJobs.get(payload.pendingJobId);
            existing = data.sources.find((item) => item.id === job?.sourceId);
            if (!job || job.projectId !== data.meta.id || !existing) {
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
        projectId: project.data.meta.id,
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
    project: OpenProject,
    input: SourceInput,
    stagedAttachment?: StagedAttachment,
  ): Promise<SourceItem> {
    let ownedStaged = stagedAttachment;
    try {
      const draft = new ProjectDraft(project);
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
        project,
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
    expectedProjectId?: string,
    ifStale = false,
  ): Promise<string> {
    if (ifStale) {
      const cached = await this.store.runRead(() =>
        this.typst.cachedBibliography(this.requireActive(expectedProjectId)),
      );
      if (cached !== undefined) return cached;
    }
    return this.run(() =>
      this.typst.bibliography(this.requireActive(expectedProjectId), ifStale),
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
