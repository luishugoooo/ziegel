import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BearerSession } from '@ziegel-app/sync-protocol';
import { atomicWrite, isMissing } from '../workspace-files';

export interface SecretCipher {
  isEncryptionAvailable(): Promise<boolean> | boolean;
  encryptString(value: string): Promise<Buffer> | Buffer;
  decryptString(value: Buffer): Promise<string> | string;
}

export interface SyncCredential extends BearerSession {
  endpointUrl: string;
}

export class SyncAuthStore {
  private readonly path: string;
  private writes = Promise.resolve();

  constructor(
    userDataDir: string,
    private readonly cipher: SecretCipher,
  ) {
    this.path = join(userDataDir, 'sync-account.json');
  }

  private async assertEncryption() {
    if (!(await this.cipher.isEncryptionAvailable()))
      throw new Error('Sync requires an available system credential store.');
  }

  async load(): Promise<SyncCredential | undefined> {
    await this.writes;
    return this.loadUnqueued();
  }

  save(session: SyncCredential) {
    return this.write(async () => {
      await this.saveUnqueued(session);
    });
  }

  /** Serialized compare-and-update for profile fields so stale HTTP responses cannot resurrect an old session. */
  async updateUser(
    endpointUrl: string,
    token: string,
    user: SyncCredential['user'],
    expiresAt?: string,
  ): Promise<boolean> {
    let updated = false;
    await this.write(async () => {
      const current = await this.loadUnqueued();
      if (
        !current ||
        current.endpointUrl !== endpointUrl ||
        current.token !== token
      ) {
        return;
      }
      const nextExpiresAt =
        typeof expiresAt === 'string' && Date.parse(expiresAt) > Date.now()
          ? expiresAt
          : current.expiresAt;
      await this.saveUnqueued({ ...current, user, expiresAt: nextExpiresAt });
      updated = true;
    });
    return updated;
  }

  /** Serialized compare-and-update for sliding session expiry without clobbering concurrent profile edits. */
  async updateExpiry(
    endpointUrl: string,
    token: string,
    expiresAt: string,
  ): Promise<boolean> {
    if (!(Date.parse(expiresAt) > Date.now())) return false;
    let updated = false;
    await this.write(async () => {
      const current = await this.loadUnqueued();
      if (
        !current ||
        current.endpointUrl !== endpointUrl ||
        current.token !== token
      ) {
        return;
      }
      await this.saveUnqueued({ ...current, expiresAt });
      updated = true;
    });
    return updated;
  }

  clear() {
    return this.write(() => rm(this.path, { force: true }));
  }

  private async loadUnqueued(): Promise<SyncCredential | undefined> {
    try {
      const session = JSON.parse(
        await readFile(this.path, 'utf8'),
      ) as SyncCredential;
      if (!(Date.parse(session.expiresAt) > Date.now())) return;
      await this.assertEncryption();
      return {
        ...session,
        token: await this.cipher.decryptString(
          Buffer.from(session.token, 'base64'),
        ),
      };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  private async saveUnqueued(session: SyncCredential) {
    await this.assertEncryption();
    const token = (await this.cipher.encryptString(session.token)).toString(
      'base64',
    );
    await atomicWrite(this.path, JSON.stringify({ ...session, token }), 0o600, {
      durable: true,
      validate: async () => {},
    });
  }

  private write(action: () => Promise<void>) {
    const result = this.writes.then(action);
    this.writes = result.catch(() => {});
    return result;
  }
}
