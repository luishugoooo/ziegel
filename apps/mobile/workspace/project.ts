import type { ChangeSet } from '@codemirror/state';
import { applyChangesToLoroText } from '@ziegel/editor/loro';
import { noteHeading, noteLinkId } from '@ziegel/editor/markdown/syntax';
import {
  canEmbedHighlight,
  formatHighlightEmbed,
  isValidSourceHighlight,
  type NoteSummary,
  noteFromSourceMarkdown,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
} from '@ziegel/shared';
import {
  type ManifestEntry,
  MetaCrdtDoc,
  type ProjectProjection,
  projectMetadata,
  SyncClient,
  type SyncState,
  TextCrdtDoc,
  validateOutboxEntry,
} from '@ziegel/sync-core';
import { META_DOC_ID, type ProjectRole } from '@ziegel-app/sync-protocol';
import type { Device, Imported, Session } from '../src/api';
import { Storage } from './storage';

export interface ProjectRef {
  id: string;
  name: string;
  role?: ProjectRole;
}
export type Position = { page: number; at: number; fraction?: number };
export type Pin = 'all' | `collection:${string}` | `source:${string}`;
export function accountKey(session: Session) {
  return JSON.stringify([session.origin, session.user.id]);
}
export function collectionTree(data: ProjectProjection['project'], id: string) {
  const ids = new Set([id]);
  // The shared projection returns parents before children.
  for (const c of data.collections)
    if (c.parentId && ids.has(c.parentId)) ids.add(c.id);
  return ids;
}
export function pdfFiles(source: SourceItem) {
  return sourceAttachments(source).filter((file) => file.kind === 'pdf');
}
export function pinnedSources(projection: ProjectProjection, pins: Pin[]) {
  const ids = new Set<string>();
  for (const pin of pins)
    if (pin.startsWith('collection:'))
      for (const id of collectionTree(projection.project, pin.slice(11)))
        ids.add(id);
  return projection.project.sources.filter(
    (s) =>
      pdfFiles(s).length > 0 &&
      (pins.includes('all') ||
        pins.includes(`source:${s.id}`) ||
        s.collectionIds.some((id) => ids.has(id))),
  );
}
const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
type Doc = TextCrdtDoc | MetaCrdtDoc;

