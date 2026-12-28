import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertUniqueProjectSources,
  assertValidProjectFileData,
  decodeNoscoDocument,
  generateBibtex,
  isLegalFilenameSegment,
  isValidSourceItem,
  NoscoContractError,
  type NoteSummary,
  type ProjectData,
  type ProjectFileData,
  parseSourceAuthor,
  type SemanticPdfIndex,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared/cli';
import {
  acquireProjectLock as acquireSharedProjectLock,
  atomicWrite,
  canonicalJson,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  PROJECT_LOCK_PATH,
  ProjectLockError,
  type ProjectLockOptions,
  projectPath,
  releaseHeldProjectLocksSync,
  withRecoveredProjectFiles,
} from '@ziegel/shared/project-files';
import { CliError } from './types';

export { atomicWrite, canonicalJson, PROJECT_LOCK_PATH };

export const PROJECT_META_REL = '.ziegel/project.json';

let signalHandlersInstalled = false;

export function installCliLockSignalHandlers(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  const handleSignal = (signal: NodeJS.Signals, exitCode: number) => {
    releaseHeldProjectLocksSync();
    process.exit(exitCode);
    void signal;
  };
  process.on('SIGINT', () => handleSignal('SIGINT', 130));
  process.on('SIGTERM', () => handleSignal('SIGTERM', 143));
}

export async function acquireProjectLock(
  root: string,
  options?: ProjectLockOptions,
) {
  try {
    return await acquireSharedProjectLock(root, options);
  } catch (error) {
    if (error instanceof ProjectLockError) {
      throw new CliError(error.message, 1, 'PROJECT_BUSY');
    }
    throw error;
  }
}

export interface StandaloneSyncConfig {
  role?: unknown;
  paused?: unknown;
  updateRequired?: unknown;
  pausedReason?: unknown;
  status?: unknown;
  readOnly?: unknown;
}

export async function readStandaloneSyncConfig(
  root: string,
): Promise<StandaloneSyncConfig | undefined> {
  const syncDirInfo = await fileInfo(join(root, '.ziegel', 'sync'));
  if (!syncDirInfo) return undefined;
  if (!syncDirInfo.isDirectory()) {
    throw new CliError(
      'Invalid .ziegel/sync entry in project directory.',
      1,
      'SYNC_STATE_ERROR',
    );
  }

  const dbPath = await projectPath(root, '.ziegel/sync/state.db');
  const dbInfo = await fileInfo(dbPath);
  if (dbInfo?.isFile()) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT value FROM config WHERE key = 'link'")
        .get() as { value?: unknown } | undefined;
      if (typeof row?.value === 'string') {
        const parsed: unknown = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as StandaloneSyncConfig;
        }
      }
    } catch (error) {
      throw new CliError(
        `Could not inspect sync state (${error instanceof Error ? error.message : String(error)}). Open the project in Ziegel Desktop before mutating it.`,
        1,
        'SYNC_STATE_ERROR',
      );
    } finally {
      db?.close();
    }
  }

  const jsonPath = await projectPath(root, '.ziegel/sync/config.json');
  const jsonInfo = await fileInfo(jsonPath);
  if (jsonInfo?.isFile()) {
    try {
      const parsed: unknown = JSON.parse(await readFile(jsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as StandaloneSyncConfig;
      }
      throw new Error('Sync config must be a JSON object.');
    } catch (error) {
      throw new CliError(
        `Could not read .ziegel/sync/config.json (${error instanceof Error ? error.message : String(error)}). Open the project in Ziegel Desktop before mutating it.`,
        1,
        'SYNC_STATE_ERROR',
      );
    }
  }

  return undefined;
}

export async function assertStandaloneProjectWritable(
  root: string,
): Promise<void> {
  const syncConfig = await readStandaloneSyncConfig(root);
  if (!syncConfig) return;
  if (syncConfig.updateRequired === true) {
    throw new CliError(
      'This synced project is read-only until Ziegel is updated.',
      1,
      'PROJECT_READ_ONLY',
    );
  }
  if (syncConfig.role === 'viewer' || syncConfig.readOnly === true) {
    throw new CliError(
      'This synced project is read-only (viewer role). Standalone CLI mutations are not allowed.',
      1,
      'PROJECT_READ_ONLY',
    );
  }
  const pausedStatus =
    syncConfig.status === 'paused' || syncConfig.status === 'billing-paused';
  if (syncConfig.paused === true || pausedStatus) {
    const reason =
      typeof syncConfig.pausedReason === 'string' &&
      syncConfig.pausedReason.trim()
        ? ` (${syncConfig.pausedReason.trim()})`
        : syncConfig.status === 'billing-paused'
          ? ' (billing-paused)'
          : '';
    throw new CliError(
      `Sync is paused for this project${reason}. Open Ziegel Desktop to resolve sync before mutating it in standalone mode.`,
      1,
      'SYNC_PAUSED',
    );
  }
}

