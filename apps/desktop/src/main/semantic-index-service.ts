import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  buildCitationGraph,
  buildSourceLink,
  buildVisualCitationGraph,
  type CitationEnrichmentCache,
  collectVisualCitationContexts,
  type SemanticPdfIndex,
  type SemanticSearchHit,
  SemanticSearchIndex,
  type SourceItem,
  type VisualCitationContext,
  type VisualCitationGraph,
} from '@ziegel/shared';
import type {
  ClipFigureInput,
  ClipFigureResult,
  NoscoAvailability,
  ProjectUpdatedEvent,
  SemanticIndexUpdatedEvent,
} from '../shared/ipc';
import type { NoscoService } from './nosco-service';
import { extractPdfFallback } from './pdf-fallback';
import {
  atomicWrite,
  computeFileSha256,
  fileInfo,
  isMissing,
  projectPath,
} from './project-files';
import type { ProjectManager } from './project-manager';

type ProjectContext = NonNullable<
  Awaited<ReturnType<ProjectManager['getActiveProjectContext']>>
>;

const citationFields = [
  'citekey',
  'type',
  'title',
  'authors',
  'year',
  'venue',
  'doi',
  'arxivId',
  'pmid',
  'pmcid',
  'isbn',
  'collectionIds',
  'attachment',
] as const;

function pdfAttachment(source: SourceItem) {
  return source.attachment?.kind === 'pdf' ? source.attachment : undefined;
}

interface ActiveIndex {
  projectId: string;
  path: string;
  sources: Map<string, SourceItem>;
  pdfs: Map<string, SemanticPdfIndex>;
  readingPdfs: Map<string, Promise<SemanticPdfIndex | null>>;
  graph: ReturnType<typeof buildCitationGraph> | null;
  visualGraph?: {
    enrichment: CitationEnrichmentCache | null;
    graph: VisualCitationGraph;
  };
  graphRevision: number;
  searchRevision: number;
  search: SemanticSearchIndex | null;
  building?: Promise<void>;
  updating: Set<Promise<void>>;
}

