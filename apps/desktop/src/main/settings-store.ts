import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AppSettings,
  DEFAULT_HIGHLIGHT_INSERTION_ORDER,
} from '../shared/ipc';
import { atomicWrite, isMissing } from './project-files';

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

function parseSettings(raw: unknown): AppSettings {
  const settings = raw as Record<string, unknown> | null;
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim() || undefined : undefined;
  const binary = text(settings?.noscoBinaryPath);
  const models = text(settings?.noscoModelsPath);
  // Retain legacy explicitly configured paths as external locations.
  const noscoSource =
    settings?.noscoSource === 'managed' ||
    (settings?.noscoSource !== 'external' && !binary && !models)
      ? 'managed'
      : 'external';
  return {
    noscoSource,
    ...(noscoSource === 'external' && {
      noscoBinaryPath: binary,
      noscoModelsPath: models,
    }),
    projectsDir: text(settings?.projectsDir),
    startupBehavior:
      settings?.startupBehavior === 'welcome' ? 'welcome' : undefined,
    syncUrl: text(settings?.syncUrl),
    embeddingsEnabled: settings?.embeddingsEnabled === true ? true : undefined,
    setupCompleted: settings?.setupCompleted === true ? true : undefined,
    connectorToken: text(settings?.connectorToken),
    highlightInsertionOrder:
      settings?.highlightInsertionOrder === 'source' ||
      settings?.highlightInsertionOrder === 'end'
        ? settings.highlightInsertionOrder
        : undefined,
    spellcheckEnabled:
      typeof settings?.spellcheckEnabled === 'boolean'
        ? settings.spellcheckEnabled
        : undefined,
    spellcheckLanguages: normalizeSpellcheckLanguages(
      settings?.spellcheckLanguages,
    ),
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

  async getHighlightInsertionOrder() {
    return (
      (await this.get()).highlightInsertionOrder ??
      DEFAULT_HIGHLIGHT_INSERTION_ORDER
    );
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

  update(changes: Partial<AppSettings>): Promise<AppSettings> {
    const pending = this.queue.then(async () => {
      const settings = parseSettings({ ...(await this.get()), ...changes });
      await atomicWrite(
        this.path,
        `${JSON.stringify(settings, null, 2)}\n`,
        0o600,
      );
      return settings;
    });
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}
