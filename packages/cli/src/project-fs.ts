import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  decodeNoscoDocument,
  generateBibtex,
  isLegalFilenameSegment,
  NoscoContractError,
  type NoteSummary,
  type ProjectData,
  type ProjectFileData,
  parseSourceAuthor,
  type SemanticPdfIndex,
  type SourceItem,
  scanHighlightEmbeds,
  validSmartCollections,
} from '@ziegel/shared/cli';
import { CliError } from './types';

export const PROJECT_META_REL = '.ziegel/project.json';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function fileInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}

export async function atomicWrite(
  targetPath: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = join(dirname(targetPath), `.ziegel-${randomUUID()}.tmp`);
  let installed = false;
  try {
    await writeFile(tempPath, content, { flag: 'wx', mode });
    await rename(tempPath, targetPath);
    installed = true;
  } finally {
    if (!installed) await rm(tempPath, { force: true }).catch(() => {});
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
  const raw = await readFile(join(root, PROJECT_META_REL), 'utf8');
  const file = JSON.parse(raw) as Partial<ProjectFileData>;
  if (
    typeof file.meta?.id !== 'string' ||
    !file.meta.id ||
    typeof file.meta.name !== 'string' ||
    typeof file.meta.createdAt !== 'string' ||
    !Array.isArray(file.collections) ||
    !validSmartCollections(file.smartCollections) ||
    !Array.isArray(file.noteCollections) ||
    !file.noteCollectionIds ||
    typeof file.noteCollectionIds !== 'object' ||
    Array.isArray(file.noteCollectionIds)
  ) {
    throw new CliError(`Invalid Ziegel project metadata in ${root}`);
  }

  const sourcesDir = join(root, '.ziegel', 'sources');
  const dirInfo = await fileInfo(sourcesDir);
  const sources: SourceItem[] = [];
  if (dirInfo?.isDirectory()) {
    const entries = (await readdir(sourcesDir, { withFileTypes: true })).filter(
      (entry) =>
        !entry.name.startsWith('.ziegel-') &&
        extname(entry.name).toLowerCase() === '.json',
    );
    for (const entry of entries) {
      const content = await readFile(join(sourcesDir, entry.name), 'utf8');
      const source = JSON.parse(content) as Partial<SourceItem>;
      if (
        typeof source.id !== 'string' ||
        source.id !== basename(entry.name, '.json') ||
        typeof source.title !== 'string' ||
        !Array.isArray(source.authors) ||
        !Array.isArray(source.tags) ||
        !Array.isArray(source.collectionIds) ||
        !Array.isArray(source.highlights)
      ) {
        throw new CliError(`Invalid source metadata: ${entry.name}`);
      }
      const normalized: SourceItem = {
        ...(source as SourceItem),
        authors: source.authors
          .map(parseSourceAuthor)
          .filter((author) => author !== undefined),
        collectionIds: sortedUnique(source.collectionIds),
      };
      const readBy = normalizeReadBy(normalized.readBy);
      if (readBy) normalized.readBy = readBy;
      else delete normalized.readBy;
      sources.push(normalized);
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

export async function writeProjectFileData(
  root: string,
  data: ProjectData,
): Promise<void> {
  data.meta.updatedAt = new Date().toISOString();
  await atomicWrite(
    join(root, PROJECT_META_REL),
    canonicalJson(toProjectFileData(data)),
  );
}

export async function writeSourceFile(
  root: string,
  source: SourceItem,
): Promise<void> {
  if (!isLegalFilenameSegment(source.id)) {
    throw new CliError(`Invalid source id: ${source.id}`);
  }
  await atomicWrite(
    join(root, '.ziegel', 'sources', `${source.id}.json`),
    canonicalJson(source),
  );
}

export async function deleteSourceFile(
  root: string,
  sourceId: string,
): Promise<void> {
  if (!isLegalFilenameSegment(sourceId)) {
    throw new CliError(`Invalid source id: ${sourceId}`);
  }
  await rm(join(root, '.ziegel', 'sources', `${sourceId}.json`), {
    force: true,
  });
}

export async function writeBibliographyFile(
  root: string,
  sources: readonly SourceItem[],
): Promise<string> {
  const bibtex = generateBibtex([...sources]);
  const bibPath = join(root, 'references.bib');
  const existing = await readFile(bibPath, 'utf8').catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (existing !== bibtex) {
    await atomicWrite(bibPath, bibtex);
  }
  return bibtex;
}

export async function readCachedPdfIndex(
  root: string,
  sha256: string,
): Promise<SemanticPdfIndex | null> {
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  const cacheFile = join(root, '.ziegel', 'cache', `${sha256}.json`);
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
  const normalized = notePath.replace(/\\/g, '/').replace(/^\/+/, '');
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

async function listNotePathsRecursive(
  root: string,
  prefix = 'notes',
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
      results.push(...(await listNotePathsRecursive(root, rel)));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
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
): Promise<NoteSummary[]> {
  const paths = await listNotePathsRecursive(root);
  const validCollectionIds = new Set(project.noteCollections.map((c) => c.id));
  const summaries: NoteSummary[] = [];
  for (const rel of paths) {
    const abs = join(root, rel);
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
    summaries.push({
      path: rel,
      name,
      title: extractNoteTitle(content, name),
      collectionIds,
      updatedAt: info.mtime.toISOString(),
      ...(highlightIds.length ? { highlightIds } : {}),
    });
  }
  return summaries;
}

export async function readNoteFromDisk(
  root: string,
  notePath: string,
): Promise<string> {
  const rel = validateNoteRelativePath(notePath);
  const abs = join(root, rel);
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
  const abs = join(root, rel);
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
    await writeProjectFileData(root, project);
  }
  await atomicWrite(abs, content);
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
