import { createHash } from 'node:crypto';
import { readdir, readFile, rename, rm } from 'node:fs/promises';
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
const LEGACY_DOC_MAGIC = Buffer.from('ZDOC');
const DOC_MAGIC = Buffer.from('ZDC2');
const OUTBOX_MAGIC = Buffer.from('ZOUT');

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

export interface ProjectionJournal {
  all?: boolean;
  files?: Record<string, { previous?: string; next?: string }>;
}

function hashId(id: string) {
  // Hash UTF-16 code units to preserve even unpaired surrogates.
  return createHash('sha256').update(id, 'utf16le').digest('hex');
}

function encodeDocument(docId: string, doc: DurableDocument): Buffer {
  const id = Buffer.from(docId, 'utf16le');
  const generation = Buffer.from(doc.historyGeneration ?? '', 'utf8');
  const header = Buffer.allocUnsafe(24);
  DOC_MAGIC.copy(header, 0);
  header.writeBigUInt64BE(BigInt(doc.seq), 4);
  header.writeUInt32BE(id.length, 12);
  header.writeUInt32BE(generation.length, 16);
  header.writeUInt32BE(doc.snapshot.length, 20);
  return Buffer.concat([
    header,
    id,
    generation,
    doc.snapshot,
    doc.recoverySnapshot ?? new Uint8Array(),
  ]);
}

function decodeDocument(
  buf: Buffer,
  expectedDocId: string,
): DurableDocument | undefined {
  if (buf.length < 24) return;
  const magic = buf.subarray(0, 4);
  if (magic.equals(LEGACY_DOC_MAGIC)) {
    const end = 24 + buf.readUInt32BE(20);
    if (
      end > buf.length ||
      buf.subarray(24, end).toString('utf16le') !== expectedDocId
    )
      return;
    // The old record carries a snapshot but cannot establish a v2 cursor.
    return { seq: 0, snapshot: new Uint8Array(buf.subarray(end)) };
  }
  if (!magic.equals(DOC_MAGIC)) return;
  const seq = Number(buf.readBigUInt64BE(4));
  const idEnd = 24 + buf.readUInt32BE(12);
  const generationEnd = idEnd + buf.readUInt32BE(16);
  const snapshotEnd = generationEnd + buf.readUInt32BE(20);
  if (
    !Number.isSafeInteger(seq) ||
    snapshotEnd > buf.length ||
    buf.subarray(24, idEnd).toString('utf16le') !== expectedDocId
  )
    return;
  return {
    seq,
    historyGeneration:
      buf.subarray(idEnd, generationEnd).toString('utf8') || undefined,
    snapshot: new Uint8Array(buf.subarray(generationEnd, snapshotEnd)),
    recoverySnapshot:
      snapshotEnd < buf.length
        ? new Uint8Array(buf.subarray(snapshotEnd))
        : undefined,
  };
}

function encodeOutboxEntry(entry: OutboxEntry): Buffer {
  const docIdBytes = Buffer.from(entry.docId, 'utf16le');
  const opIdBytes = Buffer.from(entry.clientOpId, 'utf16le');
  const blobsBytes = entry.blobIds
    ? Buffer.from(JSON.stringify(entry.blobIds), 'utf8')
    : Buffer.alloc(0);
  const header = Buffer.allocUnsafe(16);
  OUTBOX_MAGIC.copy(header, 0);
  header.writeUInt32BE(docIdBytes.length, 4);
  header.writeUInt32BE(opIdBytes.length, 8);
  header.writeUInt32BE(blobsBytes.length, 12);
  return Buffer.concat([
    header,
    docIdBytes,
    opIdBytes,
    blobsBytes,
    entry.payload,
  ]);
}

function decodeOutboxEntry(buf: Buffer): OutboxEntry | undefined {
  if (buf.length < 16 || !buf.subarray(0, 4).equals(OUTBOX_MAGIC)) return;
  const docIdLen = buf.readUInt32BE(4);
  const opIdLen = buf.readUInt32BE(8);
  const blobsLen = buf.readUInt32BE(12);
  const offset = 16 + docIdLen + opIdLen + blobsLen;
  if (offset > buf.length) return;
  const docId = buf.subarray(16, 16 + docIdLen).toString('utf16le');
  const clientOpId = buf
    .subarray(16 + docIdLen, 16 + docIdLen + opIdLen)
    .toString('utf16le');
  const blobIds = blobsLen
    ? (JSON.parse(
        buf.subarray(16 + docIdLen + opIdLen, offset).toString('utf8'),
      ) as string[])
    : undefined;
  return {
    docId,
    clientOpId,
    ...(blobIds ? { blobIds } : {}),
    payload: new Uint8Array(buf.subarray(offset)),
  };
}

export class DiskSyncStorage implements SyncStorageAdapter {
  private initializing?: Promise<void>;
  private outboxQueue = Promise.resolve();
  private documentQueue = Promise.resolve();
  private configQueue = Promise.resolve();
  private readonly outboxCache = new Map<string, OutboxEntry>();
  private outboxSeq = 0;
  private hashesCache?: {
    mtimeMs: number;
    size: number;
    ino: number;
    value: ProjectedHashes;
  };

  constructor(readonly root: string) {}

  // A storage instance is scoped to one local project directory.
  async loadDocument(
    _projectId: string,
    docId: string,
    scope = 'documents',
  ): Promise<DurableDocument | undefined> {
    await this.documentQueue;
    const buf = await this.readBinary(`${scope}/${hashId(docId)}.bin`);
    return buf ? decodeDocument(buf, docId) : undefined;
  }

