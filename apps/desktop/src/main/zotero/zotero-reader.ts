import { copyFile, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import {
  type AttachmentKind,
  attachmentKindForExtension,
  extractArxivId,
  extractDoi,
  extractIsbn,
  isValidCitekey,
  mapZoteroItemType,
  normalizeImportedReference,
  normalizeZoteroYear,
  parseExtraKeyValues,
  type SourceAuthor,
  type SourceItem,
} from '@ziegel/shared';
import type {
  ZoteroCollectionNode,
  ZoteroInspectedLibrary,
  ZoteroInstallation,
  ZoteroLibraryInspection,
} from '../../shared/ipc';

export type {
  ZoteroCollectionNode,
  ZoteroInspectedLibrary,
  ZoteroLibraryInspection,
};

export interface ZoteroRawAttachment {
  itemId: number;
  key: string;
  kind: AttachmentKind;
  localPath?: string;
  missing: boolean;
  title?: string;
  sourceUrl?: string;
  dateAdded?: string;
}

export interface ZoteroRawAnnotation {
  itemId: number;
  attachmentItemId: number;
  /** Zotero annotation type: 1=highlight, 2=note, 3=image, 4=ink, 5=underline. */
  type: number;
  authorName?: string;
  text?: string;
  comment?: string;
  color?: string;
  pageLabel?: string;
  sortIndex?: string;
  positionJson?: string;
  dateAdded?: string;
  dateModified?: string;
}

export interface ZoteroRawNote {
  itemId: number;
  key: string;
  libraryId: number;
  parentItemId: number | null;
  title?: string;
  html: string;
  collectionIds: number[];
  dateAdded?: string;
}

export interface ZoteroReadItem {
  itemId: number;
  key: string;
  libraryId: number;
  source: Partial<SourceItem> & { title: string };
  createdAt?: string;
  collectionIds: number[];
  attachment?: ZoteroRawAttachment;
  missingAttachmentCount: number;
  annotations: ZoteroRawAnnotation[];
  /** Annotations on non-primary attachments of this item (preserved as note quotes if desired). */
  secondaryAnnotations: ZoteroRawAnnotation[];
  additionalAttachments?: ZoteroRawAttachment[];
  notes: ZoteroRawNote[];
}

export interface ZoteroReadLibrary {
  libraryId: number;
  type: 'user' | 'group';
  name: string;
  collections: ZoteroCollectionNode[];
  items: ZoteroReadItem[];
  standaloneNotes: ZoteroRawNote[];
}

export interface ZoteroSelectionOptions {
  /** Library IDs to include. `undefined` includes all libraries; `[]` includes none. */
  libraryIds?: number[];
  /**
   * Selected collection IDs per library (`libraryId -> collectionIds`).
   * If a library has no entry (or `allCollections` is true), all its collections are included.
   */
  collectionIdsByLibrary?: Record<number, number[]>;
  allCollections?: boolean;
  /** When true (default), selecting a parent collection also includes items in its descendants. */
  includeSubcollections?: boolean;
  includeUnfiled?: boolean;
  includeAttachments?: boolean;
  includeHighlights?: boolean;
  includeNotes?: boolean;
  includeAutomaticTags?: boolean;
  includeStandaloneAttachments?: boolean;
  useBetterBibtexCitekeys?: boolean;
}

export interface ZoteroReadResult {
  installation: ZoteroInstallation;
  libraries: ZoteroReadLibrary[];
}

interface RawLibraryData {
  libraryId: number;
  type: 'user' | 'group';
  name: string;
}

interface RawCollection {
  collectionId: number;
  key: string;
  libraryId: number;
  name: string;
  parentCollectionId: number | null;
}

interface BibItemRow {
  itemId: number;
  key: string;
  libraryId: number;
  typeName: string;
  dateAdded?: string;
  collectionIds: number[];
}

interface StandaloneAttachmentRow {
  itemId: number;
  key: string;
  libraryId: number;
  collectionIds: number[];
  attachment: ZoteroRawAttachment;
}

interface SnapshotData {
  libraries: RawLibraryData[];
  collections: ZoteroCollectionNode[];
  bibItems: Map<number, BibItemRow>;
  attachmentsByParent: Map<number, ZoteroRawAttachment[]>;
  standaloneAttachments: StandaloneAttachmentRow[];
  annotationsByAttachment: Map<number, ZoteroRawAnnotation[]>;
  childNotesByParent: Map<number, ZoteroRawNote[]>;
  embeddedNotesByAttachment: Map<number, ZoteroRawNote>;
  standaloneNotes: ZoteroRawNote[];
}

const safeZoteroKey = /^[A-Za-z0-9_-]{1,64}$/;
const fsConcurrency = 16;
const sqlChunkSize = 500;
const auxItemTypes = new Set(['attachment', 'note', 'annotation']);
const supplementaryFilename =
  /\b(?:supplement(?:ary|al)?|appendix|supporting[ _-]?info(?:rmation)?|erratum|corrigendum|si)\b/i;

function pushMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    db?.close();
  } catch {
    // ignore close errors
  }
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  return Boolean(
    rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel),
  );
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

async function fileStats(
  filePath: string,
): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const info = await stat(filePath);
    return info.isFile()
      ? { size: info.size, mtimeMs: info.mtimeMs }
      : undefined;
  } catch {
    return undefined;
  }
}

async function resolveContainedFile(
  rootDir: string,
  relPath: string,
): Promise<string | undefined> {
  if (!relPath || isAbsolute(relPath)) return undefined;
  const candidate = resolve(rootDir, relPath);
  if (!isInsideDir(candidate, rootDir)) return undefined;
  const realTarget = await realpath(candidate).catch(() => undefined);
  if (!realTarget || !isInsideDir(realTarget, rootDir)) return undefined;
  return (await fileStats(realTarget)) ? realTarget : undefined;
}

const sameStats = (
  a: { size: number; mtimeMs: number } | undefined,
  b: { size: number; mtimeMs: number } | undefined,
) =>
  (!a && !b) || Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs);

function verifyQuickCheck(db: DatabaseSync): boolean {
  try {
    const rows = db.prepare('PRAGMA quick_check(1)').all() as Array<
      Record<string, unknown>
    >;
    return (rows[0] ? Object.values(rows[0])[0] : undefined) === 'ok';
  } catch {
    return false;
  }
}

/**
 * Snapshot a SQLite database safely into `destDir`:
 * 1. First tries SQLite's online `backup()` API on a read-only connection.
 * 2. When blocked by Zotero 7's `EXCLUSIVE` lock, falls back to a stability-verified
 *    copy of main + WAL/SHM/journal sidecars followed by `PRAGMA quick_check(1)`.
 */
