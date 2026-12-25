import { access, constants, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface ProofreaderBundleOptions {
  isPackaged?: boolean;
  resourcesPath?: string;
}

export interface ProofreaderBundle {
  binary: string;
  dataDir: string;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveProofreaderBundle(
  options: ProofreaderBundleOptions = {},
): Promise<ProofreaderBundle> {
  const name =
    process.platform === 'win32'
      ? 'ziegel-proofreader.exe'
      : 'ziegel-proofreader';
  const packaged = options.isPackaged ?? options.resourcesPath !== undefined;

  if (!process.versions.electron && process.env.NODE_ENV === 'test') {
    const testBinary = process.env.ZIEGEL_PROOFREADER_BIN;
    const testDataDir = process.env.ZIEGEL_PROOFREADER_DATA_DIR;
    if (testBinary && testDataDir) {
      const binary = resolve(testBinary);
      const dataDir = resolve(testDataDir);
      if ((await isExecutableFile(binary)) && (await isDirectory(dataDir))) {
        return { binary, dataDir };
      }
      throw new Error(
        `Configured test proofreader bundle is invalid (${binary}, ${dataDir}).`,
      );
    }
  }

  if (packaged) {
    const base = join(
      options.resourcesPath ?? process.resourcesPath,
      'proofreader',
    );
    const binary = join(base, name);
    const dataDir = join(base, 'data');
    if ((await isExecutableFile(binary)) && (await isDirectory(dataDir))) {
      return { binary, dataDir };
    }
    throw new Error(
      'Bundled proofreader runtime not found or is not executable. Reinstall Ziegel.',
    );
  }

  const stagedDir = join(import.meta.dirname, '../../resources/proofreader');
  const workspaceDir = join(
    import.meta.dirname,
    '../../../../packages/proofreader',
  );
  const candidates: ProofreaderBundle[] = [
    {
      binary: join(stagedDir, name),
      dataDir: join(stagedDir, 'data'),
    },
    {
      binary: join(workspaceDir, 'target/release', name),
      dataDir: join(workspaceDir, 'data'),
    },
    {
      binary: join(workspaceDir, 'target/debug', name),
      dataDir: join(workspaceDir, 'data'),
    },
  ];

  for (const candidate of candidates) {
    if (
      (await isExecutableFile(candidate.binary)) &&
      (await isDirectory(candidate.dataDir))
    ) {
      return candidate;
    }
  }

  throw new Error(
    'Bundled proofreader runtime not found. Run `bun run setup:proofreader`.',
  );
}