export async function findNearestProjectRoot(
  startDir: string,
): Promise<string | undefined> {
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, PROJECT_META_REL);
    const info = await fileInfo(candidate);
    if (info?.isFile()) {
      return realpath(current).catch(() => current);
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function canonicalProjectRoot(path: string): Promise<string> {
  const abs = resolve(path);
  const root = await realpath(abs).catch(() => abs);
  const meta = await fileInfo(join(root, PROJECT_META_REL));
  if (!meta?.isFile()) {
    throw new CliError(
      `Not a Ziegel project (missing ${PROJECT_META_REL}): ${abs}`,
      1,
      'NOT_A_PROJECT',
    );
  }
  return root;
}

export function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function normalizeReadBy(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = sortedUnique(
    value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  return ids.length ? ids : undefined;
}

export function toProjectFileData(data: ProjectData): ProjectFileData {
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

export async function readProjectFromDisk(root: string): Promise<ProjectData> {
  const raw = await readFile(await projectPath(root, PROJECT_META_REL), 'utf8');
  let file: ProjectFileData;
  try {
    file = assertValidProjectFileData(JSON.parse(raw));
  } catch (error) {
    throw new CliError(
      error instanceof Error
        ? error.message
        : `Invalid Ziegel project metadata in ${root}`,
    );
  }

  const sourcesDir = await projectPath(root, '.ziegel/sources', undefined, {
    directory: true,
  });
  const dirInfo = await fileInfo(sourcesDir);
  const sources: SourceItem[] = [];
  if (dirInfo?.isDirectory()) {
    const entries = (await readdir(sourcesDir, { withFileTypes: true })).filter(
      (entry) =>
        !entry.name.startsWith('.ziegel-') &&
        extname(entry.name).toLowerCase() === '.json',
    );
    for (let start = 0; start < entries.length; start += 32) {
      await Promise.all(
        entries.slice(start, start + 32).map(async (entry) => {
          if (!entry.isFile())
            throw new CliError(
              `Expected a regular source metadata file: ${entry.name}`,
            );
          const content = await readFile(join(sourcesDir, entry.name), 'utf8');
          const parsed: unknown = JSON.parse(content);
          const expectedId = basename(entry.name, '.json');
          if (!isValidSourceItem(parsed, { expectedId })) {
            throw new CliError(`Invalid source metadata: ${entry.name}`);
          }
          const normalized: SourceItem = {
            ...parsed,
            authors: parsed.authors
              .map(parseSourceAuthor)
              .filter((author) => author !== undefined),
            collectionIds: sortedUnique(parsed.collectionIds),
          };
          const readBy = normalizeReadBy(normalized.readBy);
          if (readBy) normalized.readBy = readBy;
          else delete normalized.readBy;
          sources.push(normalized);
        }),
      );
    }
    try {
      assertUniqueProjectSources(sources);
    } catch (error) {
      throw new CliError(
        error instanceof Error ? error.message : 'Duplicate source metadata.',
      );
    }
    sources.sort((left, right) =>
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
  }

  return {
    meta: file.meta,
    collections: file.collections,
    ...(file.smartCollections?.length
      ? { smartCollections: file.smartCollections }
      : {}),
    noteCollections: file.noteCollections,
    noteCollectionIds: file.noteCollectionIds,
    sources,
  };
}

export async function saveChanges(
  root: string,
  data: ProjectData,
  options: {
    metadata?: boolean;
    sources?: SourceItem[];
    deleted?: SourceItem[];
    bibliography?: boolean;
    files?: FileChange[];
  },
): Promise<void> {
  const changes = options.files ? [...options.files] : [];
  if (options.metadata) {
    data.meta.updatedAt = new Date().toISOString();
    const meta = assertValidProjectFileData(toProjectFileData(data));
    changes.push({
      path: await projectPath(root, PROJECT_META_REL),
      content: canonicalJson(meta),
    });
  }
  for (const source of options.sources ?? []) {
    if (!isValidSourceItem(source))
      throw new CliError('Invalid source metadata.');
    changes.push({
      path: await projectPath(
        root,
        `.ziegel/sources/${source.id}.json`,
        'sourceData',
      ),
      content: canonicalJson(source),
    });
  }
  for (const source of options.deleted ?? []) {
    changes.push({
      path: await projectPath(
        root,
        `.ziegel/sources/${source.id}.json`,
        'sourceData',
      ),
    });
    for (const file of source.attachments) {
      if (
        !data.sources.some((s) =>
          s.attachments.some(
            (a) => a.path.toLowerCase() === file.path.toLowerCase(),
          ),
        )
      ) {
        const path = await projectPath(root, file.path, 'sources');
        if (!changes.some((change) => change.path === path))
          changes.push({ path });
      }
    }
  }
  if (options.bibliography) {
    assertUniqueProjectSources(data.sources);
    changes.push({
      path: await projectPath(root, 'references.bib'),
      content: generateBibtex(data.sources),
    });
  }
  await commitFiles(root, changes);
}

export async function writeBibliographyFile(
  root: string,
  sources: readonly SourceItem[],
): Promise<string> {
  const bibtex = generateBibtex([...sources]);
  const bibPath = await projectPath(root, 'references.bib');
  const existing = await readFile(bibPath, 'utf8').catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (existing !== bibtex) {
    await commitFiles(root, [{ path: bibPath, content: bibtex }]);
  }
  return bibtex;
}

export async function readCachedPdfIndex(
  root: string,
  sha256: string,
): Promise<SemanticPdfIndex | null> {
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  const cacheFile = await projectPath(
    root,
    `.ziegel/cache/${sha256}.json`,
    'cache',
  );
  try {
    const parsed = JSON.parse(await readFile(cacheFile, 'utf8'));
    if (
      parsed?.version !== 2 ||
      parsed.sha256 !== sha256 ||
      !['nosco', 'inspect', 'unavailable'].includes(parsed.engine)
    ) {
      return null;
    }
    const document = decodeNoscoDocument(parsed.document);
    return {
      ...parsed,
      extractionStatus: document.extraction_status,
      physicalPageCount: document.physical_page_count,
      failedPages: document.failed_pages,
      pageLabels: document.page_labels,
      document,
    };
  } catch (error) {
    if (
      isMissing(error) ||
      error instanceof SyntaxError ||
      error instanceof NoscoContractError
    ) {
      return null;
    }
    throw error;
  }
}

export function validateNoteRelativePath(notePath: string): string {
  const normalized = notePath.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    !normalized.trim()
  )
    throw new CliError('Expected a relative note path.', 2);
  const withPrefix = normalized.startsWith('notes/')
    ? normalized
    : `notes/${normalized}`;
  const withExt = withPrefix.toLowerCase().endsWith('.md')
    ? withPrefix
    : `${withPrefix}.md`;
  const parts = withExt.split('/');
  if (
    parts.length < 2 ||
    parts[0] !== 'notes' ||
    parts.some((part) => !isLegalFilenameSegment(part))
  ) {
    throw new CliError(`Invalid note path: ${notePath}`);
  }
  return withExt;
}

async function listTextPaths(
  root: string,
  prefix: string,
  extension: string,
): Promise<string[]> {
  const dir = join(root, prefix);
  const info = await fileInfo(dir);
  if (!info?.isDirectory()) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.ziegel-')) continue;
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...(await listTextPaths(root, rel, extension)));
    } else if (
      entry.isFile() &&
      extname(entry.name).toLowerCase() === extension
    ) {
      results.push(rel);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function extractNoteTitle(content: string, fallbackName: string): string {
  const match = /^#[ \t]+(.+)$/m.exec(content);
  return match?.[1]?.trim() || fallbackName;
}

export async function listNotesFromDisk(
  root: string,
  project: ProjectData,
  visit?: (note: NoteSummary, content: string) => void,
): Promise<NoteSummary[]> {
  const paths = await listTextPaths(root, 'notes', '.md');
  const validCollectionIds = new Set(project.noteCollections.map((c) => c.id));
  const summaries: NoteSummary[] = [];
  for (const rel of paths) {
    const abs = await projectPath(root, rel, 'notes');
    const info = await fileInfo(abs);
    if (!info?.isFile()) continue;
    const content = await readFile(abs, 'utf8');
    const name = basename(rel, extname(rel));
    const highlightIds = scanHighlightEmbeds(content).map((embed) => embed.id);
    const collectionIds = sortedUnique(
      (project.noteCollectionIds[rel] ?? []).filter((id) =>
        validCollectionIds.has(id),
      ),
    );
    const summary = {
      path: rel,
      name,
      title: extractNoteTitle(content, name),
      collectionIds,
      updatedAt: info.mtime.toISOString(),
      ...(highlightIds.length ? { highlightIds } : {}),
    };
    visit?.(summary, content);
    summaries.push(summary);
  }
  return summaries;
}

export async function readNoteFromDisk(
  root: string,
  notePath: string,
): Promise<string> {
  const rel = validateNoteRelativePath(notePath);
  const abs = await projectPath(root, rel, 'notes');
  try {
    return await readFile(abs, 'utf8');
  } catch (error) {
    if (isMissing(error)) throw new CliError(`Note not found: ${rel}`);
    throw error;
  }
}

export async function writeNoteToDisk(
  root: string,
  project: ProjectData,
  notePath: string,
  content: string,
  options: { create: boolean; collectionId?: string },
): Promise<NoteSummary> {
  const rel = validateNoteRelativePath(notePath);
  const abs = await projectPath(root, rel, 'notes');
  const exists = Boolean(await fileInfo(abs));
  if (options.create && exists) {
    throw new CliError(`Note already exists: ${rel}`);
  }
  if (!options.create && !exists) {
    throw new CliError(`Note not found: ${rel}`);
  }
  if (options.create && options.collectionId) {
    if (!project.noteCollections.some((c) => c.id === options.collectionId)) {
      throw new CliError(`Note collection not found: ${options.collectionId}`);
    }
    project.noteCollectionIds[rel] = [options.collectionId];
  }
  await saveChanges(root, project, {
    metadata: Boolean(options.create && options.collectionId),
    files: [{ path: abs, content }],
  });
  const info = await fileInfo(abs);
  const name = basename(rel, extname(rel));
  const highlightIds = scanHighlightEmbeds(content).map((embed) => embed.id);
  return {
    path: rel,
    name,
    title: extractNoteTitle(content, name),
    collectionIds: sortedUnique(project.noteCollectionIds[rel] ?? []),
    updatedAt: (info?.mtime ?? new Date()).toISOString(),
    ...(highlightIds.length ? { highlightIds } : {}),
  };
}

export async function appendNoteToDisk(
  root: string,
  project: ProjectData,
  notePath: string,
  addition: string,
): Promise<NoteSummary> {
  const trimmedAddition = addition.trim();
  if (!trimmedAddition) {
    throw new CliError('Content to append cannot be empty.', 2);
  }
  const rel = validateNoteRelativePath(notePath);
  return withRecoveredProjectFiles(root, async () => {
    const abs = await projectPath(root, rel, 'notes');
    let existing: string;
    try {
      existing = await readFile(abs, 'utf8');
    } catch (error) {
      if (isMissing(error)) throw new CliError(`Note not found: ${rel}`);
      throw error;
    }
    const separator = existing.trimEnd().length ? '\n\n' : '';
    const content = `${existing.trimEnd()}${separator}${trimmedAddition}\n`;
    await saveChanges(root, project, {
      files: [{ path: abs, content }],
    });
    const info = await fileInfo(abs);
    const name = basename(rel, extname(rel));
    const highlightIds = scanHighlightEmbeds(content).map((embed) => embed.id);
    return {
      path: rel,
      name,
      title: extractNoteTitle(content, name),
      collectionIds: sortedUnique(project.noteCollectionIds[rel] ?? []),
      updatedAt: (info?.mtime ?? new Date()).toISOString(),
      ...(highlightIds.length ? { highlightIds } : {}),
    };
  });
}

// Use the editor parsers so a key change leaves literal code, links and labels intact.
export async function planCitekeyChange(
  root: string,
  data: ProjectData,
  source: SourceItem,
  from: string,
) {
  const { rewriteMarkdownCitations, rewriteTypstCitations } = await import(
    '@ziegel/editor/citations/rewrite'
  );
  const sources = new Map(
    data.sources.map((s) => [s === source ? from : s.citekey, s]),
  );
  const rewrite = (text: string) =>
    rewriteMarkdownCitations(text, from, source.citekey, sources);
  const changed = new Set([source]);
  const files: FileChange[] = [];
  for (const item of data.sources) {
    for (const highlight of item.highlights) {
      if (!highlight.annotation) continue;
      const next = rewrite(highlight.annotation);
      if (next === highlight.annotation) continue;
      highlight.annotation = next;
      item.updatedAt = highlight.updatedAt = source.updatedAt;
      changed.add(item);
    }
  }
  for (const [kind, extension] of [
    ['notes', '.md'],
    ['typst', '.typ'],
  ] as const) {
    for (const path of await listTextPaths(root, kind, extension)) {
      const absolute = await projectPath(root, path, kind);
      const previous = await readFile(absolute, 'utf8');
      const content =
        kind === 'notes'
          ? rewrite(previous)
          : rewriteTypstCitations(previous, from, source.citekey);
      if (previous !== content) files.push({ path: absolute, content });
    }
  }
  return { sources: [...changed], files };
}
