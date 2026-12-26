import { setTimeout as delay } from 'node:timers/promises';
import {
  buildSourceEmbeddingPassages,
  EMBEDDING_DIMENSION,
  EMBEDDING_MIN_SCORE,
  EMBEDDING_MODEL_ID,
  type EmbeddingPassage,
  type EmbeddingZone,
  fitEmbeddingQuery,
  type SemanticPdfIndex,
  type SourceItem,
  truncateAndNormalizeEmbedding,
} from '@ziegel/shared';
import type {
  EmbeddingsAvailability,
  EmbeddingsHardwareCheck,
  EmbeddingsIndexStatus,
  ProjectChangeEvent,
  SemanticVectorSearchHit,
  SemanticVectorSearchRequest,
} from '../shared/ipc';
import { searchDocuments, searchLocation } from './attachment-search';
import {
  commitSourceEmbedding,
  computeEmbeddingFingerprint,
  computeSourceEmbeddingInputDigest,
  type EmbeddingManifest,
  type EmbeddingManifestEntry,
  type EmbeddingManifestPassage,
  matchesEmbeddingShard,
  pruneUnusedShards,
  readEmbeddingManifest,
  readShard,
} from './embedding-cache';
import { checkEmbeddingsHardware } from './hardware-probe';
import type { LlamaEmbeddingsRuntime } from './llama-embeddings-runtime';
import { mapWithConcurrency } from './project/project-store';
import type { ProjectManager } from './project-manager';
import type { SettingsStore } from './settings-store';
import {
  DEFAULT_TOOLCHAIN_MANIFEST,
  type ToolchainManager,
} from './toolchain-manager';
import type {
  VectorPassageMeta,
  VectorSearchClient,
} from './vector-search-client';

const DEFAULT_BATCH_SIZE = 4;
const DEFAULT_YIELD_DELAY_MS = 50;
const DEFAULT_SEARCH_LIMIT = 12;
const DEFAULT_MIN_SCORE = EMBEDDING_MIN_SCORE;

type ProjectManagerLike = Pick<
  ProjectManager,
  'addListener' | 'getActiveProjectContext' | 'getActiveProjectLocation'
>;
type SettingsStoreLike = Pick<SettingsStore, 'get' | 'update'>;
type ToolchainManagerLike = Pick<
  ToolchainManager,
  'getInstalledEmbeddingsServerBinary' | 'getInstalledEmbeddingsModel'
> & {
  getEmbeddingsRuntimeVersion?: () => string;
  getEmbeddingsModelId?: () => string;
};
type RuntimeLike = Pick<
  LlamaEmbeddingsRuntime,
  'probe' | 'embed' | 'countTokens' | 'stop' | 'dispose'
>;
type WorkerLike = Pick<
  VectorSearchClient,
  'setSource' | 'removeSource' | 'search' | 'reset' | 'dispose'
> & {
  onCrash?: VectorSearchClient['onCrash'];
};

export interface EmbeddingIndexServiceOptions {
  projects: ProjectManagerLike;
  settings: SettingsStoreLike;
  toolchains: ToolchainManagerLike;
  runtime: RuntimeLike;
  worker: WorkerLike;
  readCachedPdfIndex: (
    projectRoot: string,
    sha256: string,
  ) => Promise<SemanticPdfIndex | null>;
  isNoscoBusy?: () => boolean;
  userDataDir: string;
  checkHardware?: typeof checkEmbeddingsHardware;
  onStatusUpdated?: (status: EmbeddingsAvailability) => void;
  batchSize?: number;
  yieldDelayMs?: number;
}

interface ProbeCache {
  binaryPath: string;
  modelPath: string;
  ok: boolean;
  backend?: 'cpu' | 'metal' | 'vulkan' | 'cuda';
  probeLatencyMs?: number;
  error?: string;
}

interface ActiveProjectState {
  projectId: string;
  path: string;
  sources: Map<string, SourceItem>;
  sourceRevisions: Map<string, number>;
  passageCounts: Map<string, number>;
}

interface Session {
  project?: ActiveProjectState;
  controller: AbortController;
  queue: Map<string, PreparedSource | 'reindex' | null>;
  reset?: Promise<void>;
  warm?: Promise<void>;
  drain?: Promise<void>;
  ready: boolean;
  pruneAfterDrain: boolean;
  state: EmbeddingsIndexStatus['state'];
  error?: string;
}

