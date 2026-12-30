import { readFile } from 'node:fs/promises';
import {
  arxivDoi,
  type CitationEnrichmentCache,
  createEmptyEnrichmentCache,
  extractDoi,
  fetchOpenAlexForwardCitations,
  fetchOpenAlexWorksByDois,
  fetchOpenAlexWorksByIds,
  normalizeOpenAlexId,
  resolveOpenAlexWorkByMetadata,
  type SourceItem,
  sourceEnrichmentFingerprint,
} from '@ziegel/shared';
import type {
  CitationEnrichmentStatusEvent,
  WorkspaceChangeEvent,
} from '../shared/ipc';
import type { NoscoService } from './nosco-service';
import {
  atomicWrite,
  fileInfo,
  isMissing,
  workspacePath,
} from './workspace-files';
import type { WorkspaceIndexService } from './workspace-index-service';
import type { WorkspaceManager } from './workspace-manager';

type Fetch = typeof globalThis.fetch;

const MAX_EXTERNAL_REF_DOI_FETCH = 80;
const MAX_EXTERNAL_REF_METADATA_LOOKUPS = 15;
const MAX_REFERENCED_WORK_FACTS = 100;
const WORKSPACE_WIDE_DISCOVERY_KEY = 'workspace';

export interface CitationEnrichmentServiceOptions {
  workspaces: Pick<
    WorkspaceManager,
    'addListener' | 'getActiveWorkspaceContext' | 'getActiveWorkspaceLocation'
  >;
  nosco: Pick<NoscoService, 'checkAvailability'>;
  workspaceIndex: Pick<
    WorkspaceIndexService,
    'getVisualCitationGraph' | 'getPaperCitationGraph'
  >;
  fetchImpl?: Fetch;
  getApiKey?: () => Promise<string | undefined> | string | undefined;
  onStatusUpdated?: (event: CitationEnrichmentStatusEvent) => void;
}

async function enrichmentCachePath(root: string): Promise<string> {
  return workspacePath(root, '.ziegel/cache/citation-enrichment.json', 'cache');
}

function lookupDoiForCandidate(candidate: {
  doi?: string;
  arxivId?: string;
}): string | undefined {
  const direct = extractDoi(candidate.doi ?? '')?.toLowerCase();
  if (direct) return direct;
  return arxivDoi(candidate.arxivId ?? '');
}

async function loadCacheFromDisk(
  root: string,
): Promise<CitationEnrichmentCache> {
  try {
    const raw = JSON.parse(
      await readFile(await enrichmentCachePath(root), 'utf8'),
    );
    if (
      raw?.version === 1 &&
      raw.works &&
      typeof raw.works === 'object' &&
      raw.sourceResolutions &&
      typeof raw.sourceResolutions === 'object'
    ) {
      return {
        version: 1,
        works: raw.works,
        sourceResolutions: raw.sourceResolutions,
        bibResolutions: raw.bibResolutions ?? {},
        discoveries: raw.discoveries ?? {},
        paperNets: raw.paperNets ?? {},
        ...(typeof raw.lastEnrichedAt === 'string'
          ? { lastEnrichedAt: raw.lastEnrichedAt }
          : {}),
      };
    }
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
  }
  return createEmptyEnrichmentCache();
}

async function saveCacheToDisk(
  root: string,
  cache: CitationEnrichmentCache,
): Promise<void> {
  const ignorePath = await workspacePath(root, '.ziegel/cache/.gitignore');
  if (!(await fileInfo(ignorePath))) {
    await atomicWrite(ignorePath, '*\n');
  }
  await atomicWrite(await enrichmentCachePath(root), JSON.stringify(cache));
}

export class CitationEnrichmentService {
  private activeWorkspace?: {
    workspaceId: string;
    path: string;
    cache?: CitationEnrichmentCache;
  };
  private activeJob?: {
    workspaceId: string;
    generation: number;
    changedSources: Map<string, string | undefined>;
    controller: AbortController;
  };
  private readonly paperJobs = new Map<
    string,
    {
      workspaceId: string;
      generation: number;
      changedSources: Map<string, string | undefined>;
      controller: AbortController;
    }
  >();
  private jobSeq = 0;
  private workspaceEpoch = 0;
  private readonly cacheWrites = new Map<string, Promise<void>>();

  private readonly unsubscribe: () => void;

  constructor(private readonly options: CitationEnrichmentServiceOptions) {
    this.unsubscribe = options.workspaces.addListener({
      onWorkspaceChange: (event) => this.handleWorkspaceUpdated(event),
    });
  }

