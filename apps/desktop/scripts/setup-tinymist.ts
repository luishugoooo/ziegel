import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  TINYMIST_ASSETS,
  TINYMIST_RELEASE_URL,
  TINYMIST_VERSION,
  type TinymistTarget,
} from '../src/shared/tinymist-manifest';

const installDirectory = join(import.meta.dir, '../resources/tinymist');
const legalDirectory = join(import.meta.dir, '../build/tinymist');
const legalFiles = ['LICENSE', 'NOTICE'];
export const TINYMIST_MARKER = '.ziegel-tinymist.json';

function binaryName(target: TinymistTarget): string {
  return target.startsWith('win32/') ? 'tinymist.exe' : 'tinymist';
}

function markerFor(target: TinymistTarget) {
  return {
    version: TINYMIST_VERSION,
    target,
    sha256: TINYMIST_ASSETS[target].sha256,
  };
}

export function digestMatches(actual: string, expected: string): boolean {
  const sha256 = /^[a-f0-9]{64}$/i;
  return (
    sha256.test(actual) &&
    sha256.test(expected) &&
    timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
  );
}

async function isNonEmptyFile(
  path: string,
  executable = false,
): Promise<boolean> {
  const info = await lstat(path);
  return (
    info.isFile() && info.size > 0 && (!executable || (info.mode & 0o111) !== 0)
  );
}

export async function isTinymistInstalled(
  directory: string,
  target: TinymistTarget,
): Promise<boolean> {
  try {
    if (!(await lstat(directory)).isDirectory()) return false;
    const markerPath = join(directory, TINYMIST_MARKER);
    if (!(await isNonEmptyFile(markerPath))) return false;
    const marker = await Bun.file(markerPath).json();
    const expected = markerFor(target);
    if (
      marker?.version !== expected.version ||
      marker.target !== target ||
      typeof marker.sha256 !== 'string' ||
      !digestMatches(marker.sha256, expected.sha256)
    ) {
      return false;
    }
    const files = await Promise.all([
      isNonEmptyFile(
        join(directory, binaryName(target)),
        process.platform !== 'win32',
      ),
      ...legalFiles.map((name) => isNonEmptyFile(join(directory, name))),
    ]);
    return files.every(Boolean);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return false;
    }
    throw error;
  }
}

// Preview HTML and its renderer are embedded in the published release
// executable. Preserve the verified binary. The preview proxy checks and
// customizes the served HTML when Tinymist starts a preview session.
async function extractBinary(
  archive: string,
  destination: string,
  target: TinymistTarget,
): Promise<void> {
  const asset = TINYMIST_ASSETS[target];
  const name = binaryName(target);
  // Read a single known member into a fixed destination. Archive paths and
  // metadata never determine what gets written to disk.
  if (asset.format === 'tar.gz') {
    const members = await new Bun.Archive(
      await Bun.file(archive).bytes(),
    ).files();
    const binary = members.get(
      `${asset.filename.slice(0, -'.tar.gz'.length)}/${name}`,
    );
    if (!binary?.size) throw new Error(`Missing binary in ${asset.filename}`);
    await Bun.write(destination, binary);
  } else {
    // Windows ships bsdtar (which supports ZIP). On Unix, use unzip because
    // GNU tar cannot read ZIP archives.
    const args =
      process.platform === 'win32'
        ? ['tar.exe', '-xOf', archive, name]
        : ['unzip', '-p', archive, name];
    const child = Bun.spawn(args, { stdout: 'pipe', stderr: 'inherit' });
    await Promise.all([Bun.write(destination, child.stdout), child.exited]);
    const magic = new Uint8Array(
      await Bun.file(destination).slice(0, 2).arrayBuffer(),
    );
    if (child.exitCode !== 0 || magic[0] !== 0x4d || magic[1] !== 0x5a) {
      throw new Error(
        `Could not read Windows executable from ${asset.filename}`,
      );
    }
  }
  if (process.platform !== 'win32') await chmod(destination, 0o755);
}

export async function setupTinymist(
  target: TinymistTarget,
  force = false,
): Promise<void> {
  if (!force && (await isTinymistInstalled(installDirectory, target))) return;

  const parent = dirname(installDirectory);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.tinymist-'));
  const asset = TINYMIST_ASSETS[target];
  const archive = join(staging, asset.filename);
  try {
    console.info(`Downloading Tinymist ${TINYMIST_VERSION} for ${target}`);
    const response = await fetch(`${TINYMIST_RELEASE_URL}/${asset.filename}`, {
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok || !response.body) {
      throw new Error(
        `Could not download ${asset.filename} (HTTP ${response.status})`,
      );
    }
    await pipeline(response.body, createWriteStream(archive, { flags: 'wx' }));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (!digestMatches(hash.digest('hex'), asset.sha256)) {
      throw new Error(`SHA-256 mismatch for ${asset.filename}`);
    }

    const bundle = join(staging, 'bundle');
    await mkdir(bundle);
    await extractBinary(archive, join(bundle, binaryName(target)), target);
    for (const name of legalFiles) {
      const source = join(legalDirectory, name);
      if (!(await isNonEmptyFile(source)))
        throw new Error(`Missing Tinymist ${name}`);
      await copyFile(source, join(bundle, name));
    }
    await Bun.write(
      join(bundle, TINYMIST_MARKER),
      `${JSON.stringify(markerFor(target), null, 2)}\n`,
    );

    // Publish a fully staged bundle. Keep the previous bundle until this one
    // is ready, and restore it if the final rename fails.
    const previous = join(staging, 'previous');
    const moved = await rename(installDirectory, previous).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    try {
      await rename(bundle, installDirectory);
    } catch (error) {
      if (moved && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') {
        await rename(previous, installDirectory);
      }
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function parseArgs(args: string[]) {
  let target = `${process.platform}/${process.arch}`;
  let force = false;
  let check = false;
  for (const [index, flag] of args.entries()) {
    if (args[index - 1] === '--target') continue;
    if (flag === '--force') force = true;
    else if (flag === '--check') check = true;
    else if (flag === '--target' && args[index + 1]) target = args[index + 1];
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  if (!Object.hasOwn(TINYMIST_ASSETS, target)) {
    throw new Error(
      `Unsupported Tinymist target: ${target}. Use one of ${Object.keys(TINYMIST_ASSETS).join(', ')}.`,
    );
  }
  if (force && check) throw new Error('Use either --force or --check.');
  return { target: target as TinymistTarget, force, check };
}

if (import.meta.main) {
  const { target, force, check } = parseArgs(process.argv.slice(2));
  if (check) {
    if (!(await isTinymistInstalled(installDirectory, target))) {
      throw new Error(
        `Tinymist ${TINYMIST_VERSION} for ${target} is not staged.`,
      );
    }
  } else {
    await setupTinymist(target, force);
  }
  console.info(`Tinymist ${TINYMIST_VERSION} for ${target} is ready.`);
}
