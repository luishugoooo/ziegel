import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, posix, resolve, win32 } from 'node:path';

import type { ZoteroInstallation } from '../../shared/ipc';

export type { ZoteroInstallation };

export interface ParsedProfileEntry {
  name?: string;
  path: string;
  isDefault: boolean;
}

export interface ParsedZoteroPrefs {
  useDataDir?: boolean;
  dataDir?: string;
  baseAttachmentPath?: string;
}

function pathOpsFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function canonicalDir(dirPath: string): Promise<string> {
  try {
    return await realpath(dirPath);
  } catch {
    return resolve(dirPath);
  }
}

/**
 * Parse a Mozilla/Zotero `profiles.ini` file into profile directory paths.
 */
export function parseProfilesIni(
  content: string,
  configDir: string,
  platform: NodeJS.Platform = process.platform,
): ParsedProfileEntry[] {
  const pathOps = pathOpsFor(platform);
  const sections: Array<{
    header: string;
    values: Record<string, string>;
  }> = [];
  let current: { header: string; values: Record<string, string> } | null = null;

  for (const rawLine of content.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      current = { header: sectionMatch[1].trim(), values: {} };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    current.values[key] = value;
  }

  // Zotero 7 also records Install* sections with `Default=<relativePath>`.
  const installDefaults = new Set<string>();
  for (const section of sections) {
    if (section.header.startsWith('Install') && section.values.Default) {
      installDefaults.add(section.values.Default);
    }
  }

  const profiles: ParsedProfileEntry[] = [];
  for (const section of sections) {
    if (!section.header.startsWith('Profile')) continue;
    const rawPath = section.values.Path;
    if (!rawPath) continue;
    const isRelative = section.values.IsRelative !== '0';
    const resolvedPath = isRelative
      ? pathOps.resolve(configDir, rawPath)
      : pathOps.resolve(rawPath);
    const isDefault =
      section.values.Default === '1' || installDefaults.has(rawPath);
    profiles.push({
      name: section.values.Name,
      path: resolvedPath,
      isDefault,
    });
  }
  return profiles;
}

function unescapeJsString(raw: string): string {
  return raw.replace(
    /\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrtbfv'"\\]))/g,
    (match, uni?: string, hex?: string, simple?: string) => {
      if (uni) return String.fromCharCode(Number.parseInt(uni, 16));
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      switch (simple) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        case 'v':
          return '\v';
        case "'":
          return "'";
        case '"':
          return '"';
        case '\\':
          return '\\';
        default:
          return match;
      }
    },
  );
}

/**
 * Parse relevant Zotero preferences from a profile's `prefs.js`.
 */
export function parsePrefsJs(content: string): ParsedZoteroPrefs {
  const result: ParsedZoteroPrefs = {};
  const prefPattern =
    /user_pref\(\s*"([^"]+)"\s*,\s*(true|false|"((?:[^"\\]|\\.)*)")\s*\)\s*;/g;
  for (const match of content.matchAll(prefPattern)) {
    const key = match[1];
    const literal = match[2];
    const stringBody = match[3];
    if (key === 'extensions.zotero.useDataDir') {
      result.useDataDir = literal === 'true';
    } else if (
      key === 'extensions.zotero.dataDir' &&
      stringBody !== undefined
    ) {
      const value = unescapeJsString(stringBody).trim();
      if (value) result.dataDir = value;
    } else if (
      key === 'extensions.zotero.baseAttachmentPath' &&
      stringBody !== undefined
    ) {
      const value = unescapeJsString(stringBody).trim();
      if (value) result.baseAttachmentPath = value;
    }
  }
  return result;
}

function profileIniCandidates(
  platform: NodeJS.Platform,
  home: string,
  appData?: string,
): string[] {
  const pathOps = pathOpsFor(platform);
  if (platform === 'darwin') {
    return [
      pathOps.join(home, 'Library/Application Support/Zotero/profiles.ini'),
    ];
  }
  if (platform === 'win32') {
    const base = appData || pathOps.join(home, 'AppData', 'Roaming');
    return [pathOps.join(base, 'Zotero', 'Zotero', 'profiles.ini')];
  }
  return [
    pathOps.join(home, '.zotero/zotero/profiles.ini'),
    pathOps.join(home, '.var/app/org.zotero.Zotero/data/zotero/profiles.ini'),
    pathOps.join(
      home,
      '.var/app/org.zotero.Zotero/.zotero/zotero/profiles.ini',
    ),
    pathOps.join(home, 'snap/zotero-snap/common/.zotero/zotero/profiles.ini'),
  ];
}

async function buildInstallation(
  dataDir: string,
  meta: {
    baseAttachmentPath?: string;
    profileName?: string;
    isDefault: boolean;
  },
  platform: NodeJS.Platform,
): Promise<ZoteroInstallation | undefined> {
  const pathOps = pathOpsFor(platform);
  const canonical = await canonicalDir(dataDir);
  const sqlitePath = pathOps.join(canonical, 'zotero.sqlite');
  if (!(await isRegularFile(sqlitePath))) return undefined;
  const bbtCandidate = pathOps.join(canonical, 'better-bibtex.sqlite');
  const betterBibtexSqlitePath = (await isRegularFile(bbtCandidate))
    ? bbtCandidate
    : undefined;
  return {
    dataDir: canonical,
    sqlitePath,
    ...(meta.baseAttachmentPath
      ? { baseAttachmentPath: meta.baseAttachmentPath }
      : {}),
    ...(betterBibtexSqlitePath ? { betterBibtexSqlitePath } : {}),
    ...(meta.profileName ? { profileName: meta.profileName } : {}),
    isDefault: meta.isDefault,
  };
}

