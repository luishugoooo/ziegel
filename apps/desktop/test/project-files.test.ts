import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitFiles } from '../src/main/project-files';
import { ProjectManager } from '../src/main/project-manager';
import { scanSyncPaths } from '../src/main/sync/projector';

let scratch: string;
let root: string;
let manager: ProjectManager;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-transaction-'));
  root = join(scratch, 'project');
  manager = new ProjectManager({ registryDir: join(scratch, 'registry') });
  await manager.createProject(root, 'Transactions');
  await manager.closeProject();
});

afterEach(async () => {
  await manager.closeProject();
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
  test(`recovers an interrupted batch before ${synced ? 'sync cleanup' : 'unsynced project opening'}`, async () => {
    const notes = join(root, 'notes');
    const replaced = join(notes, 'replaced.md');
    const deleted = join(notes, 'deleted.md');
    const added = join(notes, 'added.md');
    await writeFile(replaced, 'old draft');
    await writeFile(deleted, 'keep this note');
    const moduleUrl = new URL('../src/main/project-files.ts', import.meta.url);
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
      const project = await manager.openProject(root);
      expect(project.notes.map(({ path }) => path).sort()).toEqual([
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
  ).rejects.toThrow('Invalid staged project file');
  expect(await readFile(existing, 'utf8')).toBe('original');
  await commitFiles(root, [{ path: existing, content: 'retry' }]);
  expect(await readFile(existing, 'utf8')).toBe('retry');
});
