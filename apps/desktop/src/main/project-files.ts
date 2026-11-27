import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { storedAttachmentKindForPath } from '@ziegel/shared';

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
  | 'pdfSources'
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
  sources: ['sources'],
  pdfSources: ['sources', '.pdf'],
  sourceData: ['.ziegel/sources', '.json'],
  assets: ['notes/assets', '.png'],
  cache: ['.ziegel/cache', '.json'],
};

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

export async function computeFileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function projectPath(
  root: string,
  path: string,
  kind?: ProjectFileKind,
  options?: { directory?: boolean },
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
    (kind === 'sources' && !storedAttachmentKindForPath(path)) ||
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
      options?.directory ||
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
  options?: { validate: () => Promise<unknown>; durable?: boolean },
) {
  const temporary = sibling(path);
  const validate = options?.validate;
  await validate?.();
  const created = await mkdir(dirname(path), { recursive: true });
  try {
    await validate?.();
    if (options?.durable) {
      const file = await open(temporary, 'wx', mode);
      try {
        await file.writeFile(content);
        await file.sync();
      } finally {
        await file.close();
      }
    } else await writeFile(temporary, content, { flag: 'wx', mode });
    await validate?.();
    await rename(temporary, path);
    if (options?.durable && process.platform !== 'win32') {
      const last = created ? dirname(created) : dirname(path);
      for (let directory = dirname(path); ; directory = dirname(directory)) {
        await validate?.();
        const handle = await open(directory, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (directory === last) break;
      }
    }
  } finally {
    await validate?.();
    await rm(temporary, { force: true });
  }
}

export interface FileChange {
  path: string;
  content?: string | Uint8Array;
  staged?: string;
  validate?: () => Promise<unknown>;
}

/** Stage writes beside their destination and restore previous files if any rename fails. */
export async function commitFiles(changes: FileChange[]) {
  const staged: Array<{
    path: string;
    pending?: string;
    backup?: string;
    installed?: boolean;
    validate?: FileChange['validate'];
  }> = [];
  try {
    for (const { path, content, staged: pendingFile, validate } of changes) {
      const pending = content === undefined ? pendingFile : sibling(path);
      staged.push({ path, pending, validate });
      if (content !== undefined && pending) {
        await validate?.();
        await mkdir(dirname(path), { recursive: true });
        await validate?.();
        await writeFile(pending, content, { flag: 'wx' });
      }
    }
    for (const entry of staged) {
      await entry.validate?.();
      if (await fileInfo(entry.path)) {
        const backup = sibling(entry.path);
        await entry.validate?.();
        await rename(entry.path, backup);
        entry.backup = backup;
      }
      if (entry.pending) {
        await entry.validate?.();
        if (entry.validate && !(await fileInfo(entry.pending))?.isFile())
          throw new Error('Invalid staged project file');
        await rename(entry.pending, entry.path);
        entry.installed = true;
      }
    }
  } catch (error) {
    for (const entry of staged.reverse()) {
      if (!entry.backup && !entry.installed) continue;
      await entry.validate?.();
      if (entry.backup) {
        if (entry.validate && !(await fileInfo(entry.backup))?.isFile())
          continue;
        await rename(entry.backup, entry.path);
        entry.backup = undefined;
      } else if (entry.installed) {
        await rm(entry.path, { force: true });
      }
    }
    throw error;
  } finally {
    await Promise.allSettled(
      staged.flatMap(({ pending, validate }) =>
        pending ? [removeTemporary(pending, validate)] : [],
      ),
    );
  }
  await Promise.allSettled(
    staged.flatMap(({ backup, validate }) =>
      backup ? [removeTemporary(backup, validate)] : [],
    ),
  );
}

async function removeTemporary(path: string, validate: FileChange['validate']) {
  await validate?.();
  await rm(path, { force: true });
}
