import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDevSandbox } from '../src/main/dev-sandbox';

import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();

afterEach(async () => {
  await removeTempDirs();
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
    expect(sandbox.runSetup).toBe(false);
    expect(sandbox.label).toBe('Sandbox');
    expect(existsSync(sandbox.userDataDir)).toBe(true);
    expect(existsSync(sandbox.workspacesDir)).toBe(true);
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
    expect(existsSync(sandbox.workspacesDir)).toBe(true);

    sandbox.cleanup();
    expect(existsSync(customRoot)).toBe(true);
  });

  test('enables first-run setup when requested via flag or env var', async () => {
    const baseTmp = await makeTempDir('ziegel-sandbox-setup-');
    const viaFlag = resolveDevSandbox({
      isPackaged: false,
      argv: ['electron', 'app', '--dev-sandbox', '--dev-sandbox-setup'],
      env: {},
      baseTmpDir: baseTmp,
    });
    expect(viaFlag?.runSetup).toBe(true);
    viaFlag?.cleanup();

    const viaEnv = resolveDevSandbox({
      isPackaged: false,
      argv: ['electron', 'app', '--dev-sandbox'],
      env: { ZIEGEL_DEV_SANDBOX_SETUP: '1' },
      baseTmpDir: baseTmp,
    });
    expect(viaEnv?.runSetup).toBe(true);
    viaEnv?.cleanup();
  });
});