async function snapshotSqliteDatabase(
  sourceSqlite: string,
  destDir: string,
  destName: string,
  required: boolean,
): Promise<DatabaseSync | undefined> {
  const destSqlite = join(destDir, destName);
  const sig = async () => ({
    main: await fileStats(sourceSqlite),
    wal: await fileStats(`${sourceSqlite}-wal`),
    journal: await fileStats(`${sourceSqlite}-journal`),
  });

  // Strategy 1: Native SQLite online backup API
  let sourceDb: DatabaseSync | undefined;
  try {
    sourceDb = new DatabaseSync(sourceSqlite, { readOnly: true, timeout: 500 });
    await backup(sourceDb, destSqlite);
    sourceDb.close();
    sourceDb = undefined;
    const opened = new DatabaseSync(destSqlite);
    if (verifyQuickCheck(opened)) return opened;
    opened.close();
  } catch {
    closeQuietly(sourceDb);
    await rm(destSqlite, { force: true }).catch(() => undefined);
  }

  // Strategy 2: Stability-verified copy (handles Zotero's EXCLUSIVE lock while idle)
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await sig();
    if (!before.main) {
      if (required)
        throw new Error(`SQLite database not found: ${sourceSqlite}`);
      return undefined;
    }

    try {
      await copyFile(sourceSqlite, destSqlite);
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const src = `${sourceSqlite}${suffix}`;
        const dst = `${destSqlite}${suffix}`;
        if (await fileStats(src)) await copyFile(src, dst);
        else await rm(dst, { force: true });
      }
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 120));
      continue;
    }

    const after = await sig();
    if (
      sameStats(before.main, after.main) &&
      sameStats(before.wal, after.wal) &&
      sameStats(before.journal, after.journal)
    ) {
      let opened: DatabaseSync | undefined;
      try {
        opened = new DatabaseSync(destSqlite);
        if (verifyQuickCheck(opened)) return opened;
        opened.close();
      } catch {
        closeQuietly(opened);
      }
    }

    if (attempt < 2) await new Promise((r) => setTimeout(r, 120));
  }

  if (required) {
    throw new Error(
      'Zotero is currently writing to its database. Please close Zotero and try again.',
    );
  }
  return undefined;
}

export interface ZoteroSnapshot {
  installation: ZoteroInstallation;
  zotero: DatabaseSync;
  bbt?: DatabaseSync;
  close(): Promise<void>;
}

export async function createZoteroSnapshot(
  installation: ZoteroInstallation,
): Promise<ZoteroSnapshot> {
  const tempDir = await mkdtemp(join(tmpdir(), 'ziegel-zotero-'));
  let zoteroDb: DatabaseSync | undefined;
  let bbtDb: DatabaseSync | undefined;
  try {
    zoteroDb = await snapshotSqliteDatabase(
      installation.sqlitePath,
      tempDir,
      'zotero.sqlite',
      true,
    );
    if (!zoteroDb) {
      throw new Error(
        `Unable to open Zotero database: ${installation.sqlitePath}`,
      );
    }
    if (installation.betterBibtexSqlitePath) {
      bbtDb = await snapshotSqliteDatabase(
        installation.betterBibtexSqlitePath,
        tempDir,
        'better-bibtex.sqlite',
        false,
      ).catch(() => undefined);
    }
    zoteroDb.exec('PRAGMA query_only = ON');
    bbtDb?.exec('PRAGMA query_only = ON');
    return {
      installation: { ...installation },
      zotero: zoteroDb,
      bbt: bbtDb,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }

  async function close() {
    closeQuietly(bbtDb);
    closeQuietly(zoteroDb);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function withZoteroDatabases<T>(
  installation: ZoteroInstallation,
  work: (dbs: ZoteroSnapshot) => Promise<T>,
  snapshot?: ZoteroSnapshot,
): Promise<T> {
  if (snapshot) return work(snapshot);
  const local = await createZoteroSnapshot(installation);
  try {
    return await work(local);
  } finally {
    await local.close();
  }
}

function listTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name));
}

interface BbtKeyLookup {
  hasLibraryScope: boolean;
  byLibraryAndKey: Map<string, string>;
  unambiguousByKey: Map<string, string>;
}

const emptyBbtLookup = (): BbtKeyLookup => ({
  hasLibraryScope: false,
  byLibraryAndKey: new Map(),
  unambiguousByKey: new Map(),
});

function loadBetterBibtexKeys(bbtDb: DatabaseSync | undefined): BbtKeyLookup {
  if (!bbtDb) return emptyBbtLookup();
  try {
    if (!listTables(bbtDb).has('citationkey')) return emptyBbtLookup();
    const cols = tableColumns(bbtDb, 'citationkey');
    if (!cols.has('itemKey') || !cols.has('citationKey'))
      return emptyBbtLookup();
    const hasLibrary = cols.has('libraryID');
    const rows = bbtDb
      .prepare(
        hasLibrary
          ? 'SELECT libraryID, itemKey, citationKey FROM citationkey'
          : 'SELECT itemKey, citationKey FROM citationkey',
      )
      .all() as Array<{
      libraryID?: number;
      itemKey: string;
      citationKey: string;
    }>;

    const byLibraryAndKey = new Map<string, string>();
    const unambiguousByKey = new Map<string, string>();
    const ambiguousKeys = new Set<string>();
    for (const row of rows) {
      if (!row.itemKey || !row.citationKey || !isValidCitekey(row.citationKey))
        continue;
      const clean = row.citationKey.trim();
      if (hasLibrary && typeof row.libraryID === 'number') {
        byLibraryAndKey.set(`${row.libraryID}:${row.itemKey}`, clean);
      } else {
        const existing = unambiguousByKey.get(row.itemKey);
        if (existing && existing !== clean) ambiguousKeys.add(row.itemKey);
        else unambiguousByKey.set(row.itemKey, clean);
      }
    }
    for (const key of ambiguousKeys) unambiguousByKey.delete(key);
    return { hasLibraryScope: hasLibrary, byLibraryAndKey, unambiguousByKey };
  } catch {
    return emptyBbtLookup();
  }
}

const resolveBbtCitekey = (
  lookup: BbtKeyLookup,
  libraryId: number,
  itemKey: string,
) =>
  lookup.hasLibraryScope
    ? lookup.byLibraryAndKey.get(`${libraryId}:${itemKey}`)
    : lookup.unambiguousByKey.get(itemKey);

