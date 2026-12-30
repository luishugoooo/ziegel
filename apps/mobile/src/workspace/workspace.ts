import type { ChangeSet } from '@codemirror/state';
import {
  type CanvasFile,
  type CanvasHighlightItem,
  type CanvasOp,
  type CanvasPaper,
  type CanvasViewport,
  computeNextHighlightPlacement,
} from '@ziegel/canvas';
import { applyChangesToLoroText } from '@ziegel/editor/loro';
import { noteHeading, noteLinkId } from '@ziegel/editor/markdown/syntax';
import {
  assertDeletableHighlight,
  assertValidHighlight,
  canEmbedHighlight,
  highlightEmbedInsertion,
  isLegalFilenameSegment,
  type NoteSummary,
  noteFromSourceMarkdown,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  WORKSPACE_FORMAT_VERSION,
} from '@ziegel/shared';
import {
  CanvasCrdtDoc,
  isSupportedAppSchema,
  type ManifestEntry,
  MetaCrdtDoc,
  type OutboxEntry,
  projectMetadata,
  SyncClient,
  type SyncState,
  TextCrdtDoc,
  validateOutboxEntry,
  type WorkspaceProjection,
} from '@ziegel/sync-core';
import { META_DOC_ID, type WorkspaceRole } from '@ziegel-app/sync-protocol';
import type { Device, Imported, Session } from '../api';
import { Storage } from './storage';

export interface WorkspaceRef {
  id: string;
  name: string;
  role?: WorkspaceRole;
}
export type Position = { page: number; at: number; fraction?: number };
export type Pin = 'all' | `collection:${string}` | `source:${string}`;
export function accountKey(session: Session) {
  return JSON.stringify([session.origin, session.user.id]);
}
export function collectionTree(
  data: WorkspaceProjection['workspace'],
  id: string,
) {
  const ids = new Set([id]);
  // The shared projection returns parents before children.
  for (const c of data.collections)
    if (c.parentId && ids.has(c.parentId)) ids.add(c.id);
  return ids;
}
export function pdfFiles(source: SourceItem) {
  return sourceAttachments(source).filter((file) => file.kind === 'pdf');
}
export function pinnedSources(projection: WorkspaceProjection, pins: Pin[]) {
  const ids = new Set<string>();
  for (const pin of pins)
    if (pin.startsWith('collection:'))
      for (const id of collectionTree(projection.workspace, pin.slice(11)))
        ids.add(id);
  return projection.workspace.sources.filter(
    (s) =>
      pdfFiles(s).length > 0 &&
      (pins.includes('all') ||
        pins.includes(`source:${s.id}`) ||
        s.collectionIds.some((id) => ids.has(id))),
  );
}
const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
type Doc = TextCrdtDoc | CanvasCrdtDoc | MetaCrdtDoc;
export type CanvasUpdateSource = 'local' | 'remote';

function sanitizeCanvasStem(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, '');
  if (cleaned && isLegalFilenameSegment(`${cleaned}.zcanvas`)) return cleaned;
  return 'Untitled';
}

