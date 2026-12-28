import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSettings } from '../shared/ipc';
import {
  type DocumentProofreading,
  isLanguage,
  type WorkspaceProofreading,
} from '../shared/proofreading';
import { atomicWrite, isMissing } from './workspace-files';

function normalizeSpellcheckLanguages(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const unique = Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
  return unique.length ? unique : undefined;
}

function normalizeSpellcheckWords(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const cleaned = entry.trim().normalize('NFC');
    if (!cleaned || /[\r\n]/.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
  }
  unique.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  return unique.length ? unique : undefined;
}

function normalizeWorkspaces(raw: unknown) {
  if (!raw || typeof raw !== 'object') return undefined;
  const workspaces = new Map<string, WorkspaceProofreading>();
  for (const [id, workspace] of Object.entries(raw)) {
    if (!workspace || typeof workspace !== 'object') continue;
    const words = normalizeSpellcheckWords(workspace.words);
    const documents = new Map<string, DocumentProofreading>();
    for (const [path, value] of Object.entries(workspace.documents ?? {})) {
      if (!value || typeof value !== 'object') continue;
      const doc = value as DocumentProofreading;
      const language =
        doc.language === 'off' || isLanguage(doc.language)
          ? doc.language
          : undefined;
      const ignored = normalizeSpellcheckWords(doc.ignored);
      if (language || ignored) documents.set(path, { language, ignored });
    }
    if (words || documents.size)
      workspaces.set(id, {
        words,
        documents: documents.size ? Object.fromEntries(documents) : undefined,
      });
  }
  return workspaces.size ? Object.fromEntries(workspaces) : undefined;
}

function parseSettings(raw: unknown): AppSettings {
  const settings = raw as Record<string, unknown> | null;
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim() || undefined : undefined;
  const binary = text(settings?.noscoBinaryPath);
  const models = text(settings?.noscoModelsPath);
  const noscoSource =
    settings?.noscoSource === 'external' ? 'external' : 'managed';
  return {
    noscoSource,
    ...(noscoSource === 'external' && {
      noscoBinaryPath: binary,
      noscoModelsPath: models,
    }),
    workspacesDir: text(settings?.workspacesDir),
    startupBehavior:
      settings?.startupBehavior === 'welcome' ? 'welcome' : undefined,
    setupCompleted: settings?.setupCompleted === true ? true : undefined,
    connectorToken: text(settings?.connectorToken),
    autoUpdateCheckEnabled:
      typeof settings?.autoUpdateCheckEnabled === 'boolean'
        ? settings.autoUpdateCheckEnabled
        : undefined,
    spellcheckEnabled:
      typeof settings?.spellcheckEnabled === 'boolean'
        ? settings.spellcheckEnabled
        : undefined,
    spellcheckStyleEnabled:
      settings?.spellcheckStyleEnabled === true ? true : undefined,
    spellcheckLanguages: normalizeSpellcheckLanguages(
      settings?.spellcheckLanguages,
    ),
    spellcheckEnglish:
      settings?.spellcheckEnglish === 'en-GB' ||
      settings?.spellcheckEnglish === 'en-US'
        ? settings.spellcheckEnglish
        : undefined,
    spellcheckWorkspaces: normalizeWorkspaces(settings?.spellcheckWorkspaces),
    spellcheckWords: normalizeSpellcheckWords(settings?.spellcheckWords),
  };
}

export class SettingsStore {
  private readonly path: string;
  private queue = Promise.resolve();
  private tokenRequest?: Promise<string>;
  private cached?: {
    mtimeMs: number;
    ctimeMs: number;
    size: number;
    ino: number;
    value: AppSettings;
  };

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'settings.json');
  }

  async get(): Promise<AppSettings> {
    try {
      const info = await stat(this.path);
      if (
        this.cached &&
        this.cached.mtimeMs === info.mtimeMs &&
        this.cached.ctimeMs === info.ctimeMs &&
        this.cached.size === info.size &&
        this.cached.ino === info.ino
      ) {
        return structuredClone(this.cached.value);
      }
      const value = parseSettings(
        JSON.parse(await readFile(this.path, 'utf8')),
      );
      this.cached = {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        ino: info.ino,
        value,
      };
      return structuredClone(value);
    } catch (error) {
      if (isMissing(error)) {
        this.cached = undefined;
        return { noscoSource: 'managed' };
      }
      throw error;
    }
  }

  async ensureConnectorToken(): Promise<string> {
    this.tokenRequest ??= this.loadOrCreateToken().finally(() => {
      this.tokenRequest = undefined;
    });
    return this.tokenRequest;
  }

  private async loadOrCreateToken(): Promise<string> {
    const existing = (await this.get()).connectorToken;
    if (existing) return existing;
    const token = randomBytes(24).toString('base64url');
    await this.update({ connectorToken: token });
    return token;
  }

  update(
    changes:
      | Partial<AppSettings>
      | ((current: AppSettings) => Partial<AppSettings> | undefined),
  ): Promise<AppSettings> {
    const pending = this.queue.then(async () => {
      const current = await this.get();
      const patch = typeof changes === 'function' ? changes(current) : changes;
      if (!patch) return current;
      const settings = parseSettings({ ...current, ...patch });
      await atomicWrite(
        this.path,
        `${JSON.stringify(settings, null, 2)}\n`,
        0o600,
      );
      const info = await stat(this.path).catch(() => undefined);
      this.cached = info
        ? {
            mtimeMs: info.mtimeMs,
            ctimeMs: info.ctimeMs,
            size: info.size,
            ino: info.ino,
            value: structuredClone(settings),
          }
        : undefined;
      return settings;
    });
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}
