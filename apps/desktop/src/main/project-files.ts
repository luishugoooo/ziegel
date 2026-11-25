import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function fileInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export type ProjectFileKind =
  | 'notes'
  | 'typst'
  | 'typstFile'
  | 'typstFolder'
  | 'typstRootOrFolder'
  | 'typstPath'
  | 'sources'
  | 'sourceData'
  | 'assets'
  | 'cache';
const fileKinds: Record<ProjectFileKind, [string, string?]> = {
  notes: ['notes', '.md'],
  typst: ['typst', '.typ'],
  typstFile: ['typst'],
  typstFolder: ['typst'],
  typstRootOrFolder: ['typst'],
  typstPath: ['typst'],
  sources: ['sources', '.pdf'],
  sourceData: ['.ziegel/sources', '.json'],
  assets: ['notes/assets', '.png'],
  cache: ['.ziegel/cache', '.json'],
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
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

export async function computeFileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function projectPath(
  root: string,
  path: string,
  kind?: ProjectFileKind,
) {
  const parts = path.split('/');
  const [directory, extension] = kind ? fileKinds[kind] : [];
  if (
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    /[\\:<>"|?*]/.test(path) ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
    parts.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
        (kind !== undefined && part.startsWith('.ziegel-')),
    ) ||
    (directory &&
      !path.startsWith(`${directory}/`) &&
      !(kind === 'typstRootOrFolder' && path === directory)) ||
    (extension && posix.extname(path).toLowerCase() !== extension)
  ) {
    throw new Error(`Invalid project path: ${path}`);
  }

  const rootInfo = await fileInfo(root);
  if (!rootInfo?.isDirectory())
    throw new Error('The project directory is unavailable.');
  let absolute = root;
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    const info = await fileInfo(absolute);
    if (info?.isSymbolicLink())
      throw new Error(`Symbolic links are unsupported: ${path}`);
    const directoryRequired =
      index < parts.length - 1 ||
      kind === 'typstFolder' ||
      kind === 'typstRootOrFolder';
    if (
      info &&
      !(directoryRequired
        ? info.isDirectory()
        : info.isFile() || (kind === 'typstPath' && info.isDirectory()))
    ) {
      throw new Error(`Unexpected file type: ${path}`);
    }
  }
  return absolute;
}

export async function assertNoSymlinksInTree(
  dirPath: string,
  displayPrefix: string,
): Promise<void> {
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const path = `${displayPrefix}/${entry.name}`;
    if (entry.isSymbolicLink())
      throw new Error(`Symbolic links are unsupported: ${path}`);
    if (entry.isDirectory())
      await assertNoSymlinksInTree(join(dirPath, entry.name), path);
  }
}

export function sibling(path: string, suffix = '.tmp') {
  return join(dirname(path), `.ziegel-${randomUUID()}${suffix}`);
}

export async function atomicWrite(
  path: string,
  content: string | Uint8Array,
  mode?: number,
) {
  const temporary = sibling(path);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, content, { flag: 'wx', mode });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface FileChange {
  path: string;
  content?: string | Uint8Array;
  staged?: string;
}

/** Stage writes beside their destination and restore previous files if any rename fails. */
export async function commitFiles(changes: FileChange[]) {
  const staged: Array<{
    path: string;
    pending?: string;
    backup?: string;
    installed?: boolean;
  }> = [];
  try {
    for (const { path, content, staged: pendingFile } of changes) {
      const pending = content === undefined ? pendingFile : sibling(path);
      staged.push({ path, pending });
      if (content !== undefined && pending) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(pending, content, { flag: 'wx' });
      }
    }
    for (const entry of staged) {
      if (await fileInfo(entry.path)) {
        const backup = sibling(entry.path);
        await rename(entry.path, backup);
        entry.backup = backup;
      }
      if (entry.pending) {
        await rename(entry.pending, entry.path);
        entry.installed = true;
      }
    }
  } catch (error) {
    for (const entry of staged.reverse()) {
      if (entry.backup) {
        await rename(entry.backup, entry.path);
        entry.backup = undefined;
      } else if (entry.installed) {
        await rm(entry.path, { force: true });
      }
    }
    throw error;
  } finally {
    await Promise.allSettled(
      staged.flatMap(({ pending }) =>
        pending ? [rm(pending, { force: true })] : [],
      ),
    );
  }
  await Promise.allSettled(
    staged.flatMap(({ backup }) =>
      backup ? [rm(backup, { force: true })] : [],
    ),
  );
}
