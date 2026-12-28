import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface DevSandbox {
  readonly root: string;
  readonly userDataDir: string;
  readonly workspacesDir: string;
  readonly label: string;
  readonly cleanupOnExit: boolean;
  readonly runSetup: boolean;
  cleanup(): void;
}

function readArgValue(argv: readonly string[], prefix: string): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(`${prefix}=`)) {
      return arg.slice(prefix.length + 1).trim() || null;
    }
    if (arg === prefix && i + 1 < argv.length) {
      return argv[i + 1]?.trim() || null;
    }
  }
  return null;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === 'on'
  );
}

/**
 * Resolves an isolated throwaway dev instance directory when running unpackaged.
 * Always returns `undefined` for packaged builds.
 */
export function resolveDevSandbox(options: {
  isPackaged: boolean;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  baseTmpDir?: string;
}): DevSandbox | undefined {
  if (options.isPackaged) return undefined;

  const customDir =
    readArgValue(options.argv, '--dev-sandbox-dir') ??
    options.env.ZIEGEL_DEV_SANDBOX_DIR?.trim() ??
    null;
  const ephemeral =
    options.argv.includes('--dev-sandbox') ||
    isTruthyEnv(options.env.ZIEGEL_DEV_SANDBOX);

  if (!customDir && !ephemeral) return undefined;

  const cleanupOnExit = !customDir;
  const runSetup =
    options.argv.includes('--dev-sandbox-setup') ||
    isTruthyEnv(options.env.ZIEGEL_DEV_SANDBOX_SETUP);
  const root = customDir
    ? resolve(customDir)
    : mkdtempSync(join(options.baseTmpDir ?? tmpdir(), 'ziegel-sandbox-'));
  const userDataDir = join(root, 'userData');
  const workspacesDir = join(root, 'workspaces');

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });

  const label = customDir ? `Sandbox (${basename(root)})` : 'Sandbox';
  let cleaned = false;

  return {
    root,
    userDataDir,
    workspacesDir,
    label,
    cleanupOnExit,
    runSetup,
    cleanup() {
      if (!cleanupOnExit || cleaned) return;
      cleaned = true;
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        console.warn('Ziegel dev sandbox cleanup:', error);
      }
    },
  };
}