  dispose(): void {
    this.cancelJob();
    this.workspaceEpoch++;
    this.unsubscribe();
  }

  private handleWorkspaceUpdated(event: WorkspaceChangeEvent): void {
    if (!event.activeWorkspaceId) {
      this.cancelJob();
      this.workspaceEpoch++;
      this.activeWorkspace = undefined;
      return;
    }
    if (event.workspaceId !== event.activeWorkspaceId) return;
    if (event.kind === 'delta') {
      const resolutions = this.activeWorkspace?.cache?.sourceResolutions;
      for (const id of event.deletedSourceIds ?? []) {
        if (resolutions) delete resolutions[id];
        this.cancelPaperJob(id);
        this.activeJob?.changedSources.set(id, undefined);
        for (const job of this.paperJobs.values()) {
          job.changedSources.set(id, undefined);
        }
      }
      for (const source of event.upsertedSources ?? []) {
        const fingerprint = sourceEnrichmentFingerprint(source);
        if (
          resolutions?.[source.id]?.fingerprint !== fingerprint &&
          resolutions
        )
          delete resolutions[source.id];
        this.activeJob?.changedSources.set(source.id, fingerprint);
        for (const job of this.paperJobs.values()) {
          job.changedSources.set(source.id, fingerprint);
        }
      }
      return;
    }
    if (!event.snapshot) return;
    if (
      this.activeWorkspace?.workspaceId !== event.workspaceId ||
      this.activeWorkspace.path !== event.snapshot.path
    ) {
      this.cancelJob();
      this.workspaceEpoch++;
      this.activeWorkspace = {
        workspaceId: event.workspaceId,
        path: event.snapshot.path,
      };
    }
  }

  private paperNetFetchedAt(
    sourceId: string,
    cache = this.activeWorkspace?.cache,
  ): string | undefined {
    const oaId = cache?.sourceResolutions[sourceId]?.openAlexId;
    if (!oaId) return undefined;
    return cache.paperNets?.[oaId]?.fetchedAt;
  }

  private cancelPaperJob(sourceId: string): void {
    const job = this.paperJobs.get(sourceId);
    if (!job) return;
    this.paperJobs.delete(sourceId);
    job.controller.abort();
    const enrichedAt = this.paperNetFetchedAt(sourceId);
    this.options.onStatusUpdated?.({
      workspaceId: job.workspaceId,
      sourceId,
      state: 'idle',
      ...(enrichedAt ? { enrichedAt } : {}),
    });
  }

  private cancelAllPaperJobs(): void {
    for (const sourceId of [...this.paperJobs.keys()]) {
      this.cancelPaperJob(sourceId);
    }
  }

  private cancelJob(): void {
    this.cancelAllPaperJobs();
    if (!this.activeJob) return;
    const { workspaceId, controller } = this.activeJob;
    this.activeJob = undefined;
    controller.abort();
    this.options.onStatusUpdated?.({
      workspaceId,
      state: 'idle',
      enrichedAt: this.activeWorkspace?.cache?.lastEnrichedAt,
    });
  }

  async cancel(): Promise<void> {
    this.cancelJob();
  }

  private async serializeCache(
    root: string,
    write: () => Promise<void>,
  ): Promise<void> {
    const pending = (this.cacheWrites.get(root) ?? Promise.resolve()).then(
      write,
    );
    const settled = pending.catch(() => undefined);
    this.cacheWrites.set(root, settled);
    try {
      await pending;
    } finally {
      if (this.cacheWrites.get(root) === settled) this.cacheWrites.delete(root);
    }
  }

  private async ensureWorkspaceCache(
    workspaceId: string,
    root: string,
  ): Promise<CitationEnrichmentCache> {
    const epoch = this.workspaceEpoch;
    await this.cacheWrites.get(root);
    if (
      this.activeWorkspace?.workspaceId === workspaceId &&
      this.activeWorkspace.path === root &&
      this.activeWorkspace.cache
    ) {
      return this.activeWorkspace.cache;
    }
    const cache = await loadCacheFromDisk(root);
    const location = await this.options.workspaces.getActiveWorkspaceLocation();
    if (
      epoch === this.workspaceEpoch &&
      location?.workspaceId === workspaceId &&
      location.path === root
    ) {
      this.activeWorkspace = { workspaceId, path: root, cache };
    }
    return cache;
  }

