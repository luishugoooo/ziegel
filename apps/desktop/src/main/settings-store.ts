import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NoscoSettings } from '../shared/ipc';
import { atomicWrite, isMissing } from './project-files';

export class SettingsStore {
  private readonly path: string;
  private queue = Promise.resolve();

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'settings.json');
  }

  async get(): Promise<NoscoSettings> {
    try {
      const settings = JSON.parse(await readFile(this.path, 'utf8'));
      return {
        noscoBinaryPath: settings?.noscoBinaryPath?.trim() || undefined,
        noscoModelsPath: settings?.noscoModelsPath?.trim() || undefined,
      };
    } catch (error) {
      if (isMissing(error)) return {};
      throw error;
    }
  }

  update(changes: Partial<NoscoSettings>): Promise<NoscoSettings> {
    const pending = this.queue.then(async () => {
      const merged = { ...(await this.get()), ...changes };
      const settings = {
        noscoBinaryPath: merged.noscoBinaryPath?.trim() || undefined,
        noscoModelsPath: merged.noscoModelsPath?.trim() || undefined,
      };
      await atomicWrite(this.path, `${JSON.stringify(settings, null, 2)}\n`);
      return settings;
    });
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}
