import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertUniqueProjectSources,
  assertValidProjectFileData,
  extendedTextFields,
  generateBibtex,
  isManagedProjectAgentsMd,
  isValidSourceItem,
  normalizeReadBy,
  PROJECT_AGENTS_MD,
  PROJECT_FORMAT_VERSION,
  type ProjectData,
  type ProjectFileData,
  type ProjectRegistryEntry,
  type SourceItem,
  sortedUniqueIds,
} from '@ziegel/shared';
import type { ProjectMutationPayload } from '../project-events';
import {
  atomicWrite,
  canonicalJson,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  projectPath,
  recoverProjectFiles,
} from '../project-files';

export const projectFile = '.ziegel/project.json';

export async function ensureProjectAgentsMd(
  root: string,
  options: { createIfMissing?: boolean } = {},
): Promise<'created' | 'updated' | 'unchanged' | 'skipped'> {
  const { createIfMissing = true } = options;
  const rawPath = join(root, 'AGENTS.md');
  const existingInfo = await fileInfo(rawPath);
  if (existingInfo && !existingInfo.isFile()) return 'skipped';
  const agentsPath = await projectPath(root, 'AGENTS.md');
  if (!existingInfo) {
    if (!createIfMissing) return 'skipped';
    await atomicWrite(agentsPath, PROJECT_AGENTS_MD);
    return 'created';
  }
  const existing = await readFile(agentsPath, 'utf8');
  if (!isManagedProjectAgentsMd(existing)) {
    return 'skipped';
  }
  if (existing === PROJECT_AGENTS_MD) return 'unchanged';
  await atomicWrite(agentsPath, PROJECT_AGENTS_MD);
  return 'updated';
}
export interface OpenProject {
  path: string;
  data: ProjectData;
  bibVersion: number;
}

const BIBTEX_SOURCE_FIELDS: readonly (keyof SourceItem)[] = [
  'citekey',
  'type',
  'title',
  'authors',
  'editors',
  'translators',
  ...extendedTextFields,
  'year',
  'venue',
  'publisher',
  'volume',
  'issue',
  'pages',
  'doi',
  'url',
  'isbn',
  'arxivId',
  'pmid',
  'pmcid',
  'abstract',
  'tags',
];

