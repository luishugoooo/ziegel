import { AsyncLocalStorage } from 'node:async_hooks';
import { COPYFILE_EXCL, COPYFILE_FICLONE } from 'node:constants';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, readFileSync, rmSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import { storedAttachmentKindForPath } from './attachments.js';
import { isLegalFilenameSegment } from './paths.js';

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
        !isLegalFilenameSegment(part, { allowInternal: kind === undefined }),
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
export const PROJECT_LOCK_PATH = '.ziegel/.ziegel-project.lock';
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_RETRY_MS = 20;
const MAX_LOCK_RETRY_MS = 100;
const DEFAULT_STALE_FOREIGN_MS = 5 * 60_000;
const DEFAULT_CORRUPT_GRACE_MS = 2_000;

type RollbackEntry = { path: string; existed: boolean };

interface ProjectLockPayload {
  pid: number;
  hostname: string;
  createdAt: number;
  token: string;
}

interface HeldProjectLock {
  lockPath: string;
  token: string;
  refCount: number;
}

export interface ProjectLockOptions {
  timeoutMs?: number;
  retryMs?: number;
  staleForeignMs?: number;
  corruptGraceMs?: number;
}

export class ProjectLockError extends Error {
  readonly code = 'PROJECT_BUSY';
  constructor(
    message: string,
    readonly lockPath?: string,
  ) {
    super(message);
    this.name = 'ProjectLockError';
  }
}

const projectFileQueue = new Map<string, Promise<unknown>>();
const activeFileQueueKeys = new AsyncLocalStorage<Set<string>>();
const heldProcessLocks = new Map<string, HeldProjectLock>();
const inProcessLockPending = new Set<string>();
let exitCleanupRegistered = false;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return true;
  }
}

export function releaseHeldProjectLocksSync(): void {
  for (const [key, entry] of [...heldProcessLocks.entries()]) {
    heldProcessLocks.delete(key);
    inProcessLockPending.delete(key);
    try {
      const raw = readFileSync(entry.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed?.token === entry.token) {
        rmSync(entry.lockPath, { force: true });
      }
    } catch {
      // Lock file already removed or unreadable during exit.
    }
  }
}

function registerExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', releaseHeldProjectLocksSync);
}

async function canonicalLockKey(root: string): Promise<string> {
  const resolved = await realpath(root).catch(() => resolve(root));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, Math.max(1, ms));
    timer.unref?.();
  });
}

function parseLockPayload(raw: string): ProjectLockPayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectLockPayload> | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.hostname === 'string' &&
      typeof parsed.createdAt === 'number' &&
      Number.isFinite(parsed.createdAt) &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return parsed as ProjectLockPayload;
    }
  } catch {
    // Handled as legacy or partial lock content by caller.
  }
  return undefined;
}

function isLockStale(
  raw: string,
  mtimeMs: number,
  options: { staleForeignMs: number; corruptGraceMs: number },
): boolean {
  const now = Date.now();
  const payload = parseLockPayload(raw);
  if (payload) {
    if (payload.hostname === hostname()) {
      return !isPidAlive(payload.pid);
    }
    return now - payload.createdAt > options.staleForeignMs;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return !isPidAlive(Number(trimmed));
  }
  return now - mtimeMs > options.corruptGraceMs;
}

async function tryBreakStaleLock(
  lockPath: string,
  observedRaw: string,
  corruptGraceMs: number,
): Promise<boolean> {
  const recoverPath = `${lockPath}.recover`;
  const recoverPayload = JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    createdAt: Date.now(),
  });
  try {
    await writeFile(recoverPath, recoverPayload, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
    const recoverInfo = await fileInfo(recoverPath);
    if (recoverInfo?.isFile()) {
      const recoverRaw = await readFile(recoverPath, 'utf8').catch(
        () => undefined,
      );
      if (
        recoverRaw !== undefined &&
        isLockStale(recoverRaw, recoverInfo.mtimeMs, {
          staleForeignMs: corruptGraceMs,
          corruptGraceMs,
        })
      ) {
        await rm(recoverPath, { force: true }).catch(() => {});
      }
    }
    return false;
  }

  try {
    const currentRaw = await readFile(lockPath, 'utf8').catch(
      (error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      },
    );
    if (currentRaw === undefined) return true;
    if (currentRaw !== observedRaw) return false;
    await rm(lockPath, { force: true });
    return true;
  } finally {
    await rm(recoverPath, { force: true }).catch(() => {});
  }
}