  async readActiveCache(): Promise<CitationEnrichmentCache | null> {
    const location = await this.options.workspaces.getActiveWorkspaceLocation();
    if (!location) return null;
    const epoch = this.workspaceEpoch;
    const cache = await this.ensureWorkspaceCache(
      location.workspaceId,
      location.path,
    );
    return epoch === this.workspaceEpoch ? cache : null;
  }

  private async resolveSourcesToOpenAlex(
    sources: readonly SourceItem[],
    working: CitationEnrichmentCache,
    reqOptions: { fetchImpl?: Fetch; signal: AbortSignal; apiKey?: string },
    force: boolean,
    now: string,
  ): Promise<void> {
    const doiSources: Array<{ source: SourceItem; doi: string; fp: string }> =
      [];
    const metadataSources: Array<{ source: SourceItem; fp: string }> = [];

    for (const source of sources) {
      const fp = sourceEnrichmentFingerprint(source);
      if (normalizeOpenAlexId(source.openAlexId)) continue;
      const cachedRes = working.sourceResolutions[source.id];
      if (
        !force &&
        cachedRes &&
        cachedRes.fingerprint === fp &&
        (!cachedRes.openAlexId || working.works[cachedRes.openAlexId])
      ) {
        continue;
      }
      const doi = lookupDoiForCandidate(source);
      if (doi) doiSources.push({ source, doi, fp });
      else metadataSources.push({ source, fp });
    }

    if (doiSources.length) {
      const byDoi = await fetchOpenAlexWorksByDois(
        doiSources.map((entry) => entry.doi),
        reqOptions,
      );
      for (const { source, doi, fp } of doiSources) {
        const fact = byDoi.get(doi);
        if (fact) {
          working.works[fact.openAlexId] = fact;
          working.sourceResolutions[source.id] = {
            fingerprint: fp,
            openAlexId: fact.openAlexId,
            resolvedAt: now,
          };
        } else {
          metadataSources.push({ source, fp });
        }
      }
    }

    for (const { source, fp } of metadataSources) {
      reqOptions.signal.throwIfAborted();
      const fact = await resolveOpenAlexWorkByMetadata(source, reqOptions);
      if (fact) {
        working.works[fact.openAlexId] = fact;
        working.sourceResolutions[source.id] = {
          fingerprint: fp,
          openAlexId: fact.openAlexId,
          resolvedAt: now,
        };
      } else {
        working.sourceResolutions[source.id] = {
          fingerprint: fp,
          openAlexId: null,
          resolvedAt: now,
        };
      }
    }

    const missingAliasIds = sources
      .map((source) => normalizeOpenAlexId(source.openAlexId))
      .filter((id): id is string =>
        Boolean(id && (force || !working.works[id])),
      );
    if (missingAliasIds.length) {
      const fetched = await fetchOpenAlexWorksByIds(
        missingAliasIds,
        reqOptions,
      );
      for (const [id, fact] of fetched) working.works[id] = fact;
    }
  }

  private resolvedOpenAlexIdForSource(
    source: SourceItem,
    cache: CitationEnrichmentCache,
  ): string | undefined {
    const alias = normalizeOpenAlexId(source.openAlexId);
    if (alias) return alias;
    const res = cache.sourceResolutions[source.id];
    if (
      res?.openAlexId &&
      res.fingerprint === sourceEnrichmentFingerprint(source)
    ) {
      return normalizeOpenAlexId(res.openAlexId) ?? undefined;
    }
    return undefined;
  }

  private async persistMergedCache(
    workspace: { workspaceId: string; path: string },
    existingCache: CitationEnrichmentCache,
    working: CitationEnrichmentCache,
    changedSources: ReadonlyMap<string, string | undefined>,
    isCurrent: () => boolean,
    lastEnrichedAt?: string,
  ): Promise<void> {
    await this.serializeCache(workspace.path, async () => {
      if (!isCurrent()) return;
      const latest =
        this.activeWorkspace?.workspaceId === workspace.workspaceId &&
        this.activeWorkspace.path === workspace.path &&
        this.activeWorkspace.cache
          ? this.activeWorkspace.cache
          : existingCache;
      const mergedLastEnrichedAt = lastEnrichedAt ?? latest.lastEnrichedAt;
      const merged: CitationEnrichmentCache = {
        version: 1,
        works: { ...latest.works, ...working.works },
        sourceResolutions: {
          ...latest.sourceResolutions,
          ...working.sourceResolutions,
        },
        bibResolutions: {
          ...latest.bibResolutions,
          ...working.bibResolutions,
        },
        discoveries: { ...latest.discoveries, ...working.discoveries },
        paperNets: {
          ...(latest.paperNets ?? {}),
          ...(working.paperNets ?? {}),
        },
        ...(mergedLastEnrichedAt
          ? { lastEnrichedAt: mergedLastEnrichedAt }
          : {}),
      };
      for (const [id, fingerprint] of changedSources) {
        if (
          fingerprint === undefined ||
          merged.sourceResolutions[id]?.fingerprint !== fingerprint
        ) {
          delete merged.sourceResolutions[id];
        }
      }
      await saveCacheToDisk(workspace.path, merged);
      if (isCurrent()) {
        this.activeWorkspace = {
          workspaceId: workspace.workspaceId,
          path: workspace.path,
          cache: merged,
        };
      }
    });
  }