export function bibFieldsChanged(
  before: SourceItem | undefined,
  after: SourceItem | undefined,
): boolean {
  if (!before || !after) return before !== after;
  for (const field of BIBTEX_SOURCE_FIELDS) {
    if (!isDeepStrictEqual(before[field], after[field])) return true;
  }
  return false;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

export function projectFileData(data: ProjectData): ProjectFileData {
  return {
    meta: data.meta,
    collections: data.collections,
    ...(data.smartCollections?.length
      ? { smartCollections: data.smartCollections }
      : {}),
    noteCollections: data.noteCollections,
    noteCollectionIds: data.noteCollectionIds,
  };
}

export function sourceDataPath(id: string): string {
  return `.ziegel/sources/${id}.json`;
}

export class ProjectDraft {
  readonly data: ProjectData;
  readonly upserts = new Map<string, SourceItem>();
  readonly deletions = new Set<string>();
  readonly previousSources = new Map<string, SourceItem>();
  private positions?: Map<string, number>;

  constructor(readonly project: OpenProject) {
    const { sources, ...metadata } = project.data;
    this.data = { ...structuredClone(metadata), sources };
  }

  private prepareSourceEdits() {
    if (this.data.sources === this.project.data.sources)
      this.data.sources = [...this.data.sources];
    this.positions ??= new Map(
      this.data.sources.map(({ id }, index) => [id, index]),
    );
    return this.positions;
  }

  update(source: SourceItem): SourceItem {
    const edited = this.upserts.get(source.id);
    if (edited) return edited;
    const index = this.prepareSourceEdits().get(source.id);
    if (index === undefined) throw new Error(`Source not found: ${source.id}`);
    const original = this.data.sources[index];
    const clone = structuredClone(original);
    this.data.sources[index] = clone;
    this.previousSources.set(source.id, original);
    this.upserts.set(source.id, clone);
    return clone;
  }

  insert(source: SourceItem) {
    this.prepareSourceEdits().set(source.id, this.data.sources.length);
    this.data.sources.push(source);
    this.upserts.set(source.id, source);
  }

  deleteMany(sources: SourceItem[]) {
    for (const source of sources) {
      this.previousSources.set(source.id, source);
      this.deletions.add(source.id);
      this.upserts.delete(source.id);
    }
    this.data.sources = this.data.sources.filter(
      (source) => !this.deletions.has(source.id),
    );
    this.positions = undefined;
  }

  delete(id: string) {
    const index = this.prepareSourceEdits().get(id);
    if (index === undefined) throw new Error(`Source not found: ${id}`);
    if (!this.previousSources.has(id))
      this.previousSources.set(id, this.data.sources[index]);
    this.data.sources.splice(index, 1);
    this.positions = undefined;
    this.upserts.delete(id);
    this.deletions.add(id);
  }

  async files(files: FileChange[]) {
    const pending = [...files];
    const before = projectFileData(this.project.data);
    const after = projectFileData(this.data);
    const metadataChanged = !isDeepStrictEqual(before, after);
    if (metadataChanged) {
      this.data.meta.updatedAt = new Date().toISOString();
      pending.push({
        path: await projectPath(this.project.path, projectFile),
        content: canonicalJson(projectFileData(this.data)),
      });
    }
    for (const [id, source] of this.upserts) {
      if (isDeepStrictEqual(this.previousSources.get(id), source)) {
        this.upserts.delete(id);
        this.previousSources.delete(id);
        continue;
      }
      pending.push({
        path: await projectPath(
          this.project.path,
          sourceDataPath(id),
          'sourceData',
        ),
        content: canonicalJson(source),
      });
    }
    for (const id of this.deletions) {
      pending.push({
        path: await projectPath(
          this.project.path,
          sourceDataPath(id),
          'sourceData',
        ),
      });
    }
    return { pending, metadataChanged };
  }
}

export function normalizeNoteCollectionIds(
  data: Pick<ProjectData, 'noteCollections' | 'noteCollectionIds'>,
): Record<string, string[]> {
  const validNoteCollectionIds = new Set(
    data.noteCollections.map(({ id }) => id),
  );
  const normalized: Record<string, string[]> = {};
  for (const path of Object.keys(data.noteCollectionIds).sort()) {
    const ids = sortedUniqueIds(
      (data.noteCollectionIds[path] ?? []).filter((id) =>
        validNoteCollectionIds.has(id),
      ),
    );
    if (ids.length) normalized[path] = ids;
  }
  return normalized;
}

export function slugifyProjectName(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64)
      .replace(/-$/, '') || 'project'
  );
}

export async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export function findById<T extends { id: string }>(
  items: T[],
  id: string,
  label: string,
): T {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`${label} not found.`);
  return item;
}

export { normalizeReadBy, sortedUniqueIds };

const windowsReservedDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeFilenameStem(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80);
  if (!cleaned) return fallback;
  const dot = cleaned.indexOf('.');
  const baseSegment = dot >= 0 ? cleaned.slice(0, dot) : cleaned;
  if (!windowsReservedDevice.test(baseSegment)) return cleaned;
  return (
    dot >= 0 ? `${baseSegment}_${cleaned.slice(dot)}` : `${cleaned}_`
  ).slice(0, 80);
}

export async function availableCaseInsensitiveCopyPath(
  root: string,
  path: string,
  kind: 'sources' | 'notes' | 'assets',
  usedLower: Set<string>,
  suffix: string,
) {
  const extension = posix.extname(path);
  const stem = path.slice(0, -extension.length);
  for (let attempt = 0; ; attempt++) {
    const candidate =
      attempt === 0
        ? path
        : `${stem}-${suffix}${attempt === 1 ? '' : `-${attempt}`}${extension}`;
    const absolute = await projectPath(root, candidate, kind);
    const key = absolute.toLowerCase();
    if (usedLower.has(key) || (await fileInfo(absolute))) continue;
    usedLower.add(key);
    return { path: candidate, absolute };
  }
}

