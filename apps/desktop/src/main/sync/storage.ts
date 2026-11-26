import { createHash } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  DurableDocument,
  OutboxEntry,
  SyncStorageAdapter,
} from '@ziegel/sync-core';
import type {
  BlobDownloadPolicy,
  ProjectRole,
} from '@ziegel-app/sync-protocol';
import {
  atomicWrite,
  canonicalJson,
  fileInfo,
  isMissing,
  projectPath,
  sibling,
} from '../project-files';

const directory = '.ziegel/sync';

export interface DiskSyncConfig {
  remoteProjectId: string;
  endpointUrl: string;
  role: ProjectRole;
  blobPolicy: BlobDownloadPolicy;
  paused?: boolean;
  updateRequired?: boolean;
  pausedReason?: string;
  lastGitHead?: string | null;
}

type Frontiers = ReturnType<
  import('@ziegel/sync-core').MetaCrdtDoc['loro']['frontiers']
>;

export interface ProjectedFile {
  sha256: string;
  kind: 'text' | 'source' | 'project' | 'references' | 'blob';
  docId?: string;
  frontiers?: Frontiers;
}

export interface ProjectedHashes {
  files: Record<string, ProjectedFile>;
  folders: string[];
}

interface EncodedOutbox extends Omit<OutboxEntry, 'payload'> {
  payload: string;
}

type EncodedDocument = Omit<DurableDocument, 'snapshot'> & {
  docId: string;
  snapshot: string;
};

function documentPath(docId: string) {
  // Hash UTF-16 code units to preserve even unpaired surrogates. Store the
  // original ID in the bucket so a hash collision cannot alias two records.
  const hash = createHash('sha256').update(docId, 'utf16le').digest('hex');
  return `${hash}.json`;
}

export class DiskSyncStorage implements SyncStorageAdapter {
  private initializing?: Promise<void>;
  private outboxQueue = Promise.resolve();
  private documentQueue = Promise.resolve();
  private configQueue = Promise.resolve();

  constructor(readonly root: string) {}

  // A storage instance is scoped to one local project directory.
  async loadDocument(
    _projectId: string,
    docId: string,
    scope = 'documents',
  ): Promise<DurableDocument | undefined> {
    await this.documentQueue;
    const records = await this.read<EncodedDocument[]>(
      `${scope}/${documentPath(docId)}`,
    );
    const record = records?.find((item) => item.docId === docId);
    if (record)
      return {
        epoch: record.epoch,
        seq: record.seq,
        snapshot: Buffer.from(record.snapshot, 'base64'),
      };
  }

  saveDocument(
    _projectId: string,
    docId: string,
    { epoch, seq, snapshot }: DurableDocument,
    scope = 'documents',
  ) {
    const result = this.documentQueue.then(async () => {
      const path = `${scope}/${documentPath(docId)}`;
      const records = (await this.read<EncodedDocument[]>(path)) ?? [];
      await this.write(path, [
        ...records.filter((record) => record.docId !== docId),
        {
          docId,
          epoch,
          seq,
          snapshot: Buffer.from(snapshot).toString('base64'),
        },
      ]);
    });
    this.documentQueue = result.catch(() => undefined);
    return result;
  }

  /** The transport cursor must describe server history even after local edits. */
  get transport(): SyncStorageAdapter {
    return {
      loadDocument: (id, doc) => this.loadDocument(id, doc, 'remote-documents'),
      saveDocument: (id, doc, value) =>
        this.saveDocument(id, doc, value, 'remote-documents'),
      appendOutbox: (id, entry) => this.appendOutbox(id, entry),
      listOutbox: (id) => this.listOutbox(id),
      removeOutbox: (id, op) => this.removeOutbox(id, op),
      quarantineOutbox: (id, entry, reason) =>
        this.quarantineOutbox(id, entry, reason),
    };
  }

  async unlink() {
    const path = await projectPath(this.root, directory, undefined, {
      directory: true,
    });
    if (!(await fileInfo(path))) return;
    if ((await this.listOutbox('')).length)
      await rename(path, sibling(path, '.unlinked'));
    else await rm(path, { recursive: true, force: true });
  }

  appendOutbox(projectId: string, entry: OutboxEntry) {
    return this.appendOutboxBatch(projectId, [entry]);
  }