interface PreparedSource {
  source: SourceItem;
  pdfIndex: SemanticPdfIndex | null;
  inputDigest: string;
}

interface ResolvedSource {
  entry: EmbeddingManifestEntry | null;
  vectors: Float32Array | null;
  commit: boolean;
}

interface CachedEnvironment {
  installed: boolean;
  enabled: boolean;
  binaryFound: boolean;
  modelFound: boolean;
  binaryPath?: string;
  modelPath?: string;
  hardware: EmbeddingsHardwareCheck;
}

function isEmbeddingZone(zone: string): zone is EmbeddingZone {
  return zone === 'abstract' || zone === 'body' || zone === 'caption';
}

function toVectorMeta(
  source: SourceItem,
  passages: readonly EmbeddingManifestPassage[],
): VectorPassageMeta[] {
  return passages.map((passage) => ({
    id: `${source.id}:${passage.passageKey}`,
    sourceId: source.id,
    zone: passage.zone,
    lexicalIds: passage.lexicalIds,
    title: source.title,
    section: passage.section,
    page: passage.page,
    snippet: passage.snippet,
  }));
}

function passageKeys(
  passages: readonly Pick<EmbeddingPassage, 'passageKey'>[],
): string[] {
  return passages.map((passage) => passage.passageKey);
}

function pdfSha256Of(source: SourceItem): string | undefined {
  const primary = source.attachments[0];
  return primary?.kind === 'pdf' ? primary.sha256 : undefined;
}

function toManifestEntry(
  fingerprint: string,
  inputDigest: string,
  source: SourceItem,
  passages: readonly EmbeddingPassage[],
): EmbeddingManifestEntry {
  const pdfSha256 = pdfSha256Of(source);
  return {
    fingerprint,
    inputDigest,
    ...(pdfSha256 ? { pdfSha256 } : {}),
    updatedAt: new Date().toISOString(),
    passages: passages.map((passage, row) => ({
      row,
      passageKey: passage.passageKey,
      lexicalIds: passage.lexicalIds,
      zone: passage.zone,
      title: passage.title,
      section: passage.section,
      page: passage.page,
      snippet: passage.snippet,
    })),
  };
}

export class EmbeddingIndexService {
  private readonly batchSize: number;
  private readonly yieldDelayMs: number;
  private readonly checkHardware: typeof checkEmbeddingsHardware;
  private readonly unsubscribeProjects: () => void;
  private readonly unsubscribeWorkerCrash?: () => void;

  private disposed = false;
  private suspended = false;
  private session: Session = {
    controller: new AbortController(),
    queue: new Map(),
    ready: false,
    pruneAfterDrain: false,
    state: 'idle',
  };
  private probeCache?: ProbeCache;
  private probeInFlight?: {
    binaryPath: string;
    modelPath: string;
    controller: AbortController;
    promise: Promise<ProbeCache>;
  };
  private lastEnv?: CachedEnvironment;
  private readonly pendingTasks = new Set<Promise<void>>();
  private workerChain: Promise<void> = Promise.resolve();

  private readonly activeSearches = new Map<string, AbortController>();
  private foregroundPending = 0;
  private readonly foregroundIdleWaiters = new Set<() => void>();

  constructor(private readonly options: EmbeddingIndexServiceOptions) {
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.yieldDelayMs = Math.max(
      5,
      options.yieldDelayMs ?? DEFAULT_YIELD_DELAY_MS,
    );
    this.checkHardware = options.checkHardware ?? checkEmbeddingsHardware;
    this.unsubscribeProjects = options.projects.addListener({
      onProjectChange: (event, updatedPdfHashes) => {
        this.handleProjectUpdated(event, updatedPdfHashes);
      },
    });
    this.unsubscribeWorkerCrash = options.worker.onCrash?.(() => {
      this.handleWorkerCrash();
    });
  }

  private handleWorkerCrash(): void {
    const session = this.session;
    const project = session.project;
    if (!project || !this.isCurrent(session)) return;
    project.passageCounts.clear();
    for (const id of project.sources.keys()) {
      if (session.queue.get(id) !== 'reindex') session.queue.set(id, null);
    }
    this.kickDrain(session);
  }