/**
 * Discover local Zotero installations across standard OS profile paths and `~/Zotero`.
 */
export async function discoverZoteroInstallations(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  appDataDir?: string;
}): Promise<ZoteroInstallation[]> {
  const platform = options?.platform ?? process.platform;
  const pathOps = pathOpsFor(platform);
  const home = options?.homeDir ?? homedir();
  const appData = options?.appDataDir ?? process.env.APPDATA;
  const defaultZoteroDir = pathOps.join(home, 'Zotero');

  const found = new Map<string, ZoteroInstallation>();
  const addCandidate = async (
    dir: string,
    meta: {
      baseAttachmentPath?: string;
      profileName?: string;
      isDefault: boolean;
    },
  ) => {
    const installation = await buildInstallation(dir, meta, platform);
    if (!installation) return;
    const existing = found.get(installation.dataDir);
    if (!existing) {
      found.set(installation.dataDir, installation);
      return;
    }
    // Keep a profile's metadata coherent: when a default profile shares a dataDir
    // with an earlier non-default profile, replace with the default profile's settings.
    if (installation.isDefault && !existing.isDefault) {
      found.set(installation.dataDir, installation);
    }
  };

  for (const iniPath of profileIniCandidates(platform, home, appData)) {
    const content = await readFile(iniPath, 'utf8').catch(() => undefined);
    if (!content) continue;
    const profiles = parseProfilesIni(
      content,
      pathOps.dirname(iniPath),
      platform,
    );
    for (const profile of profiles) {
      const prefsText = await readFile(
        pathOps.join(profile.path, 'prefs.js'),
        'utf8',
      ).catch(() => '');
      const prefs = prefsText ? parsePrefsJs(prefsText) : {};
      const preferredDir =
        prefs.useDataDir && prefs.dataDir
          ? pathOps.isAbsolute(prefs.dataDir)
            ? prefs.dataDir
            : pathOps.resolve(profile.path, prefs.dataDir)
          : defaultZoteroDir;
      await addCandidate(preferredDir, {
        baseAttachmentPath: prefs.baseAttachmentPath,
        profileName: profile.name,
        isDefault: profile.isDefault,
      });
      // Legacy Zotero 4/5 fallback where zotero.sqlite lived inside the profile folder.
      await addCandidate(pathOps.join(profile.path, 'zotero'), {
        baseAttachmentPath: prefs.baseAttachmentPath,
        profileName: profile.name,
        isDefault: false,
      });
      await addCandidate(profile.path, {
        baseAttachmentPath: prefs.baseAttachmentPath,
        profileName: profile.name,
        isDefault: false,
      });
    }
  }

  // Always check default ~/Zotero even if profiles.ini wasn't present.
  await addCandidate(defaultZoteroDir, {
    isDefault: found.size === 0,
  });

  const list = [...found.values()];
  list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  if (list.length > 0 && !list.some((item) => item.isDefault)) {
    list[0].isDefault = true;
  }
  return list;
}

/**
 * Resolve a user-picked Zotero data folder (or direct `zotero.sqlite` file path)
 * into a validated `ZoteroInstallation`.
 * Only inherits `baseAttachmentPath` from a discovered profile that owns the exact
 * same canonical `dataDir` (never from an unrelated profile).
 */
export async function resolveZoteroDir(
  selectedPath: string,
  options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    appDataDir?: string;
    baseAttachmentPath?: string;
  },
): Promise<ZoteroInstallation> {
  const platform = options?.platform ?? process.platform;
  const resolved = resolve(selectedPath);
  let dataDir = resolved;
  const info = await stat(resolved).catch(() => undefined);
  if (!info) {
    throw new Error('The selected Zotero location does not exist.');
  }
  if (info.isFile()) {
    if (resolved.toLowerCase().endsWith('zotero.sqlite')) {
      dataDir = dirname(resolved);
    } else {
      throw new Error('Choose a Zotero data folder containing zotero.sqlite.');
    }
  }
  const canonical = await canonicalDir(dataDir);
  let baseAttachmentPath = options?.baseAttachmentPath;
  if (!baseAttachmentPath) {
    const discovered = await discoverZoteroInstallations(options).catch(
      () => [],
    );
    const match = discovered.find((item) => item.dataDir === canonical);
    baseAttachmentPath = match?.baseAttachmentPath;
  }
  const installation = await buildInstallation(
    canonical,
    {
      baseAttachmentPath,
      isDefault: true,
    },
    platform,
  );
  if (!installation) {
    throw new Error(
      'No zotero.sqlite database was found in the selected folder.',
    );
  }
  return installation;
}