function attachmentKindForZotero(
  contentType: string | null | undefined,
  rawPath: string | null | undefined,
): AttachmentKind | undefined {
  const mime = (contentType ?? '').trim().toLowerCase();
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'application/epub+zip') return 'epub';
  if (mime === 'text/html' || mime === 'application/xhtml+xml')
    return 'snapshot';
  if (rawPath) {
    const ext = extname(rawPath.replace(/^storage:|^attachments:/i, ''));
    if (ext) return attachmentKindForExtension(ext);
  }
  return undefined;
}

/**
 * Safely resolve and verify a Zotero attachment's filesystem path with `realpath`
 * containment inside `realStorageRoot`, `realBaseAttachmentRoot`, or `realDataDir`.
 */
async function resolveVerifiedAttachmentPath(
  linkMode: number,
  rawPath: string | null | undefined,
  attachmentKey: string,
  realDataDir: string | undefined,
  realStorageRoot: string | undefined,
  realBaseAttachmentRoot: string | undefined,
): Promise<string | undefined> {
  const trimmed = rawPath?.trim();
  if (!trimmed) return undefined;

  if (linkMode === 0 || linkMode === 1) {
    if (!realStorageRoot || !safeZoteroKey.test(attachmentKey))
      return undefined;
    const rel = trimmed.startsWith('storage:') ? trimmed.slice(8) : trimmed;
    const keyDir = resolve(realStorageRoot, attachmentKey);
    if (!isInsideDir(keyDir, realStorageRoot)) return undefined;
    const realKeyDir = await realpath(keyDir).catch(() => undefined);
    if (!realKeyDir || !isInsideDir(realKeyDir, realStorageRoot))
      return undefined;
    return resolveContainedFile(realKeyDir, rel);
  }

  if (linkMode === 2) {
    if (trimmed.startsWith('attachments:')) {
      return realBaseAttachmentRoot
        ? resolveContainedFile(realBaseAttachmentRoot, trimmed.slice(12))
        : undefined;
    }
    if (isAbsolute(trimmed)) {
      const realTarget = await realpath(resolve(trimmed)).catch(
        () => undefined,
      );
      if (!realTarget) return undefined;
      const inRoot =
        (realBaseAttachmentRoot &&
          isInsideDir(realTarget, realBaseAttachmentRoot)) ||
        (realDataDir && isInsideDir(realTarget, realDataDir));
      return inRoot && (await fileStats(realTarget)) ? realTarget : undefined;
    }
    if (realBaseAttachmentRoot) {
      if (/^[A-Za-z]:[\\/]/.test(trimmed) && process.platform !== 'win32')
        return undefined;
      return resolveContainedFile(realBaseAttachmentRoot, trimmed);
    }
  }

  return undefined;
}

function attachmentRank(att: ZoteroRawAttachment): number {
  const present = att.missing ? 0 : 1000;
  const kindScore = att.kind === 'pdf' ? 300 : att.kind === 'epub' ? 200 : 100;
  const supp = supplementaryFilename.test(
    (att.localPath ?? att.title ?? '').toLowerCase(),
  )
    ? -10
    : 0;
  return present + kindScore + supp;
}

function choosePrimaryAttachment(
  attachments: ZoteroRawAttachment[],
): ZoteroRawAttachment | undefined {
  if (!attachments.length) return undefined;
  return [...attachments].sort(
    (a, b) => attachmentRank(b) - attachmentRank(a) || a.itemId - b.itemId,
  )[0];
}