  private get runtimeVersion(): string {
    return (
      this.options.toolchains.getEmbeddingsRuntimeVersion?.() ??
      DEFAULT_TOOLCHAIN_MANIFEST.embeddingsRuntimeVersion
    );
  }

  private get modelId(): string {
    return (
      this.options.toolchains.getEmbeddingsModelId?.() ?? EMBEDDING_MODEL_ID
    );
  }

  private getIndexedPassagesCount(): number {
    if (!this.active) return 0;
    let total = 0;
    for (const count of this.active.passageCounts.values()) total += count;
    return total;
  }

  private getIndexingStatus(): EmbeddingsIndexStatus {
    return {
      state: this.session.state,
      indexedSources: this.active?.passageCounts.size ?? 0,
      totalSources: this.active?.sources.size ?? 0,
      indexedPassages: this.getIndexedPassagesCount(),
      ...(this.session.error ? { error: this.session.error } : {}),
    };
  }

  private getMatchingProbe(
    binaryPath?: string,
    modelPath?: string,
  ): ProbeCache | undefined {
    if (!binaryPath || !modelPath || !this.probeCache) return undefined;
    if (
      this.probeCache.binaryPath === binaryPath &&
      this.probeCache.modelPath === modelPath
    ) {
      return this.probeCache;
    }
    return undefined;
  }

  private buildAvailability(env: CachedEnvironment): EmbeddingsAvailability {
    const probe = env.installed
      ? this.getMatchingProbe(env.binaryPath, env.modelPath)
      : undefined;
    const hardwareOk = env.hardware.supported && env.hardware.meetsFloor;
    const probeOk = probe ? probe.ok : true;
    const available = env.installed && hardwareOk && probeOk;
    const error =
      probe && !probe.ok
        ? probe.error
        : !hardwareOk
          ? env.hardware.reasons[0]
          : undefined;
    return {
      available,
      installed: env.installed,
      enabled: env.enabled,
      binaryFound: env.binaryFound,
      modelFound: env.modelFound,
      managed: true,
      runtimeVersion: this.runtimeVersion,
      modelId: this.modelId,
      ...(probe?.ok ? { backend: probe.backend } : {}),
      ...(probe?.ok && probe.probeLatencyMs !== undefined
        ? { probeLatencyMs: probe.probeLatencyMs }
        : {}),
      hardware: env.hardware,
      indexing: this.getIndexingStatus(),
      ...(error ? { error } : {}),
    };
  }

  private async readEnvironment(): Promise<CachedEnvironment> {
    const session = this.session;
    const [binaryPath, modelPath, appSettings, location] = await Promise.all([
      this.options.toolchains.getInstalledEmbeddingsServerBinary(),
      this.options.toolchains.getInstalledEmbeddingsModel(),
      this.options.settings.get(),
      this.active
        ? Promise.resolve({
            projectId: this.active.projectId,
            path: this.active.path,
          })
        : this.options.projects.getActiveProjectLocation(),
    ]);
    const hardware = await this.checkHardware({
      userDataDir: this.options.userDataDir,
      projectDir: location?.path,
    });
    const binaryFound = Boolean(binaryPath);
    const modelFound = Boolean(modelPath);
    const installed = binaryFound && modelFound;
    const env: CachedEnvironment = {
      installed,
      enabled: !this.suspended && appSettings.embeddingsEnabled === true,
      binaryFound,
      modelFound,
      binaryPath,
      modelPath,
      hardware,
    };
    if (this.isCurrent(session)) {
      this.lastEnv = env;
      if (!this.getMatchingProbe(binaryPath, modelPath))
        this.probeCache = undefined;
      const running = this.probeInFlight;
      if (
        running &&
        (running.binaryPath !== binaryPath || running.modelPath !== modelPath)
      ) {
        running.controller.abort();
        this.probeInFlight = undefined;
      }
    }
    return env;
  }

  private emitStatus(status?: EmbeddingsAvailability): void {
    if (this.disposed || !this.options.onStatusUpdated) return;
    if (status) {
      this.options.onStatusUpdated(status);
      return;
    }
    if (this.lastEnv) {
      this.options.onStatusUpdated(this.buildAvailability(this.lastEnv));
    }
  }