  saveDocument(
    _projectId: string,
    docId: string,
    document: DurableDocument,
    scope = 'documents',
  ) {
    const encoded = encodeDocument(docId, document);
    const result = this.documentQueue.then(() =>
      this.writeBinary(`${scope}/${hashId(docId)}.bin`, encoded),
    );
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
      appendOutboxBatch: (id, entries) => this.appendOutboxBatch(id, entries),
      listOutbox: (id) => this.listOutbox(id),
      removeOutbox: (id, op) => this.removeOutbox(id, op),
    };
  }

  async unlink() {
    const path = await projectPath(this.root, directory, undefined, {
      directory: true,
    });
    if (!(await fileInfo(path))) return;
    const hasPending = (await this.listOutbox('')).length > 0;
    this.outboxCache.clear();
    this.hashesCache = undefined;
    if (hasPending) await rename(path, sibling(path, '.unlinked'));
    else await rm(path, { recursive: true, force: true });
  }

  appendOutbox(projectId: string, entry: OutboxEntry) {
    return this.appendOutboxBatch(projectId, [entry]);
  }

  appendOutboxBatch(_projectId: string, entries: readonly OutboxEntry[]) {
    return this.queueOutbox(async () => {
      const existing = await this.readOutboxFiles();
      const ids = new Set(existing.map(({ entry }) => entry.clientOpId));
      for (const entry of entries) {
        if (ids.has(entry.clientOpId)) continue;
        ids.add(entry.clientOpId);
        const seq = (++this.outboxSeq).toString(16).padStart(16, '0');
        const file = `${seq}-${hashId(entry.clientOpId).slice(0, 16)}.bin`;
        const copy: OutboxEntry = {
          ...entry,
          payload: entry.payload.slice(),
          ...(entry.blobIds ? { blobIds: [...entry.blobIds] } : {}),
        };
        await this.writeBinary(`outbox/${file}`, encodeOutboxEntry(copy));
        this.outboxCache.set(file, copy);
      }
    });
  }

  async listOutbox(_projectId: string): Promise<OutboxEntry[]> {
    await this.outboxQueue;
    return (await this.readOutboxFiles()).map(({ entry }) => entry);
  }

  removeOutbox(_projectId: string, clientOpId: string) {
    return this.queueOutbox(async () => {
      const existing = await this.readOutboxFiles();
      for (const { file, entry } of existing) {
        if (entry.clientOpId !== clientOpId) continue;
        await rm(await this.path(`outbox/${file}`), { force: true });
        this.outboxCache.delete(file);
      }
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
    const absolute = await this.path('projected-hashes.json');
    const info = await fileInfo(absolute);
    if (!info) {
      this.hashesCache = undefined;
      return { files: Object.create(null), folders: [] };
    }
    if (
      this.hashesCache &&
      this.hashesCache.mtimeMs === info.mtimeMs &&
      this.hashesCache.size === info.size &&
      this.hashesCache.ino === info.ino
    ) {
      return {
        files: Object.assign(Object.create(null), this.hashesCache.value.files),
        folders: [...this.hashesCache.value.folders],
      };
    }
    const parsed = await this.read<ProjectedHashes>('projected-hashes.json');
    const value: ProjectedHashes = parsed ?? {
      files: Object.create(null),
      folders: [],
    };
    this.hashesCache = {
      mtimeMs: info.mtimeMs,
      size: info.size,
      ino: info.ino,
      value,
    };
    return {
      files: Object.assign(Object.create(null), value.files),
      folders: [...value.folders],
    };
  }

  async saveProjectedHashes(hashes: ProjectedHashes) {
    await this.write('projected-hashes.json', hashes);
    this.hashesCache = undefined;
  }

  loadProjectionJournal() {
    return this.read<ProjectionJournal>('projection-journal.json');
  }

  async hasProjectionJournal() {
    return (await this.loadProjectionJournal()) !== undefined;
  }

  beginProjection(journal: ProjectionJournal = { all: true }) {
    return this.write('projection-journal.json', journal);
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

  private async readBinary(path: string): Promise<Buffer | undefined> {
    const absolute = await this.path(path);
    try {
      return await readFile(absolute);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  private async writeBinary(path: string, content: Uint8Array) {
    await this.ensureInitialized();
    const validate = () => this.path(path);
    await atomicWrite(await validate(), content, undefined, {
      validate,
      durable: true,
    });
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

  private async readOutboxFiles(): Promise<
    Array<{ file: string; entry: OutboxEntry }>
  > {
    const dir = await projectPath(this.root, `${directory}/outbox`, undefined, {
      directory: true,
    });
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.bin'));
    } catch (error) {
      if (isMissing(error)) {
        this.outboxCache.clear();
        return [];
      }
      throw error;
    }
    names.sort();
    const present = new Set(names);
    for (const cached of this.outboxCache.keys()) {
      if (!present.has(cached)) this.outboxCache.delete(cached);
    }
    const items: Array<{ file: string; entry: OutboxEntry }> = [];
    for (const file of names) {
      const prefix = Number.parseInt(file.slice(0, 16), 16);
      if (Number.isSafeInteger(prefix) && prefix > this.outboxSeq)
        this.outboxSeq = prefix;
      let entry = this.outboxCache.get(file);
      if (!entry) {
        const buf = await this.readBinary(`outbox/${file}`);
        entry = buf ? decodeOutboxEntry(buf) : undefined;
        if (!entry) continue;
        this.outboxCache.set(file, entry);
      }
      items.push({ file, entry });
    }
    return items;
  }

  private queueOutbox(action: () => Promise<void>) {
    const result = this.outboxQueue.then(action);
    this.outboxQueue = result.catch(() => undefined);
    return result;
  }
}
