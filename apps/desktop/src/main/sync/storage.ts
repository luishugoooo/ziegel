import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DurableDocument,
  OutboxEntry,
  SyncStorageAdapter,
} from '@ziegel/sync-core';
import type {
  BlobDownloadPolicy,
  WorkspaceRole,
} from '@ziegel-app/sync-protocol';
import { decodeImportBlobMeta } from 'loro-crdt';
import { fileInfo, sibling, workspacePath } from '../workspace-files';

const directory = '.ziegel/sync';

export interface DiskSyncConfig {
  remoteWorkspaceId: string;
  endpointUrl: string;
  role: WorkspaceRole;
  blobPolicy: BlobDownloadPolicy;
  paused?: boolean;
  updateRequired?: boolean;
  pausedReason?: string;
  lastGitHead?: string | null;
  pendingReindexes?: string[];
}

type Frontiers = ReturnType<
  import('@ziegel/sync-core').MetaCrdtDoc['loro']['frontiers']
>;

export interface ProjectedFile {
  sha256: string;
  kind: 'text' | 'canvas' | 'source' | 'workspace' | 'references' | 'blob';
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

export interface ProjectionBaseline {
  hash: string;
  text?: { docId: string; frontiers: Frontiers };
}

export interface ProjectionIntent {
  path: string;
  docId?: string;
  baseline?: ProjectionBaseline;
}

interface ProjectionRow {
  path: string;
  materialized_doc_id: string | null;
  materialized_hash: string;
  materialized_frontier: string | null;
  kind: ProjectedFile['kind'];
}

interface OutboxRow {
  doc_id: Uint8Array;
  op_id: string;
  update_blob: Uint8Array;
  blob_deps_json: string;
}

function docKey(id: string) {
  // SQLite TEXT would replace unpaired UTF-16 surrogates.
  return Buffer.from(id, 'utf16le');
}

function recovery(error: unknown) {
  return new Error(
    'Sync state needs recovery. Keep the .ziegel/sync directory.',
    {
      cause: error,
    },
  );
}

function readValue<T>(db: DatabaseSync, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  return row ? (JSON.parse(row.value as string) as T) : undefined;
}

function writeValue(db: DatabaseSync, key: string, value: unknown) {
  db.prepare('INSERT OR REPLACE INTO config VALUES (?, ?)').run(
    key,
    JSON.stringify(value),
  );
}

function transaction(db: DatabaseSync, action: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    action();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function writeDocument(db: DatabaseSync, id: string, record: DurableDocument) {
  db.prepare(`INSERT OR REPLACE INTO documents VALUES (?, ?, ?, ?, ?, ?)`).run(
    docKey(id),
    record.snapshot,
    record.historyGeneration ?? null,
    record.seq,
    record.recoverySnapshot ?? null,
    JSON.stringify(record.serverVersion ?? []),
  );
}

function writeOutbox(db: DatabaseSync, entries: readonly OutboxEntry[]) {
  const insert =
    db.prepare(`INSERT INTO outbox (doc_id, op_id, update_blob, blob_deps_json)
    VALUES (?, ?, ?, ?) ON CONFLICT(op_id) DO UPDATE SET op_id = excluded.op_id
    WHERE outbox.doc_id = excluded.doc_id AND outbox.update_blob = excluded.update_blob
      AND outbox.blob_deps_json = excluded.blob_deps_json`);
  for (const entry of entries) {
    const result = insert.run(
      docKey(entry.docId),
      entry.clientOpId,
      entry.payload,
      JSON.stringify(entry.blobIds ?? []),
    );
    if (!result.changes)
      throw new Error('Outbox operation ID is already in use');
  }
}

export class DiskSyncStorage implements SyncStorageAdapter {
  private database?: Promise<DatabaseSync>;
  private configQueue = Promise.resolve();

  constructor(readonly root: string) {}

  private path(path: string) {
    return workspacePath(this.root, `${directory}/${path}`);
  }

  private async existing() {
    const path = await this.path('state.db');
    if (await fileInfo(path)) return true;
    for (const sidecar of ['state.db-wal', 'state.db-shm']) {
      const absolute = await this.path(sidecar);
      if (await fileInfo(absolute))
        throw recovery(new Error('Sync data exists without a database'));
    }
    const syncDir = await workspacePath(this.root, directory, undefined, {
      directory: true,
    });
    const dirInfo = await fileInfo(syncDir);
    if (dirInfo?.isDirectory()) {
      const entries = (await readdir(syncDir)).filter(
        (name) =>
          name !== '.gitignore' &&
          name !== 'blobs' &&
          name !== 'stat-cache.json',
      );
      if (entries.length > 0)
        throw recovery(
          new Error('Unexpected sync data exists without a database'),
        );
    }
    return false;
  }

  private async open() {
    if (!this.database) {
      this.database = (async () => {
        const exists = await this.existing();
        const path = await this.path('state.db');
        if (!exists) {
          await mkdir(dirname(path), { recursive: true });
          const ignore = await this.path('.gitignore');
          await writeFile(ignore, '*\n');
        }
        await this.path('state.db-wal');
        await this.path('state.db-shm');
        const db = new DatabaseSync(path);
        try {
          db.exec(
            `PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`,
          );
          const version = db.prepare('PRAGMA user_version').get()?.user_version;
          if (version === 0 && !exists) {
            db.exec(`
              BEGIN IMMEDIATE;
              CREATE TABLE IF NOT EXISTS documents (
                doc_id BLOB PRIMARY KEY NOT NULL, checkpoint_blob BLOB NOT NULL,
                server_history_generation TEXT, server_seq INTEGER NOT NULL CHECK(server_seq >= 0),
                recovery_snapshot_blob BLOB, server_version TEXT NOT NULL
              ) STRICT;
              CREATE TABLE IF NOT EXISTS outbox (
                seq_id INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE,
                doc_id BLOB NOT NULL, update_blob BLOB NOT NULL,
                blob_deps_json TEXT NOT NULL CHECK(json_valid(blob_deps_json)),
                created_at INTEGER NOT NULL DEFAULT (unixepoch())
              ) STRICT;
              CREATE TABLE IF NOT EXISTS projection_state (
                path TEXT PRIMARY KEY NOT NULL, doc_id TEXT, materialized_doc_id TEXT,
                materialized_hash TEXT, materialized_frontier TEXT, kind TEXT,
                dirty INTEGER NOT NULL DEFAULT 0, expected_old_hash TEXT, expected_old_text TEXT, waiting_blob TEXT
              ) STRICT;
              CREATE INDEX IF NOT EXISTS projection_dirty ON projection_state(dirty) WHERE dirty = 1 AND waiting_blob IS NULL;
              CREATE INDEX IF NOT EXISTS projection_waiting_blob ON projection_state(waiting_blob) WHERE waiting_blob IS NOT NULL;
              CREATE TABLE IF NOT EXISTS uploaded_blobs (
                remote_workspace TEXT NOT NULL, history_generation TEXT NOT NULL,
                sha256 TEXT NOT NULL, PRIMARY KEY(remote_workspace, history_generation, sha256)
              ) STRICT;
              CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
              PRAGMA user_version = 1;
              COMMIT;
            `);
          } else if (version !== 1) {
            throw new Error('Unsupported or incomplete sync database');
          }
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      })().catch((error) => {
        this.database = undefined;
        throw error;
      });
    }
    return this.database;
  }

  private async use<T>(action: (db: DatabaseSync) => T): Promise<T> {
    try {
      return action(await this.open());
    } catch (error) {
      throw recovery(error);
    }
  }

  private projectedHashesCache?: ProjectedHashes;

  async close() {
    this.projectedHashesCache = undefined;
    const pending = this.database;
    this.database = undefined;
    if (pending) (await pending).close();
  }

  async unlink() {
    const path = await workspacePath(this.root, directory, undefined, {
      directory: true,
    });
    if (!(await fileInfo(path))) return;
    if (!(await this.existing())) return;
    const pending = await this.listOutbox('', true);
    await this.use((db) => {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('Invalid SQLite state');
    });
    await this.close();
    if (pending.length) await rename(path, sibling(path, '.unlinked'));
    else await rm(path, { recursive: true, force: true });
  }

  loadCursor(docId: string) {
    return this.use((db) => {
      const row = db
        .prepare(
          'SELECT server_seq, server_history_generation FROM documents WHERE doc_id = ?',
        )
        .get(docKey(docId));
      if (!row) return;
      return {
        seq: row.server_seq as number,
        historyGeneration:
          typeof row.server_history_generation === 'string'
            ? row.server_history_generation
            : undefined,
      };
    });
  }

  loadDocument(_workspaceId: string, docId: string) {
    return this.use((db): DurableDocument | undefined => {
      const row = db
        .prepare('SELECT * FROM documents WHERE doc_id = ?')
        .get(docKey(docId));
      if (!row) return;
      return {
        seq: row.server_seq as number,
        snapshot: row.checkpoint_blob as Uint8Array,
        historyGeneration:
          (row.server_history_generation as string | null) ?? undefined,
        recoverySnapshot:
          (row.recovery_snapshot_blob as Uint8Array | null) ?? undefined,
        serverVersion: JSON.parse(row.server_version as string),
      };
    });
  }

  saveDocument(_workspaceId: string, docId: string, record: DurableDocument) {
    return this.use((db) => writeDocument(db, docId, record));
  }

  updateDocumentCursor(
    docId: string,
    record: Omit<DurableDocument, 'snapshot'>,
  ): Promise<boolean> {
    return this.use((db) => {
      const result = db
        .prepare(
          `UPDATE documents
           SET server_history_generation = ?, server_seq = ?, recovery_snapshot_blob = ?, server_version = ?
           WHERE doc_id = ?`,
        )
        .run(
          record.historyGeneration ?? null,
          record.seq,
          record.recoverySnapshot ?? null,
          JSON.stringify(record.serverVersion ?? []),
          docKey(docId),
        );
      return Number(result.changes) > 0;
    });
  }

  commit(
    documents: ReadonlyMap<string, DurableDocument>,
    entries: readonly OutboxEntry[],
    intents: Iterable<ProjectionIntent>,
  ) {
    return this.use((db) =>
      transaction(db, () => {
        for (const [id, record] of documents) writeDocument(db, id, record);
        writeOutbox(db, entries);
        this.writeIntents(db, intents);
      }),
    );
  }

  markDirty(intents: Iterable<ProjectionIntent>) {
    return this.use((db) =>
      transaction(db, () => this.writeIntents(db, intents)),
    );
  }

  private writeIntents(db: DatabaseSync, intents: Iterable<ProjectionIntent>) {
    const mark =
      db.prepare(`INSERT INTO projection_state (path, doc_id, dirty, expected_old_hash, expected_old_text)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(path) DO UPDATE SET doc_id = excluded.doc_id, dirty = 1, waiting_blob = NULL,
        expected_old_hash = coalesce(excluded.expected_old_hash, projection_state.expected_old_hash,
          projection_state.materialized_hash),
        expected_old_text = CASE WHEN excluded.expected_old_hash IS NULL
          THEN projection_state.expected_old_text ELSE excluded.expected_old_text END`);
    for (const intent of intents)
      mark.run(
        intent.path,
        intent.docId ?? null,
        intent.baseline?.hash ?? null,
        intent.baseline?.text ? JSON.stringify(intent.baseline.text) : null,
      );
  }

  dirtyPaths() {
    return this.use(
      (db) =>
        new Map(
          db
            .prepare(
              'SELECT path, expected_old_hash, expected_old_text FROM projection_state WHERE dirty = 1 AND waiting_blob IS NULL',
            )
            .all()
            .map((row): [string, ProjectionBaseline | undefined] => [
              row.path as string,
              typeof row.expected_old_hash === 'string'
                ? {
                    hash: row.expected_old_hash,
                    text:
                      typeof row.expected_old_text === 'string'
                        ? JSON.parse(row.expected_old_text)
                        : undefined,
                  }
                : undefined,
            ]),
        ),
    );
  }

  appendOutbox(workspaceId: string, entry: OutboxEntry) {
    return this.appendOutboxBatch(workspaceId, [entry]);
  }

  appendOutboxBatch(_workspaceId: string, entries: readonly OutboxEntry[]) {
    return this.commit(new Map(), entries, []);
  }

  listOutbox(_workspaceId: string, verifyPayload = false) {
    return this.use((db) => {
      const rows = db
        .prepare('SELECT * FROM outbox ORDER BY seq_id')
        .all() as unknown as OutboxRow[];
      return rows.map((row): OutboxEntry => {
        const blobIds: unknown = JSON.parse(row.blob_deps_json);
        if (
          !Array.isArray(blobIds) ||
          !blobIds.every(
            (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
          )
        )
          throw new Error('Invalid outbox blob dependencies');
        if (
          row.doc_id.length % 2 !== 0 ||
          !row.op_id ||
          !row.update_blob.length
        )
          throw new Error('Invalid outbox operation');
        if (verifyPayload) {
          const { partialStartVersionVector, partialEndVersionVector } =
            decodeImportBlobMeta(row.update_blob, true);
          partialStartVersionVector.free();
          partialEndVersionVector.free();
        }
        return {
          docId: Buffer.from(row.doc_id).toString('utf16le'),
          clientOpId: row.op_id,
          payload: row.update_blob,
          blobIds,
        };
      });
    });
  }

  removeOutbox(_workspaceId: string, clientOpId: string) {
    return this.use((db) => {
      db.prepare('DELETE FROM outbox WHERE op_id = ?').run(clientOpId);
    });
  }

  async peekConfig() {
    if (this.database) return this.loadConfig();
    try {
      return await this.loadConfig();
    } finally {
      await this.close();
    }
  }

  async loadConfig() {
    if (!(await this.existing())) return;
    return this.use((db) => readValue<DiskSyncConfig>(db, 'link'));
  }

  saveConfig(config: DiskSyncConfig) {
    const link = { ...config };
    const saved = this.configQueue.then(() =>
      this.use((db) => writeValue(db, 'link', link)),
    );
    this.configQueue = saved.catch(() => {});
    return saved;
  }

  drainConfig() {
    return this.configQueue;
  }

  materializedHashes(paths: Iterable<string>): Promise<Map<string, string>> {
    return this.use((db) => {
      const read = db.prepare(
        'SELECT materialized_hash FROM projection_state WHERE path = ?',
      );
      const hashes = new Map<string, string>();
      for (const path of paths) {
        const row = read.get(path) as
          | { materialized_hash: string | null }
          | undefined;
        if (row?.materialized_hash) hashes.set(path, row.materialized_hash);
      }
      return hashes;
    });
  }

  async loadProjectedHashes(): Promise<ProjectedHashes> {
    if (!this.projectedHashesCache) {
      this.projectedHashesCache = await this.use((db) => {
        const files: ProjectedHashes['files'] = Object.create(null);
        const rows = db
          .prepare(
            'SELECT * FROM projection_state WHERE materialized_hash IS NOT NULL',
          )
          .all() as unknown as ProjectionRow[];
        for (const row of rows) {
          files[row.path] = {
            sha256: row.materialized_hash,
            kind: row.kind,
            docId: row.materialized_doc_id ?? undefined,
            frontiers: row.materialized_frontier
              ? JSON.parse(row.materialized_frontier)
              : undefined,
          };
        }
        return { files, folders: readValue<string[]>(db, 'folders') ?? [] };
      });
    }
    return {
      files: Object.assign(
        Object.create(null),
        this.projectedHashesCache.files,
      ),
      folders: [...this.projectedHashesCache.folders],
    };
  }

  finishProjection(
    hashes: ProjectedHashes,
    paths: Iterable<string>,
    waiting: ReadonlyMap<string, string>,
    missing: ReadonlySet<string> = new Set(),
  ) {
    this.projectedHashesCache = undefined;
    return this.use((db) =>
      transaction(db, () => {
        const set = db.prepare(`INSERT INTO projection_state
        (path, doc_id, materialized_doc_id, materialized_hash, materialized_frontier, kind)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET
          doc_id = excluded.doc_id, materialized_doc_id = excluded.materialized_doc_id,
          materialized_hash = excluded.materialized_hash, materialized_frontier = excluded.materialized_frontier,
          kind = excluded.kind, dirty = 0, expected_old_hash = NULL, expected_old_text = NULL, waiting_blob = NULL`);
        const remove = db.prepare(
          'DELETE FROM projection_state WHERE path = ?',
        );
        for (const path of paths) {
          const file = hashes.files[path];
          if (file)
            set.run(
              path,
              file.docId ?? null,
              file.docId ?? null,
              file.sha256,
              file.frontiers ? JSON.stringify(file.frontiers) : null,
              file.kind,
            );
          else remove.run(path);
        }
        const defer = db.prepare(
          `INSERT INTO projection_state (waiting_blob, path, dirty) VALUES (?, ?, 1)
          ON CONFLICT(path) DO UPDATE SET dirty = 1, waiting_blob = excluded.waiting_blob,
          materialized_hash = CASE WHEN ? THEN NULL ELSE materialized_hash END,
          expected_old_hash = CASE WHEN ? THEN NULL ELSE expected_old_hash END`,
        );
        // A missing file observed during repair is no longer materialized.
        // Otherwise its absence would be ingested as a deletion on download.
        for (const [path, blob] of waiting) {
          const absent = missing.has(path) ? 1 : 0;
          defer.run(blob, path, absent, absent);
        }
        writeValue(db, 'folders', hashes.folders);
        db.prepare("DELETE FROM config WHERE key = 'projection-install'").run();
      }),
    );
  }

  waitingBlobs() {
    return this.use((db) =>
      db
        .prepare(
          'SELECT DISTINCT waiting_blob FROM projection_state WHERE waiting_blob IS NOT NULL',
        )
        .all()
        .map(({ waiting_blob }) => waiting_blob as string),
    );
  }

  blobAvailable(hash: string) {
    return this.use((db) => {
      db.prepare(
        'UPDATE projection_state SET waiting_blob = NULL WHERE waiting_blob = ?',
      ).run(hash);
    });
  }

  loadProjectionJournal() {
    return this.use((db) =>
      readValue<ProjectionJournal>(db, 'projection-install'),
    );
  }

  async hasProjectionJournal() {
    return (await this.loadProjectionJournal()) !== undefined;
  }

  beginProjection(journal: ProjectionJournal = { all: true }) {
    return this.use((db) => writeValue(db, 'projection-install', journal));
  }

  hasUploaded(remote: string, generation: string, hash: string) {
    return this.use(
      (db) =>
        !!db
          .prepare(
            'SELECT 1 FROM uploaded_blobs WHERE remote_workspace = ? AND history_generation = ? AND sha256 = ?',
          )
          .get(remote, generation, hash),
    );
  }

  confirmUpload(remote: string, generation: string, hash: string) {
    return this.use((db) => {
      db.prepare('INSERT OR IGNORE INTO uploaded_blobs VALUES (?, ?, ?)').run(
        remote,
        generation,
        hash,
      );
    });
  }

  blobPath(blobId: string) {
    if (!/^[a-f0-9]{64}$/.test(blobId)) throw new Error('Invalid blob hash');
    return this.path(`blobs/${blobId}`);
  }

  statCachePath() {
    return this.path('stat-cache.json');
  }
}