export class Workspace {
  readonly storage: Storage;
  readonly scope: string;
  readonly notes = new Map<string, TextCrdtDoc>();
  readonly canvases = new Map<string, CanvasCrdtDoc>();
  noteImages = new Map<string, string>();
  pageLabels = new Map<string, string[] | null>();
  setPageLabels(hash: string, labels: string[] | null) {
    if (!labels || this.pageLabels.has(hash) || this.closed) return;
    this.pageLabels = new Map(this.pageLabels).set(hash, labels);
    this.changed();
  }
  private readonly noteHeaders = new Map<
    string,
    { title?: string; linkId?: string }
  >();
  private summaries?: NoteSummary[];
  private readonly noteListeners = new Set<
    (id: string, value: string) => void
  >();
  private readonly canvasListeners = new Set<
    (id: string, file: CanvasFile, source: CanvasUpdateSource) => void
  >();
  private meta = new MetaCrdtDoc();
  projection?: WorkspaceProjection;
  private client?: SyncClient;
  state: SyncState = { status: 'idle' };
  role: WorkspaceRole;
  private loading = new Map<string, Promise<void>>();
  private noteIds = new Set<string>();
  private canvasIds = new Set<string>();
  private activeId?: string;
  private activeCanvasId?: string;
  private canvasHolds = new Map<string, number>();
  private canvasViewports = new Map<
    string,
    () => Promise<CanvasViewport | undefined>
  >();
  private finishingCanvases = new Set<Promise<void>>();
  registerCanvasViewport(
    id: string,
    provider: () => Promise<CanvasViewport | undefined>,
  ) {
    this.canvasViewports.set(id, provider);
    return () => {
      if (this.canvasViewports.get(id) === provider) {
        this.canvasViewports.delete(id);
      }
    };
  }
  finishCanvasSession(task: Promise<void>) {
    this.finishingCanvases.add(task);
    void task
      .catch((error) => this.fail(error))
      .finally(() => this.finishingCanvases.delete(task));
  }
  async drainCanvasSessions() {
    while (this.finishingCanvases.size)
      await Promise.all(this.finishingCanvases);
    if (this.saving && !this.writeError) {
      await new Promise<void>((resolve) => {
        const unsubscribe = this.subscribe(() => {
          if (!this.saving || this.writeError) {
            unsubscribe();
            resolve();
          }
        });
      });
    }
  }
  // A text index supports search, backlinks and note titles without keeping
  // one live WASM replica per result. Populate it only for note workflows.
  private catalog = new Map<string, string>();
  private catalogRequested = false;
  private catalogTask?: Promise<void>;
  private queued = new Set<string>();
  private catchingUp = new Set<string>();
  private tails = new Map<string, Uint8Array[]>();
  private pendingTails?: Map<string, Uint8Array[]>;
  private pendingUpdates?: OutboxEntry[];
  private closed = false;
  private writes: (() => Promise<void>)[] = [];
  private writing = false;
  writeError = '';
  error = '';
  pins: Pin[] = [];
  positions: Record<string, Position> = {};
  private fetched = new Set<string>();
  private pinList: string[] = [];
  private pinning = false;
  pinError = '';
  get saving() {
    return this.writes.length > 0;
  }
  get downloading() {
    return this.pinning;
  }
  get writable() {
    return (
      Boolean(this.projection) &&
      this.role !== 'viewer' &&
      !['revoked', 'fenced-update-required', 'failed'].includes(
        this.state.status,
      ) &&
      !this.writeError
    );
  }
  constructor(
    readonly ref: WorkspaceRef,
    readonly session: Session | null,
    private device: Pick<
      Device,
      'read' | 'rows' | 'write' | 'ensure' | 'setPins' | 'socket' | 'upload'
    >,
    private readonly notify: () => void = () => {},
  ) {
    this.scope = JSON.stringify([
      session ? accountKey(session) : 'local',
      ref.id,
    ]);
    this.role = ref.role ?? 'owner';
    this.storage = new Storage(device, this.scope, () => this.changed());
  }
  private observers = new Set<(workspace: Workspace) => void>();
  subscribe(run: (workspace: Workspace) => void) {
    this.observers.add(run);
    run(this);
    return () => {
      this.observers.delete(run);
    };
  }
  private changed() {
    this.notify();
    for (const run of this.observers) run(this);
  }
  async open(create = false) {
    const id = this.ref.id;
    const prefs = new Map(await this.device.rows(this.scope));
    this.pins = JSON.parse(prefs.get('pins') ?? '[]');
    this.positions = JSON.parse(prefs.get('positions') ?? '{}');
    this.role = (prefs.get('role') as WorkspaceRole | null) ?? this.role;
    if (this.ref.role === 'viewer') this.role = 'viewer';
    await this.storage.init();
    const record = await this.storage.loadDocument(id, META_DOC_ID);
    if (create && !record && !this.session) {
      const date = now();
      this.meta.free();
      this.meta = MetaCrdtDoc.bootstrap(
        {
          meta: {
            id,
            name: this.ref.name,
            version: WORKSPACE_FORMAT_VERSION,
            createdAt: date,
            updatedAt: date,
          },
          collections: [],
          noteCollections: [],
          noteCollectionIds: {},
          sources: [],
        },
        ['notes', 'sources'].map((path) => ({
          path,
          kind: 'folder',
          docId: uid(),
        })),
      );
      await this.storage.saveDocument(id, META_DOC_ID, {
        seq: 0,
        snapshot: this.meta.exportSnapshot(),
      });
    } else if (record || this.storage.pending.size) {
      this.restore(this.meta, record);
    } else if (!this.session)
      throw new Error('Local workspace data is missing.');
    if (this.closed) return;
    if (this.session) {
      const clientId = prefs.get('client') ?? uid();
      if (!prefs.has('client'))
        await this.device.write(this.scope, [['client', clientId]]);
      this.client = new SyncClient({
        workspaceId: id,
        clientId,
        appVersion: '0.1.0',
        storage: this.storage,
        openSocket: async (workspace, signal) => {
          const url = await this.device.socket(workspace);
          signal.throwIfAborted();
          return new WebSocket(url);
        },
        onState: (state) => {
          this.state = state;
          if (state.status === 'ready') {
            this.error = '';
            this.role = state.role;
            this.preference('role', this.role);
            void this.fetchPins();
            if (this.catalogRequested) this.queueCatalogSync();
          } else if (state.status === 'revoked') {
            this.role = 'viewer';
            this.preference('role', 'viewer');
          }
          this.changed();
        },
        onError: (error) => this.fail(error),
        prepareSend: async (entry, signal) => {
          for (const hash of entry.blobIds ?? []) {
            signal.throwIfAborted();
            await this.device.upload(id, hash);
          }
        },
        onDocument: (key, snapshot, recovery) => {
          if (this.closed) return;
          if (key === META_DOC_ID) {
            this.meta.import(snapshot);
            try {
              this.refresh();
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : String(error);
              this.projection = undefined;
              this.client?.stop();
              const versionMismatch =
                !isSupportedAppSchema(this.meta.appSchemaVersion) ||
                this.meta.meta.get('version') !== WORKSPACE_FORMAT_VERSION;
              this.state = {
                status: versionMismatch ? 'fenced-update-required' : 'failed',
                reason,
              };
              this.fail(error);
            }
          } else {
            this.catchingUp.delete(key);
            if (this.noteIds.has(key)) {
              const existing = this.notes.get(key);
              const note = existing ?? new TextCrdtDoc(key);
              try {
                note.import(snapshot);
                if (recovery) note.import(recovery);
                // Local operations may still be waiting for acknowledgement.
                if (!existing)
                  for (const entry of this.storage.pending.values())
                    if (entry.docId === key) note.import(entry.payload);
                if (key === this.activeId || existing) this.receiveNote(note);
                else this.indexNote(key, note.text.toString());
              } finally {
                if (!this.notes.has(key)) note.free();
              }
              this.changed();
            } else if (this.canvasIds.has(key)) {
              const existing = this.canvases.get(key);
              const canvas = existing ?? new CanvasCrdtDoc(key);
              try {
                canvas.import(snapshot);
                if (recovery) canvas.import(recovery);
                if (!existing)
                  for (const entry of this.storage.pending.values())
                    if (entry.docId === key) canvas.import(entry.payload);
                if (
                  key === this.activeCanvasId ||
                  existing ||
                  this.canvasHolds.has(key)
                ) {
                  this.receiveCanvas(canvas, 'remote');
                }
              } finally {
                if (!this.canvases.has(key)) canvas.free();
              }
              this.changed();
            }
            if (
              key !== this.activeId &&
              key !== this.activeCanvasId &&
              !this.canvasHolds.has(key)
            )
              void this.client?.unsubscribe(key);
            this.pumpCatalog();
          }
        },
      });
    }
    if (record || this.storage.pending.size || (create && !this.session))
      this.refresh();
    if (!this.closed) this.client?.start();
  }
  private restore(
    doc: Doc,
    record?: Awaited<ReturnType<Storage['loadDocument']>>,
  ) {
    if (record) {
      doc.import(record.snapshot);
      if (record.recoverySnapshot) doc.import(record.recoverySnapshot);
    }
    for (const entry of this.storage.pending.values())
      if (entry.docId === doc.docId) doc.import(entry.payload);
  }
  private refresh() {
    this.projection = projectMetadata(this.meta);
    this.cachedNotes = undefined;
    const images = new Map<string, string>();
    for (const entry of this.projection.entries) {
      if (entry.kind === 'blob' && entry.path.startsWith('notes/assets/'))
        images.set(entry.path, entry.blobId);
    }
    if (
      images.size !== this.noteImages.size ||
      [...images].some(([path, hash]) => this.noteImages.get(path) !== hash)
    )
      this.noteImages = images;
    this.summaries = undefined;
    const previous = this.noteIds;
    this.noteIds = new Set(this.noteEntries.map((e) => e.docId));
    for (const id of previous) {
      if (this.noteIds.has(id)) continue;
      this.queued.delete(id);
      this.catchingUp.delete(id);
      this.catalog.delete(id);
      this.noteHeaders.delete(id);
      if (this.activeId === id) this.activeId = undefined;
      this.release(id);
    }
    const previousCanvases = this.canvasIds;
    this.canvasIds = new Set(this.canvasEntries.map((e) => e.docId));
    for (const id of previousCanvases) {
      if (this.canvasIds.has(id)) continue;
      if (this.activeCanvasId === id) this.activeCanvasId = undefined;
      this.releaseCanvas(id);
    }
    if (this.catalogRequested) {
      for (const id of this.noteIds) if (!previous.has(id)) this.queued.add(id);
      this.pumpCatalog();
      void this.ensureCatalog();
    }
    void this.fetchPins();
    this.changed();
  }
  private cachedNotes?: WorkspaceProjection['entries'];
  get noteEntries() {
    if (!this.projection) return [];
    this.cachedNotes ??= this.projection.entries.filter(
      (e) =>
        e.kind === 'text' &&
        e.path.startsWith('notes/') &&
        e.path.toLowerCase().endsWith('.md'),
    );
    return this.cachedNotes;
  }
  get canvasEntries() {
    return (
      this.projection?.entries.filter(
        (e) =>
          e.kind === 'canvas' &&
          e.path.startsWith('notes/') &&
          e.path.toLowerCase().endsWith('.zcanvas'),
      ) ?? []
    );
  }
  get allNoteEntries() {
    return [...this.noteEntries, ...this.canvasEntries].sort((a, b) =>
      this.entryTitle(a).localeCompare(this.entryTitle(b)),
    );
  }
  pdfIndexBlob(hash: string) {
    return this.closed ? undefined : this.meta.pdfIndexBlob(hash);
  }

