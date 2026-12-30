import { readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { basename, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  buildCitationGraph,
  buildPaperCitationGraph,
  buildVisualCitationGraph,
  type CitationEnrichmentCache,
  collectVisualCitationContexts,
  decodeNoscoDocument,
  NoscoContractError,
  type NoscoDocument,
  type PaperCitationGraph,
  paragraphs,
  rootSections,
  type SearchHit,
  type SemanticPdfIndex,
  type SourceAttachment,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  type VisualCitationContext,
  type VisualCitationGraph,
  WorkspaceSearchIndex,
  type WorkspaceSearchOptions,
} from '@ziegel/shared';
import type {
  NoscoAvailability,
  PdfIndexUpdatedEvent,
  WorkspaceChangeEvent,
} from '../shared/ipc';
import { searchDocuments, searchLocation } from './attachment-search';
import { NoscoError, type NoscoService } from './nosco-service';
import { mapWithConcurrency } from './workspace/workspace-store';
import {
  atomicWrite,
  computeFileSha256,
  fileInfo,
  isMissing,
  workspacePath,
} from './workspace-files';
import type { WorkspaceManager } from './workspace-manager';

type WorkspaceContext = NonNullable<
  Awaited<ReturnType<WorkspaceManager['getActiveWorkspaceReadonly']>>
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
  'attachments',
] as const;

function pdfAttachment(source: SourceItem, hash?: string) {
  const file = sourceAttachment(source, hash);
  return file?.kind === 'pdf' ? file : undefined;
}

interface ActiveIndex {
  workspaceId: string;
  path: string;
  sources: Map<string, SourceItem>;
  pdfs: Map<string, SemanticPdfIndex>;
  readingPdfs: Map<string, Promise<SemanticPdfIndex | null>>;
  graph: ReturnType<typeof buildCitationGraph> | null;
  visualGraph?: {
    enrichment: CitationEnrichmentCache | null;
    graph: VisualCitationGraph;
  };
  paperGraphs?: Map<
    string,
    {
      enrichment: CitationEnrichmentCache | null;
      graph: PaperCitationGraph | null;
    }
  >;
  graphRevision: number;
  searchRevision: number;
  search: WorkspaceSearchIndex | null;
  building?: Promise<void>;
  pendingNotes?: Map<string, string | null>;
  pendingPdfHashes?: Set<string>;
  updating: Set<Promise<void>>;
}

function noteSearchDocument(path: string, content: string) {
  if (extname(path).toLowerCase() === '.zcanvas') {
    return {
      path,
      title: basename(path, extname(path)),
      content: '',
    };
  }
  return {
    path,
    title:
      /^#[ \t]+(.+)$/m.exec(content)?.[1].trim() ??
      basename(path, extname(path)),
    content,
  };
}

const minimumSampleTextChars = 32;
const MAX_CACHED_PDFS = 24;
const DEFAULT_PARSE_CONCURRENCY = Math.max(2, Math.min(4, cpus().length - 1));
const INDEX_META_VERSION = 1;

interface PdfIndexMetaEntry {
  mtimeMs: number;
  size: number;
  engine: SemanticPdfIndex['engine'];
  noscoVersion?: string;
}

type PdfIndexMetaMap = Record<string, PdfIndexMetaEntry>;

async function indexMetaPath(root: string) {
  return workspacePath(root, '.ziegel/cache/index-meta.json', 'cache');
}

async function readIndexMeta(root: string): Promise<PdfIndexMetaMap> {
  try {
    const raw = JSON.parse(await readFile(await indexMetaPath(root), 'utf8'));
    if (
      raw?.version !== INDEX_META_VERSION ||
      !raw.entries ||
      typeof raw.entries !== 'object'
    )
      return {};
    return { ...(raw.entries as PdfIndexMetaMap) };
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return {};
    return {};
  }
}

async function writeIndexMeta(root: string, entries: PdfIndexMetaMap) {
  const ignorePath = await workspacePath(root, '.ziegel/cache/.gitignore');
  if (!(await fileInfo(ignorePath))) {
    await atomicWrite(ignorePath, '*\n');
  }
  await atomicWrite(
    await indexMetaPath(root),
    JSON.stringify({ version: INDEX_META_VERSION, entries }),
  );
}

