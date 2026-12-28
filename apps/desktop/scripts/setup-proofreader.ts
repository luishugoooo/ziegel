import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { $ } from 'bun';

const desktopDir = join(import.meta.dir, '..');
const installDirectory = join(desktopDir, 'resources/proofreader');
const proofreaderDir = join(desktopDir, '../../packages/proofreader');
const dataSourceDir = join(proofreaderDir, 'data');
const noticesSourceDir = join(proofreaderDir, 'notices');
const RUNTIME_LOCALES = ['en', 'en-gb', 'de', 'fr'] as const;
const RUNTIME_EXTENSIONS = ['.dic', '.aff', '.zlex.gz'] as const;
export const PROOFREADER_MARKER = '.ziegel-proofreader.json';
const DEFAULT_SOURCES_NOTICE = `Corresponding source archives for the GPL/LGPL/MPL-licensed proofreader
language data (dictionaries and compiled morphological lexicons) are published
alongside each official Ziegel release as proofreader-sources.tar.gz (with
SHA256SUMS):

  https://github.com/luishugoooo/ziegel/releases

See notices/README.md for full provenance, upstream URLs, and license texts.
`;

export type ProofreaderTarget =
  | 'darwin/arm64'
  | 'darwin/x64'
  | 'linux/arm64'
  | 'linux/x64'
  | 'win32/arm64'
  | 'win32/x64';

const RUST_TARGETS: Record<ProofreaderTarget, string> = {
  'darwin/arm64': 'aarch64-apple-darwin',
  'darwin/x64': 'x86_64-apple-darwin',
  'linux/arm64': 'aarch64-unknown-linux-gnu',
  'linux/x64': 'x86_64-unknown-linux-gnu',
  'win32/arm64': 'aarch64-pc-windows-msvc',
  'win32/x64': 'x86_64-pc-windows-msvc',
};

function binaryName(target: ProofreaderTarget): string {
  return target.startsWith('win32/')
    ? 'ziegel-proofreader.exe'
    : 'ziegel-proofreader';
}

function isRuntimeDataFile(name: string): boolean {
  return (
    name === 'license' || RUNTIME_EXTENSIONS.some((ext) => name.endsWith(ext))
  );
}

async function isNonEmptyFile(
  path: string,
  executable = false,
): Promise<boolean> {
  try {
    const info = await lstat(path);
    return (
      info.isFile() &&
      info.size > 0 &&
      (!executable || (info.mode & 0o111) !== 0)
    );
  } catch {
    return false;
  }
}

async function hasRuntimeData(dataDir: string): Promise<boolean> {
  for (const locale of RUNTIME_LOCALES) {
    const dir = join(dataDir, locale);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return false;
    }
    const hasDic = entries.some((name) => name.endsWith('.dic'));
    const hasAff = entries.some((name) => name.endsWith('.aff'));
    const hasLicense = entries.includes('license');
    if (!hasDic || !hasAff || !hasLicense) return false;
    if (locale !== 'en-gb' && !entries.includes('lexicon.zlex.gz')) {
      return false;
    }
  }
  return true;
}

async function computeBundleFingerprint(
  binaryPath: string,
  dataDir: string,
  noticesDir: string,
): Promise<string> {
  const hash = createHash('sha256');
  const addFile = async (label: string, filePath: string) => {
    hash.update(label);
    hash.update('\0');
    hash.update(await readFile(filePath));
    hash.update('\0');
  };

  await addFile('binary', binaryPath);
  for (const locale of RUNTIME_LOCALES) {
    const dir = join(dataDir, locale);
    const entries = (await readdir(dir)).filter(isRuntimeDataFile).sort();
    for (const entry of entries) {
      await addFile(`data/${locale}/${entry}`, join(dir, entry));
    }
  }
  const notices = (await readdir(noticesDir)).sort();
  for (const entry of notices) {
    const full = join(noticesDir, entry);
    if ((await lstat(full)).isFile()) {
      await addFile(`notices/${entry}`, full);
    }
  }
  const sourcesNoticePath = join(dataDir, 'SOURCES.txt');
  const sourcesNotice = (await isNonEmptyFile(sourcesNoticePath))
    ? await readFile(sourcesNoticePath)
    : Buffer.from(DEFAULT_SOURCES_NOTICE, 'utf8');
  hash.update('SOURCES.txt');
  hash.update('\0');
  hash.update(sourcesNotice);
  hash.update('\0');
  return hash.digest('hex');
}