  isCanvas(docId: string) {
    return this.canvasIds.has(docId);
  }
  canvasTitle({ name }: Pick<ManifestEntry, 'name'>) {
    return name.replace(/\.zcanvas$/i, '');
  }
  entryTitle(entry: ManifestEntry) {
    return entry.kind === 'canvas'
      ? this.canvasTitle(entry)
      : this.noteTitle(entry);
  }
  noteTitle({ docId, name }: ManifestEntry) {
    return this.noteHeaders.get(docId)?.title || name.replace(/\.md$/i, '');
  }
  get noteSummaries() {
    this.summaries ??= this.noteEntries.map((entry) => {
      const { docId, name, path } = entry;
      return {
        name: name.replace(/\.md$/i, ''),
        path,
        title: this.noteTitle(entry),
        linkId: this.noteHeaders.get(docId)?.linkId,
        updatedAt: '',
        collectionIds: this.projection?.workspace.noteCollectionIds[path] ?? [],
      };
    });
    return this.summaries;
  }
  private indexNote(id: string, value: string) {
    this.catalog.set(id, value);
    const title = noteHeading(value);
    const linkId = noteLinkId(value);
    const previous = this.noteHeaders.get(id);
    if (previous?.title === title && previous?.linkId === linkId) return;
    this.noteHeaders.set(id, { title, linkId });
    this.summaries = undefined;
  }
  // Apply incoming changes before the next input event can use stale offsets.
  private receiveNote(doc: TextCrdtDoc) {
    this.notes.set(doc.docId, doc);
    const value = doc.text.toString();
    this.indexNote(doc.docId, value);
    for (const listener of this.noteListeners) listener(doc.docId, value);
  }
  watchNote(id: string, update: (value: string) => void) {
    const listener = (key: string, value: string) => {
      if (key === id) update(value);
    };
    this.noteListeners.add(listener);
    return () => this.noteListeners.delete(listener);
  }
  private receiveCanvas(doc: CanvasCrdtDoc, source: CanvasUpdateSource) {
    this.canvases.set(doc.docId, doc);
    const file = doc.toCanvasFile();
    for (const listener of this.canvasListeners)
      listener(doc.docId, file, source);
  }
  watchCanvas(
    id: string,
    update: (file: CanvasFile, source: CanvasUpdateSource) => void,
  ) {
    const listener = (
      key: string,
      file: CanvasFile,
      source: CanvasUpdateSource,
    ) => {
      if (key === id) update(file, source);
    };
    this.canvasListeners.add(listener);
    return () => this.canvasListeners.delete(listener);
  }
  noteText(id: string) {
    return this.catalog.get(id);
  }