  private async isFullNoscoAvailable(): Promise<boolean> {
    const availability = await this.options.nosco
      .checkAvailability()
      .catch(() => null);
    return Boolean(
      availability?.available && availability.modelMode === 'full',
    );
  }

  async enrich(options?: {
    force?: boolean;
    focusSourceId?: string;
  }): Promise<CitationEnrichmentStatusEvent> {
    const epoch = this.workspaceEpoch;
    const workspace = await this.options.workspaces.getActiveWorkspaceContext();
    if (epoch !== this.workspaceEpoch)
      throw new Error('The active workspace changed.');
    if (!workspace) {
      throw new Error('Open a workspace first.');
    }

    this.cancelJob();
    const generation = ++this.jobSeq;
    const controller = new AbortController();
    const { signal } = controller;
    this.activeJob = {
      workspaceId: workspace.workspaceId,
      generation,
      controller,
      changedSources: new Map(),
    };

    const isCurrent = () =>
      !signal.aborted &&
      this.activeJob?.generation === generation &&
      this.activeJob.workspaceId === workspace.workspaceId;

    if (!(await this.isFullNoscoAvailable())) {
      if (this.activeJob?.generation === generation) {
        this.activeJob = undefined;
      }
      throw new Error(
        'Citation graph requires Nosco with fulltext models installed.',
      );
    }
    if (!isCurrent()) {
      return {
        workspaceId: workspace.workspaceId,
        state: 'idle',
        enrichedAt: this.activeWorkspace?.cache?.lastEnrichedAt,
      };
    }

    const emit = (status: CitationEnrichmentStatusEvent) => {
      if (
        this.activeJob?.generation === generation ||
        status.state !== 'enriching'
      ) {
        this.options.onStatusUpdated?.(status);
      }
      return status;
    };

    emit({
      workspaceId: workspace.workspaceId,
      state: 'enriching',
      message: 'Resolving workspace papers…',
    });

    try {
      const existingCache = await this.ensureWorkspaceCache(
        workspace.workspaceId,
        workspace.path,
      );
      // Work on a deep clone so canceling mid-run leaves prior cache intact.
      const working: CitationEnrichmentCache = structuredClone(existingCache);
      const apiKey = await this.options.getApiKey?.();
      const reqOptions = {
        fetchImpl: this.options.fetchImpl,
        signal,
        ...(apiKey ? { apiKey } : {}),
      };
      const force = Boolean(options?.force);
      const now = new Date().toISOString();

      // Step A: Resolve workspace sources to OpenAlex works.
      const sourcesToResolve = options?.focusSourceId
        ? workspace.sources.filter((s) => s.id === options.focusSourceId)
        : workspace.sources;
      await this.resolveSourcesToOpenAlex(
        sourcesToResolve,
        working,
        reqOptions,
        force,
        now,
      );

      if (!isCurrent()) {
        return {
          workspaceId: workspace.workspaceId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      // Collect resolved workspace OpenAlex IDs.
      const resolvedWorkspaceIds: string[] = [];
      let focusOpenAlexId: string | undefined;
      for (const source of workspace.sources) {
        const oaId = this.resolvedOpenAlexIdForSource(source, working);
        if (oaId) {
          resolvedWorkspaceIds.push(oaId);
          if (source.id === options?.focusSourceId) focusOpenAlexId = oaId;
        }
      }

      // Step B: Enrich top missing local references & workspace referenced_works.
      emit({
        workspaceId: workspace.workspaceId,
        state: 'enriching',
        message: 'Enriching referenced papers…',
      });
      const baseGraph =
        await this.options.workspaceIndex.getVisualCitationGraph(
          working,
          workspace.workspaceId,
        );
      if (!isCurrent()) {
        return {
          workspaceId: workspace.workspaceId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      if (baseGraph) {
        const localExternals = baseGraph.nodes
          .filter(
            (node) =>
              node.kind === 'external' &&
              (!options?.focusSourceId ||
                node.citedByWorkspaceIds.includes(options.focusSourceId)),
          )
          .sort((a, b) =>
            a.kind === 'external' && b.kind === 'external'
              ? b.citedByWorkspaceIds.length - a.citedByWorkspaceIds.length
              : 0,
          );

        const extWithDoi: Array<{
          bibKeys: string[];
          doi: string;
          fallback?: {
            bibKeys: string[];
            title: string;
            authors: SourceItem['authors'];
            year?: string;
          };
        }> = [];
        const extWithoutDoi: Array<{
          bibKeys: string[];
          title: string;
          authors: SourceItem['authors'];
          year?: string;
        }> = [];

        for (const node of localExternals) {
          if (node.kind !== 'external') continue;
          if (!force && node.openAlexId && working.works[node.openAlexId])
            continue;
          const bibKeys = node.bibKeys ?? [node.id];
          if (
            !force &&
            bibKeys.every(
              (key) => working.bibResolutions[key]?.openAlexId === null,
            )
          )
            continue;
          const doi = lookupDoiForCandidate(node);
          const eligibleForMetadata =
            node.citedByWorkspaceIds.length >= 2 ||
            workspace.sources.length <= 3;
          if (doi) {
            if (extWithDoi.length < MAX_EXTERNAL_REF_DOI_FETCH) {
              extWithDoi.push({
                bibKeys,
                doi,
                ...(eligibleForMetadata
                  ? {
                      fallback: {
                        bibKeys,
                        title: node.title,
                        authors: node.authors,
                        year: node.year,
                      },
                    }
                  : {}),
              });
            }
          } else if (
            extWithoutDoi.length < MAX_EXTERNAL_REF_METADATA_LOOKUPS &&
            eligibleForMetadata
          ) {
            extWithoutDoi.push({
              bibKeys,
              title: node.title,
              authors: node.authors,
              year: node.year,
            });
          }
        }

        if (extWithDoi.length) {
          const byDoi = await fetchOpenAlexWorksByDois(
            extWithDoi.map((entry) => entry.doi),
            reqOptions,
          );
          for (const { bibKeys, doi, fallback } of extWithDoi) {
            const fact = byDoi.get(doi);
            if (fact) {
              working.works[fact.openAlexId] = fact;
              for (const key of bibKeys)
                working.bibResolutions[key] = {
                  openAlexId: fact.openAlexId,
                  resolvedAt: now,
                };
            } else if (
              fallback &&
              extWithoutDoi.length < MAX_EXTERNAL_REF_METADATA_LOOKUPS
            ) {
              extWithoutDoi.push(fallback);
            } else {
              for (const key of bibKeys)
                working.bibResolutions[key] = {
                  openAlexId: null,
                  resolvedAt: now,
                };
            }
          }
        }

        for (const entry of extWithoutDoi) {
          signal.throwIfAborted();
          const fact = await resolveOpenAlexWorkByMetadata(entry, reqOptions);
          if (fact) {
            working.works[fact.openAlexId] = fact;
            for (const key of entry.bibKeys)
              working.bibResolutions[key] = {
                openAlexId: fact.openAlexId,
                resolvedAt: now,
              };
          } else {
            for (const key of entry.bibKeys)
              working.bibResolutions[key] = {
                openAlexId: null,
                resolvedAt: now,
              };
          }
        }
      }

      // Fetch OpenAlex facts for shared referenced_works of workspace sources (helps PDF-less sources).
      const refFreq = new Map<string, number>();
      const resolvedWorkspaceIdSet = new Set(resolvedWorkspaceIds);
      const refSeeds = focusOpenAlexId
        ? [focusOpenAlexId]
        : resolvedWorkspaceIds;
      for (const oaId of refSeeds) {
        const fact = working.works[oaId];
        if (!fact) continue;
        for (const refId of fact.referencedWorkIds) {
          if (resolvedWorkspaceIdSet.has(refId)) continue;
          refFreq.set(refId, (refFreq.get(refId) ?? 0) + 1);
        }
      }
      const missingRefWorkIds = [...refFreq.entries()]
        .filter(([id]) => force || !working.works[id])
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, MAX_REFERENCED_WORK_FACTS)
        .map(([id]) => id);
      if (missingRefWorkIds.length) {
        const fetched = await fetchOpenAlexWorksByIds(
          missingRefWorkIds,
          reqOptions,
        );
        for (const [id, fact] of fetched) working.works[id] = fact;
      }

      // Step C: Bounded forward / derivative citation discovery.
      const discoverySeeds = focusOpenAlexId
        ? [focusOpenAlexId]
        : resolvedWorkspaceIds;
      if (discoverySeeds.length) {
        emit({
          workspaceId: workspace.workspaceId,
          state: 'enriching',
          message: 'Finding citing papers…',
        });
        const forward = await fetchOpenAlexForwardCitations(
          discoverySeeds,
          reqOptions,
        );
        for (const fact of forward.works) {
          working.works[fact.openAlexId] = fact;
        }
        const key = focusOpenAlexId
          ? `focus:${focusOpenAlexId}`
          : WORKSPACE_WIDE_DISCOVERY_KEY;
        working.discoveries[key] = {
          seedIds: [...discoverySeeds].sort(),
          ...(focusOpenAlexId ? { focusOpenAlexId } : {}),
          candidateIds: forward.works.map((w) => w.openAlexId),
          truncated: forward.truncated,
          fetchedAt: now,
        };
      }

      if (!isCurrent()) {
        return {
          workspaceId: workspace.workspaceId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      working.lastEnrichedAt = now;
      await this.persistMergedCache(
        workspace,
        existingCache,
        working,
        this.activeJob?.changedSources ?? new Map(),
        isCurrent,
        now,
      );
      if (!isCurrent()) {
        return {
          workspaceId: workspace.workspaceId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      this.activeJob = undefined;
      return emit({
        workspaceId: workspace.workspaceId,
        state: 'idle',
        enrichedAt: working.lastEnrichedAt,
      });
    } catch (error) {
      if (signal.aborted || this.activeJob?.generation !== generation) {
        return {
          workspaceId: workspace.workspaceId,
          state: 'idle',
          enrichedAt: this.activeWorkspace?.cache?.lastEnrichedAt,
        };
      }
      this.activeJob = undefined;
      const message = error instanceof Error ? error.message : String(error);
      return emit({
        workspaceId: workspace.workspaceId,
        state: 'error',
        error: message,
        enrichedAt: this.activeWorkspace?.cache?.lastEnrichedAt,
      });
    }
  }

  /**
   * Builds and caches a Connected-Papers-style citation net around a single
   * paper via OpenAlex (works with or without full Nosco models).
   */
  async enrichPaperNet(
    sourceId: string,
    options?: { force?: boolean },
  ): Promise<CitationEnrichmentStatusEvent> {
    const epoch = this.workspaceEpoch;
    const workspace = await this.options.workspaces.getActiveWorkspaceContext();
    if (epoch !== this.workspaceEpoch) {
      throw new Error('The active workspace changed.');
    }
    if (!workspace) {
      throw new Error('Open a workspace first.');
    }
    const centerSource = workspace.sources.find((s) => s.id === sourceId);
    if (!centerSource) {
      throw new Error('Source not found in the active workspace.');
    }

    this.cancelPaperJob(sourceId);
    const generation = ++this.jobSeq;
    const controller = new AbortController();
    const { signal } = controller;
    const job = {
      workspaceId: workspace.workspaceId,
      generation,
      controller,
      changedSources: new Map<string, string | undefined>(),
    };
    this.paperJobs.set(sourceId, job);

    const isCurrent = () =>
      !signal.aborted &&
      epoch === this.workspaceEpoch &&
      this.paperJobs.get(sourceId)?.generation === generation &&
      job.workspaceId === workspace.workspaceId;

    const emit = (status: CitationEnrichmentStatusEvent) => {
      if (
        this.paperJobs.get(sourceId)?.generation === generation ||
        status.state !== 'enriching'
      ) {
        this.options.onStatusUpdated?.(status);
      }
      return status;
    };

    emit({
      workspaceId: workspace.workspaceId,
      sourceId,
      state: 'enriching',
      message: 'Resolving paper…',
    });

    try {
      const existingCache = await this.ensureWorkspaceCache(
        workspace.workspaceId,
        workspace.path,
      );
      const working: CitationEnrichmentCache = structuredClone(existingCache);
      working.paperNets ??= {};
      const apiKey = await this.options.getApiKey?.();
      const reqOptions = {
        fetchImpl: this.options.fetchImpl,
        signal,
        ...(apiKey ? { apiKey } : {}),
      };
      const force = Boolean(options?.force);
      const now = new Date().toISOString();

      // Step 1: Resolve center paper to an OpenAlex work.
      await this.resolveSourcesToOpenAlex(
        [centerSource],
        working,
        reqOptions,
        force,
        now,
      );
      const centerOaId = this.resolvedOpenAlexIdForSource(
        centerSource,
        working,
      );

      const idleEvent = (
        cache: CitationEnrichmentCache | undefined,
      ): CitationEnrichmentStatusEvent => {
        const fetchedAt =
          (centerOaId
            ? cache?.paperNets?.[centerOaId]?.fetchedAt
            : undefined) ?? this.paperNetFetchedAt(sourceId, cache);
        return {
          workspaceId: workspace.workspaceId,
          sourceId,
          state: 'idle',
          ...(fetchedAt ? { enrichedAt: fetchedAt } : {}),
        };
      };

      if (!isCurrent()) {
        return idleEvent(existingCache);
      }

      // Step 2: Opportunistically enrich any local Nosco references with DOIs.
      const baseGraph = await this.options.workspaceIndex.getPaperCitationGraph(
        sourceId,
        working,
        workspace.workspaceId,
      );
      if (!isCurrent()) {
        return idleEvent(existingCache);
      }
      if (baseGraph) {
        const extWithDoi: Array<{ bibKeys: string[]; doi: string }> = [];
        for (const node of baseGraph.nodes) {
          if (node.kind !== 'external') continue;
          if (!force && node.openAlexId && working.works[node.openAlexId])
            continue;
          const doi = lookupDoiForCandidate(node);
          if (!doi) continue;
          const bibKeys = node.bibKeys ?? [node.id];
          if (
            !force &&
            bibKeys.every(
              (key) => working.bibResolutions[key]?.openAlexId === null,
            )
          )
            continue;
          if (extWithDoi.length < 40) {
            extWithDoi.push({ bibKeys, doi });
          }
        }
        if (extWithDoi.length) {
          const byDoi = await fetchOpenAlexWorksByDois(
            extWithDoi.map((e) => e.doi),
            reqOptions,
          );
          for (const { bibKeys, doi } of extWithDoi) {
            const fact = byDoi.get(doi);
            if (fact) {
              working.works[fact.openAlexId] = fact;
              for (const key of bibKeys) {
                working.bibResolutions[key] = {
                  openAlexId: fact.openAlexId,
                  resolvedAt: now,
                };
              }
            } else {
              for (const key of bibKeys) {
                working.bibResolutions[key] = {
                  openAlexId: null,
                  resolvedAt: now,
                };
              }
            }
          }
        }
      }

      // Step 3: Build the Connected-Papers net around centerOaId.
      if (centerOaId && working.works[centerOaId]) {
        const centerFact = working.works[centerOaId];

        emit({
          workspaceId: workspace.workspaceId,
          sourceId,
          state: 'enriching',
          message: 'Finding citing papers…',
        });
        const forward = await fetchOpenAlexForwardCitations([centerOaId], {
          ...reqOptions,
          perBatchLimit: 100,
        });
        const citingIds: string[] = [];
        const coCitedCounts = new Map<string, number>();
        for (const fact of forward.works) {
          working.works[fact.openAlexId] = fact;
          if (fact.openAlexId !== centerOaId) {
            citingIds.push(fact.openAlexId);
          }
          for (const rawRef of fact.referencedWorkIds) {
            const refOa = normalizeOpenAlexId(rawRef);
            if (!refOa || refOa === centerOaId) continue;
            coCitedCounts.set(refOa, (coCitedCounts.get(refOa) ?? 0) + 1);
          }
        }

        if (!isCurrent()) {
          return idleEvent(existingCache);
        }

        emit({
          workspaceId: workspace.workspaceId,
          sourceId,
          state: 'enriching',
          message: 'Building citation net…',
        });

        const centerRefIds = [
          ...new Set(
            centerFact.referencedWorkIds
              .map((id) => normalizeOpenAlexId(id))
              .filter((id): id is string => Boolean(id && id !== centerOaId)),
          ),
        ];
        const centerRefSet = new Set(centerRefIds);
        const topRefs = [...centerRefIds]
          .sort(
            (a, b) =>
              (coCitedCounts.get(b) ?? 0) - (coCitedCounts.get(a) ?? 0) ||
              (a < b ? -1 : 1),
          )
          .slice(0, 50);

        const topCoCited = [...coCitedCounts.entries()]
          .filter(([id]) => !centerRefSet.has(id) && id !== centerOaId)
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .slice(0, 25)
          .map(([id]) => id);

        const oaRelated = (centerFact.relatedWorkIds ?? [])
          .map((id) => normalizeOpenAlexId(id))
          .filter((id): id is string => Boolean(id && id !== centerOaId))
          .slice(0, 15);

        const factsToFetch = [
          ...new Set([...topRefs, ...topCoCited, ...oaRelated]),
        ]
          .filter((id) => force || !working.works[id])
          .slice(0, 90);

        if (factsToFetch.length) {
          const fetched = await fetchOpenAlexWorksByIds(
            factsToFetch,
            reqOptions,
          );
          for (const [id, fact] of fetched) working.works[id] = fact;
        }

        if (!isCurrent()) {
          return idleEvent(existingCache);
        }

        // Bibliographic coupling: discover sibling works sharing references with center.
        const couplingIds: string[] = [];
        if (topRefs.length) {
          const couplingSeeds = [...topRefs]
            .sort((a, b) => {
              const ca = working.works[a]?.citedByCount;
              const cb = working.works[b]?.citedByCount;
              const moderateA =
                ca !== undefined && ca >= 5 && ca <= 5000 ? 0 : 1;
              const moderateB =
                cb !== undefined && cb >= 5 && cb <= 5000 ? 0 : 1;
              if (moderateA !== moderateB) return moderateA - moderateB;
              const coDiff =
                (coCitedCounts.get(b) ?? 0) - (coCitedCounts.get(a) ?? 0);
              if (coDiff !== 0) return coDiff;
              return (ca ?? Infinity) - (cb ?? Infinity);
            })
            .slice(0, 15);

          try {
            const coupled = await fetchOpenAlexForwardCitations(couplingSeeds, {
              ...reqOptions,
              perBatchLimit: 50,
              batchSize: 15,
            });
            const citingSet = new Set(citingIds);
            const scoredCoupled: Array<{
              id: string;
              overlap: number;
              cites: number;
            }> = [];
            for (const fact of coupled.works) {
              working.works[fact.openAlexId] = fact;
              if (
                fact.openAlexId === centerOaId ||
                citingSet.has(fact.openAlexId)
              ) {
                continue;
              }
              let overlap = 0;
              for (const rawRef of fact.referencedWorkIds) {
                const refOa = normalizeOpenAlexId(rawRef);
                if (refOa && centerRefSet.has(refOa)) overlap++;
              }
              if (overlap > 0) {
                scoredCoupled.push({
                  id: fact.openAlexId,
                  overlap,
                  cites: fact.citedByCount ?? 0,
                });
              }
            }
            scoredCoupled.sort(
              (a, b) =>
                b.overlap - a.overlap ||
                b.cites - a.cites ||
                (a.id < b.id ? -1 : 1),
            );
            for (const entry of scoredCoupled.slice(0, 30)) {
              couplingIds.push(entry.id);
            }
          } catch (error) {
            if (signal.aborted) throw error;
            // Bibliographic coupling is an enhancement; keep prior + citing net on failure.
          }
        }

        const relatedIds = [
          ...new Set([...topCoCited, ...oaRelated, ...couplingIds]),
        ]
          .filter((id) => id !== centerOaId)
          .slice(0, 60);

        working.paperNets[centerOaId] = {
          seedOpenAlexId: centerOaId,
          citingIds: citingIds.slice(0, 60),
          relatedIds,
          truncated: forward.truncated,
          fetchedAt: now,
        };
      }

      if (!isCurrent()) {
        return idleEvent(existingCache);
      }

      await this.persistMergedCache(
        workspace,
        existingCache,
        working,
        job.changedSources,
        isCurrent,
      );

      if (!isCurrent()) {
        return idleEvent(existingCache);
      }

      this.paperJobs.delete(sourceId);
      const netFetchedAt = centerOaId
        ? working.paperNets[centerOaId]?.fetchedAt
        : undefined;
      return emit({
        workspaceId: workspace.workspaceId,
        sourceId,
        state: 'idle',
        ...(netFetchedAt ? { enrichedAt: netFetchedAt } : {}),
      });
    } catch (error) {
      const cachedFetchedAt = this.paperNetFetchedAt(sourceId);
      if (
        signal.aborted ||
        this.paperJobs.get(sourceId)?.generation !== generation
      ) {
        return {
          workspaceId: workspace.workspaceId,
          sourceId,
          state: 'idle',
          ...(cachedFetchedAt ? { enrichedAt: cachedFetchedAt } : {}),
        };
      }
      this.paperJobs.delete(sourceId);
      const message = error instanceof Error ? error.message : String(error);
      return emit({
        workspaceId: workspace.workspaceId,
        sourceId,
        state: 'error',
        error: message,
        ...(cachedFetchedAt ? { enrichedAt: cachedFetchedAt } : {}),
      });
    }
  }
}
