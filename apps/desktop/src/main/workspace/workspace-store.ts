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
  assertUniqueWorkspaceSources,
  assertValidWorkspaceFileData,
  extendedTextFields,
  generateBibtex,
  isManagedWorkspaceAgentsMd,
  isValidSourceItem,
  normalizeReadBy,
  type SourceItem,
  sortedUniqueIds,
  WORKSPACE_AGENTS_MD,
  WORKSPACE_FORMAT_VERSION,
  type WorkspaceData,
  type WorkspaceFileData,
  type WorkspaceRegistryEntry,
} from '@ziegel/shared';
import type { WorkspaceMutationPayload } from '../workspace-events';
import {
  atomicWrite,
  canonicalJson,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  recoverWorkspaceFiles,
  workspacePath,
} from '../workspace-files';

export const workspaceFile = '.ziegel/workspace.json';

export async function ensureWorkspaceAgentsMd(
  root: string,
  options: { createIfMissing?: boolean } = {},
): Promise<'created' | 'updated' | 'unchanged' | 'skipped'> {
  const { createIfMissing = true } = options;
  const rawPath = join(root, 'AGENTS.md');
  const existingInfo = await fileInfo(rawPath);
  if (existingInfo && !existingInfo.isFile()) return 'skipped';
  const agentsPath = await workspacePath(root, 'AGENTS.md');
  if (!existingInfo) {
    if (!createIfMissing) return 'skipped';
    await atomicWrite(agentsPath, WORKSPACE_AGENTS_MD);
    return 'created';
  }
  const existing = await readFile(agentsPath, 'utf8');
  if (!isManagedWorkspaceAgentsMd(existing)) {
    return 'skipped';
  }
  if (existing === WORKSPACE_AGENTS_MD) return 'unchanged';
  await atomicWrite(agentsPath, WORKSPACE_AGENTS_MD);
  return 'updated';
}
export interface OpenWorkspace {
  path: string;
  data: WorkspaceData;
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

export function workspaceFileData(data: WorkspaceData): WorkspaceFileData {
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

export class WorkspaceDraft {
  readonly data: WorkspaceData;
  readonly upserts = new Map<string, SourceItem>();
  readonly deletions = new Set<string>();
  readonly previousSources = new Map<string, SourceItem>();
  private positions?: Map<string, number>;

  constructor(readonly workspace: OpenWorkspace) {
    const { sources, ...metadata } = workspace.data;
    this.data = { ...structuredClone(metadata), sources };
  }

  private prepareSourceEdits() {
    if (this.data.sources === this.workspace.data.sources)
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
    const before = workspaceFileData(this.workspace.data);
    const after = workspaceFileData(this.data);
    const metadataChanged = !isDeepStrictEqual(before, after);
    if (metadataChanged) {
      this.data.meta.updatedAt = new Date().toISOString();
      pending.push({
        path: await workspacePath(this.workspace.path, workspaceFile),
        content: canonicalJson(workspaceFileData(this.data)),
      });
    }
    for (const [id, source] of this.upserts) {
      if (isDeepStrictEqual(this.previousSources.get(id), source)) {
        this.upserts.delete(id);
        this.previousSources.delete(id);
        continue;
      }
      pending.push({
        path: await workspacePath(
          this.workspace.path,
          sourceDataPath(id),
          'sourceData',
        ),
        content: canonicalJson(source),
      });
    }
    for (const id of this.deletions) {
      pending.push({
        path: await workspacePath(
          this.workspace.path,
          sourceDataPath(id),
          'sourceData',
        ),
      });
    }
    return { pending, metadataChanged };
  }
}

export function normalizeNoteCollectionIds(
  data: Pick<WorkspaceData, 'noteCollections' | 'noteCollectionIds'>,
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

export function slugifyWorkspaceName(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64)
      .replace(/-$/, '') || 'workspace'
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
  kind: 'sources' | 'notes' | 'canvas' | 'assets',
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
    const absolute = await workspacePath(root, candidate, kind);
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

export interface WorkspaceCommitOptions {
  updatedPdfHashes?: ReadonlySet<string>;
  mutations?: WorkspaceMutationPayload[];
  writePlain?: () => Promise<void>;
}

export interface WorkspaceCommands {
  run<T>(command: () => Promise<T> | T): Promise<T>;
  runRead<T>(command: () => Promise<T> | T): Promise<T>;
  active(expectedWorkspaceId?: string): OpenWorkspace;
  current(): OpenWorkspace | undefined;
  assertWritable(workspace: OpenWorkspace): void;
  isWritable(workspace: OpenWorkspace): boolean;
  commit(
    workspace: OpenWorkspace,
    draft: WorkspaceDraft,
    files?: FileChange[],
    options?: WorkspaceCommitOptions,
  ): Promise<void>;
  notifyNote(
    workspace: OpenWorkspace,
    path: string,
    content: string | null,
  ): void;
  typstFilesCreated(workspace: OpenWorkspace, paths: string[]): void;
  bumpSourceGeneration(workspaceId: string, sourceId: string): void;
}

export function isInsideDir(targetPath: string, rootDir: string): boolean {
  const path = relative(rootDir, targetPath);
  return Boolean(
    path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path),
  );
}
export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export class WorkspaceStore {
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
      getWorkspacesDir: () => string | undefined | Promise<string | undefined>;
    },
  ) {}

