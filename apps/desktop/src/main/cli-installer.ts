import { constants } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  symlink,
  unlink,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite, isMissing } from './workspace-files';

export const ZIEGEL_CLI_SHIM_MARKER = '# ziegel-managed-cli-shim';

export interface EnsureCliOnPathOptions {
  isPackaged: boolean;
  resourcesPath: string;
  execPath?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  appImagePath?: string;
  /** Override candidate system bin dirs on macOS (e.g. for tests). */
  systemBinDirs?: readonly string[];
  /** Override system binary check on Linux .deb installs (e.g. for tests). */
  linuxSystemBin?: string;
}

export interface EnsureCliOnPathResult {
  installed: string[];
  removed: string[];
  skipped: Array<{ path: string; reason: string }>;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a managed POSIX shell shim for Linux AppImage builds.
 * Because AppImage mounts at a fresh `$APPDIR` per run, the shim invokes the
 * AppImage with `ELECTRON_RUN_AS_NODE=1` and imports `out/main/cli.js` from
 * `$APPDIR/resources/app.asar` once mounted.
 */
export function buildAppImageCliShim(appImagePath: string): string {
  const quoted = shellSingleQuote(appImagePath);
  const evalLoader =
    "import('node:url').then(({pathToFileURL})=>{process.argv.splice(1,0,'ziegel');return import(pathToFileURL(process.env.APPDIR+'/resources/app.asar/out/main/cli.js').href);})";
  return `#!/bin/sh
${ZIEGEL_CLI_SHIM_MARKER}
set -eu

APPIMAGE_BIN=${quoted}
if [ ! -x "$APPIMAGE_BIN" ]; then
  echo "Error: Ziegel AppImage not found at $APPIMAGE_BIN. Launch Ziegel once to refresh this shim." >&2
  exit 1
fi

case "\${1:-}" in
  ziegel://*)
    exec "$APPIMAGE_BIN" "$@"
    ;;
  --gui)
    shift
    exec "$APPIMAGE_BIN" "$@"
    ;;
esac

exec env ELECTRON_RUN_AS_NODE=1 "$APPIMAGE_BIN" -e "${evalLoader}" -- "$@"
`;
}

function isManagedSymlinkTarget(target: string): boolean {
  const normalized = target.replace(/\\/g, '/').toLowerCase();
  return normalized.endsWith('/resources/bin/ziegel');
}

function getEphemeralMacPathReason(
  paths: readonly (string | undefined)[],
): 'ephemeral-volume' | 'app-translocation' | undefined {
  for (const candidate of paths) {
    if (!candidate) continue;
    const normalized = candidate.replace(/\\/g, '/').toLowerCase();
    if (normalized.includes('/apptranslocation/')) {
      return 'app-translocation';
    }
    if (
      normalized.startsWith('/volumes/') ||
      normalized.startsWith('/private/volumes/')
    ) {
      return 'ephemeral-volume';
    }
  }
  return undefined;
}

async function removeManagedAppImageShim(targetPath: string): Promise<boolean> {
  const existing = await isManagedExistingEntry(targetPath);
  if (
    !existing.exists ||
    !existing.managed ||
    existing.currentContent === undefined
  )
    return false;
  try {
    await unlink(targetPath);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function isManagedExistingEntry(targetPath: string): Promise<{
  exists: boolean;
  managed: boolean;
  currentSymlinkTarget?: string;
  currentContent?: string;
}> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(targetPath);
  } catch (error) {
    if (isMissing(error)) return { exists: false, managed: true };
    throw error;
  }

  if (stats.isSymbolicLink()) {
    const linkTarget = await readlink(targetPath);
    return {
      exists: true,
      managed: isManagedSymlinkTarget(linkTarget),
      currentSymlinkTarget: linkTarget,
    };
  }

  if (stats.isFile()) {
    const content = await readFile(targetPath, 'utf8').catch(() => '');
    return {
      exists: true,
      managed: content.includes(ZIEGEL_CLI_SHIM_MARKER),
      currentContent: content,
    };
  }

  return { exists: true, managed: false };
}

async function installSymlinkIfSafe(
  linkPath: string,
  targetPath: string,
  createParent: boolean,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const parent = dirname(linkPath);
  if (createParent) {
    await mkdir(parent, { recursive: true });
  } else {
    try {
      await access(parent, constants.W_OK);
    } catch {
      return { ok: false, reason: 'directory-not-writable' };
    }
  }

  const existing = await isManagedExistingEntry(linkPath);
  if (existing.exists && !existing.managed) {
    return { ok: false, reason: 'unmanaged-existing-file' };
  }
  if (
    existing.exists &&
    existing.currentSymlinkTarget &&
    resolve(parent, existing.currentSymlinkTarget) === resolve(targetPath)
  ) {
    return { ok: true };
  }
  if (existing.exists) {
    await unlink(linkPath);
  }
  await symlink(targetPath, linkPath);
  return { ok: true };
}

async function installManagedFileIfSafe(
  filePath: string,
  content: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  await mkdir(dirname(filePath), { recursive: true });
  const existing = await isManagedExistingEntry(filePath);
  if (existing.exists && !existing.managed) {
    return { ok: false, reason: 'unmanaged-existing-file' };
  }
  if (existing.exists && existing.currentContent === content) {
    return { ok: true };
  }
  if (existing.exists && existing.currentSymlinkTarget !== undefined) {
    await unlink(filePath);
  }
  await atomicWrite(filePath, content, 0o755);
  await chmod(filePath, 0o755);
  return { ok: true };
}

/**
 * Automatically place the bundled `ziegel` CLI on the user's PATH when running
 * as a packaged desktop app:
 * - macOS (.dmg/.zip): symlinks `~/.local/bin/ziegel` and any already-writable
 *   Homebrew/local bin dir (`/opt/homebrew/bin`, `/usr/local/bin`) with zero prompts.
 * - Linux AppImage: writes/refreshes a managed shim at `~/.local/bin/ziegel`
 *   pointing to the current `$APPIMAGE` path.
 * - Linux (.deb / unpacked): leaves `/usr/bin/ziegel` to dpkg; falls back to
 *   symlinking `~/.local/bin/ziegel` for unpacked installs.
 * - Windows (NSIS): handled at install time via `build/installer.nsh`.
 */
export async function ensureBundledCliOnPath(
  options: EnsureCliOnPathOptions,
): Promise<EnsureCliOnPathResult> {
  const result: EnsureCliOnPathResult = {
    installed: [],
    removed: [],
    skipped: [],
  };
  if (!options.isPackaged) return result;

  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return result;

  if (platform === 'darwin') {
    const ephemeralReason = getEphemeralMacPathReason([
      options.resourcesPath,
      options.execPath,
    ]);
    if (ephemeralReason) {
      result.skipped.push({
        path: options.resourcesPath,
        reason: ephemeralReason,
      });
      return result;
    }
  }

  const home = options.homeDir ?? homedir();
  const userBin = join(home, '.local', 'bin', 'ziegel');

  if (platform === 'linux' && options.appImagePath) {
    const content = buildAppImageCliShim(options.appImagePath);
    const outcome = await installManagedFileIfSafe(userBin, content);
    if (outcome.ok) result.installed.push(userBin);
    else result.skipped.push({ path: userBin, reason: outcome.reason });
    return result;
  }

  const bundledShim = join(options.resourcesPath, 'bin', 'ziegel');
  try {
    await access(bundledShim, constants.F_OK);
  } catch {
    result.skipped.push({ path: bundledShim, reason: 'bundled-shim-missing' });
    return result;
  }
  await chmod(bundledShim, 0o755).catch(() => {});

  if (platform === 'darwin') {
    const userOutcome = await installSymlinkIfSafe(userBin, bundledShim, true);
    if (userOutcome.ok) result.installed.push(userBin);
    else result.skipped.push({ path: userBin, reason: userOutcome.reason });

    const systemDirs = options.systemBinDirs ?? [
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const dir of systemDirs) {
      const target = join(dir, 'ziegel');
      const outcome = await installSymlinkIfSafe(target, bundledShim, false);
      if (outcome.ok) result.installed.push(target);
      else result.skipped.push({ path: target, reason: outcome.reason });
    }
    return result;
  }

  if (platform === 'linux') {
    const systemBin = options.linuxSystemBin ?? '/usr/bin/ziegel';
    try {
      await access(systemBin, constants.F_OK);
      // Clean up a stale Ziegel-managed AppImage shim so it cannot shadow /usr/bin/ziegel.
      if (await removeManagedAppImageShim(userBin)) {
        result.removed.push(userBin);
      }
      result.installed.push(systemBin);
      return result;
    } catch {
      // Unpacked Linux archive (not .deb): install into ~/.local/bin.
    }
    const outcome = await installSymlinkIfSafe(userBin, bundledShim, true);
    if (outcome.ok) result.installed.push(userBin);
    else result.skipped.push({ path: userBin, reason: outcome.reason });
  }

  return result;
}
