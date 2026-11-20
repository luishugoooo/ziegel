import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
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

export type ProjectFileKind = 'notes' | 'typst' | 'sources';
const extensions = { notes: '.md', typst: '.typ', sources: '.pdf' };

export async function projectPath(
  root: string,
  path: string,
  kind?: ProjectFileKind,
) {
  const parts = path.split('/');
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
        (kind !== undefined && part.startsWith('.maple-')),
    ) ||
    (kind &&
      (parts.length < 2 ||
        parts[0] !== kind ||
        posix.extname(path).toLowerCase() !== extensions[kind]))
  ) {
    throw new Error(`Invalid project path: ${path}`);
  }

  let absolute = root;
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    const info = await fileInfo(absolute);
    if (info?.isSymbolicLink())
      throw new Error(`Symbolic links are unsupported: ${path}`);
    if (
      info &&
      (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())
    ) {
      throw new Error(`Unexpected file type: ${path}`);
    }
  }
  return absolute;
}

export function sibling(path: string, suffix = '.tmp') {
  return join(dirname(path), `.maple-${randomUUID()}${suffix}`);
}

export async function atomicWrite(path: string, content: string) {
  const temporary = sibling(path);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, content, { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface FileChange {
  path: string;
  content?: string;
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
