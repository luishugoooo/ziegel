import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanSyncPaths } from '../src/main/sync/projector';
import {
  acquireWorkspaceLock,
  commitFiles,
  WORKSPACE_LOCK_PATH,
  WorkspaceLockError,
} from '../src/main/workspace-files';
import { WorkspaceManager } from '../src/main/workspace-manager';

let scratch: string;
let root: string;
let manager: WorkspaceManager;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-transaction-'));
  root = join(scratch, 'workspace');
  manager = new WorkspaceManager({ registryDir: join(scratch, 'registry') });
  await manager.createWorkspace(root, 'Transactions');
  await manager.closeWorkspace();
});

afterEach(async () => {
  await manager.closeWorkspace();
  await rm(scratch, { recursive: true, force: true });
});

test('single-file replacement keeps the old file at its path until installation', async () => {
  const path = join(root, 'notes', 'existing.md');
  await writeFile(path, 'old');
  await commitFiles(root, [
    {
      path,
      content: 'new',
      validate: async () => {
        // The target must remain readable each time installation is validated.
        expect(['old', 'new']).toContain(await readFile(path, 'utf8'));
      },
    },
  ]);
  expect(await readFile(path, 'utf8')).toBe('new');
});

for (const synced of [false, true]) {
  test(`recovers an interrupted batch before ${synced ? 'sync cleanup' : 'unsynced workspace opening'}`, async () => {
    const notes = join(root, 'notes');
    const replaced = join(notes, 'replaced.md');
    const deleted = join(notes, 'deleted.md');
    const added = join(notes, 'added.md');
    await writeFile(replaced, 'old draft');
    await writeFile(deleted, 'keep this note');
    const moduleUrl = new URL(
      '../src/main/workspace-files.ts',
      import.meta.url,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        '--eval',
        `
      import { existsSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { commitFiles } from ${JSON.stringify(moduleUrl.href)};
      const root = ${JSON.stringify(root)};
      const replaced = ${JSON.stringify(replaced)};
      const deleted = ${JSON.stringify(deleted)};
      const added = ${JSON.stringify(added)};
      await commitFiles(root, [
        { path: replaced, content: 'new draft' },
        { path: deleted },
        { path: added, content: 'new note' },
        {
          path: join(root, 'notes', 'tail.md'),
          content: 'last file',
          validate: async () => {
            if (readFileSync(replaced, 'utf8') === 'new draft' &&
                !existsSync(deleted) && existsSync(added)) process.exit(71);
          },
        },
      ]);
    `,
      ],
      { stderr: 'pipe' },
    );
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe('');
    expect(exitCode).toBe(71);
    expect(await readFile(replaced, 'utf8')).toBe('new draft');
    if (synced) {
      const paths = await scanSyncPaths(root, true);
      expect(paths.get('notes/deleted.md')).toBe('file');
      expect(paths.has('notes/added.md')).toBe(false);
    } else {
      const workspace = await manager.openWorkspace(root);
      expect(workspace.notes.map(({ path }) => path).sort()).toEqual([
        'notes/deleted.md',
        'notes/replaced.md',
      ]);
    }
    expect(await readFile(replaced, 'utf8')).toBe('old draft');
    expect(await readFile(deleted, 'utf8')).toBe('keep this note');
    await expect(readFile(added, 'utf8')).rejects.toThrow();
  });
}

test('a failed batch restores changes and leaves the next write usable', async () => {
  const existing = join(root, 'notes', 'existing.md');
  await writeFile(existing, 'original');
  await expect(
    commitFiles(root, [
      { path: existing, content: 'replacement' },
      {
        path: join(root, 'notes', 'new.md'),
        staged: join(root, 'missing.tmp'),
      },
    ]),
  ).rejects.toThrow('Invalid staged workspace file');
  expect(await readFile(existing, 'utf8')).toBe('original');
  await commitFiles(root, [{ path: existing, content: 'retry' }]);
  expect(await readFile(existing, 'utf8')).toBe('retry');
});