function makeLockRelease(key: string, token: string): () => Promise<void> {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const entry = heldProcessLocks.get(key);
    if (!entry || entry.token !== token) return;
    entry.refCount--;
    if (entry.refCount > 0) return;
    inProcessLockPending.add(key);
    try {
      const raw = await readFile(entry.lockPath, 'utf8').catch(() => undefined);
      if (raw !== undefined) {
        const parsed = parseLockPayload(raw);
        if (parsed?.token === entry.token) {
          await rm(entry.lockPath, { force: true });
        }
      }
    } finally {
      heldProcessLocks.delete(key);
      inProcessLockPending.delete(key);
    }
  };
}

/**
 * Acquire an exclusive cross-process lock on a Ziegel project directory.
 * Multiple callers in the same process serialize on this lock; nested
 * `commitFiles` / `withRecoveredProjectFiles` calls in the holding process
 * re-enter cleanly without deadlocking.
 */
export async function acquireProjectLock(
  root: string,
  options: ProjectLockOptions = {},
): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const baseRetryMs = options.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  const staleForeignMs = options.staleForeignMs ?? DEFAULT_STALE_FOREIGN_MS;
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS;

  const key = await canonicalLockKey(root);
  const ziegelDir = await projectPath(root, '.ziegel', undefined, {
    directory: true,
  });
  await mkdir(ziegelDir, { recursive: true });
  const lockPath = await projectPath(root, PROJECT_LOCK_PATH);

  const deadline = Date.now() + timeoutMs;
  let retryMs = baseRetryMs;

  while (true) {
    if (heldProcessLocks.has(key) || inProcessLockPending.has(key)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ProjectLockError(
          `Another project write is in progress. Retry after it finishes (${lockPath}).`,
          lockPath,
        );
      }
      await sleep(Math.min(retryMs, remaining));
      retryMs = Math.min(MAX_LOCK_RETRY_MS, Math.ceil(retryMs * 1.5));
      continue;
    }

    const token = randomUUID();
    const payload: ProjectLockPayload = {
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      token,
    };
    inProcessLockPending.add(key);
    let acquired = false;
    try {
      await writeFile(lockPath, JSON.stringify(payload), {
        flag: 'wx',
        mode: 0o600,
      });
      registerExitCleanup();
      heldProcessLocks.set(key, { lockPath, token, refCount: 1 });
      acquired = true;
      return makeLockRelease(key, token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error;
      }
    } finally {
      inProcessLockPending.delete(key);
    }

    if (acquired) break;

    const info = await fileInfo(lockPath);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new Error(`Symbolic links are unsupported: ${PROJECT_LOCK_PATH}`);
    }
    const raw = await readFile(lockPath, 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (raw === undefined) continue;

    if (
      isLockStale(raw, info.mtimeMs, {
        staleForeignMs,
        corruptGraceMs,
      })
    ) {
      await tryBreakStaleLock(lockPath, raw, corruptGraceMs);
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new ProjectLockError(
        `Another project write is in progress. Retry after it finishes (${lockPath}).`,
        lockPath,
      );
    }
    await sleep(Math.min(retryMs, remaining));
    retryMs = Math.min(MAX_LOCK_RETRY_MS, Math.ceil(retryMs * 1.5));
  }

  throw new ProjectLockError(
    `Could not acquire project lock (${lockPath}).`,
    lockPath,
  );
}

async function acquireReentrantOrOsLock(
  root: string,
  key: string,
  options?: ProjectLockOptions,
): Promise<() => Promise<void>> {
  const existing = heldProcessLocks.get(key);
  if (existing && !inProcessLockPending.has(key)) {
    existing.refCount++;
    return makeLockRelease(key, existing.token);
  }
  return acquireProjectLock(root, options);
}

async function serializeProjectFiles<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const active = activeFileQueueKeys.getStore();
  if (active?.has(key)) {
    return operation();
  }
  const nextActive = new Set(active);
  nextActive.add(key);
  const running = (projectFileQueue.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => activeFileQueueKeys.run(nextActive, operation));
  projectFileQueue.set(key, running);
  try {
    return await running;
  } finally {
    if (projectFileQueue.get(key) === running) projectFileQueue.delete(key);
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

export async function withRecoveredProjectFiles<T>(
  root: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = await canonicalLockKey(root);
  return serializeProjectFiles(key, async () => {
    const release = await acquireReentrantOrOsLock(root, key);
    try {
      await recoverTransaction(root);
      return await operation();
    } finally {
      await release();
    }
  });
}

export async function recoverProjectFiles(root: string): Promise<void> {
  if (!(await fileInfo(join(root, '.ziegel')))) return;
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
