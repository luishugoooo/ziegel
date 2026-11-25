import { readFile } from 'node:fs/promises';
import {
  type CitationEnrichmentCache,
  createEmptyEnrichmentCache,
  extractArxivId,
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
  ProjectUpdatedEvent,
} from '../shared/ipc';
import type { NoscoService } from './nosco-service';
import { atomicWrite, fileInfo, isMissing, projectPath } from './project-files';
import type { ProjectManager } from './project-manager';
import type { SemanticIndexService } from './semantic-index-service';

type Fetch = typeof globalThis.fetch;

const MAX_EXTERNAL_REF_DOI_FETCH = 80;
const MAX_EXTERNAL_REF_METADATA_LOOKUPS = 15;
const MAX_REFERENCED_WORK_FACTS = 100;
const PROJECT_WIDE_DISCOVERY_KEY = 'project';

export interface CitationEnrichmentServiceOptions {
  projects: Pick<
    ProjectManager,
    'addListener' | 'getActiveProjectContext' | 'getActiveProjectLocation'
  >;
  nosco: Pick<NoscoService, 'checkAvailability'>;
  semanticIndex: Pick<SemanticIndexService, 'getVisualCitationGraph'>;
  fetchImpl?: Fetch;
  getApiKey?: () => Promise<string | undefined> | string | undefined;
  onStatusUpdated?: (event: CitationEnrichmentStatusEvent) => void;
}

async function enrichmentCachePath(root: string): Promise<string> {
  return projectPath(root, '.ziegel/cache/citation-enrichment.json', 'cache');
}

function lookupDoiForCandidate(candidate: {
  doi?: string;
  arxivId?: string;
}): string | undefined {
  const direct = extractDoi(candidate.doi ?? '')?.toLowerCase();
  if (direct) return direct;
  const arxiv = extractArxivId(candidate.arxivId ?? '')
    ?.toLowerCase()
    .replace(/v\d+$/i, '');
  return arxiv ? `10.48550/arxiv.${arxiv}` : undefined;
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
        sourceAliases: raw.sourceAliases ?? {},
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
  const ignorePath = await projectPath(root, '.ziegel/cache/.gitignore');
  if (!(await fileInfo(ignorePath))) {
    await atomicWrite(ignorePath, '*\n');
  }
  await atomicWrite(await enrichmentCachePath(root), JSON.stringify(cache));
}

