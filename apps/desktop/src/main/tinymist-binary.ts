import { access, constants, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface TinymistBundleOptions {
  isPackaged?: boolean;
  resourcesPath?: string;
}

export async function resolveTinymistBinary(
  options: TinymistBundleOptions = {},
) {
  const name = process.platform === 'win32' ? 'tinymist.exe' : 'tinymist';
  const packaged = options.isPackaged ?? options.resourcesPath !== undefined;
  const testBinary =
    !process.versions.electron && process.env.NODE_ENV === 'test'
      ? process.env.ZIEGEL_TINYMIST_BIN
      : undefined;
  const binary = testBinary
    ? resolve(testBinary)
    : packaged
      ? join(options.resourcesPath ?? process.resourcesPath, 'tinymist', name)
      : join(import.meta.dirname, '../../resources/tinymist', name);
  try {
    if (!(await stat(binary)).isFile()) throw new Error('Expected a file.');
    await access(binary, constants.X_OK);
    return binary;
  } catch {
    throw new Error(
      packaged
        ? 'Bundled tinymist binary not found or is not executable. Reinstall Ziegel.'
        : 'Bundled tinymist binary not found. Run `bun run setup:tinymist`.',
    );
  }
}
