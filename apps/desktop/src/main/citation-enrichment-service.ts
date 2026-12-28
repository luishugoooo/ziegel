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
  workspaceIndex: Pick<WorkspaceIndexService, 'getVisualCitationGraph'>;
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
        this.activeJob?.changedSources.set(id, undefined);
      }
      for (const source of event.upsertedSources ?? []) {
        const fingerprint = sourceEnrichmentFingerprint(source);
        if (
          resolutions?.[source.id]?.fingerprint !== fingerprint &&
          resolutions
        )
          delete resolutions[source.id];
        this.activeJob?.changedSources.set(source.id, fingerprint);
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

  private cancelJob(): void {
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
      const doiSources: Array<{ source: SourceItem; doi: string; fp: string }> =
        [];
      const metadataSources: Array<{ source: SourceItem; fp: string }> = [];

      for (const source of sourcesToResolve) {
        const fp = sourceEnrichmentFingerprint(source);
        const aliasOa = normalizeOpenAlexId(source.openAlexId);
        if (aliasOa) continue;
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
        signal.throwIfAborted();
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

      // Fetch missing work facts for aliased sources (e.g. promoted DOI-less works).
      const missingAliasIds = sourcesToResolve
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
        const alias = normalizeOpenAlexId(source.openAlexId);
        const res = working.sourceResolutions[source.id];
        const oaId =
          alias ??
          (res?.openAlexId &&
          res.fingerprint === sourceEnrichmentFingerprint(source)
            ? normalizeOpenAlexId(res.openAlexId)
            : undefined);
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
      await this.serializeCache(workspace.path, async () => {
        if (!isCurrent()) return;
        for (const [id, fingerprint] of this.activeJob?.changedSources ?? []) {
          if (
            fingerprint === undefined ||
            working.sourceResolutions[id]?.fingerprint !== fingerprint
          )
            delete working.sourceResolutions[id];
        }
        await saveCacheToDisk(workspace.path, working);
        if (isCurrent()) {
          this.activeWorkspace = {
            workspaceId: workspace.workspaceId,
            path: workspace.path,
            cache: working,
          };
        }
      });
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
}