test('cross-process lock serializes Desktop commitFiles against another process and supports re-entrant commits', async () => {
  const notePath = join(root, 'notes', 'contended.md');
  const moduleUrl = new URL('../src/main/workspace-files.ts', import.meta.url);

  // Re-entrant commitFiles while holding acquireWorkspaceLock in the same process does not deadlock.
  const release = await acquireWorkspaceLock(root);
  try {
    await commitFiles(root, [{ path: notePath, content: 'inside-lock' }]);
    expect(await readFile(notePath, 'utf8')).toBe('inside-lock');
    // A second exclusive acquireWorkspaceLock in the same process times out while held.
    await expect(
      acquireWorkspaceLock(root, { timeoutMs: 60, retryMs: 10 }),
    ).rejects.toBeInstanceOf(WorkspaceLockError);
  } finally {
    await release();
  }

  // Cross-process contention: child holds lock, signals ready, waits 180ms, writes, releases.
  const child = Bun.spawn(
    [
      process.execPath,
      '--eval',
      `
      import { acquireWorkspaceLock, commitFiles } from ${JSON.stringify(moduleUrl.href)};
      const release = await acquireWorkspaceLock(${JSON.stringify(root)});
      console.log('LOCKED');
      await new Promise((r) => setTimeout(r, 180));
      await commitFiles(${JSON.stringify(root)}, [{ path: ${JSON.stringify(notePath)}, content: 'from-child' }]);
      await release();
      `,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );

  const reader = child.stdout.getReader();
  let output = '';
  while (!output.includes('LOCKED')) {
    const { value, done } = await reader.read();
    if (done) break;
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();

  // Attempting with a very short timeout fails with WorkspaceLockError while child holds the lock.
  await expect(
    acquireWorkspaceLock(root, { timeoutMs: 40, retryMs: 10 }),
  ).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' });

  // commitFiles waits for child to release, then installs its own change cleanly.
  const started = Date.now();
  await commitFiles(root, [{ path: notePath, content: 'from-parent' }]);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(80);
  expect(await readFile(notePath, 'utf8')).toBe('from-parent');

  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe('');
  expect(exitCode).toBe(0);
});

test('recovers stale cross-process lock files left by dead PIDs and releases locks on SIGTERM', async () => {
  // Spawn and await a short-lived process to get a guaranteed-dead PID.
  const deadChild = Bun.spawn([process.execPath, '--eval', 'process.exit(0)']);
  await deadChild.exited;
  const deadPid = deadChild.pid;

  const lockFile = join(root, WORKSPACE_LOCK_PATH);
  await writeFile(
    lockFile,
    JSON.stringify({
      pid: deadPid,
      hostname: hostname(),
      createdAt: Date.now(),
      token: 'stale-token',
    }),
  );

  const notePath = join(root, 'notes', 'recovered.md');
  await commitFiles(root, [{ path: notePath, content: 'recovered-write' }]);
  expect(await readFile(notePath, 'utf8')).toBe('recovered-write');
  await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });

  // Verify SIGTERM triggers CLI lock signal cleanup.
  const cliFsUrl = new URL(
    '../../../packages/cli/src/workspace-fs.ts',
    import.meta.url,
  );
  const sigChild = Bun.spawn(
    [
      process.execPath,
      '--eval',
      `
      import { acquireWorkspaceLock, installCliLockSignalHandlers } from ${JSON.stringify(cliFsUrl.href)};
      installCliLockSignalHandlers();
      await acquireWorkspaceLock(${JSON.stringify(root)});
      console.log('HELD');
      await new Promise(() => {});
      `,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const reader = sigChild.stdout.getReader();
  let output = '';
  while (!output.includes('HELD')) {
    const { value, done } = await reader.read();
    if (done) break;
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();

  expect(await readFile(lockFile, 'utf8')).toContain(String(sigChild.pid));
  sigChild.kill('SIGTERM');
  await sigChild.exited;
  await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('a live recovery guard bounds contention without stealing the lock', async () => {
  const lock = join(root, WORKSPACE_LOCK_PATH);
  const guard = JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    createdAt: Date.now(),
    token: 'recover',
  });
  await writeFile(lock, 'invalid');
  await writeFile(`${lock}.recover`, guard);
  await expect(
    acquireWorkspaceLock(root, {
      timeoutMs: 35,
      retryMs: 5,
      corruptGraceMs: 0,
    }),
  ).rejects.toBeInstanceOf(WorkspaceLockError);
  expect(await readFile(`${lock}.recover`, 'utf8')).toBe(guard);
});