  private queueCatalogSync() {
    for (const id of this.noteIds)
      if (id !== this.activeId && !this.catchingUp.has(id)) this.queued.add(id);
    this.pumpCatalog();
  }
  private pumpCatalog() {
    if (!this.client || this.closed || this.state.status !== 'ready') return;
    for (const id of this.queued) {
      if (this.catchingUp.size >= 2) return;
      this.queued.delete(id);
      if (id === this.activeId || !this.noteIds.has(id)) continue;
      this.catchingUp.add(id);
      void this.client.subscribe(id);
    }
  }

  prepareCatalog() {
    if (this.closed) return Promise.resolve();
    this.catalogRequested = true;
    if (this.client) this.queueCatalogSync();
    return this.ensureCatalog();
  }
  private ensureCatalog() {
    if (!this.catalogTask)
      this.catalogTask = this.scanCatalog()
        .catch((error) => this.fail(error))
        .finally(() => {
          this.catalogTask = undefined;
        });
    return this.catalogTask;
  }
  private async scanCatalog() {
    let count = 0;
    for (const id of this.noteIds) {
      if (this.closed) return;
      if (this.catalog.has(id)) continue;
      await this.loadNote(id);
      if (++count % 16 === 0) {
        this.changed();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    if (count && !this.closed) this.changed();
  }
  async openNote(id: string) {
    if (this.closed || !this.noteIds.has(id))
      throw new Error('Note unavailable.');
    if (this.activeId && this.activeId !== id) this.release(this.activeId);
    this.activeId = id;
    this.queued.delete(id);
    this.catchingUp.delete(id);
    this.pumpCatalog();
    await this.loadNote(id);
    if (this.closed || this.activeId !== id) return;
    // A catalog read can finish just before the request to promote it.
    if (!this.notes.has(id) && this.catalog.has(id)) await this.loadNote(id);
    if (this.closed || this.activeId !== id) return;
    await this.client?.subscribe(id, { priority: true });
    this.changed();
  }
  closeNote(id: string) {
    if (this.activeId !== id) return;
    this.activeId = undefined;
    this.release(id);
  }
  async openCanvas(id: string) {
    if (this.closed || !this.canvasIds.has(id))
      throw new Error('Canvas unavailable.');
    if (this.activeCanvasId && this.activeCanvasId !== id)
      this.releaseCanvas(this.activeCanvasId);
    this.activeCanvasId = id;
    await this.loadCanvas(id);
    if (this.closed || this.activeCanvasId !== id) return;
    await this.client?.subscribe(id, { priority: true });
    this.changed();
  }
  closeCanvas(id: string) {
    if (this.activeCanvasId !== id) return;
    this.activeCanvasId = undefined;
    this.releaseCanvas(id);
  }
  // Native teardown and background embeds can outlive the active pane.
  holdCanvas(id: string) {
    this.canvasHolds.set(id, (this.canvasHolds.get(id) ?? 0) + 1);
    return () => {
      const remaining = (this.canvasHolds.get(id) ?? 1) - 1;
      if (remaining > 0) this.canvasHolds.set(id, remaining);
      else {
        this.canvasHolds.delete(id);
        if (id !== this.activeCanvasId) this.releaseCanvas(id);
      }
    };
  }
  private releaseCanvas(id: string) {
    if (this.canvasHolds.has(id) && this.canvasIds.has(id)) return;
    if (!this.closed) void this.client?.unsubscribe(id);
    if (this.saving && this.canvasIds.has(id)) return;
    this.canvases.get(id)?.free();
    this.canvases.delete(id);
    this.tails.delete(id);
  }
  private loadCanvas(id: string): Promise<void> {
    if (this.canvases.has(id)) return Promise.resolve();
    const key = `canvas:${id}`;
    const existing = this.loading.get(key);
    if (existing) return existing;
    const pending = this.restoreCanvas(id).finally(() =>
      this.loading.delete(key),
    );
    this.loading.set(key, pending);
    return pending;
  }
  private async restoreCanvas(id: string, retain = false) {
    const [record, tail] = await Promise.all([
      this.storage.loadDocument(this.ref.id, id),
      this.session ? [] : this.storage.loadTail(id),
    ]);
    if (this.closed || !this.canvasIds.has(id) || this.canvases.has(id)) return;
    if (
      !record &&
      ![...this.storage.pending.values()].some((e) => e.docId === id)
    )
      return;
    const doc = new CanvasCrdtDoc(id);
    try {
      this.restore(doc, record);
      for (const update of tail) doc.import(update);
      if (retain || this.activeCanvasId === id) {
        this.tails.set(id, tail);
        this.receiveCanvas(doc, 'remote');
      }
    } finally {
      if (!this.canvases.has(id)) doc.free();
    }
  }
  private release(id: string) {
    if (!this.closed) void this.client?.unsubscribe(id);
    if (this.saving && this.noteIds.has(id)) return;
    this.notes.get(id)?.free();
    this.notes.delete(id);
    this.tails.delete(id);
  }
  private loadNote(id: string): Promise<void> {
    if (this.notes.has(id)) return Promise.resolve();
    const existing = this.loading.get(id);
    if (existing) return existing;
    const pending = this.restoreNote(id).finally(() => this.loading.delete(id));
    this.loading.set(id, pending);
    return pending;
  }
  private async restoreNote(id: string, retain = false) {
    const [record, tail] = await Promise.all([
      this.storage.loadDocument(this.ref.id, id),
      this.session ? [] : this.storage.loadTail(id),
    ]);
    if (this.closed || !this.noteIds.has(id) || this.notes.has(id)) return;
    if (
      !record &&
      ![...this.storage.pending.values()].some((e) => e.docId === id)
    )
      return;
    const doc = new TextCrdtDoc(id);
    try {
      this.restore(doc, record);
      for (const update of tail) doc.import(update);
      if (retain || this.activeId === id) {
        this.tails.set(id, tail);
        this.receiveNote(doc);
      } else if (!this.catalog.has(id)) this.indexNote(id, doc.text.toString());
    } finally {
      if (!this.notes.has(id)) doc.free();
    }
  }
  fail(error: unknown) {
    this.error = error instanceof Error ? error.message : String(error);
    this.changed();
  }
  close() {
    if (this.saving || this.canvasHolds.size || this.finishingCanvases.size)
      throw new Error('Wait for local changes to save.');
    this.closed = true;
    this.client?.stop();
    this.catalog.clear();
    this.tails.clear();
    this.meta.free();
    for (const note of this.notes.values()) note.free();
    this.notes.clear();
    for (const canvas of this.canvases.values()) canvas.free();
    this.canvases.clear();
  }
  private preference(key: string, value: string) {
    void this.device
      .write(this.scope, [[key, value]])
      .catch((e) => this.fail(e));
  }
  position(hash: string, page: number, fraction = 0) {
    this.positions = {
      ...this.positions,
      [hash]: { page, fraction, at: Date.now() },
    };
    this.preference('positions', JSON.stringify(this.positions));
  }
  togglePin(pin: Pin) {
    this.pins = this.pins.includes(pin)
      ? this.pins.filter((item) => item !== pin)
      : [...this.pins, pin];
    this.preference('pins', JSON.stringify(this.pins));
    void this.fetchPins();
    this.changed();
  }
  async fetchPins() {
    if (!this.session || !this.projection) return;
    const hashes = [
      ...new Set(
        pinnedSources(this.projection, this.pins)
          .flatMap(pdfFiles)
          .map((file) => file.sha256),
      ),
    ];
    if (
      hashes.length !== this.pinList.length ||
      hashes.some((value, i) => value !== this.pinList[i])
    ) {
      this.pinList = hashes;
      this.fetched = new Set(hashes.filter((hash) => this.fetched.has(hash)));
      try {
        await this.device.setPins(this.scope, hashes);
      } catch (error) {
        this.pinList = [];
        this.fail(error);
        return;
      }
    }
    if (this.pinning) return;
    this.pinError = '';
    const todo = this.pinList.filter((hash) => !this.fetched.has(hash));
    if (!todo.length) {
      this.changed();
      return;
    }
    this.pinning = true;
    this.changed();
    const active = this.pinList;
    try {
      for (const hash of todo) {
        if (this.closed || active !== this.pinList) break;
        try {
          await this.device.ensure(this.ref.id, hash);
          if (this.pinList.includes(hash)) this.fetched.add(hash);
        } catch {
          this.pinError = 'Some pinned PDFs are unavailable. Tap to retry.';
        }
      }
    } finally {
      this.pinning = false;
      if (!this.closed && active !== this.pinList) void this.fetchPins();
      this.changed();
    }
  }
  private async flush() {
    if (this.writing) return;
    this.writing = true;
    // Coalesce a burst in this turn, and edits arriving during a native write.
    // Do not wait on a debounce timer before making changes durable.
    await Promise.resolve();
    try {
      while (this.writes.length) {
        await this.writes[0]();
        this.writes.shift();
        void this.client?.outboxChanged();
      }
    } catch (error) {
      this.writeError = `Changes unsaved. Tap to retry. ${String(error)}`;
    } finally {
      this.writing = false;
      if (!this.saving) {
        for (const id of this.notes.keys())
          if (id !== this.activeId) this.release(id);
        for (const id of this.canvases.keys())
          if (id !== this.activeCanvasId) this.releaseCanvas(id);
      }
      this.changed();
    }
  }
  retry() {
    this.writeError = '';
    void this.flush();
  }
  // Capture all deltas synchronously before yielding to a remote frame.
  private edit(
    docs: Doc[],
    apply: () => void,
    blobIds?: string[],
    publish?: () => void,
  ) {
    if (!this.writable || this.closed)
      throw new Error('This workspace is read only.');
    const alreadySaving = this.saving;
    const versions = docs.map((d) => d.versionVector());
    try {
      apply();
      if (this.session) {
        const batch = docs.flatMap((doc, i) => {
          const after = doc.versionVector();
          try {
            if (after.compare(versions[i]) === 0) return [];
          } finally {
            after.free();
          }
          const entry = {
            docId: doc.docId,
            clientOpId: uid(),
            payload: doc.exportUpdates(versions[i]),
            blobIds: doc === this.meta ? blobIds : undefined,
          };
          validateOutboxEntry(entry);
          return [entry];
        });
        if (!this.pendingUpdates) {
          const updates: OutboxEntry[] = [];
          this.pendingUpdates = updates;
          this.writes.push(() => {
            if (this.pendingUpdates === updates)
              this.pendingUpdates = undefined;
            return this.storage.appendOutboxBatch(this.ref.id, updates);
          });
        }
        this.pendingUpdates.push(...batch);
      } else if (
        docs.length === 1 &&
        (docs[0] instanceof TextCrdtDoc || docs[0] instanceof CanvasCrdtDoc)
      ) {
        const doc = docs[0],
          id = doc.docId;
        const tail = [
          ...(this.tails.get(id) ?? []),
          doc.exportUpdates(versions[0]),
        ];
        // Bound both replay time and journal size, including a large paste.
        if (
          tail.length >= 64 ||
          tail.reduce((bytes, update) => bytes + update.byteLength, 0) >
            64 * 1024
        ) {
          const snapshot = doc.exportSnapshot();
          this.tails.delete(id);
          this.pendingTails = undefined;
          this.writes.push(() =>
            this.storage.saveLocal([{ seq: 0, snapshot }], [id], id),
          );
        } else {
          this.tails.set(id, tail);
          if (!this.pendingTails) {
            const tails = new Map<string, Uint8Array[]>();
            this.pendingTails = tails;
            this.writes.push(() => {
              if (this.pendingTails === tails) this.pendingTails = undefined;
              return this.storage.saveTails(tails);
            });
          }
          this.pendingTails.set(id, tail);
        }
      } else {
        // Manifest and newly created documents stay in one atomic write.
        const records = docs.map((doc) => ({
          seq: 0,
          snapshot: doc.exportSnapshot(),
        }));
        const ids = docs.map((doc) => doc.docId);
        this.pendingTails = undefined;
        this.writes.push(() => this.storage.saveLocal(records, ids));
      }
    } catch (error) {
      // Only reconstruct on failure. Forking at the pre-edit version preserves
      // earlier queued changes and removes the rejected ops from the log.
      for (const [i, doc] of docs.entries()) {
        // A newly created document hasn't been published and can just be discarded.
        if (doc instanceof TextCrdtDoc && !this.notes.has(doc.docId)) continue;
        if (doc instanceof CanvasCrdtDoc && !this.canvases.has(doc.docId))
          continue;
        const before = doc.loro.forkAt(doc.loro.vvToFrontiers(versions[i]));
        try {
          const restored =
            doc instanceof MetaCrdtDoc
              ? new MetaCrdtDoc()
              : doc instanceof CanvasCrdtDoc
                ? new CanvasCrdtDoc(doc.docId)
                : new TextCrdtDoc(doc.docId);
          try {
            restored.loro.import(before.export({ mode: 'snapshot' }));
          } catch (restoreError) {
            restored.free();
            throw restoreError;
          }
          if (restored instanceof MetaCrdtDoc) this.meta = restored;
          else if (restored instanceof CanvasCrdtDoc) {
            this.canvases.set(doc.docId, restored);
            this.receiveCanvas(restored, 'remote');
          } else this.notes.set(doc.docId, restored);
          doc.free();
        } finally {
          before.free();
        }
      }
      // Publish replacement replicas. The caller reports the failure once.
      this.changed();
      throw error;
    } finally {
      for (const version of versions) version.free();
    }
    publish?.();
    if (docs.includes(this.meta)) this.refresh();
    else if (!alreadySaving) this.changed();
    void this.flush();
  }
  private addFile(
    root: 'notes' | 'sources',
    entry: ManifestEntry,
    folder?: string,
  ) {
    const parent = this.meta.ensureManifestFolder(root, folder);
    this.meta.createManifestEntry(entry, parent);
  }
  importNoteImage(file: Imported) {
    const existing = this.projection?.entries.find(
      (entry) =>
        entry.kind === 'blob' &&
        entry.blobId === file.hash &&
        /^notes\/assets\/[a-z0-9_-]+\.png$/i.test(entry.path),
    );
    if (existing) return existing.path;
    const name = `${uid()}.png`;
    this.edit([this.meta], () => {
      this.addFile(
        'notes',
        {
          kind: 'blob',
          docId: uid(),
          name,
          blobId: file.hash,
          sizeBytes: file.size,
        },
        'assets',
      );
    }, [file.hash]);
    return `notes/assets/${name}`;
  }
  importPdf(file: Imported, collection?: string) {
    const existing = this.projection?.workspace.sources.find(
      (s) => sourceAttachment(s, file.hash)?.kind === 'pdf',
    );
    if (existing) return existing.id;
    const id = uid(),
      docId = uid(),
      date = now();
    this.edit([this.meta], () => {
      this.addFile('sources', {
        kind: 'blob',
        docId,
        name: `${id}.pdf`,
        blobId: file.hash,
        sizeBytes: file.size,
      });
      this.meta.setSource(
        {
          id,
          attachments: [
            {
              kind: 'pdf',
              path: `sources/${id}.pdf`,
              name: file.name,
              sha256: file.hash,
            },
          ],
          title: file.name.replace(/\.pdf$/i, ''),
          type: 'article',
          citekey: `paper${id.slice(0, 8)}`,
          authors: [],
          tags: [],
          createdAt: date,
          updatedAt: date,
        },
        docId,
      );
      if (collection) this.meta.setSourceMembership(id, collection, true);
    }, [file.hash]);
    return id;
  }
  updateSource(
    source: SourceItem,
    fields: Pick<SourceItem, 'title' | 'authors' | 'year'>,
    collections: string[],
  ) {
    const { collectionIds } = source;
    this.edit([this.meta], () => {
      // Only edit bibliographic fields. The primary file and the other
      // attachments are separate registers and may have changed remotely.
      const changes: Record<string, unknown> = { updatedAt: now() };
      if (fields.title !== source.title) changes.title = fields.title;
      if (fields.authors !== source.authors) changes.authors = fields.authors;
      if (fields.year !== source.year)
        changes.year = fields.year ? fields.year : undefined;
      this.meta.updateSourceFields(source.id, changes);
      this.meta.setSourceMemberships(source.id, collectionIds, collections);
    });
  }
  collection(name: string) {
    const id = uid();
    this.edit([this.meta], () =>
      this.meta.createCollection('collections', { id, name, createdAt: now() }),
    );
    return id;
  }
  createNote(
    title: string,
    from?: { source: SourceItem; citation: boolean; highlights: boolean },
  ) {
    const doc = new TextCrdtDoc(uid());
    const markdown = from
      ? noteFromSourceMarkdown(from.source, {
          title,
          citation: from.citation,
          highlights: from.highlights,
        })
      : `# ${title}\n\n`;
    try {
      this.edit(
        [this.meta, doc],
        () => {
          this.addFile('notes', {
            kind: 'text',
            name: `${doc.docId}.md`,
            docId: doc.docId,
          });
          doc.markInitialized();
          doc.text.insert(0, markdown);
        },
        undefined,
        () => {
          if (this.activeId) this.release(this.activeId);
          this.activeId = doc.docId;
          this.notes.set(doc.docId, doc);
          this.indexNote(doc.docId, markdown);
          void this.client?.subscribe(doc.docId);
        },
      );
    } catch (error) {
      if (!this.notes.has(doc.docId)) doc.free();
      throw error;
    }
    return doc.docId;
  }
  createCanvas(title: string, paper: CanvasPaper = 'dots') {
    const doc = new CanvasCrdtDoc(uid());
    const stem = sanitizeCanvasStem(title);
    const taken = new Set(
      this.canvasEntries.map((entry) => entry.name.toLowerCase()),
    );
    let filename = `${stem}.zcanvas`;
    let suffix = 2;
    while (taken.has(filename.toLowerCase())) {
      filename = `${stem} ${suffix++}.zcanvas`;
    }
    try {
      this.edit(
        [this.meta, doc],
        () => {
          this.addFile('notes', {
            kind: 'canvas',
            name: filename,
            docId: doc.docId,
          });
          doc.markInitialized({ id: doc.docId, paper });
        },
        undefined,
        () => {
          if (this.activeCanvasId) this.releaseCanvas(this.activeCanvasId);
          this.activeCanvasId = doc.docId;
          this.canvases.set(doc.docId, doc);
          this.receiveCanvas(doc, 'local');
          void this.client?.subscribe(doc.docId);
        },
      );
    } catch (error) {
      if (!this.canvases.has(doc.docId)) doc.free();
      throw error;
    }
    return doc.docId;
  }
  editCanvas(
    id: string,
    ops: readonly CanvasOp[],
    source: CanvasUpdateSource = 'local',
  ) {
    const doc = this.canvases.get(id);
    if (!doc) throw new Error('Canvas unavailable.');
    if (!ops.length) return;
    this.edit(
      [doc],
      () => doc.applyOps(ops),
      undefined,
      () => this.receiveCanvas(doc, source),
    );
  }
  async embedHighlightInCanvas(
    id: string,
    h: SourceHighlight,
    signalOrOptions?:
      | AbortSignal
      | { signal?: AbortSignal; viewport?: CanvasViewport },
  ): Promise<CanvasHighlightItem> {
    const signal =
      signalOrOptions && 'aborted' in signalOrOptions
        ? signalOrOptions
        : signalOrOptions?.signal;
    const explicitViewport =
      signalOrOptions && !('aborted' in signalOrOptions)
        ? signalOrOptions.viewport
        : undefined;
    const release = this.holdCanvas(id);
    try {
      if (!this.canvases.has(id)) await this.restoreCanvas(id, true);
      // A manifest entry can arrive before this device has ever opened the
      // canvas. Fetch it without displacing the active editor.
      if (
        !this.canvases.has(id) &&
        this.canvasIds.has(id) &&
        this.client &&
        this.state.status === 'ready'
      ) {
        signal?.throwIfAborted();
        const client = this.client;
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: unknown) => {
            clearTimeout(timer);
            unsubscribe();
            signal?.removeEventListener('abort', abort);
            if (error) reject(error);
            else resolve();
          };
          const abort = () => finish(new Error('Cancelled'));
          const unsubscribe = this.watchCanvas(id, () => finish());
          const timer = setTimeout(
            () => finish(new Error('Canvas unavailable.')),
            15000,
          );
          signal?.addEventListener('abort', abort, { once: true });
          void client.subscribe(id, { priority: true }).catch(finish);
        });
      }
      signal?.throwIfAborted();
      let viewport = explicitViewport;
      if (!viewport) {
        const provider = this.canvasViewports.get(id);
        if (provider) {
          viewport = await provider().catch(() => undefined);
          signal?.throwIfAborted();
        }
      }
      const doc = this.canvases.get(id);
      if (!doc || !this.canvasIds.has(id))
        throw new Error('Canvas unavailable.');
      const current = this.projection?.workspace.sources
        .find((s) => s.id === h.sourceId)
        ?.highlights.find((mark) => mark.id === h.id);
      if (!current || !canEmbedHighlight(current))
        throw new Error('Highlight unavailable.');
      const file = doc.toCanvasFile();
      const placement = computeNextHighlightPlacement(file, { viewport });
      const item: CanvasHighlightItem = {
        id: uid(),
        z: doc.nextItemZ(),
        kind: 'highlight',
        highlightId: h.id,
        x: placement.x,
        y: placement.y,
        width: placement.width,
      };
      this.edit(
        [doc],
        () => doc.upsertItem(item),
        undefined,
        () => this.receiveCanvas(doc, 'local'),
      );
      return item;
    } finally {
      release();
    }
  }
  // A failed destination read must leave the note beside the PDF editable.
  async embedInNote(id: string, h: SourceHighlight, signal?: AbortSignal) {
    if (!this.notes.has(id)) await this.restoreNote(id, true);
    try {
      signal?.throwIfAborted();
      this.embed(id, h);
    } finally {
      if (id !== this.activeId) this.release(id);
    }
  }
  embed(id: string, h: SourceHighlight) {
    const doc = this.notes.get(id);
    if (!doc || !this.noteEntries.some((entry) => entry.docId === id))
      throw new Error('Note unavailable.');
    const current = this.projection?.workspace.sources
      .find((s) => s.id === h.sourceId)
      ?.highlights.find((mark) => mark.id === h.id);
    if (!current || !canEmbedHighlight(current))
      throw new Error('Highlight unavailable.');
    this.edit([doc], () => {
      const content = doc.text.toString();
      doc.text.insert(doc.text.length, highlightEmbedInsertion(content, h.id));
    });
    this.receiveNote(doc);
  }
  editNote(id: string, changes: ChangeSet) {
    const doc = this.notes.get(id);
    if (!doc) throw new Error('Note unavailable.');
    if (changes.empty) return;
    this.edit(
      [doc],
      () => applyChangesToLoroText(changes, doc.text),
      undefined,
      () => this.indexNote(id, doc.text.toString()),
    );
  }
  highlight(source: SourceItem, h: SourceHighlight, remove = false) {
    if (h.anchor.kind !== 'pdf') throw new Error('Invalid PDF annotation.');
    if (remove) {
      assertDeletableHighlight(h, source);
    } else {
      assertValidHighlight(h, source, { requireAttachmentMatch: true });
    }
    this.edit([this.meta], () => {
      if (remove) this.meta.deleteHighlight(h.id);
      else this.meta.setHighlight(h);
    });
  }
}