function normalizeIsoTimestamp(
  raw: string | null | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function queryLibraries(
  db: DatabaseSync,
  tables: Set<string>,
): RawLibraryData[] {
  const sql = tables.has('groups')
    ? `SELECT l.libraryID, l.type, g.name AS groupName FROM libraries l
       LEFT JOIN groups g ON g.libraryID = l.libraryID
       WHERE l.type IN ('user', 'group')
       ORDER BY CASE WHEN l.type = 'user' THEN 0 ELSE 1 END, l.libraryID`
    : `SELECT libraryID, type, NULL AS groupName FROM libraries
       WHERE type IN ('user', 'group')
       ORDER BY CASE WHEN type = 'user' THEN 0 ELSE 1 END, libraryID`;
  const rows = db.prepare(sql).all() as Array<{
    libraryID: number;
    type: 'user' | 'group';
    groupName: string | null;
  }>;
  return rows.map((row) => ({
    libraryId: row.libraryID,
    type: row.type,
    name:
      row.type === 'user'
        ? 'My Library'
        : row.groupName?.trim() || `Group ${row.libraryID}`,
  }));
}

function queryCollections(
  db: DatabaseSync,
  tables: Set<string>,
): RawCollection[] {
  const sql = tables.has('deletedCollections')
    ? `SELECT c.collectionID, c.key, c.libraryID, c.collectionName, c.parentCollectionID
       FROM collections c LEFT JOIN deletedCollections dc ON dc.collectionID = c.collectionID
       WHERE dc.collectionID IS NULL
       ORDER BY c.libraryID, c.collectionName COLLATE NOCASE, c.collectionID`
    : `SELECT collectionID, key, libraryID, collectionName, parentCollectionID
       FROM collections ORDER BY libraryID, collectionName COLLATE NOCASE, collectionID`;
  const rows = db.prepare(sql).all() as Array<{
    collectionID: number;
    key: string;
    libraryID: number;
    collectionName: string;
    parentCollectionID: number | null;
  }>;
  const liveIds = new Set(rows.map((r) => r.collectionID));
  return rows.map((row) => ({
    collectionId: row.collectionID,
    key: row.key,
    libraryId: row.libraryID,
    name: row.collectionName.trim() || 'Untitled Collection',
    parentCollectionId:
      row.parentCollectionID !== null && liveIds.has(row.parentCollectionID)
        ? row.parentCollectionID
        : null,
  }));
}

function computeCollectionCounts(
  collections: RawCollection[],
  itemsByCollection: Map<number, Set<number>>,
): ZoteroCollectionNode[] {
  const childrenByParent = new Map<number, number[]>();
  for (const col of collections) {
    if (col.parentCollectionId !== null)
      pushMap(childrenByParent, col.parentCollectionId, col.collectionId);
  }
  const cache = new Map<number, Set<number>>();
  const collectSubtree = (
    collectionId: number,
    visiting = new Set<number>(),
  ): Set<number> => {
    const cached = cache.get(collectionId);
    if (cached) return cached;
    const set = new Set<number>(itemsByCollection.get(collectionId) ?? []);
    if (!visiting.has(collectionId)) {
      visiting.add(collectionId);
      for (const childId of childrenByParent.get(collectionId) ?? []) {
        for (const itemId of collectSubtree(childId, visiting)) set.add(itemId);
      }
    }
    cache.set(collectionId, set);
    return set;
  };
  return collections.map((col) => ({
    ...col,
    directItemCount: itemsByCollection.get(col.collectionId)?.size ?? 0,
    itemCount: collectSubtree(col.collectionId).size,
  }));
}

async function loadSnapshotData(
  db: DatabaseSync,
  installation: ZoteroInstallation,
  filterLibraryIds?: ReadonlySet<number>,
): Promise<SnapshotData> {
  const tables = listTables(db);
  const libraries = queryLibraries(db, tables).filter(
    (lib) => !filterLibraryIds || filterLibraryIds.has(lib.libraryId),
  );
  const validLibraryIds = new Set(libraries.map((lib) => lib.libraryId));
  const rawCollections = queryCollections(db, tables).filter((col) =>
    validLibraryIds.has(col.libraryId),
  );
  const validCollectionIds = new Set(rawCollections.map((c) => c.collectionId));

  const itemRows = db
    .prepare(
      tables.has('deletedItems')
        ? `SELECT i.itemID, i.key, i.libraryID, i.dateAdded, it.typeName
           FROM items i JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
           LEFT JOIN deletedItems di ON di.itemID = i.itemID WHERE di.itemID IS NULL`
        : `SELECT i.itemID, i.key, i.libraryID, i.dateAdded, it.typeName
           FROM items i JOIN itemTypes it ON it.itemTypeID = i.itemTypeID`,
    )
    .all() as Array<{
    itemID: number;
    key: string;
    libraryID: number;
    dateAdded: string | null;
    typeName: string;
  }>;

  const itemById = new Map<number, Omit<BibItemRow, 'collectionIds'>>();
  for (const row of itemRows) {
    if (!validLibraryIds.has(row.libraryID)) continue;
    itemById.set(row.itemID, {
      itemId: row.itemID,
      key: row.key,
      libraryId: row.libraryID,
      typeName: row.typeName,
      dateAdded: normalizeIsoTimestamp(row.dateAdded),
    });
  }

  // Collection memberships
  const collectionsByItem = new Map<number, number[]>();
  const itemsByCollection = new Map<number, Set<number>>();
  if (tables.has('collectionItems')) {
    const ciRows = db
      .prepare('SELECT collectionID, itemID FROM collectionItems')
      .all() as Array<{ collectionID: number; itemID: number }>;
    for (const row of ciRows) {
      const item = itemById.get(row.itemID);
      if (!item || !validCollectionIds.has(row.collectionID)) continue;
      pushMap(collectionsByItem, row.itemID, row.collectionID);
      if (!auxItemTypes.has(item.typeName)) {
        let set = itemsByCollection.get(row.collectionID);
        if (!set) {
          set = new Set();
          itemsByCollection.set(row.collectionID, set);
        }
        set.add(row.itemID);
      }
    }
  }

  const collections = computeCollectionCounts(
    rawCollections,
    itemsByCollection,
  );
  const bibItems = new Map<number, BibItemRow>();
  for (const item of itemById.values()) {
    if (auxItemTypes.has(item.typeName)) continue;
    bibItems.set(item.itemId, {
      ...item,
      collectionIds: collectionsByItem.get(item.itemId) ?? [],
    });
  }

  // Attachment metadata (title/url on attachment item itself)
  const attachmentFields = new Map<number, { title?: string; url?: string }>();
  if (tables.has('itemAttachments') && tables.has('itemData')) {
    const attFieldRows = db
      .prepare(
        `SELECT id.itemID, f.fieldName, idv.value
         FROM itemAttachments ia
         JOIN itemData id ON id.itemID = ia.itemID
         JOIN fields f ON f.fieldID = id.fieldID
         JOIN itemDataValues idv ON idv.valueID = id.valueID
         WHERE f.fieldName IN ('title', 'url')`,
      )
      .all() as Array<{ itemID: number; fieldName: string; value: string }>;
    for (const row of attFieldRows) {
      if (!itemById.has(row.itemID)) continue;
      const entry = attachmentFields.get(row.itemID) ?? {};
      if (row.fieldName === 'title') entry.title = String(row.value);
      else if (row.fieldName === 'url') entry.url = String(row.value);
      attachmentFields.set(row.itemID, entry);
    }
  }

  const realDataDir = await realpath(installation.dataDir).catch(
    () => undefined,
  );
  const rawStorageRoot = await realpath(
    join(installation.dataDir, 'storage'),
  ).catch(() => undefined);
  const realStorageRoot =
    realDataDir && rawStorageRoot && isInsideDir(rawStorageRoot, realDataDir)
      ? rawStorageRoot
      : undefined;
  const realBaseAttachmentRoot = installation.baseAttachmentPath
    ? await realpath(installation.baseAttachmentPath).catch(() => undefined)
    : undefined;

  // Attachments (bounded filesystem concurrency + realpath containment)
  const attachmentsByParent = new Map<number, ZoteroRawAttachment[]>();
  const standaloneAttachments: StandaloneAttachmentRow[] = [];
  const liveAttachmentIds = new Set<number>();
  const attachmentParentById = new Map<number, number | null>();

  if (tables.has('itemAttachments')) {
    const attRows = db
      .prepare(
        'SELECT itemID, parentItemID, linkMode, contentType, path FROM itemAttachments',
      )
      .all() as Array<{
      itemID: number;
      parentItemID: number | null;
      linkMode: number;
      contentType: string | null;
      path: string | null;
    }>;

    // Record all live attachment IDs (even unsupported MIME types) so their embedded
    // `itemNotes` rows are never misclassified as standalone notes.
    for (const row of attRows) {
      if (itemById.has(row.itemID))
        attachmentParentById.set(row.itemID, row.parentItemID);
    }

    const candidates = attRows.flatMap((row) => {
      const item = itemById.get(row.itemID);
      if (!item) return [];
      if (row.parentItemID !== null && !bibItems.has(row.parentItemID))
        return [];
      if (row.linkMode < 0 || row.linkMode > 2) return [];
      const kind = attachmentKindForZotero(row.contentType, row.path);
      return kind ? [{ row, item, kind }] : [];
    });

    const resolved = await mapWithConcurrency(
      candidates,
      fsConcurrency,
      async ({ row, item, kind }) => {
        const localPath = await resolveVerifiedAttachmentPath(
          row.linkMode,
          row.path,
          item.key,
          realDataDir,
          realStorageRoot,
          realBaseAttachmentRoot,
        );
        const fields = attachmentFields.get(row.itemID);
        const att: ZoteroRawAttachment = {
          itemId: row.itemID,
          key: item.key,
          kind,
          localPath,
          missing: !localPath,
          title: fields?.title,
          sourceUrl: fields?.url,
          dateAdded: item.dateAdded,
        };
        return { row, item, att };
      },
    );

    for (const { row, item, att } of resolved) {
      liveAttachmentIds.add(att.itemId);
      if (row.parentItemID !== null) {
        pushMap(attachmentsByParent, row.parentItemID, att);
      } else {
        standaloneAttachments.push({
          itemId: item.itemId,
          key: item.key,
          libraryId: item.libraryId,
          collectionIds: collectionsByItem.get(item.itemId) ?? [],
          attachment: att,
        });
      }
    }
  }

  // Annotations (Zotero 6/7 `itemAnnotations`)
  const annotationsByAttachment = new Map<number, ZoteroRawAnnotation[]>();
  if (tables.has('itemAnnotations')) {
    const hasAuthor = tableColumns(db, 'itemAnnotations').has('authorName');
    const annRows = db
      .prepare(
        `SELECT a.itemID, a.parentItemID, a.type,
                ${hasAuthor ? 'a.authorName' : 'NULL AS authorName'},
                a.text, a.comment, a.color, a.pageLabel, a.sortIndex, a.position,
                i.dateAdded, i.dateModified
         FROM itemAnnotations a JOIN items i ON i.itemID = a.itemID
         ORDER BY a.sortIndex, a.itemID`,
      )
      .all() as Array<{
      itemID: number;
      parentItemID: number;
      type: number;
      authorName: string | null;
      text: string | null;
      comment: string | null;
      color: string | null;
      pageLabel: string | null;
      sortIndex: string | null;
      position: string | null;
      dateAdded: string | null;
      dateModified: string | null;
    }>;

    for (const row of annRows) {
      if (!itemById.has(row.itemID) || !liveAttachmentIds.has(row.parentItemID))
        continue;
      pushMap(annotationsByAttachment, row.parentItemID, {
        itemId: row.itemID,
        attachmentItemId: row.parentItemID,
        type: row.type,
        authorName: row.authorName?.trim() || undefined,
        text: row.text ?? undefined,
        comment: row.comment ?? undefined,
        color: row.color ?? undefined,
        pageLabel: row.pageLabel ?? undefined,
        sortIndex: row.sortIndex ?? undefined,
        positionJson: row.position ?? undefined,
        dateAdded: normalizeIsoTimestamp(row.dateAdded),
        dateModified: normalizeIsoTimestamp(row.dateModified),
      });
    }
  }

  // Notes (`itemNotes`) — route attachment-embedded notes to their owning item
  const childNotesByParent = new Map<number, ZoteroRawNote[]>();
  const embeddedNotesByAttachment = new Map<number, ZoteroRawNote>();
  const standaloneNotes: ZoteroRawNote[] = [];
  if (tables.has('itemNotes')) {
    const noteRows = db
      .prepare('SELECT itemID, parentItemID, note, title FROM itemNotes')
      .all() as Array<{
      itemID: number;
      parentItemID: number | null;
      note: string | null;
      title: string | null;
    }>;
    for (const row of noteRows) {
      const item = itemById.get(row.itemID);
      if (!item || !row.note?.trim()) continue;
      const rawNote: ZoteroRawNote = {
        itemId: row.itemID,
        key: item.key,
        libraryId: item.libraryId,
        parentItemId: row.parentItemID,
        title: row.title?.trim() || undefined,
        html: row.note,
        collectionIds: collectionsByItem.get(row.itemID) ?? [],
        dateAdded: item.dateAdded,
      };
      if (attachmentParentById.has(row.itemID)) {
        const ownerBibId = attachmentParentById.get(row.itemID) ?? null;
        if (ownerBibId !== null && bibItems.has(ownerBibId)) {
          pushMap(childNotesByParent, ownerBibId, rawNote);
        } else if (liveAttachmentIds.has(row.itemID)) {
          embeddedNotesByAttachment.set(row.itemID, rawNote);
        }
      } else if (row.parentItemID !== null) {
        if (bibItems.has(row.parentItemID))
          pushMap(childNotesByParent, row.parentItemID, rawNote);
      } else {
        standaloneNotes.push(rawNote);
      }
    }
  }

  return {
    libraries,
    collections,
    bibItems,
    attachmentsByParent,
    standaloneAttachments,
    annotationsByAttachment,
    childNotesByParent,
    embeddedNotesByAttachment,
    standaloneNotes,
  };
}

/**
 * Inspect a local Zotero installation quickly to render the 1-click import preview.
 */
export async function inspectZoteroLibrary(
  installation: ZoteroInstallation,
  snapshot?: ZoteroSnapshot,
): Promise<ZoteroLibraryInspection> {
  return withZoteroDatabases(
    installation,
    async ({ zotero, bbt }) => {
      const data = await loadSnapshotData(zotero, installation);
      const bbtKeys = loadBetterBibtexKeys(bbt);
      const hasBetterBibtex =
        bbtKeys.byLibraryAndKey.size > 0 || bbtKeys.unambiguousByKey.size > 0;

      const inspectedLibraries: ZoteroInspectedLibrary[] = [];
      const totals = {
        items: 0,
        collections: 0,
        attachments: 0,
        pdfCount: 0,
        epubCount: 0,
        snapshotCount: 0,
        missingAttachments: 0,
        highlights: 0,
        notes: 0,
        standaloneAttachments: 0,
        standaloneNotes: 0,
      };

      for (const lib of data.libraries) {
        const libCollections = data.collections.filter(
          (c) => c.libraryId === lib.libraryId,
        );
        const counts = { pdf: 0, epub: 0, snapshot: 0 };
        let totalItems = 0;
        let unfiledCount = 0;
        let missingAttachmentCount = 0;
        let highlightCount = 0;
        let noteCount = 0;
        let standaloneAttachmentCount = 0;

        for (const item of data.bibItems.values()) {
          if (item.libraryId !== lib.libraryId) continue;
          totalItems++;
          if (item.collectionIds.length === 0) unfiledCount++;
          const allAtts = data.attachmentsByParent.get(item.itemId) ?? [];
          for (const att of allAtts) {
            if (att.missing) missingAttachmentCount++;
            else counts[att.kind]++;
            highlightCount +=
              data.annotationsByAttachment.get(att.itemId)?.length ?? 0;
          }
          noteCount += data.childNotesByParent.get(item.itemId)?.length ?? 0;
        }

        for (const sa of data.standaloneAttachments) {
          if (sa.libraryId !== lib.libraryId) continue;
          if (sa.attachment.missing) {
            missingAttachmentCount++;
            continue;
          }
          standaloneAttachmentCount++;
          if (sa.collectionIds.length === 0) unfiledCount++;
          counts[sa.attachment.kind]++;
          highlightCount +=
            data.annotationsByAttachment.get(sa.attachment.itemId)?.length ?? 0;
          if (data.embeddedNotesByAttachment.has(sa.attachment.itemId))
            noteCount++;
        }

        const libStandaloneNotes = data.standaloneNotes.filter(
          (note) => note.libraryId === lib.libraryId,
        );
        const standaloneNoteCount = libStandaloneNotes.length;
        for (const note of libStandaloneNotes) {
          if (note.collectionIds.length === 0) unfiledCount++;
        }

        inspectedLibraries.push({
          libraryId: lib.libraryId,
          type: lib.type,
          name: lib.name,
          collections: libCollections,
          totalItems,
          unfiledCount,
          pdfCount: counts.pdf,
          epubCount: counts.epub,
          snapshotCount: counts.snapshot,
          missingAttachmentCount,
          highlightCount,
          noteCount,
          standaloneAttachmentCount,
          standaloneNoteCount,
        });

        totals.items += totalItems;
        totals.collections += libCollections.length;
        totals.pdfCount += counts.pdf;
        totals.epubCount += counts.epub;
        totals.snapshotCount += counts.snapshot;
        totals.attachments += counts.pdf + counts.epub + counts.snapshot;
        totals.missingAttachments += missingAttachmentCount;
        totals.highlights += highlightCount;
        totals.notes += noteCount + standaloneNoteCount;
        totals.standaloneAttachments += standaloneAttachmentCount;
        totals.standaloneNotes += standaloneNoteCount;
      }

      return {
        installation,
        hasBetterBibtex,
        libraries: inspectedLibraries,
        totals,
      };
    },
    snapshot,
  );
}

function queryInChunks<Row>(
  db: DatabaseSync,
  ids: readonly number[],
  buildSql: (placeholders: string) => string,
): Row[] {
  const results: Row[] = [];
  for (let i = 0; i < ids.length; i += sqlChunkSize) {
    const chunk = ids.slice(i, i + sqlChunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    results.push(
      ...(db.prepare(buildSql(placeholders)).all(...chunk) as Row[]),
    );
  }
  return results;
}

function loadItemFields(
  db: DatabaseSync,
  itemIds: ReadonlySet<number>,
): Map<number, Map<string, string>> {
  const result = new Map<number, Map<string, string>>();
  if (itemIds.size === 0) return result;
  const rows = queryInChunks<{
    itemID: number;
    fieldName: string;
    value: string;
  }>(
    db,
    [...itemIds],
    (ph) => `SELECT id.itemID, f.fieldName, idv.value
             FROM itemData id
             JOIN fields f ON f.fieldID = id.fieldID
             JOIN itemDataValues idv ON idv.valueID = id.valueID
             WHERE id.itemID IN (${ph})`,
  );
  for (const row of rows) {
    const value = String(row.value).trim();
    if (!value) continue;
    let fields = result.get(row.itemID);
    if (!fields) {
      fields = new Map();
      result.set(row.itemID, fields);
    }
    fields.set(row.fieldName, value);
  }
  return result;
}

/** Zotero item-type-specific primary creator roles (when `author` is absent). */
const primaryCreatorRoleByItemType = new Map<string, string[]>([
  ['patent', ['inventor']],
  ['presentation', ['presenter']],
  ['film', ['director']],
  ['videoRecording', ['director']],
  ['tvBroadcast', ['director']],
  ['radioBroadcast', ['director']],
  ['podcast', ['podcaster']],
  ['computerProgram', ['programmer']],
  ['artwork', ['artist']],
  ['audioRecording', ['performer', 'composer']],
  ['interview', ['interviewee']],
  ['bill', ['sponsor']],
  ['case', ['counsel']],
  ['book', ['editor']],
  ['bookSection', ['editor']],
  ['encyclopediaArticle', ['editor']],
  ['dictionaryEntry', ['editor']],
]);

function loadItemCreators(
  db: DatabaseSync,
  itemTypesById: ReadonlyMap<number, string>,
): Map<number, Pick<SourceItem, 'authors' | 'editors' | 'translators'>> {
  if (itemTypesById.size === 0) return new Map();
  const byItemAndRole = new Map<number, Map<string, SourceAuthor[]>>();
  const rows = queryInChunks<{
    itemID: number;
    creatorType: string;
    firstName: string | null;
    lastName: string | null;
    fieldMode: number;
  }>(
    db,
    [...itemTypesById.keys()],
    (
      ph,
    ) => `SELECT ic.itemID, ct.creatorType, c.firstName, c.lastName, c.fieldMode
             FROM itemCreators ic
             JOIN creators c ON c.creatorID = ic.creatorID
             JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID
             WHERE ic.itemID IN (${ph})
             ORDER BY ic.itemID, ic.orderIndex`,
  );
  for (const row of rows) {
    const last = (row.lastName ?? '').trim();
    const first = (row.firstName ?? '').trim();
    if (!last && !first) continue;
    const author: SourceAuthor =
      row.fieldMode === 1
        ? { kind: 'org', name: last || first }
        : first
          ? { kind: 'person', first, last: last || first }
          : { kind: 'person', last };
    let roles = byItemAndRole.get(row.itemID);
    if (!roles) {
      roles = new Map();
      byItemAndRole.set(row.itemID, roles);
    }
    pushMap(roles, row.creatorType, author);
  }

  const merged = new Map<
    number,
    Pick<SourceItem, 'authors' | 'editors' | 'translators'>
  >();
  for (const [id, typeName] of itemTypesById) {
    const roles = byItemAndRole.get(id);
    if (!roles) continue;
    const creators = {
      authors: [] as SourceAuthor[],
      editors: roles.get('editor'),
      translators: roles.get('translator'),
    };
    merged.set(id, creators);
    for (const role of [
      'author',
      ...(primaryCreatorRoleByItemType.get(typeName) ?? []),
      'editor',
    ]) {
      const list = roles.get(role);
      if (list?.length) {
        if (role !== 'editor') creators.authors = list;
        break;
      }
    }
  }
  return merged;
}

function loadItemTags(
  db: DatabaseSync,
  itemIds: ReadonlySet<number>,
  includeAutomaticTags: boolean,
): Map<number, string[]> {
  const result = new Map<number, string[]>();
  if (itemIds.size === 0) return result;
  const rows = queryInChunks<{ itemID: number; name: string }>(
    db,
    [...itemIds],
    (ph) =>
      `SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON t.tagID = it.tagID WHERE ${
        includeAutomaticTags ? '' : 'it.type = 0 AND '
      }it.itemID IN (${ph})`,
  );
  for (const row of rows) {
    const name = row.name?.trim();
    if (!name) continue;
    const list = result.get(row.itemID);
    if (!list) result.set(row.itemID, [name]);
    else if (!list.includes(name)) list.push(name);
  }
  return result;
}

const firstField = (fields: Map<string, string>, ...names: string[]) => {
  for (const name of names) {
    const value = fields.get(name);
    if (value) return value;
  }
  return undefined;
};

function buildSourceFromZotero(
  item: { typeName: string },
  fields: Map<string, string>,
  creators: Pick<SourceItem, 'authors' | 'editors' | 'translators'>,
  tags: string[],
  bbtKey?: string,
): Partial<SourceItem> & { title: string } {
  const extra = parseExtraKeyValues(fields.get('extra'));
  const title =
    firstField(
      fields,
      'title',
      'caseName',
      'nameOfAct',
      'subject',
      'shortTitle',
    ) ?? 'Untitled';
  let type = mapZoteroItemType(item.typeName, fields.get('thesisType'));
  const year = normalizeZoteroYear(
    firstField(fields, 'date', 'filingDate', 'issueDate'),
  );
  const venue = firstField(
    fields,
    'publicationTitle',
    'proceedingsTitle',
    'conferenceName',
    'bookTitle',
    'university',
    'institution',
    'repository',
    'websiteTitle',
    'blogTitle',
    'forumTitle',
  );
  const rawDoi = fields.get('DOI');
  const url = fields.get('url');
  const doi =
    (rawDoi ? (extractDoi(rawDoi) ?? rawDoi) : undefined) ??
    extra.doi ??
    (url ? (extractDoi(url) ?? undefined) : undefined);
  const rawIsbn = fields.get('ISBN');
  const isbn =
    (rawIsbn ? (extractIsbn(rawIsbn) ?? rawIsbn) : undefined) ?? extra.isbn;
  const archiveId = fields.get('archiveID');
  const arxivId =
    extra.arxivId ??
    (archiveId ? extractArxivId(archiveId) : null) ??
    (doi ? extractArxivId(doi) : null) ??
    (url ? extractArxivId(url) : null) ??
    undefined;
  if (arxivId && (type === 'misc' || type === 'webpage')) type = 'preprint';

  const citekey = [bbtKey, fields.get('citationKey'), extra.citationKey].find(
    (candidate): candidate is string =>
      Boolean(candidate && isValidCitekey(candidate)),
  );

  return normalizeImportedReference({
    ...(citekey ? { citekey } : {}),
    type,
    title,
    ...creators,
    date: firstField(fields, 'date', 'issueDate', 'filingDate')?.match(
      /^\d{4}-\d{2}(?:-\d{2})?/,
    )?.[0],
    accessed: fields.get('accessDate')?.split(' ')[0],
    edition: fields.get('edition'),
    place: fields.get('place'),
    series: firstField(fields, 'series', 'seriesTitle'),
    language: fields.get('language'),
    issn: fields.get('ISSN'),
    version: firstField(fields, 'versionNumber', 'version'),
    number: firstField(fields, 'patentNumber', 'reportNumber', 'number'),
    ...(year ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(fields.get('volume') ? { volume: fields.get('volume') } : {}),
    ...(fields.get('issue') ? { issue: fields.get('issue') } : {}),
    ...(fields.get('pages') ? { pages: fields.get('pages') } : {}),
    ...(fields.get('publisher') ? { publisher: fields.get('publisher') } : {}),
    ...(doi ? { doi } : {}),
    ...(arxivId ? { arxivId } : {}),
    ...(extra.pmid ? { pmid: extra.pmid } : {}),
    ...(extra.pmcid ? { pmcid: extra.pmcid } : {}),
    ...(isbn ? { isbn } : {}),
    ...(url ? { url } : {}),
    ...(fields.get('abstractNote')
      ? { abstract: fields.get('abstractNote') }
      : {}),
    tags,
  });
}

/**
 * Read the user's selected libraries, collections, items, attachments, annotations, and notes
 * from a local Zotero installation.
 */
export async function readZoteroSelection(
  installation: ZoteroInstallation,
  options: ZoteroSelectionOptions = {},
  snapshot?: ZoteroSnapshot,
): Promise<ZoteroReadResult> {
  const {
    includeUnfiled = true,
    includeSubcollections = true,
    includeAttachments = true,
    includeHighlights = true,
    includeNotes = true,
    includeAutomaticTags = false,
    includeStandaloneAttachments = true,
    useBetterBibtexCitekeys = true,
  } = options;

  // Explicit `libraryIds: []` selects zero libraries.
  if (options.libraryIds !== undefined && options.libraryIds.length === 0) {
    return { installation, libraries: [] };
  }

  return withZoteroDatabases(
    installation,
    async ({ zotero, bbt }) => {
      const data = await loadSnapshotData(
        zotero,
        installation,
        options.libraryIds !== undefined
          ? new Set(options.libraryIds)
          : undefined,
      );
      const bbtKeys = useBetterBibtexCitekeys
        ? loadBetterBibtexKeys(bbt)
        : emptyBbtLookup();

      const selectedBibIds = new Set<number>();
      const selectedBibTypes = new Map<number, string>();
      const selectedTagItemIds = new Set<number>();

      const libraryPlans = data.libraries.map((lib) => {
        const libCollections = data.collections.filter(
          (c) => c.libraryId === lib.libraryId,
        );
        const colById = new Map(libCollections.map((c) => [c.collectionId, c]));
        const childrenByParent = new Map<number, number[]>();
        for (const col of libCollections) {
          if (col.parentCollectionId !== null)
            pushMap(childrenByParent, col.parentCollectionId, col.collectionId);
        }

        const explicitIds = options.allCollections
          ? undefined
          : options.collectionIdsByLibrary?.[lib.libraryId];
        const selectedCollectionIds = new Set(
          explicitIds !== undefined
            ? explicitIds.filter((id) => colById.has(id))
            : libCollections.map((c) => c.collectionId),
        );

        if (includeSubcollections && explicitIds !== undefined) {
          const stack = [...selectedCollectionIds];
          while (stack.length > 0) {
            const id = stack.pop();
            if (id === undefined) continue;
            for (const childId of childrenByParent.get(id) ?? []) {
              if (!selectedCollectionIds.has(childId)) {
                selectedCollectionIds.add(childId);
                stack.push(childId);
              }
            }
          }
        }

        // Ancestors retained ONLY to keep parent links valid in the collection tree —
        // kept strictly separate from `selectedCollectionIds` used for item filtering.
        const hierarchyCollectionIds = new Set(selectedCollectionIds);
        for (const id of [...selectedCollectionIds]) {
          let parent = colById.get(id)?.parentCollectionId ?? null;
          while (parent !== null && !hierarchyCollectionIds.has(parent)) {
            hierarchyCollectionIds.add(parent);
            parent = colById.get(parent)?.parentCollectionId ?? null;
          }
        }

        const matchesFilter = (collectionIds: number[]) =>
          collectionIds.length === 0
            ? includeUnfiled
            : collectionIds.some((id) => selectedCollectionIds.has(id));
        const filterColIds = (ids: number[]) =>
          ids.filter((id) => selectedCollectionIds.has(id));

        const bibItems: BibItemRow[] = [];
        for (const item of data.bibItems.values()) {
          if (
            item.libraryId !== lib.libraryId ||
            !matchesFilter(item.collectionIds)
          )
            continue;
          selectedBibIds.add(item.itemId);
          selectedBibTypes.set(item.itemId, item.typeName);
          selectedTagItemIds.add(item.itemId);
          bibItems.push({
            ...item,
            collectionIds: filterColIds(item.collectionIds),
          });
        }

        const standaloneAtts =
          includeStandaloneAttachments && includeAttachments
            ? data.standaloneAttachments.filter(
                (sa) =>
                  sa.libraryId === lib.libraryId &&
                  !sa.attachment.missing &&
                  matchesFilter(sa.collectionIds),
              )
            : [];
        for (const sa of standaloneAtts) selectedTagItemIds.add(sa.itemId);

        const standaloneNotes = includeNotes
          ? data.standaloneNotes
              .filter(
                (note) =>
                  note.libraryId === lib.libraryId &&
                  matchesFilter(note.collectionIds),
              )
              .map((note) => ({
                ...note,
                collectionIds: filterColIds(note.collectionIds),
              }))
          : [];

        return {
          lib,
          selectedCollectionIds,
          collections: libCollections.filter((c) =>
            hierarchyCollectionIds.has(c.collectionId),
          ),
          bibItems,
          standaloneAtts,
          standaloneNotes,
        };
      });

      const fieldsByItem = loadItemFields(zotero, selectedBibIds);
      const creatorsByItem = loadItemCreators(zotero, selectedBibTypes);
      const tagsByItem = loadItemTags(
        zotero,
        selectedTagItemIds,
        includeAutomaticTags,
      );

      const libraries: ZoteroReadLibrary[] = libraryPlans.map((plan) => {
        const items: ZoteroReadItem[] = plan.bibItems.map((item) => {
          const source = buildSourceFromZotero(
            item,
            fieldsByItem.get(item.itemId) ?? new Map<string, string>(),
            creatorsByItem.get(item.itemId) ?? { authors: [] },
            tagsByItem.get(item.itemId) ?? [],
            resolveBbtCitekey(bbtKeys, item.libraryId, item.key),
          );
          const allAtts = data.attachmentsByParent.get(item.itemId) ?? [];
          const primary = choosePrimaryAttachment(allAtts);
          const attachment =
            includeAttachments && primary && !primary.missing
              ? primary
              : undefined;
          const annotations =
            includeHighlights && attachment
              ? (data.annotationsByAttachment.get(attachment.itemId) ?? [])
              : [];
          const secondaryAnnotations = includeHighlights
            ? allAtts.flatMap((att) =>
                attachment && att.itemId === attachment.itemId
                  ? []
                  : (data.annotationsByAttachment.get(att.itemId) ?? []),
              )
            : [];
          return {
            itemId: item.itemId,
            key: item.key,
            libraryId: item.libraryId,
            source,
            createdAt: item.dateAdded,
            collectionIds: item.collectionIds,
            attachment,
            missingAttachmentCount: includeAttachments
              ? allAtts.filter((file) => file.missing).length
              : 0,
            annotations,
            secondaryAnnotations,
            additionalAttachments: includeAttachments
              ? allAtts.filter(
                  (att) =>
                    att.itemId !== attachment?.itemId &&
                    !att.missing &&
                    att.localPath,
                )
              : [],
            notes: includeNotes
              ? (data.childNotesByParent.get(item.itemId) ?? [])
              : [],
          };
        });

        for (const sa of plan.standaloneAtts) {
          const stem = (
            sa.attachment.title ??
            sa.attachment.localPath?.split(/[\\/]/).at(-1) ??
            'Untitled'
          ).replace(/\.(?:pdf|epub|html?)$/i, '');
          const embeddedNote = includeNotes
            ? data.embeddedNotesByAttachment.get(sa.attachment.itemId)
            : undefined;
          items.push({
            itemId: sa.itemId,
            key: sa.key,
            libraryId: sa.libraryId,
            source: {
              type:
                sa.attachment.kind === 'epub'
                  ? 'book'
                  : sa.attachment.kind === 'snapshot'
                    ? 'webpage'
                    : 'misc',
              title: stem || 'Untitled',
              authors: [],
              ...(sa.attachment.sourceUrl
                ? { url: sa.attachment.sourceUrl }
                : {}),
              tags: tagsByItem.get(sa.itemId) ?? [],
            },
            createdAt: sa.attachment.dateAdded,
            collectionIds: sa.collectionIds.filter((id) =>
              plan.selectedCollectionIds.has(id),
            ),
            attachment: sa.attachment,
            missingAttachmentCount: 0,
            annotations: includeHighlights
              ? (data.annotationsByAttachment.get(sa.attachment.itemId) ?? [])
              : [],
            secondaryAnnotations: [],
            notes: embeddedNote ? [embeddedNote] : [],
          });
        }

        return {
          libraryId: plan.lib.libraryId,
          type: plan.lib.type,
          name: plan.lib.name,
          collections: plan.collections,
          items,
          standaloneNotes: plan.standaloneNotes,
        };
      });

      return { installation, libraries };
    },
    snapshot,
  );
}