export class CitationEnrichmentService {
  private activeProject?: {
    projectId: string;
    path: string;
    cache?: CitationEnrichmentCache;
  };
  private activeJob?: {
    projectId: string;
    generation: number;
    controller: AbortController;
  };
  private jobSeq = 0;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: CitationEnrichmentServiceOptions) {
    this.unsubscribe = options.projects.addListener({
      onProjectUpdated: (event) => this.handleProjectUpdated(event),
    });
  }

  dispose(): void {
    this.cancelJob();
    this.unsubscribe();
  }

  private handleProjectUpdated(event: ProjectUpdatedEvent): void {
    if (!event.activeProjectId) {
      this.cancelJob();
      this.activeProject = undefined;
      return;
    }
    if (event.projectId !== event.activeProjectId || !event.snapshot) return;
    if (
      this.activeProject?.projectId !== event.projectId ||
      this.activeProject.path !== event.snapshot.path
    ) {
      this.cancelJob();
      this.activeProject = {
        projectId: event.projectId,
        path: event.snapshot.path,
      };
    }
  }

  private cancelJob(): void {
    if (!this.activeJob) return;
    const { projectId, controller } = this.activeJob;
    this.activeJob = undefined;
    controller.abort();
    this.options.onStatusUpdated?.({
      projectId,
      state: 'idle',
      enrichedAt: this.activeProject?.cache?.lastEnrichedAt,
    });
  }

  async cancel(): Promise<void> {
    this.cancelJob();
  }

  private async ensureProjectCache(
    projectId: string,
    root: string,
  ): Promise<CitationEnrichmentCache> {
    if (
      this.activeProject?.projectId === projectId &&
      this.activeProject.path === root &&
      this.activeProject.cache
    ) {
      return this.activeProject.cache;
    }
    const cache = await loadCacheFromDisk(root);
    this.activeProject = { projectId, path: root, cache };
    return cache;
  }

  async readActiveCache(): Promise<CitationEnrichmentCache | null> {
    const location = await this.options.projects.getActiveProjectLocation();
    if (!location) return null;
    return this.ensureProjectCache(location.projectId, location.path);
  }

  async findPromotedSourceId(
    projectId: string,
    openAlexId?: string,
  ): Promise<string | undefined> {
    const normalized = normalizeOpenAlexId(openAlexId);
    if (!normalized) return undefined;
    const location = await this.options.projects.getActiveProjectLocation();
    if (!location || location.projectId !== projectId) return undefined;
    const cache = await this.ensureProjectCache(
      location.projectId,
      location.path,
    );
    for (const [sourceId, alias] of Object.entries(cache.sourceAliases)) {
      if (normalizeOpenAlexId(alias) === normalized) return sourceId;
    }
    return undefined;
  }

  async recordPromotedAlias(
    projectId: string,
    sourceId: string,
    openAlexId?: string,
    projectRoot?: string,
  ): Promise<void> {
    const normalized = normalizeOpenAlexId(openAlexId);
    if (!normalized) return;
    let root = projectRoot;
    if (!root) {
      const location = await this.options.projects.getActiveProjectLocation();
      if (!location || location.projectId !== projectId) return;
      root = location.path;
    }
    const cache =
      this.activeProject?.projectId === projectId &&
      this.activeProject.path === root &&
      this.activeProject.cache
        ? this.activeProject.cache
        : await loadCacheFromDisk(root);
    if (cache.sourceAliases[sourceId] === normalized) return;
    const updated = {
      ...cache,
      sourceAliases: { ...cache.sourceAliases, [sourceId]: normalized },
    };
    if (
      this.activeProject?.projectId === projectId &&
      this.activeProject.path === root
    ) {
      this.activeProject.cache = updated;
    }
    await saveCacheToDisk(root, updated);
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
    const project = await this.options.projects.getActiveProjectContext();
    if (!project) {
      throw new Error('Open a project first.');
    }

    this.cancelJob();
    const generation = ++this.jobSeq;
    const controller = new AbortController();
    const { signal } = controller;
    this.activeJob = {
      projectId: project.projectId,
      generation,
      controller,
    };

    const isCurrent = () =>
      !signal.aborted &&
      this.activeJob?.generation === generation &&
      this.activeJob.projectId === project.projectId;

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
        projectId: project.projectId,
        state: 'idle',
        enrichedAt: this.activeProject?.cache?.lastEnrichedAt,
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
      projectId: project.projectId,
      state: 'enriching',
      message: 'Resolving project papers…',
    });

    try {
      const existingCache = await this.ensureProjectCache(
        project.projectId,
        project.path,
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

      // Step A: Resolve project sources to OpenAlex works.
      const sourcesToResolve = options?.focusSourceId
        ? project.sources.filter((s) => s.id === options.focusSourceId)
        : project.sources;
      const doiSources: Array<{ source: SourceItem; doi: string; fp: string }> =
        [];
      const metadataSources: Array<{ source: SourceItem; fp: string }> = [];

      for (const source of sourcesToResolve) {
        const fp = sourceEnrichmentFingerprint(source);
        const aliasOa = normalizeOpenAlexId(working.sourceAliases[source.id]);
        if (aliasOa && !force && working.works[aliasOa]) continue;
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
      const missingAliasIds = Object.values(working.sourceAliases)
        .map((id) => normalizeOpenAlexId(id))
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
          projectId: project.projectId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      // Collect resolved project OpenAlex IDs.
      const resolvedProjectIds: string[] = [];
      let focusOpenAlexId: string | undefined;
      for (const source of project.sources) {
        const alias = normalizeOpenAlexId(working.sourceAliases[source.id]);
        const res = working.sourceResolutions[source.id];
        const oaId =
          alias ??
          (res?.openAlexId &&
          res.fingerprint === sourceEnrichmentFingerprint(source)
            ? normalizeOpenAlexId(res.openAlexId)
            : undefined);
        if (oaId) {
          resolvedProjectIds.push(oaId);
          if (source.id === options?.focusSourceId) focusOpenAlexId = oaId;
        }
      }

      // Step B: Enrich top missing local references & project referenced_works.
      emit({
        projectId: project.projectId,
        state: 'enriching',
        message: 'Enriching referenced papers…',
      });
      const baseGraph = await this.options.semanticIndex.getVisualCitationGraph(
        working,
        project.projectId,
      );
      if (!isCurrent()) {
        return {
          projectId: project.projectId,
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
                node.citedByProjectIds.includes(options.focusSourceId)),
          )
          .sort((a, b) =>
            a.kind === 'external' && b.kind === 'external'
              ? b.citedByProjectIds.length - a.citedByProjectIds.length
              : 0,
          );

        const extWithDoi: Array<{
          id: string;
          doi: string;
          fallback?: {
            id: string;
            title: string;
            authors: SourceItem['authors'];
            year?: string;
          };
        }> = [];
        const extWithoutDoi: Array<{
          id: string;
          title: string;
          authors: SourceItem['authors'];
          year?: string;
        }> = [];

        for (const node of localExternals) {
          if (node.kind !== 'external') continue;
          if (!force && node.openAlexId && working.works[node.openAlexId])
            continue;
          if (!force && working.bibResolutions[node.id]?.openAlexId === null)
            continue;
          const doi = lookupDoiForCandidate(node);
          const eligibleForMetadata =
            node.citedByProjectIds.length >= 2 || project.sources.length <= 3;
          if (doi) {
            if (extWithDoi.length < MAX_EXTERNAL_REF_DOI_FETCH) {
              extWithDoi.push({
                id: node.id,
                doi,
                ...(eligibleForMetadata
                  ? {
                      fallback: {
                        id: node.id,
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
              id: node.id,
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
          for (const { id, doi, fallback } of extWithDoi) {
            const fact = byDoi.get(doi);
            if (fact) {
              working.works[fact.openAlexId] = fact;
              working.bibResolutions[id] = {
                openAlexId: fact.openAlexId,
                resolvedAt: now,
              };
            } else if (
              fallback &&
              extWithoutDoi.length < MAX_EXTERNAL_REF_METADATA_LOOKUPS
            ) {
              extWithoutDoi.push(fallback);
            } else {
              working.bibResolutions[id] = {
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
            working.bibResolutions[entry.id] = {
              openAlexId: fact.openAlexId,
              resolvedAt: now,
            };
          } else {
            working.bibResolutions[entry.id] = {
              openAlexId: null,
              resolvedAt: now,
            };
          }
        }
      }

      // Fetch OpenAlex facts for shared referenced_works of project sources (helps PDF-less sources).
      const refFreq = new Map<string, number>();
      const refSeeds = focusOpenAlexId ? [focusOpenAlexId] : resolvedProjectIds;
      for (const oaId of refSeeds) {
        const fact = working.works[oaId];
        if (!fact) continue;
        for (const refId of fact.referencedWorkIds) {
          if (resolvedProjectIds.includes(refId)) continue;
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
        : resolvedProjectIds;
      if (discoverySeeds.length) {
        emit({
          projectId: project.projectId,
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
          : PROJECT_WIDE_DISCOVERY_KEY;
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
          projectId: project.projectId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      working.lastEnrichedAt = now;
      // Preserve any sourceAliases written concurrently by node promotion during enrichment.
      if (
        this.activeProject?.projectId === project.projectId &&
        this.activeProject.path === project.path &&
        this.activeProject.cache
      ) {
        working.sourceAliases = {
          ...working.sourceAliases,
          ...this.activeProject.cache.sourceAliases,
        };
      }
      await saveCacheToDisk(project.path, working);
      if (!isCurrent()) {
        return {
          projectId: project.projectId,
          state: 'idle',
          enrichedAt: existingCache.lastEnrichedAt,
        };
      }

      this.activeProject = {
        projectId: project.projectId,
        path: project.path,
        cache: working,
      };
      this.activeJob = undefined;
      return emit({
        projectId: project.projectId,
        state: 'idle',
        enrichedAt: working.lastEnrichedAt,
      });
    } catch (error) {
      if (signal.aborted || this.activeJob?.generation !== generation) {
        return {
          projectId: project.projectId,
          state: 'idle',
          enrichedAt: this.activeProject?.cache?.lastEnrichedAt,
        };
      }
      this.activeJob = undefined;
      const message = error instanceof Error ? error.message : String(error);
      return emit({
        projectId: project.projectId,
        state: 'error',
        error: message,
        enrichedAt: this.activeProject?.cache?.lastEnrichedAt,
      });
    }
  }
}