  appendOutboxBatch(_projectId: string, entries: readonly OutboxEntry[]) {
    return this.changeOutbox((previous) => {
      const ids = new Set(previous.map((entry) => entry.clientOpId));
      for (const entry of entries) {
        if (ids.has(entry.clientOpId)) continue;
        ids.add(entry.clientOpId);
        previous.push({
          ...entry,
          payload: Buffer.from(entry.payload).toString('base64'),
        });
      }
      return previous;
    });
  }

  async listOutbox(_projectId: string): Promise<OutboxEntry[]> {
    await this.outboxQueue;
    return (await this.readOutbox()).map((entry) => ({
      ...entry,
      payload: Buffer.from(entry.payload, 'base64'),
    }));
  }

  removeOutbox(_projectId: string, clientOpId: string) {
    return this.changeOutbox((entries) =>
      entries.filter((entry) => entry.clientOpId !== clientOpId),
    );
  }

  async quarantineOutbox(
    _projectId: string,
    entry: OutboxEntry,
    reason: string,
  ) {
    const hash = createHash('sha256')
      .update(entry.clientOpId, 'utf16le')
      .digest('hex');
    await this.write(`quarantine/${hash}.json`, {
      docId: entry.docId,
      clientOpId: entry.clientOpId,
      reason,
      quarantinedAt: new Date().toISOString(),
      payload: Buffer.from(entry.payload).toString('base64'),
    });
  }

  async peekConfig() {
    await this.configQueue;
    if (!(await fileInfo(join(this.root, directory, 'config.json')))) return;
    return this.read<DiskSyncConfig>('config.json');
  }

  async loadConfig() {
    await this.configQueue;
    if (!(await fileInfo(join(this.root, directory, 'config.json')))) return;
    const config = await this.read<DiskSyncConfig>('config.json');
    if (config) await this.ensureInitialized();
    return config;
  }

  saveConfig(config: DiskSyncConfig) {
    const snapshot = { ...config };
    const result = this.configQueue.then(() =>
      this.write('config.json', snapshot),
    );
    this.configQueue = result.catch(() => {});
    return result;
  }

  drainConfig() {
    return this.configQueue;
  }

  async loadProjectedHashes(): Promise<ProjectedHashes> {
    return (
      (await this.read<ProjectedHashes>('projected-hashes.json')) ?? {
        files: {},
        folders: [],
      }
    );
  }

  saveProjectedHashes(hashes: ProjectedHashes) {
    return this.write('projected-hashes.json', hashes);
  }

  async hasProjectionJournal() {
    return (await this.read<unknown>('projection-journal.json')) !== undefined;
  }

  beginProjection() {
    return this.write('projection-journal.json', { pending: true });
  }

  async endProjection() {
    await rm(await this.path('projection-journal.json'), { force: true });
  }

  blobPath(blobId: string) {
    if (!/^[a-f0-9]{64}$/.test(blobId)) throw new Error('Invalid blob hash');
    return this.path(`blobs/${blobId}`);
  }

  private path(path: string) {
    return projectPath(this.root, `${directory}/${path}`);
  }

  private async read<T>(path: string): Promise<T | undefined> {
    const absolute = await this.path(path);
    try {
      return JSON.parse(await readFile(absolute, 'utf8')) as T;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  private async write(path: string, value: unknown) {
    await this.ensureInitialized();
    const validate = () => this.path(path);
    await atomicWrite(await validate(), canonicalJson(value), undefined, {
      validate,
      durable: true,
    });
  }

  private ensureInitialized() {
    this.initializing ??= (async () => {
      const validate = () => this.path('.gitignore');
      const path = await validate();
      const contents = await readFile(path, 'utf8').catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      if (contents !== '*\n')
        await atomicWrite(path, '*\n', undefined, { validate, durable: true });
    })().finally(() => {
      this.initializing = undefined;
    });
    return this.initializing;
  }

  private async readOutbox() {
    return (await this.read<EncodedOutbox[]>('outbox.json')) ?? [];
  }

  private changeOutbox(change: (entries: EncodedOutbox[]) => EncodedOutbox[]) {
    const result = this.outboxQueue.then(async () => {
      await this.write('outbox.json', change(await this.readOutbox()));
    });
    this.outboxQueue = result.catch(() => undefined);
    return result;
  }
}
