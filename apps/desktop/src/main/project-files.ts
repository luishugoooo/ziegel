import { COPYFILE_EXCL, COPYFILE_FICLONE } from 'node:constants';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  sep,
  win32,
} from 'node:path';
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
  let installed = false;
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
    installed = true;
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
    if (!installed) await removeTemporary(temporary, validate).catch(() => {});
  }
}

export interface FileChange {
  path: string;
  content?: string | Uint8Array;
  staged?: string;
  validate?: () => Promise<unknown>;
}

const transactionPath = '.ziegel/.ziegel-file-transaction';
const journalPath = `${transactionPath}/rollback.json`;
type RollbackEntry = { path: string; existed: boolean };
const projectFileQueue = new Map<string, Promise<unknown>>();

async function serializeProjectFiles<T>(
  root: string,
  operation: () => Promise<T>,
) {
  const running = (projectFileQueue.get(root) ?? Promise.resolve())
    .catch(() => undefined)
    .then(operation);
  projectFileQueue.set(root, running);
  try {
    return await running;
  } finally {
    if (projectFileQueue.get(root) === running) projectFileQueue.delete(root);
  }
}

function transactionFile(root: string, path: string) {
  if (
    !/^(?:references\.bib$|\.ziegel\/project\.json$|(?:notes|typst|sources|\.ziegel\/(?:sources|cache))\/)/.test(
      path,
    ) ||
    path.split('/').some((part) => /^\.(?:git$|ziegel-)/i.test(part))
  ) {
    throw new Error(`Invalid project transaction path: ${path}`);
  }
  return projectPath(root, path);
}

async function clearTransaction(root: string) {
  const directory = await projectPath(root, transactionPath, undefined, {
    directory: true,
  });
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

async function recoverTransaction(root: string) {
  if (!(await fileInfo(join(root, transactionPath)))) return;
  const journal = await projectPath(root, journalPath);
  const stored = await readFile(journal, 'utf8').catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (stored === undefined) {
    await clearTransaction(root);
    return;
  }
  const entries: unknown = JSON.parse(stored);
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (entry): entry is RollbackEntry =>
        typeof entry?.path === 'string' && typeof entry.existed === 'boolean',
    )
  ) {
    throw new Error('Invalid project file rollback journal.');
  }

  // Keep the journal and backups until every restore succeeds. A second
  // interruption during recovery can safely repeat all the restores.
  for (const [index, entry] of entries.entries()) {
    const path = await transactionFile(root, entry.path);
    if (!entry.existed) {
      await rm(path, { force: true });
      continue;
    }
    const backup = await projectPath(root, `${transactionPath}/${index}`);
    const temporary = sibling(path);
    try {
      await copyFile(backup, temporary, COPYFILE_EXCL | COPYFILE_FICLONE);
      await transactionFile(root, entry.path);
      await rename(temporary, path);
    } finally {
      await transactionFile(root, entry.path);
      await rm(temporary, { force: true });
    }
  }
  await rm(journal);
  await clearTransaction(root);
}

export function withRecoveredProjectFiles<T>(
  root: string,
  operation: () => Promise<T>,
) {
  return serializeProjectFiles(root, async () => {
    await recoverTransaction(root);
    return operation();
  });
}

export function recoverProjectFiles(root: string) {
  return withRecoveredProjectFiles(root, async () => {});
}

async function install(change: FileChange, pending?: string) {
  await change.validate?.();
  if (pending) {
    if (!(await fileInfo(pending))?.isFile())
      throw new Error('Invalid staged project file');
    await rename(pending, change.path);
  } else {
    await rm(change.path, { force: true });
  }
}

/** Atomically replace single files and roll back interrupted batches on opening. */
export async function commitFiles(root: string, changes: FileChange[]) {
  if (!changes.length) return;
  await withRecoveredProjectFiles(root, async () => {
    if (changes.length === 1) {
      const [change] = changes;
      if (change.content !== undefined) {
        await atomicWrite(
          change.path,
          change.content,
          undefined,
          change.validate ? { validate: change.validate } : undefined,
        );
      } else {
        try {
          await install(change, change.staged);
        } finally {
          if (change.staged)
            await removeTemporary(change.staged, change.validate).catch(
              () => {},
            );
        }
      }
      return;
    }

    const entries: RollbackEntry[] = [];
    const pending: Array<string | undefined> = [];
    const journal = await projectPath(root, journalPath);
    const directory = dirname(journal);
    let journaled = false;
    try {
      await mkdir(directory, { recursive: true });
      for (const [index, change] of changes.entries()) {
        const path = relative(root, change.path).split(sep).join('/');
        await transactionFile(root, path);
        await change.validate?.();
        const existed = Boolean(await fileInfo(change.path));
        entries.push({ path, existed });
        if (existed) {
          const backup = await projectPath(root, `${transactionPath}/${index}`);
          await copyFile(change.path, backup, COPYFILE_EXCL | COPYFILE_FICLONE);
        }
        pending[index] = change.staged;
        if (change.content !== undefined) {
          const temporary = sibling(change.path);
          pending[index] = temporary;
          await mkdir(dirname(change.path), { recursive: true });
          await change.validate?.();
          await writeFile(temporary, change.content, { flag: 'wx' });
        }
      }

      // Publish the rollback plan before touching any live file. Removing
      // the journal is the commit point and precedes backup cleanup.
      await atomicWrite(journal, JSON.stringify(entries));
      journaled = true;
      for (const [index, change] of changes.entries()) {
        await transactionFile(root, entries[index].path);
        await install(change, pending[index]);
      }
      await rm(journal);
      journaled = false;
    } catch (error) {
      if (journaled) {
        try {
          await recoverTransaction(root);
          journaled = false;
        } catch (recoveryError) {
          throw new AggregateError(
            [error, recoveryError],
            'Could not commit or restore project files.',
          );
        }
      }
      throw error;
    } finally {
      await Promise.allSettled(
        changes.flatMap(({ validate, staged }, index) => {
          const temporary = pending[index] ?? staged;
          return temporary ? [removeTemporary(temporary, validate)] : [];
        }),
      );
      if (!journaled) await clearTransaction(root);
    }
  });
}

async function removeTemporary(path: string, validate: FileChange['validate']) {
  await validate?.();
  await rm(path, { force: true });
}