  private async runProbeForPaths(
    binaryPath: string,
    modelPath: string,
  ): Promise<ProbeCache> {
    const existing = this.getMatchingProbe(binaryPath, modelPath);
    if (existing) return existing;
    const running = this.probeInFlight;
    if (running?.binaryPath === binaryPath && running.modelPath === modelPath) {
      return running.promise;
    }
    running?.controller.abort();
    const controller = new AbortController();
    const paths = { binaryPath, modelPath };
    const promise = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return this.options.runtime.probe({ signal: controller.signal });
      })
      .then(
        (result): ProbeCache =>
          result.ok
            ? {
                ...paths,
                ok: true,
                backend: result.backend,
                probeLatencyMs: result.latencyMs,
              }
            : { ...paths, ok: false, error: result.error },
      )
      .catch(
        (error): ProbeCache => ({
          ...paths,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((entry) => {
        if (this.probeInFlight?.controller === controller) {
          this.probeInFlight = undefined;
          this.probeCache = entry;
        }
        return entry;
      });
    this.probeInFlight = { ...paths, controller, promise };
    return promise;
  }

  async checkAvailability(options?: {
    runProbe?: boolean;
  }): Promise<EmbeddingsAvailability> {
    const session = this.session;
    const env = await this.readEnvironment();
    if (!this.isCurrent(session))
      return this.buildAvailability(this.lastEnv ?? env);
    const hardwareOk = env.hardware.supported && env.hardware.meetsFloor;
    if (env.installed && hardwareOk && env.binaryPath && env.modelPath) {
      const hasMatchingProbe = Boolean(
        this.getMatchingProbe(env.binaryPath, env.modelPath),
      );
      if (options?.runProbe) {
        this.probeCache = undefined;
        await this.runProbeForPaths(env.binaryPath, env.modelPath);
      } else if (env.enabled && !hasMatchingProbe) {
        await this.runProbeForPaths(env.binaryPath, env.modelPath);
      }
    }
    return this.buildAvailability(this.lastEnv ?? env);
  }

  async setEnabled(enabled: boolean): Promise<EmbeddingsAvailability> {
    if (!enabled) {
      await this.disable();
      const status = await this.checkAvailability();
      this.emitStatus(status);
      return status;
    }

    await this.syncActiveProjectIfNeeded();
    const session = this.session;
    const env = await this.readEnvironment();
    if (
      this.isCurrent(session) &&
      env.installed &&
      env.hardware.supported &&
      env.hardware.meetsFloor &&
      env.binaryPath &&
      env.modelPath
    ) {
      const probe = await this.runProbeForPaths(env.binaryPath, env.modelPath);
      if (this.isCurrent(session) && probe.ok && this.probeCache === probe) {
        this.suspended = false;
        await this.options.settings.update({ embeddingsEnabled: true });
        if (!this.disposed && !this.suspended) {
          if (this.isCurrent(session)) this.lastEnv = { ...env, enabled: true };
          const current = this.session;
          if (!current.ready)
            this.startProject(this.replaceSession(current.project));
        }
      }
    }
    const status = this.buildAvailability(this.lastEnv ?? env);
    this.emitStatus(status);
    return status;
  }

  private async disable(): Promise<void> {
    this.suspended = true;
    const session = this.replaceSession(this.active);
    const update = this.options.settings.update({ embeddingsEnabled: false });
    await Promise.allSettled([session.reset, this.options.runtime.stop()]);
    await update;
  }

  async onUninstalled(): Promise<void> {
    this.probeCache = undefined;
    this.probeInFlight?.controller.abort();
    this.probeInFlight = undefined;
    await this.disable();
    const env = await this.readEnvironment();
    if (this.disposed || !this.suspended) return;
    this.lastEnv = {
      hardware: env.hardware,
      installed: false,
      enabled: false,
      binaryFound: false,
      modelFound: false,
    };
    this.emitStatus();
  }

  onPdfIndexUpdated(projectId: string, sourceId: string): void {
    const session = this.session;
    const project = session.project;
    if (project?.projectId !== projectId) return;
    const owner = project.sources.get(sourceId);
    if (!owner) return;
    for (const doc of searchDocuments(owner)) {
      this.invalidateSource(session, project, doc.id);
      session.queue.set(doc.id, null);
    }
    this.kickDrain(session);
  }

  async reindexProject(): Promise<void> {
    if (this.disposed) return;
    const session = this.replaceSession(this.active);
    await this.syncActiveProjectIfNeeded();
    if (this.isCurrent(session)) this.startProject(session, true);
  }

  private get active(): ActiveProjectState | undefined {
    return this.session.project;
  }

  private isCurrent(session: Session): boolean {
    return this.session === session && !this.disposed;
  }

  private replaceSession(project?: ActiveProjectState): Session {
    this.session.controller.abort();
    this.abortAllSearches();
    project?.passageCounts.clear();
    const session: Session = {
      project,
      controller: new AbortController(),
      queue: new Map(),
      ready: false,
      pruneAfterDrain: false,
      state: 'idle',
    };
    this.session = session;
    session.reset = this.mutateWorker(() => {
      if (this.isCurrent(session)) return this.options.worker.reset();
    }).catch(() => {});
    return session;
  }

  private trackTask(task: Promise<void>): Promise<void> {
    const tracked = task.finally(() => {
      this.pendingTasks.delete(tracked);
    });
    this.pendingTasks.add(tracked);
    return tracked;
  }

  async whenIdle(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled(this.pendingTasks);
    }
    await this.workerChain;
  }

  private async syncActiveProjectIfNeeded(): Promise<void> {
    if (this.active) return;
    const session = this.session;
    const context = await this.options.projects.getActiveProjectContext();
    if (!context || this.active || !this.isCurrent(session)) return;
    session.project = this.createProject(
      context.projectId,
      context.path,
      context.sources,
    );
  }

  private createProject(
    projectId: string,
    path: string,
    sources: readonly SourceItem[],
  ): ActiveProjectState {
    return {
      projectId,
      path,
      sources: new Map(
        sources.flatMap(searchDocuments).map((source) => [source.id, source]),
      ),
      sourceRevisions: new Map(),
      passageCounts: new Map(),
    };
  }

  private invalidateSource(
    session: Session,
    project: ActiveProjectState,
    sourceId: string,
  ): void {
    project.sourceRevisions.set(
      sourceId,
      (project.sourceRevisions.get(sourceId) ?? 0) + 1,
    );
    project.passageCounts.delete(sourceId);
    void this.mutateWorker(() => {
      if (this.isCurrent(session))
        return this.options.worker.removeSource(sourceId);
    }).catch(() => {});
  }

  private handleProjectUpdated(
    event: ProjectChangeEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ): void {
    if (this.disposed) return;
    if (!event.activeProjectId) {
      this.replaceSession();
      this.emitStatus();
      return;
    }
    if (event.projectId !== event.activeProjectId) return;
    const session = this.session;
    const project = session.project;
    const snapshot = event.snapshot;
    if (
      snapshot &&
      (project?.projectId !== event.projectId || project.path !== snapshot.path)
    ) {
      this.startProject(
        this.replaceSession(
          this.createProject(
            event.projectId,
            snapshot.path,
            snapshot.project.sources,
          ),
        ),
      );
      return;
    }
    if (!project || project.projectId !== event.projectId) return;
    const removed = new Set(event.deletedSourceIds ?? []);
    for (const id of event.deletedSourceIds ?? []) {
      const previous = project.sources.get(id);
      if (previous)
        for (const doc of searchDocuments(previous)) removed.add(doc.id);
    }
    for (const source of event.upsertedSources ?? []) {
      const previous = project.sources.get(source.id);
      if (!previous) continue;
      const next = new Set(searchDocuments(source).map((file) => file.id));
      for (const doc of searchDocuments(previous))
        if (!next.has(doc.id)) removed.add(doc.id);
    }
    for (const id of removed) {
      project.sources.delete(id);
      this.invalidateSource(session, project, id);
      session.queue.delete(id);
      this.trackTask(
        commitSourceEmbedding(project.path, id, null, null).catch(() => {}),
      );
      session.pruneAfterDrain = true;
    }
    if (!event.upsertedSources?.length) return;
    for (const source of event.upsertedSources.flatMap(searchDocuments)) {
      const before = project.sources.get(source.id);
      project.sources.set(source.id, source);
      const beforePrimary = before?.attachments[0];
      const nextPrimary = source.attachments[0];
      const beforePdf =
        beforePrimary?.kind === 'pdf' ? beforePrimary : undefined;
      const nextPdf = nextPrimary?.kind === 'pdf' ? nextPrimary : undefined;
      if (
        !before ||
        before.title !== source.title ||
        before.abstract !== source.abstract ||
        beforePdf?.path !== nextPdf?.path ||
        beforePdf?.sha256 !== nextPdf?.sha256 ||
        (nextPdf?.sha256 && updatedPdfHashes?.has(nextPdf.sha256))
      ) {
        this.invalidateSource(session, project, source.id);
        session.queue.set(source.id, null);
        session.pruneAfterDrain = true;
      }
    }
    this.kickDrain(session);
  }

  private startProject(session: Session, reindex = false): void {
    if (
      !session.project ||
      session.warm ||
      this.suspended ||
      !this.isCurrent(session)
    )
      return;
    session.pruneAfterDrain = true;
    session.warm = this.warmProject(session, session.project, reindex);
    this.kickDrain(session);
  }

  private async warmProject(
    session: Session,
    project: ActiveProjectState,
    reindex: boolean,
  ): Promise<void> {
    await session.reset;
    if (!this.isCurrent(session)) return;
    const env = await this.readEnvironment();
    if (!this.isCurrent(session)) return;
    session.ready =
      env.enabled && this.buildAvailability(env).available && !this.suspended;
    if (!session.ready) {
      session.queue.clear();
      session.pruneAfterDrain = false;
      return;
    }

    const sourceIds = [...project.sources.keys()];
    if (reindex) {
      for (const id of sourceIds) session.queue.set(id, 'reindex');
      return;
    }
    const manifest = await readEmbeddingManifest(project.path);
    await mapWithConcurrency(sourceIds, 8, async (id) => {
      if (!this.isCurrent(session)) return;
      const source = project.sources.get(id);
      if (!source) return;
      const current = this.sourceGuard(session, project, source.id);
      session.queue.delete(source.id);
      const prepared = await this.prepareSource(project, source);
      if (!current()) return;
      const cached = await this.lookupSource(project.path, prepared, manifest);
      if (!current()) return;
      if (cached) await this.publishSource(project, prepared, cached, current);
      else session.queue.set(source.id, prepared);
    });
  }

  private kickDrain(session: Session): void {
    if (
      !this.isCurrent(session) ||
      session.drain ||
      (!session.warm && !session.ready)
    )
      return;
    const project = session.project;
    if (!project) return;
    session.drain = this.trackTask(
      this.drain(session, project).finally(() => {
        session.drain = undefined;
        if (!this.isCurrent(session)) return;
        // An update can enqueue work while the last prune holds the cache lock.
        if (
          session.ready &&
          (session.queue.size || (!session.error && session.pruneAfterDrain))
        ) {
          this.kickDrain(session);
        } else {
          if (!session.error) session.state = 'idle';
          this.emitStatus();
        }
      }),
    );
  }

  private async drain(
    session: Session,
    project: ActiveProjectState,
  ): Promise<void> {
    try {
      await session.warm;
      session.warm = undefined;
      if (!this.isCurrent(session) || !session.ready) return;
      session.state = 'indexing';
      session.error = undefined;
      this.emitStatus();
      while (this.isCurrent(session)) {
        const next = session.queue.entries().next();
        if (next.done) {
          if (session.pruneAfterDrain) {
            session.pruneAfterDrain = false;
            await pruneUnusedShards(project.path).catch(() => {});
          }
          return;
        }
        const [id, queued] = next.value;
        session.queue.delete(id);
        const source = project.sources.get(id);
        if (!source) continue;
        const current = this.sourceGuard(session, project, id);
        const signal = session.controller.signal;
        const prepared =
          queued && queued !== 'reindex'
            ? queued
            : await this.prepareSource(project, source);
        if (!current()) continue;
        const cached = queued
          ? null
          : await this.lookupSource(project.path, prepared);
        if (!current()) continue;
        const resolved =
          cached ??
          (await this.embedSource(project.path, prepared, signal, current));
        if (resolved && current()) {
          await this.publishSource(project, prepared, resolved, current);
          if (this.isCurrent(session)) this.emitStatus();
        }
      }
    } catch (error) {
      session.warm = undefined;
      if (!this.isCurrent(session)) return;
      session.state = 'error';
      session.error = error instanceof Error ? error.message : String(error);
    }
  }

  private sourceGuard(
    session: Session,
    project: ActiveProjectState,
    id: string,
  ): () => boolean {
    const revision = project.sourceRevisions.get(id);
    return () =>
      this.isCurrent(session) &&
      project.sources.has(id) &&
      project.sourceRevisions.get(id) === revision;
  }

  private async prepareSource(
    project: ActiveProjectState,
    source: SourceItem,
  ): Promise<PreparedSource> {
    const sha = pdfSha256Of(source);
    const pdfIndex = sha
      ? await this.options
          .readCachedPdfIndex(project.path, sha)
          .catch(() => null)
      : null;
    return {
      source,
      pdfIndex,
      inputDigest: computeSourceEmbeddingInputDigest(source, pdfIndex),
    };
  }

  private async lookupSource(
    path: string,
    prepared: PreparedSource,
    manifest?: EmbeddingManifest,
  ): Promise<ResolvedSource | null> {
    const { source, pdfIndex, inputDigest } = prepared;
    const mapped = (manifest ?? (await readEmbeddingManifest(path)))[source.id];
    if (mapped?.inputDigest === inputDigest) {
      const shard = await readShard(path, mapped.fingerprint);
      if (shard && matchesEmbeddingShard(shard, passageKeys(mapped.passages))) {
        return { entry: mapped, vectors: shard.vectors, commit: false };
      }
    }
    const passages = await buildSourceEmbeddingPassages(source, pdfIndex);
    if (!passages.length) return { entry: null, vectors: null, commit: true };
    const fingerprint = computeEmbeddingFingerprint(passages);
    const shard = await readShard(path, fingerprint);
    return shard && matchesEmbeddingShard(shard, passageKeys(passages))
      ? {
          entry: toManifestEntry(fingerprint, inputDigest, source, passages),
          vectors: shard.vectors,
          commit: true,
        }
      : null;
  }

  private async embedSource(
    path: string,
    { source, pdfIndex, inputDigest }: PreparedSource,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<ResolvedSource | null> {
    await this.waitForBackgroundTurn(signal);
    if (!current()) return null;
    const passages = await buildSourceEmbeddingPassages(source, pdfIndex, {
      countTokens: async (text) => {
        await this.waitForBackgroundTurn(signal);
        if (!current()) return 0;
        return this.options.runtime.countTokens(text, { signal });
      },
    });
    if (!current()) return null;
    if (!passages.length) return { entry: null, vectors: null, commit: true };

    const fingerprint = computeEmbeddingFingerprint(passages);
    const entry = toManifestEntry(fingerprint, inputDigest, source, passages);
    const shard = await readShard(path, fingerprint);
    if (shard && matchesEmbeddingShard(shard, passageKeys(passages))) {
      return { entry, vectors: shard.vectors, commit: true };
    }
    const vectors = new Float32Array(passages.length * EMBEDDING_DIMENSION);
    for (let offset = 0; offset < passages.length; offset += this.batchSize) {
      await this.waitForBackgroundTurn(signal);
      if (!current()) return null;
      const batch = passages.slice(offset, offset + this.batchSize);
      const raw = await this.options.runtime.embed(
        batch.map((passage) => passage.formattedInput),
        { signal },
      );
      for (let index = 0; index < batch.length; index++) {
        vectors.set(
          truncateAndNormalizeEmbedding(raw[index], EMBEDDING_DIMENSION),
          (offset + index) * EMBEDDING_DIMENSION,
        );
      }
    }
    return { entry, vectors, commit: true };
  }

  private async publishSource(
    project: ActiveProjectState,
    { source }: PreparedSource,
    { entry, vectors, commit }: ResolvedSource,
    current: () => boolean,
  ): Promise<void> {
    if (commit) {
      await commitSourceEmbedding(
        project.path,
        source.id,
        entry,
        vectors,
        current,
      );
    }
    await this.mutateWorker(async () => {
      if (!current()) return;
      const passages = entry ? toVectorMeta(source, entry.passages) : [];
      if (vectors && passages.length) {
        await this.options.worker.setSource({
          sourceId: source.id,
          dim: EMBEDDING_DIMENSION,
          vectors,
          passages,
        });
      } else {
        await this.options.worker.removeSource(source.id);
      }
      if (current()) project.passageCounts.set(source.id, passages.length);
    });
  }

  private mutateWorker(operation: () => void | Promise<void>): Promise<void> {
    const task = this.workerChain.then(operation);
    this.workerChain = task.catch(() => {});
    return task;
  }

  private async waitForBackgroundTurn(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (this.foregroundPending > 0) {
        await this.waitForForegroundIdle(signal);
        continue;
      }
      if (this.options.isNoscoBusy?.()) {
        await delay(this.yieldDelayMs, undefined, { signal });
        continue;
      }
      return;
    }
    signal.throwIfAborted();
  }

  private waitForForegroundIdle(signal: AbortSignal): Promise<void> {
    if (this.foregroundPending === 0) return Promise.resolve();
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.foregroundIdleWaiters.delete(done);
        reject(signal.reason);
      };
      this.foregroundIdleWaiters.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notifyForegroundIdle(): void {
    if (this.foregroundPending > 0) return;
    for (const resolve of this.foregroundIdleWaiters) {
      resolve();
    }
    this.foregroundIdleWaiters.clear();
  }

  private abortAllSearches(): void {
    for (const [id, controller] of this.activeSearches) {
      controller.abort(new Error('Vector search cancelled'));
      this.activeSearches.delete(id);
    }
  }

  async searchVectors(
    request: SemanticVectorSearchRequest,
  ): Promise<SemanticVectorSearchHit[]> {
    if (this.disposed) return [];
    const query = request.query.trim();
    if (!query) return [];

    const filteredZones = request.zones
      ? request.zones.filter(isEmbeddingZone)
      : undefined;
    if (filteredZones && filteredZones.length === 0) return [];

    this.abortAllSearches();
    const session = this.session;
    const project = session.project;
    if (!project || this.suspended) return [];
    const controller = new AbortController();
    this.activeSearches.set(request.requestId, controller);
    const signal = controller.signal;
    const revisions = new Map(project.sourceRevisions);
    this.foregroundPending++;

    try {
      if (session.warm) {
        const warm = session.warm;
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          void warm.then(resolve, reject).finally(() => {
            signal.removeEventListener('abort', abort);
          });
        });
      }
      signal.throwIfAborted();
      if (
        !session.ready ||
        (this.lastEnv && !this.buildAvailability(this.lastEnv).available)
      )
        return [];
      await this.workerChain;
      signal.throwIfAborted();
      if (!this.getIndexedPassagesCount()) return [];
      const formatted = await fitEmbeddingQuery(query, {
        countTokens: (text) =>
          this.options.runtime.countTokens(text, { signal }),
        trustUtf8ByteBound: true,
      });
      signal.throwIfAborted();
      const [rawVector] = await this.options.runtime.embed([formatted], {
        signal,
      });
      signal.throwIfAborted();
      const hits = await this.options.worker.search(
        {
          queryVector: truncateAndNormalizeEmbedding(
            rawVector,
            EMBEDDING_DIMENSION,
          ),
          zones: filteredZones,
          limit: request.limit ?? DEFAULT_SEARCH_LIMIT,
          minScore: DEFAULT_MIN_SCORE,
        },
        signal,
      );
      if (signal.aborted || !this.isCurrent(session)) return [];

      return hits
        .filter(
          (hit) =>
            project.passageCounts.has(hit.sourceId) &&
            project.sourceRevisions.get(hit.sourceId) ===
              revisions.get(hit.sourceId),
        )
        .map((hit) => ({
          id: `vec:${hit.id}`,
          sourceId: hit.sourceId,
          zone: hit.zone,
          title: hit.title,
          section: hit.section,
          page: hit.page,
          snippet: hit.snippet,
          score: hit.score,
          lexicalIds: hit.lexicalIds,
        }))
        .map(searchLocation);
    } catch {
      // Graceful degradation: aborted, superseded, or crashed runtime never throws out.
      return [];
    } finally {
      if (this.activeSearches.get(request.requestId) === controller) {
        this.activeSearches.delete(request.requestId);
      }
      this.foregroundPending--;
      this.notifyForegroundIdle();
    }
  }

  cancelVectorSearch(requestId: string): void {
    const controller = this.activeSearches.get(requestId);
    if (!controller) return;
    this.activeSearches.delete(requestId);
    controller.abort(new Error('Vector search cancelled'));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.replaceSession();
    this.probeInFlight?.controller.abort();
    this.probeInFlight = undefined;
    this.unsubscribeProjects();
    this.unsubscribeWorkerCrash?.();
    await Promise.allSettled([
      this.options.runtime.dispose(),
      this.options.worker.dispose(),
    ]);
  }
}
