import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSettings } from '../shared/ipc';
import { atomicWrite, isMissing } from './project-files';

export class SettingsStore {
  private readonly path: string;
  private queue = Promise.resolve();
  private tokenRequest?: Promise<string>;

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'settings.json');
  }

  async get(): Promise<AppSettings> {
    try {
      const settings = JSON.parse(await readFile(this.path, 'utf8'));
      return {
        noscoBinaryPath: settings?.noscoBinaryPath?.trim() || undefined,
        noscoModelsPath: settings?.noscoModelsPath?.trim() || undefined,
        projectsDir: settings?.projectsDir?.trim() || undefined,
        syncUrl: settings?.syncUrl?.trim() || undefined,
        embeddingsEnabled:
          settings?.embeddingsEnabled === true ? true : undefined,
        setupCompleted: settings?.setupCompleted === true ? true : undefined,
        connectorToken: settings?.connectorToken?.trim() || undefined,
      };
    } catch (error) {
      if (isMissing(error)) return {};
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

  update(changes: Partial<AppSettings>): Promise<AppSettings> {
    const pending = this.queue.then(async () => {
      const merged = { ...(await this.get()), ...changes };
      const settings = {
        noscoBinaryPath: merged.noscoBinaryPath?.trim() || undefined,
        noscoModelsPath: merged.noscoModelsPath?.trim() || undefined,
        projectsDir: merged.projectsDir?.trim() || undefined,
        syncUrl: merged.syncUrl?.trim() || undefined,
        embeddingsEnabled: merged.embeddingsEnabled === true ? true : undefined,
        setupCompleted: merged.setupCompleted === true ? true : undefined,
        connectorToken: merged.connectorToken?.trim() || undefined,
      };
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