  get registryPath() {
    return join(this.options.registryDir(), 'recent-workspaces.json');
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

  revision(workspaceId: string): number {
    return this.revisions.get(workspaceId) ?? 0;
  }

  nextRevision(workspaceId: string): number {
    const revision = this.revision(workspaceId) + 1;
    this.revisions.set(workspaceId, revision);
    return revision;
  }

  async load(path: string, includeSources = true): Promise<OpenWorkspace> {
    const root = await realpath(path);
    await recoverWorkspaceFiles(root);
    const file = assertValidWorkspaceFileData(
      JSON.parse(
        await readFile(await workspacePath(root, workspaceFile), 'utf8'),
      ),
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
          const absolute = await workspacePath(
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
        assertUniqueWorkspaceSources(loaded);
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

  async registry(): Promise<WorkspaceRegistryEntry[]> {
    const stored = await readIfPresent(this.registryPath);
    return stored === undefined ? [] : JSON.parse(stored);
  }

  async registryWithWorkspace(
    path: string,
    { id, name }: WorkspaceData['meta'],
  ) {
    const entries = await this.registry();
    return json([
      { id, name, path, lastOpenedAt: now() },
      ...entries.filter((entry) => entry.id !== id && entry.path !== path),
    ]);
  }

  async ensureManagedRoot(): Promise<string> {
    const dir = await this.options.getWorkspacesDir();
    if (!dir) throw new Error('No managed workspaces folder is configured.');
    await mkdir(dir, { recursive: true });
    return realpath(dir);
  }

  async allocateManagedDirectory(
    root: string,
    name: string,
    create: (path: string) => Promise<unknown>,
  ): Promise<string> {
    const slug = slugifyWorkspaceName(name);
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
    workspaceName: string,
    register = true,
  ): Promise<OpenWorkspace> {
    const location = resolve(path);
    await mkdir(location, { recursive: true });
    const root = await realpath(location);
    await recoverWorkspaceFiles(root);
    if (await fileInfo(await workspacePath(root, workspaceFile)))
      throw new Error('A Ziegel workspace already exists in this folder.');
    const createdAt = now();
    const workspace: OpenWorkspace = {
      path: root,
      bibVersion: 0,
      data: {
        meta: {
          id: randomUUID(),
          name: workspaceName,
          createdAt,
          updatedAt: createdAt,
          version: WORKSPACE_FORMAT_VERSION,
        },
        collections: [],
        noteCollections: [],
        noteCollectionIds: {},
        sources: [],
      },
    };
    const paths = await Promise.all([
      workspacePath(root, 'references.bib'),
      workspacePath(root, 'typst/.ziegel-init'),
      workspacePath(root, workspaceFile),
      workspacePath(root, '.ziegel/sources/.ziegel-init'),
      workspacePath(root, 'sources/.ziegel-init'),
      workspacePath(root, 'notes/.ziegel-init'),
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
        content: canonicalJson(workspaceFileData(workspace.data)),
      },
    ]);
    await ensureWorkspaceAgentsMd(root);
    // The registry indexes workspaces across volumes. Publish it only after
    // the workspace is complete so recovery never follows a registry path.
    if (register) await this.rememberNewWorkspace(root, workspace.data.meta);
    return workspace;
  }

  async rememberNewWorkspace(
    root: string,
    meta: WorkspaceData['meta'],
    activate = true,
  ): Promise<void> {
    if (!activate) {
      // The first registry entry determines which workspace opens on launch.
      const entries = await this.registry();
      entries.splice(1, 0, {
        id: meta.id,
        name: meta.name,
        path: root,
        lastOpenedAt: now(),
      });
      await atomicWrite(this.registryPath, json(entries));
      return;
    }
    try {
      await atomicWrite(
        this.registryPath,
        await this.registryWithWorkspace(root, meta),
      );
    } catch (error) {
      console.warn('Could not update recent workspaces:', error);
    }
  }

  async managedRoot() {
    const dir = await this.options.getWorkspacesDir();
    return dir ? realpath(dir).catch(() => resolve(dir)) : undefined;
  }

  async discoverManagedWorkspaces(root?: string): Promise<OpenWorkspace[]> {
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
      (workspace): workspace is OpenWorkspace =>
        workspace !== undefined && isInsideDir(workspace.path, root),
    );
  }

  async mergedRegistryWithWorkspaces(): Promise<{
    entries: WorkspaceRegistryEntry[];
    discoveredById: Map<string, OpenWorkspace>;
  }> {
    const root = await this.managedRoot();
    const [entries, discovered] = await Promise.all([
      this.registry(),
      this.discoverManagedWorkspaces(root),
    ]);
    const discoveredById = new Map<string, OpenWorkspace>();
    const merged = new Map<string, WorkspaceRegistryEntry>();
    const paths = new Set<string>();
    const recentById = new Map(entries.map((entry) => [entry.id, entry]));
    for (const workspace of discovered) {
      const {
        path,
        data: { meta },
      } = workspace;
      if (merged.has(meta.id) || paths.has(path)) continue;
      discoveredById.set(meta.id, workspace);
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

  async mergedRegistry(): Promise<WorkspaceRegistryEntry[]> {
    return (await this.mergedRegistryWithWorkspaces()).entries;
  }
}
