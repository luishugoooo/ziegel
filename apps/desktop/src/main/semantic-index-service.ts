import { readFile } from 'node:fs/promises';
import {
  buildCitationGraph,
  type SemanticPdfIndex,
  type SemanticSearchHit,
  type SourceItem,
  searchSemanticProject,
} from '@maple/shared';
import type {
  ClipFigureInput,
  ClipFigureResult,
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
  return projectPath(root, `.maple/cache/${sha256}.json`, 'cache');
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
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly projects: ProjectManager,
    private readonly nosco: NoscoService,
    private readonly onIndexUpdated?: (
      event: SemanticIndexUpdatedEvent,
    ) => void,
  ) {}

  private async resolvePdf(project: ProjectContext, source: SourceItem) {
    if (!source.pdfPath) return null;
    const path = await projectPath(project.path, source.pdfPath, 'sources');
    if (!(await fileInfo(path))) return null;
    const sha256 = source.pdfSha256 ?? (await computeFileSha256(path));
    if (!source.pdfSha256)
      await this.projects.setSourcePdfSha256(source.id, sha256, {
        ...project,
        pdfPath: source.pdfPath,
      });
    return { relative: source.pdfPath, sha256 };
  }

  async getIndex(sourceId: string): Promise<SemanticPdfIndex | null> {
    const project = await this.projects.getActiveProjectContext();
    const source = project?.sources.find(({ id }) => id === sourceId);
    if (!project || !source) return null;
    const pdf = await this.resolvePdf(project, source);
    if (!pdf) return null;
    const cached = await readIndex(project.path, pdf.sha256);
    if (!cached) void this.index(project, source, false).catch(console.warn);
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
  ) {
    const pdf = await this.resolvePdf(project, source);
    if (!pdf) return null;
    const { sha256, relative } = pdf;
    if (!force) {
      const cached = await readIndex(project.path, sha256);
      if (cached?.engine === 'nosco') return cached;
    }
    const key = `${project.path}:${sha256}`;
    let job = this.inFlight.get(key);
    if (!job) {
      const sourceIds = new Set<string>();
      const result = this.parse(project.path, relative, sha256)
        .then(async (index) => {
          const current = await this.projects.getActiveProjectContext();
          for (const sourceId of sourceIds) {
            if (
              current?.path === project.path &&
              current.projectId === project.projectId &&
              !current.sources.some(
                (entry) => entry.id === sourceId && entry.pdfSha256 === sha256,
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
  ): Promise<SemanticPdfIndex> {
    if (this.running < 1) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      const pdfPath = await projectPath(root, relative, 'sources');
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
          await projectPath(root, relative, 'sources'),
        )) !== sha256
      )
        throw new Error('The PDF changed during indexing.');
      const ignorePath = await projectPath(root, '.maple/cache/.gitignore');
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
    await Promise.all(
      project.sources
        .map(async (source) => {
          const pdf = await this.resolvePdf(project, source);
          if (pdf && !(await readIndex(project.path, pdf.sha256)))
            await this.index(project, source, false);
        })
        .map((task) => task.catch(console.warn)),
    );
  }

  private async cachedIndices(project: ProjectContext) {
    const entries = await Promise.all(
      project.sources.map(async (source) => {
        const pdf = await this.resolvePdf(project, source);
        const index = pdf && (await readIndex(project.path, pdf.sha256));
        return index ? [[source.id, index] as const] : [];
      }),
    );
    return Object.fromEntries(entries.flat());
  }

  async getCitationGraph() {
    const project = await this.projects.getActiveProjectContext();
    return project
      ? buildCitationGraph(project.sources, await this.cachedIndices(project))
      : buildCitationGraph([], {});
  }

  async search(query: string, zones?: SemanticSearchHit['zone'][]) {
    if (!query.trim()) return [];
    const project = await this.projects.getActiveProject();
    if (!project) return [];
    const [indices, notes] = await Promise.all([
      this.cachedIndices({
        projectId: project.project.meta.id,
        path: project.path,
        sources: project.project.sources,
      }),
      Promise.all(
        project.notes.map(async (note) => ({
          ...note,
          content: await readFile(
            await projectPath(project.path, note.path, 'notes'),
            'utf8',
          ),
        })),
      ),
    ]);
    return searchSemanticProject(query, project.project.sources, indices, {
      zones,
      notes,
    });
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
        `![${label}](${link})\n*${caption ? `${label}: ${caption}` : label}* ([p. ${input.page}](maple://source/${encodeURIComponent(source.id)}?page=${input.page}))`,
    );
  }
}