export class Project {
  readonly storage: Storage;
  readonly scope: string;
  readonly notes = new Map<string, TextCrdtDoc>();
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
  private meta = new MetaCrdtDoc();
  projection?: ProjectProjection;
  private client?: SyncClient;
  state: SyncState = { status: 'idle' };
  role: ProjectRole;
  private loading = new Set<string>();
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
      this.role !== 'viewer' &&
      !['revoked', 'fenced-update-required', 'failed'].includes(
        this.state.status,
      ) &&
      !this.writeError
    );
  }
  constructor(
    readonly ref: ProjectRef,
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
  private observers = new Set<(project: Project) => void>();
  subscribe(run: (project: Project) => void) {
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
    this.role = (prefs.get('role') as ProjectRole | null) ?? this.role;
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
            version: 1,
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
    } else if (!this.session) throw new Error('Local project data is missing.');
    if (this.closed) return;
    if (this.session) {
      const clientId = prefs.get('client') ?? uid();
      if (!prefs.has('client'))
        await this.device.write(this.scope, [['client', clientId]]);
      this.client = new SyncClient({
        projectId: id,
        clientId,
        appVersion: '0.1.0',
        storage: this.storage,
        openSocket: async (project, signal) => {
          const url = await this.device.socket(project);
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
        onDocument: (key, snapshot) => {
          if (this.closed) return;
          if (key === META_DOC_ID) {
            this.meta.import(snapshot);
            this.refresh();
          } else {
            const note = this.notes.get(key) ?? new TextCrdtDoc(key);
            note.import(snapshot);
            this.receiveNote(note);
            this.changed();
          }
        },
      });
    }
    if (this.meta.appSchemaVersion !== undefined) this.refresh();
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
    for (const entry of this.noteEntries) {
      if (this.notes.has(entry.docId) || this.loading.has(entry.docId))
        continue;
      this.loading.add(entry.docId);
      void this.loadNote(entry.docId).catch((error) => this.fail(error));
    }
    void this.fetchPins();
    this.changed();
  }
  get noteEntries() {
    return (
      this.projection?.entries.filter(
        (e) =>
          e.kind === 'text' &&
          e.path.startsWith('notes/') &&
          e.path.endsWith('.md'),
      ) ?? []
    );
  }
  noteTitle({ docId, name }: ManifestEntry) {
    return this.noteHeaders.get(docId)?.title || name.replace(/\.md$/, '');
  }
  get noteSummaries() {
    this.summaries ??= this.noteEntries.map((entry) => {
      const { docId, name, path } = entry;
      return {
        name: name.replace(/\.md$/, ''),
        path,
        title: this.noteTitle(entry),
        linkId: this.noteHeaders.get(docId)?.linkId,
        updatedAt: '',
        collectionIds: this.projection?.project.noteCollectionIds[path] ?? [],
      };
    });
    return this.summaries;
  }
  private indexNote(id: string, value: string) {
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
  private async loadNote(id: string) {
    try {
      const record = await this.storage.loadDocument(this.ref.id, id);
      if (this.closed) return;
      if (
        record ||
        [...this.storage.pending.values()].some((entry) => entry.docId === id)
      ) {
        const doc = new TextCrdtDoc(id);
        this.restore(doc, record);
        this.receiveNote(doc);
        this.changed();
      }
      await this.client?.subscribe(id);
    } finally {
      this.loading.delete(id);
    }
  }
  fail(error: unknown) {
    this.error = error instanceof Error ? error.message : String(error);
    this.changed();
  }
  close() {
    if (this.saving) throw new Error('Wait for local changes to save.');
    this.closed = true;
    this.client?.stop();
    this.meta.free();
    for (const note of this.notes.values()) note.free();
  }
  private preference(key: string, value: string) {
    void this.device
      .write(this.scope, [[key, value]])
      .catch((e) => this.fail(e));
  }
  position(hash: string, page: number, fraction = 0) {
    this.positions[hash] = { page, fraction, at: Date.now() };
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
      this.changed();
    }
  }
  retry() {
    this.writeError = '';
    void this.flush();
  }
  // Capture all deltas synchronously before yielding to a remote frame.
  private edit(docs: Doc[], apply: () => void, blobIds?: string[]) {
    if (!this.writable || this.closed)
      throw new Error('This project is read only.');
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
        this.writes.push(() =>
          this.storage.appendOutboxBatch(this.ref.id, batch),
        );
      } else {
        const records = docs.map((doc) => ({
          seq: 0,
          snapshot: doc.exportSnapshot(),
        }));
        this.writes.push(() =>
          this.storage.saveLocal(
            records,
            docs.map((d) => d.docId),
          ),
        );
      }
      if (docs.includes(this.meta)) this.refresh();
      else this.changed();
      void this.flush();
    } finally {
      for (const version of versions) version.free();
    }
  }
  private addFile(
    root: 'notes' | 'sources',
    entry: ManifestEntry,
    folder?: string,
  ) {
    let parent =
      this.meta.manifest.roots().find((node) => node.data.get('name') === root)
        ?.id ??
      this.meta.createManifestEntry({
        docId: uid(),
        kind: 'folder',
        name: root,
      });
    if (folder) {
      const existing = this.projection?.entries.find(
        (e) => e.path === `${root}/${folder}`,
      );
      if (existing && existing.kind !== 'folder')
        throw new Error('Image folder unavailable.');
      parent =
        this.meta.manifest
          .getNodeByID(parent)
          ?.children()
          ?.find((node) => node.data.get('docId') === existing?.docId)?.id ??
        this.meta.createManifestEntry(
          { docId: uid(), kind: 'folder', name: folder },
          parent,
        );
    }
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
    const existing = this.projection?.project.sources.find(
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
          attachment: {
            kind: 'pdf',
            path: `sources/${id}.pdf`,
            name: file.name,
            sha256: file.hash,
          },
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
      const record = this.meta.sources.ensureMergeableMap(source.id);
      try {
        if (fields.title !== source.title) record.set('title', fields.title);
        if (fields.authors !== source.authors)
          record.set('authors', fields.authors);
        if (fields.year !== source.year) {
          if (fields.year) record.set('year', fields.year);
          else record.delete('year');
        }
        record.set('updatedAt', now());
      } finally {
        record.free();
      }
      for (const id of new Set([...collectionIds, ...collections]))
        if (collectionIds.includes(id) !== collections.includes(id))
          this.meta.setSourceMembership(
            source.id,
            id,
            collections.includes(id),
          );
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
    this.edit([this.meta, doc], () => {
      this.addFile('notes', {
        kind: 'text',
        name: `${doc.docId}.md`,
        docId: doc.docId,
      });
      doc.markInitialized();
      doc.text.insert(0, markdown);
      this.notes.set(doc.docId, doc);
      this.indexNote(doc.docId, markdown);
      void this.client?.subscribe(doc.docId);
    });
    return doc.docId;
  }
  embed(id: string, h: SourceHighlight) {
    const doc = this.notes.get(id);
    if (!doc || !this.noteEntries.some((entry) => entry.docId === id))
      throw new Error('Note unavailable.');
    const current = this.projection?.project.sources
      .find((s) => s.id === h.sourceId)
      ?.highlights.find((mark) => mark.id === h.id);
    if (!current || !canEmbedHighlight(current))
      throw new Error('Highlight unavailable.');
    this.edit([doc], () => {
      const content = doc.text.toString();
      const gap =
        !content || content.endsWith('\n\n')
          ? ''
          : content.endsWith('\n')
            ? '\n'
            : '\n\n';
      doc.text.insert(
        doc.text.length,
        `${gap}${formatHighlightEmbed(h.id)}\n\n`,
      );
    });
    this.receiveNote(doc);
  }
  editNote(id: string, changes: ChangeSet) {
    const doc = this.notes.get(id);
    if (!doc) throw new Error('Note unavailable.');
    if (changes.empty) return;
    this.edit([doc], () => {
      applyChangesToLoroText(changes, doc.text);
      this.indexNote(id, doc.text.toString());
    });
  }
  highlight(source: SourceItem, h: SourceHighlight, remove = false) {
    if (
      !isValidSourceHighlight(h, source.id) ||
      sourceAttachment(source, h.attachmentSha256)?.kind !== 'pdf' ||
      h.anchor.kind !== 'pdf'
    )
      throw new Error('Invalid PDF annotation.');
    this.edit([this.meta], () => {
      if (remove) this.meta.deleteHighlight(h.id);
      else this.meta.setHighlight(h);
    });
  }
}