function putCachedPdf(
  cache: Map<string, SemanticPdfIndex>,
  sha256: string,
  index: SemanticPdfIndex,
) {
  if (cache.has(sha256)) cache.delete(sha256);
  cache.set(sha256, index);
  while (cache.size > MAX_CACHED_PDFS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function cachePath(root: string, sha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid PDF hash.');
  return workspacePath(root, `.ziegel/cache/${sha256}.json`, 'cache');
}

export async function readIndex(
  root: string,
  sha256: string,
): Promise<SemanticPdfIndex | null> {
  try {
    const index = JSON.parse(
      await readFile(await cachePath(root, sha256), 'utf8'),
    );
    if (
      index?.version !== 2 ||
      index.sha256 !== sha256 ||
      !['nosco', 'inspect', 'unavailable'].includes(index.engine)
    )
      return null;
    const document = decodeNoscoDocument(index.document);
    return { ...index, ...indexExtraction(document), document };
  } catch (error) {
    if (
      isMissing(error) ||
      error instanceof SyntaxError ||
      error instanceof NoscoContractError
    )
      return null;
    throw error;
  }
}

function indexExtraction(document: NoscoDocument) {
  return {
    extractionStatus: document.extraction_status,
    physicalPageCount: document.physical_page_count,
    failedPages: document.failed_pages,
    pageLabels: document.page_labels,
  };
}

export class WorkspaceIndexService {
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
    private readonly workspaces: WorkspaceManager,
    private readonly nosco: NoscoService,
    private readonly onIndexUpdated?: (event: PdfIndexUpdatedEvent) => void,
  ) {
    workspaces.addListener({
      onWorkspaceChange: (event, updatedPdfHashes) =>
        this.workspaceUpdated(event, updatedPdfHashes),
      onNoteUpdated: ({ workspaceId, path, content }) => {
        const active = this.active;
        if (!active || active.workspaceId !== workspaceId) return;
        if (active.search) {
          if (content === null) active.search.removeNote(path);
          else active.search.setNote(noteSearchDocument(path, content));
        } else {
          active.pendingNotes?.set(path, content);
        }
      },
    });
  }

  private useWorkspace(workspace: WorkspaceContext): ActiveIndex {
    if (
      this.active?.workspaceId !== workspace.workspaceId ||
      this.active.path !== workspace.path
    ) {
      this.active = {
        workspaceId: workspace.workspaceId,
        path: workspace.path,
        sources: new Map(
          workspace.sources.map((source) => [source.id, source]),
        ),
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

  private workspaceUpdated(
    {
      workspaceId,
      activeWorkspaceId,
      snapshot,
      upsertedSources,
      deletedSourceIds,
      kind,
    }: WorkspaceChangeEvent,
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    if (!activeWorkspaceId) {
      this.active = undefined;
      return;
    }
    if (workspaceId !== activeWorkspaceId) return;
    if (snapshot && kind === 'activated') {
      if (
        !this.active ||
        this.active.workspaceId !== workspaceId ||
        this.active.path !== snapshot.path
      ) {
        this.useWorkspace({
          workspaceId,
          path: snapshot.path,
          sources: snapshot.workspace.sources,
        });
        return;
      }
    }
    const active = this.active;
    if (!active || active.workspaceId !== workspaceId) return;
    for (const sha256 of updatedPdfHashes ?? []) {
      active.pdfs.delete(sha256);
      active.readingPdfs.delete(sha256);
      active.pendingPdfHashes?.add(sha256);
    }
    if (updatedPdfHashes?.size) active.searchRevision++;
    let graphChanged = Boolean(
      updatedPdfHashes?.size || deletedSourceIds?.length,
    );
    for (const id of deletedSourceIds ?? []) {
      const before = active.sources.get(id);
      if (before)
        for (const doc of searchDocuments(before))
          active.search?.removeSource(doc.id);
      active.sources.delete(id);
      active.searchRevision++;
    }
    for (const source of upsertedSources ?? []) {
      const before = active.sources.get(source.id);
      active.sources.set(source.id, source);
      if (
        !before ||
        citationFields.some(
          (field) => !isDeepStrictEqual(before[field], source[field]),
        )
      )
        graphChanged = true;
      const pdfChanged =
        !before ||
        !isDeepStrictEqual(before.attachments, source.attachments) ||
        (source.attachments.length > 1 && before.title !== source.title) ||
        source.attachments.some(
          (file) => file.kind === 'pdf' && updatedPdfHashes?.has(file.sha256),
        );
      if (pdfChanged) {
        active.searchRevision++;
        if (active.search) {
          const docs = searchDocuments(source);
          if (before)
            for (const previous of searchDocuments(before)) {
              if (!docs.some((doc) => doc.id === previous.id))
                active.search.removeSource(previous.id);
            }
          for (const doc of docs)
            this.updateSearchSource(active, doc, source.id);
        }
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
    active.paperGraphs = undefined;
    active.graphRevision++;
  }

  private updateSearchSource(
    active: ActiveIndex,
    source: SourceItem,
    ownerId: string,
  ) {
    const search = active.search;
    if (!search) return;
    search.setSource(source, null);
    const pdf = pdfAttachment(source);
    if (!pdf) return;
    const task = this.sourceIndex(active, source)
      .then((index) => {
        const owner = active.sources.get(ownerId);
        const latest =
          owner && searchDocuments(owner).find((doc) => doc.id === source.id);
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
    if (cached) {
      // Refresh LRU recency.
      active.pdfs.delete(sha256);
      active.pdfs.set(sha256, cached);
      return cached;
    }
    let pending = active.readingPdfs.get(sha256);
    if (!pending) {
      pending = readIndex(active.path, sha256)
        .then((index) => {
          const latest = active.pdfs.get(sha256);
          if (latest) return latest;
          if (active.readingPdfs.get(sha256) !== pending)
            return this.readCachedIndex(active, sha256);
          if (index) putCachedPdf(active.pdfs, sha256, index);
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
    workspace: Pick<WorkspaceContext, 'path' | 'workspaceId'>,
    source: SourceItem,
    attachment = pdfAttachment(source),
  ) {
    if (attachment?.kind !== 'pdf') return null;
    const path = await workspacePath(
      workspace.path,
      attachment.path,
      'pdfSources',
    );
    if (!(await fileInfo(path))) return null;
    return { relative: attachment.path, sha256: attachment.sha256 };
  }

  async getIndex(
    sourceId: string,
    hash?: string,
  ): Promise<SemanticPdfIndex | null> {
    const workspace = await this.workspaces.getActiveWorkspaceReadonly();
    const source = workspace?.sources.find(({ id }) => id === sourceId);
    const attachment = source ? pdfAttachment(source, hash) : undefined;
    if (!workspace || !source || !attachment) return null;
    const active = this.useWorkspace(workspace);
    const pdf = await this.resolvePdf(workspace, source, attachment);
    if (!pdf) return null;
    const cached = await this.readCachedIndex(active, pdf.sha256);
    if (!cached)
      void this.index(
        workspace,
        source,
        false,
        active,
        undefined,
        attachment,
      ).catch(console.warn);
    else if (cached.pageLabels && !attachment.pageLabels)
      void this.workspaces
        .storePdfPageLabels(workspace.path, pdf.sha256, cached.pageLabels)
        .catch(console.warn);
    return cached;
  }

  async indexSource(
    sourceId: string,
    options?: { force?: boolean; workspaceId?: string },
  ): Promise<SemanticPdfIndex | null> {
    const workspace = await this.workspaces.getActiveWorkspaceReadonly();
    if (
      !workspace ||
      (options?.workspaceId && workspace.workspaceId !== options.workspaceId)
    )
      return null;
    const source = workspace.sources.find(({ id }) => id === sourceId);
    if (!source) return null;
    const [primary] = await Promise.all(
      searchDocuments(source).map((doc) =>
        this.index(
          workspace,
          { ...doc, id: source.id },
          Boolean(options?.force),
        ),
      ),
    );
    return primary;
  }

  async reindex(sourceId: string): Promise<SemanticPdfIndex | null> {
    return this.indexSource(sourceId, { force: true });
  }

  private async index(
    workspace: WorkspaceContext,
    source: SourceItem,
    force: boolean,
    active = this.useWorkspace(workspace),
    previousIndex?: SemanticPdfIndex,
    attachment?: SourceAttachment,
  ) {
    const pdf = await this.resolvePdf(workspace, source, attachment);
    if (!pdf) return null;
    const { sha256, relative } = pdf;
    if (!force) {
      const cached = await this.readCachedIndex(active, sha256);
      if (cached?.engine === 'nosco') return cached;
    }
    const key = `${workspace.path}:${sha256}`;
    let job = this.inFlight.get(key);
    if (!job) {
      const sourceIds = new Set<string>();
      const result = this.parse(workspace.path, relative, sha256, previousIndex)
        .then(async (index) => {
          if (index === previousIndex) return index;
          if (index.pageLabels)
            await this.workspaces
              .storePdfPageLabels(workspace.path, sha256, index.pageLabels)
              .catch(console.warn);
          const current = await this.workspaces.getActiveWorkspaceReadonly();
          if (
            this.active?.path === workspace.path &&
            this.active.workspaceId === workspace.workspaceId
          ) {
            const active = this.active;
            putCachedPdf(active.pdfs, sha256, index);
            active.pendingPdfHashes?.add(sha256);
            this.invalidateGraph(active);
            active.searchRevision++;
            for (const source of active.sources.values()) {
              for (const doc of searchDocuments(source)) {
                const sourcePdf = pdfAttachment(doc);
                if (sourcePdf && sourcePdf.sha256 === sha256)
                  active.search?.setSourcePdfIndex(doc, index);
              }
            }
          }
          for (const sourceId of sourceIds) {
            if (
              current?.path === workspace.path &&
              current.workspaceId === workspace.workspaceId &&
              !current.sources.some(
                (entry) =>
                  entry.id === sourceId && !!sourceAttachment(entry, sha256),
              )
            )
              continue;
            this.onIndexUpdated?.({
              workspaceId: workspace.workspaceId,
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
    if (this.running < DEFAULT_PARSE_CONCURRENCY) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      const pdfPath = await workspacePath(root, relative, 'pdfSources');
      const base = {
        version: 2 as const,
        sha256,
        extractedAt: new Date().toISOString(),
      };
      let index: SemanticPdfIndex;
      try {
        // A managed upgrade can finish while this extraction is running.
        const availability = await this.nosco.checkAvailability();
        const document = await this.nosco.processFulltext(pdfPath);
        if (document.extraction_status === 'failed')
          throw new NoscoError(
            'parse-failed',
            'Nosco could not extract any PDF pages.',
          );
        index = {
          ...base,
          ...indexExtraction(document),
          engine: 'nosco',
          noscoVersion: availability.version,
          document,
        };
        if (
          ![...paragraphs(rootSections(document))].some(({ paragraph }) =>
            paragraph.text?.trim(),
          )
        ) {
          const inspection = await this.nosco
            .inspectPdf(pdfPath)
            .catch(() => undefined);
          if (inspection && inspection.extraction_status !== 'failed') {
            index.isScanned = inspection.is_scanned;
            if (inspection.is_scanned) {
              index.failureCategory = 'scanned';
              index.failureReason =
                'The sampled pages contain scanned images without text.';
            } else if (inspection.sampled_text_chars < minimumSampleTextChars) {
              index.failureCategory = 'low-text';
              index.failureReason =
                'The sampled pages contain little searchable text.';
            }
          }
        }
      } catch (error) {
        const fulltextFailure =
          error instanceof NoscoError
            ? error
            : new NoscoError(
                'parse-failed',
                error instanceof Error ? error.message : String(error),
                error,
              );
        if (previousIndex) return previousIndex;
        try {
          const inspection = await this.nosco.inspectPdf(pdfPath);
          const {
            header,
            physical_page_count,
            sampled_pages,
            failed_pages,
            extraction_status,
            page_labels,
            xmp_diagnostics,
          } = inspection;
          const document: NoscoDocument = {
            schema_version: 2,
            header,
            physical_page_count,
            sampled_pages,
            failed_pages,
            extraction_status,
            page_labels,
            xmp_diagnostics,
            body: [
              {
                elements: inspection.sampled_paragraphs.map(
                  ({ page, text }) => ({
                    Paragraph: {
                      text,
                      bboxes: [{ page, x: 0, y: 0, width: 0, height: 0 }],
                    },
                  }),
                ),
              },
            ],
          };
          const failed = extraction_status === 'failed';
          index = {
            ...base,
            ...indexExtraction(document),
            engine: 'inspect',
            isScanned: !failed && inspection.is_scanned,
            document,
            failureCategory: failed
              ? 'parse-failed'
              : inspection.is_scanned
                ? 'scanned'
                : inspection.sampled_text_chars < minimumSampleTextChars
                  ? 'low-text'
                  : fulltextFailure.category,
            failureReason: failed
              ? (failed_pages[0]?.message ?? 'Nosco could not read the PDF.')
              : inspection.is_scanned
                ? 'The sampled pages contain scanned images without text.'
                : inspection.sampled_text_chars < minimumSampleTextChars
                  ? 'The sampled pages contain little searchable text.'
                  : fulltextFailure.message,
          };
        } catch (error) {
          const document: NoscoDocument = {
            schema_version: 2,
            header: { schema_version: 2 },
            physical_page_count: 0,
            sampled_pages: 0,
            failed_pages: [],
            extraction_status: 'failed',
            page_labels: null,
            xmp_diagnostics: [],
          };
          index = {
            ...base,
            ...indexExtraction(document),
            engine: 'unavailable',
            document,
            failureCategory:
              error instanceof NoscoError ? error.category : 'parse-failed',
            failureReason:
              error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (
        (await computeFileSha256(
          await workspacePath(root, relative, 'pdfSources'),
        )) !== sha256
      )
        throw new Error('The PDF changed during indexing.');
      const ignorePath = await workspacePath(root, '.ziegel/cache/.gitignore');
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

  async indexWorkspaceInBackground(): Promise<void> {
    const workspace = await this.workspaces.getActiveWorkspaceReadonly();
    if (!workspace) return;
    const active = this.useWorkspace(workspace);
    let availability: Promise<NoscoAvailability | undefined> | undefined;
    const getAvailability = () => {
      availability ??= this.nosco.checkAvailability().catch(() => undefined);
      return availability;
    };
    const meta = await readIndexMeta(workspace.path);
    let metaDirty = false;
    const targets = workspace.sources.flatMap((source) =>
      sourceAttachments(source)
        .filter((file) => file.kind === 'pdf')
        .map((attachment) => ({ source, attachment })),
    );
    await mapWithConcurrency(targets, 8, async ({ source, attachment }) => {
      try {
        const pdf = await this.resolvePdf(workspace, source, attachment);
        if (!pdf) return;
        await this.inFlight
          .get(`${workspace.path}:${pdf.sha256}`)
          ?.result.catch(() => undefined);
        const filePath = await cachePath(workspace.path, pdf.sha256);
        const statInfo = await fileInfo(filePath);
        let summary: {
          engine: SemanticPdfIndex['engine'];
          noscoVersion?: string;
        } | null = null;
        let cached: SemanticPdfIndex | null = null;
        if (statInfo?.isFile()) {
          const entry = meta[pdf.sha256];
          if (
            entry &&
            entry.mtimeMs === statInfo.mtimeMs &&
            entry.size === statInfo.size
          ) {
            summary = {
              engine: entry.engine,
              noscoVersion: entry.noscoVersion,
            };
          } else {
            cached = await this.readCachedIndex(active, pdf.sha256);
            if (cached) {
              summary = {
                engine: cached.engine,
                noscoVersion: cached.noscoVersion,
              };
              meta[pdf.sha256] = {
                mtimeMs: statInfo.mtimeMs,
                size: statInfo.size,
                engine: cached.engine,
                ...(cached.noscoVersion
                  ? { noscoVersion: cached.noscoVersion }
                  : {}),
              };
              metaDirty = true;
            }
          }
        }
        if (!summary) {
          const indexed = await this.index(
            workspace,
            source,
            false,
            active,
            undefined,
            attachment,
          );
          const nextStat = await fileInfo(filePath);
          if (indexed && nextStat?.isFile()) {
            meta[pdf.sha256] = {
              mtimeMs: nextStat.mtimeMs,
              size: nextStat.size,
              engine: indexed.engine,
              ...(indexed.noscoVersion
                ? { noscoVersion: indexed.noscoVersion }
                : {}),
            };
            metaDirty = true;
          }
          return;
        }
        const nosco = await getAvailability();
        if (
          (summary.engine === 'unavailable' && nosco?.canInspect) ||
          (summary.engine === 'inspect' && nosco?.modelMode === 'full')
        ) {
          const indexed = await this.index(
            workspace,
            source,
            false,
            active,
            undefined,
            attachment,
          );
          const nextStat = await fileInfo(filePath);
          if (indexed && nextStat?.isFile()) {
            meta[pdf.sha256] = {
              mtimeMs: nextStat.mtimeMs,
              size: nextStat.size,
              engine: indexed.engine,
              ...(indexed.noscoVersion
                ? { noscoVersion: indexed.noscoVersion }
                : {}),
            };
            metaDirty = true;
          }
        } else if (
          summary.engine === 'nosco' &&
          nosco?.modelMode === 'full' &&
          nosco.version !== summary.noscoVersion
        ) {
          cached ??= await this.readCachedIndex(active, pdf.sha256);
          const indexed = await this.index(
            workspace,
            source,
            true,
            active,
            cached ?? undefined,
            attachment,
          );
          const nextStat = await fileInfo(filePath);
          if (indexed && nextStat?.isFile()) {
            meta[pdf.sha256] = {
              mtimeMs: nextStat.mtimeMs,
              size: nextStat.size,
              engine: indexed.engine,
              ...(indexed.noscoVersion
                ? { noscoVersion: indexed.noscoVersion }
                : {}),
            };
            metaDirty = true;
          }
        }
      } catch (error) {
        console.warn(error);
      }
    });
    if (this.active !== active) return;
    const validHashes = new Set(
      targets.map(({ attachment }) => attachment.sha256),
    );
    for (const hash of Object.keys(meta)) {
      if (!validHashes.has(hash)) {
        delete meta[hash];
        metaDirty = true;
      }
    }
    if (metaDirty) {
      await writeIndexMeta(workspace.path, meta).catch(console.warn);
    }
  }

  private async currentIndex() {
    const location = await this.workspaces.getActiveWorkspaceLocation();
    if (!location) return undefined;
    if (
      this.active?.workspaceId === location.workspaceId &&
      this.active.path === location.path
    )
      return this.active;
    const workspace = await this.workspaces.getActiveWorkspaceReadonly();
    return workspace ? this.useWorkspace(workspace) : undefined;
  }

  async isFullNoscoAvailable(): Promise<boolean> {
    const availability = await this.nosco.checkAvailability().catch(() => null);
    return Boolean(
      availability?.available && availability.modelMode === 'full',
    );
  }

  async getVisualCitationGraph(
    enrichment?: CitationEnrichmentCache | null,
    expectedWorkspaceId?: string,
  ): Promise<VisualCitationGraph | null> {
    if (!(await this.isFullNoscoAvailable())) return null;
    const active = await this.currentIndex();
    if (!active) return null;
    if (expectedWorkspaceId && active.workspaceId !== expectedWorkspaceId) {
      return null;
    }
    // Enrichment jobs pass a mutable working copy with an explicit workspace ID.
    const canReuse = expectedWorkspaceId === undefined;
    const enrichmentCache = enrichment ?? null;
    while (this.active === active) {
      if (canReuse && active.visualGraph?.enrichment === enrichmentCache) {
        return active.visualGraph.graph;
      }
      const revision = active.graphRevision;
      const sources = [...active.sources.values()];
      const entries = await mapWithConcurrency(sources, 8, async (source) => {
        const index = await this.sourceIndex(active, source);
        return index?.engine === 'nosco' ? [[source.id, index] as const] : [];
      });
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
    return this.getVisualCitationGraph(enrichment, expectedWorkspaceId);
  }

  async getPaperCitationGraph(
    sourceId: string,
    enrichment?: CitationEnrichmentCache | null,
    expectedWorkspaceId?: string,
  ): Promise<PaperCitationGraph | null> {
    const active = await this.currentIndex();
    if (!active) return null;
    if (expectedWorkspaceId && active.workspaceId !== expectedWorkspaceId) {
      return null;
    }
    const canReuse = expectedWorkspaceId === undefined;
    const enrichmentCache = enrichment ?? null;
    while (this.active === active) {
      const cached = canReuse ? active.paperGraphs?.get(sourceId) : undefined;
      if (cached && cached.enrichment === enrichmentCache) {
        return cached.graph;
      }
      const revision = active.graphRevision;
      const sources = [...active.sources.values()];
      const entries = await mapWithConcurrency(sources, 8, async (source) => {
        const index = await this.sourceIndex(active, source);
        return index?.engine === 'nosco' ? [[source.id, index] as const] : [];
      });
      if (this.active === active && revision === active.graphRevision) {
        const latest = canReuse ? active.paperGraphs?.get(sourceId) : undefined;
        if (latest && latest.enrichment === enrichmentCache) {
          return latest.graph;
        }
        const graph = buildPaperCitationGraph(
          sourceId,
          sources,
          Object.fromEntries(entries.flat()),
          enrichment,
        );
        if (canReuse) {
          active.paperGraphs ??= new Map();
          active.paperGraphs.delete(sourceId);
          while (active.paperGraphs.size >= 24) {
            const oldest = active.paperGraphs.keys().next().value;
            if (oldest === undefined) break;
            active.paperGraphs.delete(oldest);
          }
          active.paperGraphs.set(sourceId, {
            enrichment: enrichmentCache,
            graph,
          });
        }
        return graph;
      }
    }
    return this.getPaperCitationGraph(
      sourceId,
      enrichment,
      expectedWorkspaceId,
    );
  }

  async getCitationContexts(
    fromSourceIds: string[],
    targetNodeId: string,
    enrichment?: CitationEnrichmentCache | null,
    paperSourceId?: string,
  ): Promise<Record<string, VisualCitationContext[]>> {
    if (!fromSourceIds.length) return {};
    const graph = paperSourceId
      ? await this.getPaperCitationGraph(paperSourceId, enrichment)
      : await this.getVisualCitationGraph(enrichment);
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
      const entries = await mapWithConcurrency(sources, 8, async (source) => {
        const index = await this.sourceIndex(active, source);
        return index ? [[source.id, index] as const] : [];
      });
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
    if (this.active !== active || active.search) return;
    const pendingNotes = new Map<string, string | null>();
    const pendingPdfHashes = new Set<string>();
    active.pendingNotes = pendingNotes;
    active.pendingPdfHashes = pendingPdfHashes;
    try {
      const revision = active.searchRevision;
      const snapshot = await this.workspaces.getActiveWorkspace();
      if (!snapshot || this.active !== active) return;
      const search = new WorkspaceSearchIndex();
      // Publish incrementally-updatable index immediately after populating so
      // concurrent background PDF finishes / note edits apply cleanly without
      // throwing away a 95%-complete build and livelocking.
      const sources = snapshot.workspace.sources.flatMap(searchDocuments);
      const [indices, notes] = await Promise.all([
        mapWithConcurrency(sources, 8, (source) =>
          this.sourceIndex(active, source),
        ),
        mapWithConcurrency(snapshot.notes, 16, async (note) => ({
          ...note,
          content:
            note.kind === 'canvas'
              ? ''
              : await readFile(
                  await workspacePath(active.path, note.path, 'notes'),
                  'utf8',
                ).catch((error) => {
                  if (!isMissing(error)) throw error;
                  return '';
                }),
        })),
      ]);
      if (this.active !== active) return;
      for (const [i, source] of sources.entries()) {
        const sha = pdfAttachment(source)?.sha256;
        search.setSource(
          source,
          sha ? (active.pdfs.get(sha) ?? indices[i]) : null,
        );
        if ((i + 1) % 2 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.active !== active) return;
        }
      }
      for (const [i, note] of notes.entries()) {
        search.setNote(note);
        if ((i + 1) % 24 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.active !== active) return;
        }
      }
      for (const [path, content] of pendingNotes) {
        if (content === null) search.removeNote(path);
        else search.setNote(noteSearchDocument(path, content));
      }

      // Publish before scheduling disk reads so edits during those reads go
      // through the normal live index. search() waits for active.updating.
      active.search = search;
      if (revision === active.searchRevision) return;
      const previous = new Map(sources.map((doc) => [doc.id, doc]));
      for (const owner of active.sources.values()) {
        for (const doc of searchDocuments(owner)) {
          const old = previous.get(doc.id);
          previous.delete(doc.id);
          const sha = pdfAttachment(doc)?.sha256;
          if (
            (sha && pendingPdfHashes.has(sha)) ||
            !isDeepStrictEqual(old, doc)
          ) {
            this.updateSearchSource(active, doc, owner.id);
          }
        }
      }
      for (const id of previous.keys()) search.removeSource(id);
    } finally {
      if (active.pendingNotes === pendingNotes) active.pendingNotes = undefined;
      if (active.pendingPdfHashes === pendingPdfHashes)
        active.pendingPdfHashes = undefined;
    }
  }

  async search(
    query: string,
    zones?: SearchHit['zone'][],
    options?: Omit<WorkspaceSearchOptions, 'zones'>,
  ): Promise<SearchHit[]> {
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
    if (this.active !== active) return this.search(query, zones, options);
    return (
      active.search?.search(query, { ...options, zones }).map(searchLocation) ??
      []
    );
  }
}