export async function isProofreaderInstalled(
  directory: string,
  target: ProofreaderTarget,
  expectedSha256?: string,
): Promise<boolean> {
  try {
    if (!(await lstat(directory)).isDirectory()) return false;
    const markerPath = join(directory, PROOFREADER_MARKER);
    if (!(await isNonEmptyFile(markerPath))) return false;
    const marker = await Bun.file(markerPath).json();
    if (marker?.target !== target) return false;
    if (expectedSha256 && marker?.sha256 !== expectedSha256) return false;
    const binaryOk = await isNonEmptyFile(
      join(directory, binaryName(target)),
      process.platform !== 'win32' && !target.startsWith('win32/'),
    );
    if (!binaryOk) return false;
    if (!(await hasRuntimeData(join(directory, 'data')))) return false;
    if (!(await isNonEmptyFile(join(directory, 'SOURCES.txt')))) return false;
    return await isNonEmptyFile(join(directory, 'notices/README.md'));
  } catch {
    return false;
  }
}

async function copyRuntimeData(fromDir: string, toDir: string): Promise<void> {
  await mkdir(toDir, { recursive: true });
  for (const locale of RUNTIME_LOCALES) {
    const srcLocale = join(fromDir, locale);
    const dstLocale = join(toDir, locale);
    await mkdir(dstLocale, { recursive: true });
    for (const entry of await readdir(srcLocale)) {
      if (isRuntimeDataFile(entry)) {
        await copyFile(join(srcLocale, entry), join(dstLocale, entry));
      }
    }
  }
}

async function copyNotices(fromDir: string, toDir: string): Promise<void> {
  await mkdir(toDir, { recursive: true });
  for (const entry of await readdir(fromDir)) {
    const src = join(fromDir, entry);
    if ((await lstat(src)).isFile()) {
      await copyFile(src, join(toDir, entry));
    }
  }
}

export async function setupProofreader(
  target: ProofreaderTarget,
  force = false,
): Promise<void> {
  const hostTarget = `${process.platform}/${process.arch}`;
  const isCross = target !== hostTarget;
  const name = binaryName(target);
  const builtBinary = isCross
    ? join(proofreaderDir, 'target', RUST_TARGETS[target], 'release', name)
    : join(proofreaderDir, 'target/release', name);

  if (!(await hasRuntimeData(dataSourceDir))) {
    console.info('Preparing proofreader language data...');
    await $`bun setup.ts`.cwd(proofreaderDir);
  }

  // Always let Cargo perform an incremental check/build (~50ms no-op when
  // unchanged) so Rust edits are never silently skipped behind a stale binary.
  console.info(`Building ziegel-proofreader for ${target}...`);
  if (isCross) {
    const rustTarget = RUST_TARGETS[target];
    await $`cargo build --release --locked --bin ziegel-proofreader --target ${rustTarget}`.cwd(
      proofreaderDir,
    );
  } else {
    await $`cargo build --release --locked --bin ziegel-proofreader`.cwd(
      proofreaderDir,
    );
  }

  if (!(await isNonEmptyFile(builtBinary))) {
    throw new Error(`Missing built proofreader binary at ${builtBinary}`);
  }

  const sha256 = await computeBundleFingerprint(
    builtBinary,
    dataSourceDir,
    noticesSourceDir,
  );
  if (
    !force &&
    (await isProofreaderInstalled(installDirectory, target, sha256))
  ) {
    return;
  }

  const parent = dirname(installDirectory);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.proofreader-'));
  try {
    const bundle = join(staging, 'bundle');
    await mkdir(bundle);
    const dstBinary = join(bundle, name);
    await copyFile(builtBinary, dstBinary);
    if (process.platform !== 'win32' && !target.startsWith('win32/')) {
      await chmod(dstBinary, 0o755);
    }
    await copyRuntimeData(dataSourceDir, join(bundle, 'data'));
    await copyNotices(noticesSourceDir, join(bundle, 'notices'));
    const sourcesNoticePath = join(dataSourceDir, 'SOURCES.txt');
    if (await isNonEmptyFile(sourcesNoticePath)) {
      await copyFile(sourcesNoticePath, join(bundle, 'SOURCES.txt'));
    } else {
      await Bun.write(join(bundle, 'SOURCES.txt'), DEFAULT_SOURCES_NOTICE);
    }
    await Bun.write(
      join(bundle, PROOFREADER_MARKER),
      `${JSON.stringify({ target, sha256 }, null, 2)}\n`,
    );

    const previous = join(staging, 'previous');
    const moved = await rename(installDirectory, previous).then(
      () => true,
      (error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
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
  if (!Object.hasOwn(RUST_TARGETS, target)) {
    throw new Error(
      `Unsupported proofreader target: ${target}. Use one of ${Object.keys(RUST_TARGETS).join(', ')}.`,
    );
  }
  if (force && check) throw new Error('Use either --force or --check.');
  return { target: target as ProofreaderTarget, force, check };
}

if (import.meta.main) {
  const { target, force, check } = parseArgs(process.argv.slice(2));
  if (check) {
    if (!(await isProofreaderInstalled(installDirectory, target))) {
      throw new Error(`Proofreader for ${target} is not staged.`);
    }
  } else {
    await setupProofreader(target, force);
  }
  console.info(`Proofreader for ${target} is ready.`);
}