const maxPngBytes = 15 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function markdownText(value: string) {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\[`*_[\]<>!&]/g, '\\$&');
}

async function cachePath(root: string, sha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid PDF hash.');
  return projectPath(root, `.ziegel/cache/${sha256}.json`, 'cache');
}

async function readIndex(
  root: string,
  sha256: string,
): Promise<SemanticPdfIndex | null> {
  try {
    const index = JSON.parse(
      await readFile(await cachePath(root, sha256), 'utf8'),
    );
    if (
      index?.version === 1 &&
      index.sha256 === sha256 &&
      (index.engine === 'nosco' || index.engine === 'fallback') &&
      index.document?.header &&
      Number.isSafeInteger(index.document.page_count)
    )
      return index;
    return null;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

export class SemanticIndexService {
  private readonly inFlight = new Map<
    string,
    {
      result: Promise<SemanticPdfIndex>;
      sourceIds: Set<string>;
    }
  >();
  private active?: ActiveIndex;
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly projects: ProjectManager,
    private readonly nosco: NoscoService,
    private readonly onIndexUpdated?: (
      event: SemanticIndexUpdatedEvent,
    ) => void,
  ) {
    projects.addListener({
      onProjectUpdated: (event, updatedPdfHashes) =>
        this.projectUpdated(event, updatedPdfHashes),
      onNoteUpdated: ({ projectId, path, content }) => {
        const active = this.active;
        if (!active || active.projectId !== projectId) return;
        active.searchRevision++;
        if (content === null) active.search?.removeNote(path);
        else
          active.search?.setNote({
            path,
            title:
              /^#[ \t]+(.+)$/m.exec(content)?.[1].trim() ??
              basename(path, extname(path)),
            content,
          });
      },
    });
  }

  private useProject(project: ProjectContext): ActiveIndex {
    if (
      this.active?.projectId !== project.projectId ||
      this.active.path !== project.path
    ) {
      this.active = {
        projectId: project.projectId,
        path: project.path,
        sources: new Map(project.sources.map((source) => [source.id, source])),
        pdfs: new Map(),
        readingPdfs: new Map(),
        graph: null,
        graphRevision: 0,
        searchRevision: 0,
        search: null,
        updating: new Set(),
      };
    }
    return this.active;
  }

  private projectUpdated(
    { projectId, activeProjectId, snapshot }: ProjectUpdatedEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    if (!activeProjectId) {
      this.active = undefined;
      return;
    }
    if (projectId !== activeProjectId || !snapshot) return;
    const active = this.useProject({
      projectId,
      path: snapshot.path,
      sources: snapshot.project.sources,
    });
    const previous = active.sources;
    const next = new Map(
      snapshot.project.sources.map((source) => [source.id, source]),
    );
    active.sources = next;

    for (const sha256 of updatedPdfHashes ?? []) {
      active.pdfs.delete(sha256);
      active.readingPdfs.delete(sha256);
    }
    let graphChanged =
      Boolean(updatedPdfHashes?.size) || previous.size !== next.size;
    for (const id of previous.keys()) {
      if (next.has(id)) continue;
      active.searchRevision++;
      active.search?.removeSource(id);
    }
    for (const source of next.values()) {
      const before = previous.get(source.id);
      if (
        !before ||
        citationFields.some(
          (field) => !isDeepStrictEqual(before[field], source[field]),
        )
      )
        graphChanged = true;
      const beforePdf = before ? pdfAttachment(before) : undefined;
      const nextPdf = pdfAttachment(source);
      const pdfChanged =
        !before ||
        beforePdf?.path !== nextPdf?.path ||
        beforePdf?.sha256 !== nextPdf?.sha256 ||
        (nextPdf?.sha256 !== undefined &&
          updatedPdfHashes?.has(nextPdf.sha256));
      if (pdfChanged) {
        active.searchRevision++;
        if (active.search) this.updateSearchSource(active, source);
      } else if (
        before.title !== source.title ||
        before.abstract !== source.abstract ||
        !isDeepStrictEqual(before.highlights, source.highlights)
      ) {
        active.searchRevision++;
        active.search?.setSourceMetadata(source);
      }
    }
    if (graphChanged) this.invalidateGraph(active);
  }

  private invalidateGraph(active: ActiveIndex) {
    active.graph = null;
    active.visualGraph = undefined;
    active.graphRevision++;
  }

  private updateSearchSource(active: ActiveIndex, source: SourceItem) {
    const search = active.search;
    if (!search) return;
    search.setSource(source, null);
    const pdf = pdfAttachment(source);
    if (!pdf) return;
    const task = this.sourceIndex(active, source)
      .then((index) => {
        const latest = active.sources.get(source.id);
        const latestPdf = latest ? pdfAttachment(latest) : undefined;
        if (
          latest &&
          latestPdf?.path === pdf.path &&
          latestPdf?.sha256 === pdf.sha256
        ) {
          search.setSourcePdfIndex(
            latest,
            active.pdfs.get(index?.sha256 ?? '') ?? index,
          );
        }
      })
      .catch(console.warn)
      .finally(() => active.updating.delete(task));
    active.updating.add(task);
  }

  private async readCachedIndex(
    active: ActiveIndex,
    sha256: string,
  ): Promise<SemanticPdfIndex | null> {
    const cached = active.pdfs.get(sha256);
    if (cached) return cached;
    let pending = active.readingPdfs.get(sha256);
    if (!pending) {
      pending = readIndex(active.path, sha256)
        .then((index) => {
          const latest = active.pdfs.get(sha256);
          if (latest) return latest;
          if (active.readingPdfs.get(sha256) !== pending)
            return this.readCachedIndex(active, sha256);
          if (index) active.pdfs.set(sha256, index);
          return index;
        })
        .finally(() => {
          if (active.readingPdfs.get(sha256) === pending)
            active.readingPdfs.delete(sha256);
        });
      active.readingPdfs.set(sha256, pending);
    }
    return pending;
  }

  private async sourceIndex(active: ActiveIndex, source: SourceItem) {
    const pdf = await this.resolvePdf(active, source);
    return pdf ? this.readCachedIndex(active, pdf.sha256) : null;
  }

  private async resolvePdf(
    project: Pick<ProjectContext, 'path' | 'projectId'>,
    source: SourceItem,
  ) {
    const attachment = pdfAttachment(source);
    if (!attachment) return null;
    const path = await projectPath(project.path, attachment.path, 'pdfSources');
    if (!(await fileInfo(path))) return null;
    return { relative: attachment.path, sha256: attachment.sha256 };
  }

  isBusy(): boolean {
    return this.running > 0;
  }

  async readCachedPdfIndex(
    projectRoot: string,
    sha256: string,
  ): Promise<SemanticPdfIndex | null> {
    if (this.active?.path === projectRoot) {
      const cached = this.active.pdfs.get(sha256);
      if (cached) return cached;
    }
    return readIndex(projectRoot, sha256);
  }

  async getIndex(sourceId: string): Promise<SemanticPdfIndex | null> {
    const project = await this.projects.getActiveProjectContext();
    const source = project?.sources.find(({ id }) => id === sourceId);
    if (!project || !source) return null;
    const active = this.useProject(project);
    const pdf = await this.resolvePdf(project, source);
    if (!pdf) return null;
    const cached = await this.readCachedIndex(active, pdf.sha256);
    if (!cached)
      void this.index(project, source, false, active).catch(console.warn);
    return cached;
  }

  async indexSource(
    sourceId: string,
    options?: { force?: boolean; projectId?: string },
  ): Promise<SemanticPdfIndex | null> {
    const project = await this.projects.getActiveProjectContext();
    if (
      !project ||
      (options?.projectId && project.projectId !== options.projectId)
    )
      return null;
    const source = project.sources.find(({ id }) => id === sourceId);
    return source ? this.index(project, source, Boolean(options?.force)) : null;
  }

  async reindex(sourceId: string): Promise<SemanticPdfIndex | null> {
    return this.indexSource(sourceId, { force: true });
  }

  private async index(
    project: ProjectContext,
    source: SourceItem,
    force: boolean,
    active = this.useProject(project),
    previousIndex?: SemanticPdfIndex,
  ) {
    const pdf = await this.resolvePdf(project, source);
    if (!pdf) return null;
    const { sha256, relative } = pdf;
    if (!force) {
      const cached = await this.readCachedIndex(active, sha256);
      if (cached?.engine === 'nosco') return cached;
    }
    const key = `${project.path}:${sha256}`;
    let job = this.inFlight.get(key);
    if (!job) {
      const sourceIds = new Set<string>();
      const result = this.parse(project.path, relative, sha256, previousIndex)
        .then(async (index) => {
          if (index === previousIndex) return index;
          const current = await this.projects.getActiveProjectContext();
          if (
            this.active?.path === project.path &&
            this.active.projectId === project.projectId
          ) {
            const active = this.active;
            active.pdfs.set(sha256, index);
            this.invalidateGraph(active);
            active.searchRevision++;
            for (const source of active.sources.values()) {
              const sourcePdf = pdfAttachment(source);
              if (sourcePdf && sourcePdf.sha256 === sha256)
                active.search?.setSourcePdfIndex(source, index);
            }
          }
          for (const sourceId of sourceIds) {
            if (
              current?.path === project.path &&
              current.projectId === project.projectId &&
              !current.sources.some(
                (entry) =>
                  entry.id === sourceId &&
                  pdfAttachment(entry)?.sha256 === sha256,
              )
            )
              continue;
            this.onIndexUpdated?.({
              projectId: project.projectId,
              sourceId,
              index,
            });
          }
          return index;
        })
        .finally(() => this.inFlight.delete(key));
      job = { result, sourceIds };
      this.inFlight.set(key, job);
    }
    job.sourceIds.add(source.id);
    return job.result;
  }

  private async parse(
    root: string,
    relative: string,
    sha256: string,
    previousIndex?: SemanticPdfIndex,
  ): Promise<SemanticPdfIndex> {
    if (this.running < 1) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      const pdfPath = await projectPath(root, relative, 'pdfSources');
      const availability = await this.nosco
        .checkAvailability()
        .catch(() => null);
      const document =
        availability?.available && availability.modelMode === 'full'
          ? await this.nosco.processFulltext(pdfPath).catch(() => undefined)
          : undefined;
      const base = {
        version: 1 as const,
        sha256,
        extractedAt: new Date().toISOString(),
      };
      let index: SemanticPdfIndex;
      if (
        document?.header &&
        Number.isSafeInteger(document.page_count) &&
        document.page_count > 0
      ) {
        index = {
          ...base,
          engine: 'nosco',
          noscoVersion: availability?.version,
          document,
        };
      } else {
        if (previousIndex) return previousIndex;
        const fallback = await extractPdfFallback(pdfPath);
        index = {
          ...base,
          engine: 'fallback',
          document: fallback.document,
          isScanned: fallback.isScanned,
        };
      }
      if (
        (await computeFileSha256(
          await projectPath(root, relative, 'pdfSources'),
        )) !== sha256
      )
        throw new Error('The PDF changed during indexing.');
      const ignorePath = await projectPath(root, '.ziegel/cache/.gitignore');
      if (!(await fileInfo(ignorePath))) {
        await atomicWrite(ignorePath, '*\n');
      }
      await atomicWrite(await cachePath(root, sha256), JSON.stringify(index));
      return index;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  async indexProjectInBackground(): Promise<void> {
    const project = await this.projects.getActiveProjectContext();
    if (!project) return;
    const active = this.useProject(project);
    let availability: Promise<NoscoAvailability | undefined> | undefined;
    const getAvailability = () => {
      availability ??= this.nosco.checkAvailability().catch(() => undefined);
      return availability;
    };
    await Promise.all(
      project.sources
        .map(async (source) => {
          const pdf = await this.resolvePdf(project, source);
          if (!pdf) return;
          await this.inFlight
            .get(`${project.path}:${pdf.sha256}`)
            ?.result.catch(() => undefined);
          const cached = await this.readCachedIndex(active, pdf.sha256);
          if (!cached) {
            await this.index(project, source, false, active);
            return;
          }
          const nosco = await getAvailability();
          if (!nosco?.available || nosco.modelMode !== 'full') return;
          if (cached.engine === 'fallback') {
            await this.index(project, source, false, active);
          } else if (nosco.version && nosco.version !== cached.noscoVersion) {
            await this.index(project, source, true, active, cached);
          }
        })
        .map((task) => task.catch(console.warn)),
    );
  }

  private async currentIndex() {
    const location = await this.projects.getActiveProjectLocation();
    if (!location) return undefined;
    if (
      this.active?.projectId === location.projectId &&
      this.active.path === location.path
    )
      return this.active;
    const project = await this.projects.getActiveProjectContext();
    return project ? this.useProject(project) : undefined;
  }

  async isFullNoscoAvailable(): Promise<boolean> {
    const availability = await this.nosco.checkAvailability().catch(() => null);
    return Boolean(
      availability?.available && availability.modelMode === 'full',
    );
  }

  async getVisualCitationGraph(
    enrichment?: CitationEnrichmentCache | null,
    expectedProjectId?: string,
  ): Promise<VisualCitationGraph | null> {
    if (!(await this.isFullNoscoAvailable())) return null;
    const active = await this.currentIndex();
    if (!active) return null;
    if (expectedProjectId && active.projectId !== expectedProjectId) {
      return null;
    }
    // Enrichment jobs pass a mutable working copy with an explicit project ID.
    const canReuse = expectedProjectId === undefined;
    const enrichmentCache = enrichment ?? null;
    while (this.active === active) {
      if (canReuse && active.visualGraph?.enrichment === enrichmentCache) {
        return active.visualGraph.graph;
      }
      const revision = active.graphRevision;
      const sources = [...active.sources.values()];
      const entries = await Promise.all(
        sources.map(async (source) => {
          const index = await this.sourceIndex(active, source);
          return index?.engine === 'nosco' ? [[source.id, index] as const] : [];
        }),
      );
      if (this.active === active && revision === active.graphRevision) {
        if (canReuse && active.visualGraph?.enrichment === enrichmentCache) {
          return active.visualGraph.graph;
        }
        const graph = buildVisualCitationGraph(
          sources,
          Object.fromEntries(entries.flat()),
          enrichment,
        );
        if (canReuse)
          active.visualGraph = { enrichment: enrichmentCache, graph };
        return graph;
      }
    }
    return this.getVisualCitationGraph(enrichment, expectedProjectId);
  }

  async getCitationContexts(
    fromSourceIds: string[],
    targetNodeId: string,
    enrichment?: CitationEnrichmentCache | null,
  ): Promise<Record<string, VisualCitationContext[]>> {
    if (!fromSourceIds.length) return {};
    const graph = await this.getVisualCitationGraph(enrichment);
    if (!graph) return {};
    const active = await this.currentIndex();
    if (!active) return {};
    const targetNode = graph.nodes.find((node) => node.id === targetNodeId);
    if (!targetNode) return {};
    const entries = await Promise.all(
      [...new Set(fromSourceIds)].map(async (fromSourceId) => {
        const fromSource = active.sources.get(fromSourceId);
        if (!fromSource) return [fromSourceId, []] as const;
        const fromIndex = await this.sourceIndex(active, fromSource);
        return [
          fromSourceId,
          collectVisualCitationContexts(
            fromSource,
            fromIndex,
            targetNode,
            enrichment,
          ),
        ] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  async getCitationGraph(): Promise<ReturnType<typeof buildCitationGraph>> {
    const active = await this.currentIndex();
    if (!active) return buildCitationGraph([], {});
    while (this.active === active) {
      if (active.graph) return active.graph;
      const revision = active.graphRevision;
      const sources = [...active.sources.values()];
      const entries = await Promise.all(
        sources.map(async (source) => {
          const index = await this.sourceIndex(active, source);
          return index ? [[source.id, index] as const] : [];
        }),
      );
      if (this.active === active && revision === active.graphRevision) {
        active.graph ??= buildCitationGraph(
          sources,
          Object.fromEntries(entries.flat()),
        );
        return active.graph;
      }
    }
    return this.getCitationGraph();
  }

  private async buildSearch(active: ActiveIndex) {
    while (this.active === active && !active.search) {
      const revision = active.searchRevision;
      const snapshot = await this.projects.getActiveProject();
      if (!snapshot || this.active !== active) return;
      const search = new SemanticSearchIndex();
      const sources = snapshot.project.sources;
      const [indices, notes] = await Promise.all([
        Promise.all(sources.map((source) => this.sourceIndex(active, source))),
        Promise.all(
          snapshot.notes.map(async (note) => ({
            ...note,
            content: await readFile(
              await projectPath(active.path, note.path, 'notes'),
              'utf8',
            ).catch((error) => {
              if (!isMissing(error)) throw error;
              return '';
            }),
          })),
        ),
      ]);
      if (this.active !== active || revision !== active.searchRevision)
        continue;
      for (const [i, source] of sources.entries()) {
        search.setSource(source, indices[i]);
        if ((i + 1) % 4 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.active !== active || revision !== active.searchRevision)
            break;
        }
      }
      if (this.active !== active || revision !== active.searchRevision)
        continue;
      for (const [i, note] of notes.entries()) {
        search.setNote(note);
        if ((i + 1) % 20 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.active !== active || revision !== active.searchRevision)
            break;
        }
      }
      if (this.active !== active || revision !== active.searchRevision)
        continue;
      active.search = search;
    }
  }

  async search(
    query: string,
    zones?: SemanticSearchHit['zone'][],
  ): Promise<SemanticSearchHit[]> {
    if (!query.trim()) return [];
    const active = await this.currentIndex();
    if (!active) return [];
    if (!active.search) {
      active.building ??= this.buildSearch(active).finally(() => {
        active.building = undefined;
      });
      await active.building;
    }
    while (this.active === active && active.updating.size)
      await Promise.all(active.updating);
    if (this.active !== active) return this.search(query, zones);
    return active.search?.search(query, { zones }) ?? [];
  }

  async clipFigure(input: ClipFigureInput): Promise<ClipFigureResult> {
    if (!Number.isSafeInteger(input.page) || input.page < 1)
      throw new Error('A figure requires a positive page number.');
    const base64 = input.pngBase64.replace(/^data:image\/png;base64,/, '');
    if (
      base64.length > Math.ceil(maxPngBytes / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
    )
      throw new Error('Provide a base64 PNG of at most 15 MiB.');
    const png = Buffer.from(base64, 'base64');
    if (
      png.length > maxPngBytes ||
      png.toString('base64') !== base64 ||
      !png.subarray(0, pngSignature.length).equals(pngSignature)
    )
      throw new Error('Provide a base64 PNG of at most 15 MiB.');
    const rawLabel = input.label?.trim() || 'Figure';
    const label = markdownText(rawLabel);
    const caption = markdownText(input.caption ?? '');
    const slug =
      rawLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) || 'figure';
    return this.projects.appendSourceFigure(
      input.sourceId,
      png,
      slug,
      (source, link) =>
        `![${label}](${link})\n*${caption ? `${label}: ${caption}` : label}* ([p. ${input.page}](${buildSourceLink(source.id, { page: input.page })}))`,
    );
  }
}