export const now = () => new Date().toISOString();

export function requiredName(value: string): string {
  if (!value.trim()) throw new Error('A name is required.');
  return value.trim();
}

export interface ProjectCommitOptions {
  updatedPdfHashes?: ReadonlySet<string>;
  mutations?: ProjectMutationPayload[];
  writePlain?: () => Promise<void>;
}

export interface ProjectCommands {
  run<T>(command: () => Promise<T> | T): Promise<T>;
  runRead<T>(command: () => Promise<T> | T): Promise<T>;
  active(expectedProjectId?: string): OpenProject;
  current(): OpenProject | undefined;
  assertWritable(project: OpenProject): void;
  isWritable(project: OpenProject): boolean;
  commit(
    project: OpenProject,
    draft: ProjectDraft,
    files?: FileChange[],
    options?: ProjectCommitOptions,
  ): Promise<void>;
  notifyNote(project: OpenProject, path: string, content: string | null): void;
  typstFilesCreated(project: OpenProject, paths: string[]): void;
  bumpSourceGeneration(projectId: string, sourceId: string): void;
}

export function isInsideDir(targetPath: string, rootDir: string): boolean {
  const path = relative(rootDir, targetPath);
  return Boolean(
    path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path),
  );
}
export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export class ProjectStore {
  private activeReaders = 0;
  private activeWriter = false;
  private readonly waiters: Array<{
    kind: 'read' | 'write';
    start: () => void;
  }> = [];
  private readonly revisions = new Map<string, number>();

  constructor(
    private readonly options: {
      registryDir: () => string;
      getProjectsDir: () => string | undefined | Promise<string | undefined>;
    },
  ) {}

  get registryPath() {
    return join(this.options.registryDir(), 'recent-projects.json');
  }

  private pump() {
    while (this.waiters.length > 0) {
      const next = this.waiters[0];
      if (next.kind === 'read') {
        if (this.activeWriter) return;
        this.waiters.shift();
        this.activeReaders++;
        next.start();
      } else {
        if (this.activeWriter || this.activeReaders > 0) return;
        this.waiters.shift();
        this.activeWriter = true;
        next.start();
        return;
      }
    }
  }

  run<T>(operation: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiters.push({
        kind: 'write',
        start: () => {
          Promise.resolve()
            .then(operation)
            .then(resolve, reject)
            .finally(() => {
              this.activeWriter = false;
              this.pump();
            });
        },
      });
      this.pump();
    });
  }

  runRead<T>(operation: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiters.push({
        kind: 'read',
        start: () => {
          Promise.resolve()
            .then(operation)
            .then(resolve, reject)
            .finally(() => {
              this.activeReaders--;
              this.pump();
            });
        },
      });
      this.pump();
    });
  }

  revision(projectId: string): number {
    return this.revisions.get(projectId) ?? 0;
  }

  nextRevision(projectId: string): number {
    const revision = this.revision(projectId) + 1;
    this.revisions.set(projectId, revision);
    return revision;
  }

  async load(path: string, includeSources = true): Promise<OpenProject> {
    const root = await realpath(path);
    await recoverProjectFiles(root);
    const file = assertValidProjectFileData(
      JSON.parse(await readFile(await projectPath(root, projectFile), 'utf8')),
    );
    const sources: SourceItem[] = [];
    if (includeSources) {
      const sourcesDir = join(root, '.ziegel/sources');
      const dirInfo = await fileInfo(sourcesDir);
      if (dirInfo?.isSymbolicLink())
        throw new Error('Symbolic links are unsupported: .ziegel/sources');
      if (dirInfo?.isDirectory()) {
        const entries = (
          await readdir(sourcesDir, { withFileTypes: true })
        ).filter(
          (entry) =>
            !entry.name.startsWith('.ziegel-') &&
            extname(entry.name).toLowerCase() === '.json',
        );
        const loaded = await mapWithConcurrency(entries, 32, async (entry) => {
          const absolute = await projectPath(
            root,
            `.ziegel/sources/${entry.name}`,
            'sourceData',
          );
          const raw = JSON.parse(await readFile(absolute, 'utf8'));
          if (
            !isValidSourceItem(raw, {
              expectedId: basename(entry.name, '.json'),
            })
          ) {
            throw new Error(`Invalid source metadata: ${entry.name}`);
          }
          const normalized: SourceItem = {
            ...raw,
            collectionIds: sortedUniqueIds(raw.collectionIds),
          };
          const readBy = normalizeReadBy(normalized.readBy);
          if (readBy) normalized.readBy = readBy;
          else delete normalized.readBy;
          return normalized;
        });
        loaded.sort((left, right) =>
          left.createdAt < right.createdAt
            ? -1
            : left.createdAt > right.createdAt
              ? 1
              : left.id < right.id
                ? -1
                : left.id > right.id
                  ? 1
                  : 0,
        );
        assertUniqueProjectSources(loaded);
        sources.push(...loaded);
      }
    }
    return {
      path: root,
      bibVersion: 0,
      data: {
        meta: file.meta,
        collections: file.collections,
        ...(file.smartCollections?.length
          ? { smartCollections: file.smartCollections }
          : {}),
        noteCollections: file.noteCollections,
        noteCollectionIds: normalizeNoteCollectionIds({
          noteCollections: file.noteCollections,
          noteCollectionIds: file.noteCollectionIds,
        }),
        sources,
      },
    };
  }

  async registry(): Promise<ProjectRegistryEntry[]> {
    const stored = await readIfPresent(this.registryPath);
    return stored === undefined ? [] : JSON.parse(stored);
  }

  async registryWithProject(path: string, { id, name }: ProjectData['meta']) {
    const entries = await this.registry();
    return json([
      { id, name, path, lastOpenedAt: now() },
      ...entries.filter((entry) => entry.id !== id && entry.path !== path),
    ]);
  }

  async ensureManagedRoot(): Promise<string> {
    const dir = await this.options.getProjectsDir();
    if (!dir) throw new Error('No managed projects folder is configured.');
    await mkdir(dir, { recursive: true });
    return realpath(dir);
  }

  async allocateManagedDirectory(
    root: string,
    name: string,
    create: (path: string) => Promise<unknown>,
  ): Promise<string> {
    const slug = slugifyProjectName(name);
    for (let suffix = 1; ; suffix++) {
      const candidate = join(root, suffix === 1 ? slug : `${slug}-${suffix}`);
      if (await fileInfo(candidate)) continue;
      try {
        await create(candidate);
        return candidate;
      } catch (error) {
        if (
          !['EEXIST', 'ENOTEMPTY'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error;
      }
    }
  }

  async createUnactivated(
    path: string,
    projectName: string,
    register = true,
  ): Promise<OpenProject> {
    const location = resolve(path);
    await mkdir(location, { recursive: true });
    const root = await realpath(location);
    await recoverProjectFiles(root);
    if (await fileInfo(await projectPath(root, projectFile)))
      throw new Error('A Ziegel project already exists in this folder.');
    const createdAt = now();
    const project: OpenProject = {
      path: root,
      bibVersion: 0,
      data: {
        meta: {
          id: randomUUID(),
          name: projectName,
          createdAt,
          updatedAt: createdAt,
          version: PROJECT_FORMAT_VERSION,
        },
        collections: [],
        noteCollections: [],
        noteCollectionIds: {},
        sources: [],
      },
    };
    const paths = await Promise.all([
      projectPath(root, 'references.bib'),
      projectPath(root, 'typst/.ziegel-init'),
      projectPath(root, projectFile),
      projectPath(root, '.ziegel/sources/.ziegel-init'),
      projectPath(root, 'sources/.ziegel-init'),
      projectPath(root, 'notes/.ziegel-init'),
    ]);
    const [bib, typstDir, metadata, sourceDataDir, sources, notes] = paths;
    if (await fileInfo(bib)) {
      throw new Error('The folder already contains references.bib.');
    }
    await Promise.all([
      mkdir(dirname(sourceDataDir), { recursive: true }),
      mkdir(dirname(sources), { recursive: true }),
      mkdir(dirname(notes), { recursive: true }),
      mkdir(dirname(typstDir), { recursive: true }),
    ]);
    await commitFiles(root, [
      { path: bib, content: generateBibtex([]) },
      {
        path: metadata,
        content: canonicalJson(projectFileData(project.data)),
      },
    ]);
    await ensureProjectAgentsMd(root);
    // The registry indexes projects across volumes. Publish it only after
    // the project is complete so recovery never follows a registry path.
    if (register) await this.rememberNewProject(root, project.data.meta);
    return project;
  }

  async rememberNewProject(
    root: string,
    meta: ProjectData['meta'],
  ): Promise<void> {
    try {
      await atomicWrite(
        this.registryPath,
        await this.registryWithProject(root, meta),
      );
    } catch (error) {
      console.warn('Could not update recent projects:', error);
    }
  }

  async managedRoot() {
    const dir = await this.options.getProjectsDir();
    return dir ? realpath(dir).catch(() => resolve(dir)) : undefined;
  }

  async discoverManagedProjects(root?: string): Promise<OpenProject[]> {
    root ??= await this.managedRoot();
    if (!root) return [];
    const children = (
      await readdir(root, { withFileTypes: true }).catch(() => [])
    ).filter(
      (child) => child.isDirectory() && child.name !== '.ziegel-imports',
    );
    const loaded = await mapWithConcurrency(children, 16, (child) =>
      this.load(join(root, child.name), false).catch(() => undefined),
    );
    return loaded.filter(
      (project): project is OpenProject =>
        project !== undefined && isInsideDir(project.path, root),
    );
  }

  async mergedRegistryWithProjects(): Promise<{
    entries: ProjectRegistryEntry[];
    discoveredById: Map<string, OpenProject>;
  }> {
    const root = await this.managedRoot();
    const [entries, discovered] = await Promise.all([
      this.registry(),
      this.discoverManagedProjects(root),
    ]);
    const discoveredById = new Map<string, OpenProject>();
    const merged = new Map<string, ProjectRegistryEntry>();
    const paths = new Set<string>();
    const recentById = new Map(entries.map((entry) => [entry.id, entry]));
    for (const project of discovered) {
      const {
        path,
        data: { meta },
      } = project;
      if (merged.has(meta.id) || paths.has(path)) continue;
      discoveredById.set(meta.id, project);
      merged.set(meta.id, {
        id: meta.id,
        name: meta.name,
        path,
        managed: true,
        lastOpenedAt:
          recentById.get(meta.id)?.lastOpenedAt ??
          ((typeof meta.updatedAt === 'string' && meta.updatedAt) ||
            meta.createdAt),
      });
      paths.add(path);
    }
    for (const entry of entries) {
      if (merged.has(entry.id)) continue;
      const canonical = await realpath(entry.path).catch(() => undefined);
      const path = canonical ?? resolve(entry.path);
      const managed = Boolean(root && isInsideDir(path, root));
      if ((!canonical && managed) || paths.has(path)) continue;
      merged.set(entry.id, { ...entry, path, managed });
      paths.add(path);
    }
    return {
      entries: [...merged.values()].sort(
        (a, b) =>
          b.lastOpenedAt.localeCompare(a.lastOpenedAt) ||
          a.name.localeCompare(b.name),
      ),
      discoveredById,
    };
  }

  async mergedRegistry(): Promise<ProjectRegistryEntry[]> {
    return (await this.mergedRegistryWithProjects()).entries;
  }
}
