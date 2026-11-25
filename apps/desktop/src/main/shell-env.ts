import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, isAbsolute, posix, win32 } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const PATH_START = '__ZIEGEL_PATH_START__';
const PATH_END = '__ZIEGEL_PATH_END__';

function joinPath(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

export function getPathKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const existing = Object.keys(env).find((key) => /^path$/i.test(key));
    if (existing) return existing;
  }
  return 'PATH';
}

function expandHome(
  entry: string,
  homeDir: string,
  platform: NodeJS.Platform,
): string {
  if (entry === '~') return homeDir;
  if (
    entry.startsWith('~/') ||
    (platform === 'win32' && entry.startsWith('~\\'))
  ) {
    return joinPath(platform, homeDir, entry.slice(2));
  }
  return entry;
}

export function defaultExtraPaths(
  platform: NodeJS.Platform = process.platform,
  homeDir = homedir(),
): string[] {
  if (platform === 'darwin') {
    return [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/opt/local/bin',
      joinPath(platform, homeDir, '.cargo', 'bin'),
      joinPath(platform, homeDir, '.local', 'bin'),
      joinPath(platform, homeDir, '.nix-profile', 'bin'),
      '/nix/var/nix/profiles/default/bin',
    ];
  }
  if (platform === 'linux') {
    return [
      joinPath(platform, homeDir, '.local', 'bin'),
      joinPath(platform, homeDir, '.cargo', 'bin'),
      '/usr/local/bin',
      '/snap/bin',
      joinPath(platform, homeDir, '.nix-profile', 'bin'),
      '/nix/var/nix/profiles/default/bin',
    ];
  }
  if (platform === 'win32') {
    return [
      joinPath(platform, homeDir, '.cargo', 'bin'),
      joinPath(platform, homeDir, 'scoop', 'shims'),
      joinPath(platform, homeDir, '.local', 'bin'),
    ];
  }
  return [];
}

export function mergePaths(
  groups: (string | undefined)[],
  options: {
    platform?: NodeJS.Platform;
    homeDir?: string;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const delimiter = platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const entries: string[] = [];

  for (const group of groups) {
    if (!group) continue;
    for (const raw of group.split(delimiter)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const expanded = expandHome(trimmed, homeDir, platform);
      const dedupeKey =
        platform === 'win32' ? expanded.toLowerCase() : expanded;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      entries.push(expanded);
    }
  }

  return entries.join(delimiter);
}

export function extractSentinelPath(stdout: string): string | undefined {
  const start = stdout.lastIndexOf(PATH_START);
  if (start < 0) return undefined;
  const contentStart = start + PATH_START.length;
  const end = stdout.indexOf(PATH_END, contentStart);
  if (end < 0) return undefined;
  const value = stdout.slice(contentStart, end).trim();
  return value || undefined;
}

export async function readLoginShellPath(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    shell?: string;
    timeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return undefined;

  const baseEnv = options.env ?? process.env;
  const candidateShell = options.shell ?? baseEnv.SHELL;
  const shell =
    candidateShell && isAbsolute(candidateShell)
      ? candidateShell
      : platform === 'darwin'
        ? '/bin/zsh'
        : '/bin/sh';

  const isFish = basename(shell) === 'fish';
  const command = isFish
    ? `printf "${PATH_START}%s${PATH_END}" (string join : $PATH)`
    : `printf "${PATH_START}%s${PATH_END}" "$PATH"`;
  const execOptions = {
    env: { ...baseEnv, TERM: 'dumb' },
    timeout: options.timeoutMs ?? 2000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  };

  for (const flags of ['-ilc', '-lc']) {
    try {
      const { stdout } = await exec(shell, [flags, command], execOptions);
      const extracted = extractSentinelPath(stdout);
      if (extracted) return extracted;
    } catch {
      // Try non-interactive login shell or fall back to standard directories.
    }
  }
  return undefined;
}

export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    shellPath?: string;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const pathKey = getPathKey(baseEnv, platform);
  const extra = defaultExtraPaths(platform, homeDir).join(
    platform === 'win32' ? ';' : ':',
  );
  const merged = mergePaths([baseEnv[pathKey], options.shellPath, extra], {
    platform,
    homeDir,
  });
  return {
    ...baseEnv,
    [pathKey]: merged,
  };
}

let cachedShellPath: Promise<string | undefined> | undefined;

export function resetRuntimeEnvCache() {
  cachedShellPath = undefined;
}

export async function getRuntimeEnv(
  options: { refresh?: boolean } = {},
): Promise<NodeJS.ProcessEnv> {
  if (options.refresh || !cachedShellPath) {
    cachedShellPath = readLoginShellPath();
  }
  const shellPath = await cachedShellPath;
  return buildAugmentedEnv(process.env, { shellPath });
}
