import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDevSandbox } from '../src/main/dev-sandbox';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('dev throwaway sandbox', () => {
  test('returns undefined when not requested or in packaged builds', () => {
    expect(
      resolveDevSandbox({
        isPackaged: false,
        argv: ['electron', 'app'],
        env: {},
      }),
    ).toBeUndefined();

    expect(
      resolveDevSandbox({
        isPackaged: true,
        argv: ['ziegel', '--dev-sandbox'],
        env: { ZIEGEL_DEV_SANDBOX: '1', ZIEGEL_DEV_SANDBOX_DIR: '/tmp/nope' },
      }),
    ).toBeUndefined();
  });

  test('creates an ephemeral isolated sandbox and removes it on cleanup', async () => {
    const baseTmp = await makeTempDir('ziegel-sandbox-test-');
    const sandbox = resolveDevSandbox({
      isPackaged: false,
      argv: ['electron', 'app', '--dev-sandbox'],
      env: {},
      baseTmpDir: baseTmp,
    });
    expect(sandbox).toBeDefined();
    if (!sandbox) throw new Error('Expected sandbox');

    expect(sandbox.cleanupOnExit).toBe(true);
    expect(sandbox.label).toBe('Sandbox');
    expect(existsSync(sandbox.userDataDir)).toBe(true);
    expect(existsSync(sandbox.projectsDir)).toBe(true);
    expect(sandbox.root.startsWith(baseTmp)).toBe(true);

    sandbox.cleanup();
    expect(existsSync(sandbox.root)).toBe(false);
  });

  test('supports persistent custom sandbox directories without deleting on cleanup', async () => {
    const baseTmp = await makeTempDir('ziegel-sandbox-custom-');
    const customRoot = join(baseTmp, 'peer-b');
    const sandbox = resolveDevSandbox({
      isPackaged: false,
      argv: ['electron', 'app'],
      env: { ZIEGEL_DEV_SANDBOX_DIR: customRoot },
    });
    expect(sandbox).toBeDefined();
    if (!sandbox) throw new Error('Expected sandbox');

    expect(sandbox.cleanupOnExit).toBe(false);
    expect(sandbox.root).toBe(customRoot);
    expect(sandbox.label).toBe('Sandbox (peer-b)');
    expect(existsSync(sandbox.userDataDir)).toBe(true);
    expect(existsSync(sandbox.projectsDir)).toBe(true);

    sandbox.cleanup();
    expect(existsSync(customRoot)).toBe(true);
  });
});
