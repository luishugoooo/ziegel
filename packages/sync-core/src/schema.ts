import type {
  Collection,
  SourceAttachment,
  SourceHighlight,
  SourceItem,
  WorkspaceData,
  WorkspaceMeta,
} from '@ziegel/shared';
import { stripUndefined } from '@ziegel/shared';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import {
  LoroMap,
  type LoroTree,
  type LoroTreeNode,
  type TreeID,
} from 'loro-crdt';
import { SyncDocument } from './document.js';
import {
  compareId,
  foldedName,
  isLogicalName,
  isManifestPath,
  isManifestRoot,
  sourceFilePath,
} from './paths.js';

export const APP_SCHEMA_VERSION = 2;

export type ManifestEntry = { docId: string; name: string } & (
  | { kind: 'folder' | 'text' | 'canvas' }
  | { kind: 'blob'; blobId: string; sizeBytes?: number }
);
type BootstrapEntry =
  | (Omit<Extract<ManifestEntry, { kind: 'blob' }>, 'name'> & { path: string })
  | { path: string; docId: string; kind: 'folder' | 'text' | 'canvas' };
type CollectionTree = 'collections' | 'noteCollections';

function setFields(map: LoroMap, fields: object): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) map.delete(key);
    else map.set(key, stripUndefined(value));
  }
}

function changeMembership(
  parent: LoroMap,
  field: string,
  id: string,
  present: boolean,
): void {
  if (!id) throw new Error('Empty collection ID');
  const memberships = parent.ensureMergeableMap(field);
  try {
    const tags = memberships.ensureMergeableMap(id);
    try {
      if (present) {
        tags.set(crypto.randomUUID(), true);
      } else {
        // OR-Set remove: clear only tags visible to this replica so concurrent adds win.
        tags.clear();
      }
    } finally {
      tags.free();
    }
  } finally {
    memberships.free();
  }
}

function diffMembershipSet(
  previous: readonly string[],
  next: readonly string[],
  change: (id: string, present: boolean) => void,
): void {
  const before = new Set(previous);
  const after = new Set(next);
  for (const id of before) if (!after.has(id)) change(id, false);
  for (const id of after) if (!before.has(id)) change(id, true);
}

const reservedSourceMapKeys = new Set([
  'id',
  'attachments',
  'attachmentDocs',
  'primaryAttachmentDocId',
  'collectionIds',
  'readBy',
  'highlights',
]);

export function readMemberships(parent: LoroMap, field: string): string[] {
  const memberships = parent.get(field);
  if (!(memberships instanceof LoroMap)) return [];
  try {
    const ids: string[] = [];
    for (const [id, tags] of memberships.entries()) {
      if (tags instanceof LoroMap) {
        try {
          if (tags.values().some((value) => value === true)) {
            ids.push(id);
          }
        } finally {
          tags.free();
        }
      }
    }
    return ids.sort();
  } finally {
    memberships.free();
  }
}

export interface PdfIndexPointer {
  blobId: string;
  schemaVersion: 2;
  noscoVersion?: string;
}

export class MetaCrdtDoc extends SyncDocument {
  readonly meta = this.loro.getMap('meta');
  readonly collections = this.loro.getTree('collections');
  readonly noteCollections = this.loro.getTree('noteCollections');
  readonly manifest = this.loro.getTree('manifest');
  readonly smartCollections = this.loro.getMap('smartCollections');
  readonly sources = this.loro.getMap('sources');
  readonly sourceReadBy = this.loro.getMap('sourceReadBy');
  readonly highlights = this.loro.getMap('highlights');
  readonly pdfIndexes = this.loro.getMap('pdfIndexes');
  readonly peers = this.loro.getMap('peers');

  constructor() {
    super(META_DOC_ID);
  }

  override free(): void {
    for (const container of [
      this.meta,
      this.collections,
      this.noteCollections,
      this.manifest,
      this.sources,
      this.smartCollections,
      this.sourceReadBy,
      this.highlights,
      this.pdfIndexes,
      this.peers,
    ]) {
      try {
        container.free();
      } catch {
        // Ignore double-free.
      }
    }
    super.free();
  }

  pdfIndexBlob(sha256: string): string | undefined {
    const value = this.pdfIndexes.get(sha256) as PdfIndexPointer | undefined;
    if (
      value?.schemaVersion === 2 &&
      typeof value.blobId === 'string' &&
      /^[a-f0-9]{64}$/.test(value.blobId)
    )
      return value.blobId;
  }

  get appSchemaVersion(): unknown {
    return this.meta.get('appSchemaVersion');
  }

  setWorkspaceMeta(fields: Partial<WorkspaceMeta>): void {
    setFields(this.meta, fields);
  }

  createCollection(
    tree: CollectionTree,
    collection: Omit<Collection, 'parentId'>,
    parent?: TreeID,
  ): TreeID {
    const node = this[tree].createNode(parent);
    setFields(node.data, collection);
    return node.id;
  }

  renameCollection(tree: CollectionTree, id: TreeID, name: string): void {
    nodeData(this[tree], id).set('name', name);
  }

  moveCollection(tree: CollectionTree, id: TreeID, parent?: TreeID): void {
    this[tree].move(id, parent);
  }

  deleteCollection(tree: CollectionTree, id: TreeID): void {
    this[tree].delete(id);
  }

  createManifestEntry(entry: ManifestEntry, parent?: TreeID): TreeID {
    if (
      !isLogicalName(entry.name) ||
      !isLogicalName(entry.docId) ||
      entry.docId === META_DOC_ID
    ) {
      throw new Error('Invalid manifest name or document ID');
    }
    const node = this.manifest.createNode(parent);
    if (entry.kind === 'blob') {
      setFields(node.data, {
        docId: entry.docId,
        name: entry.name,
        kind: 'blob',
        blob: {
          blobId: entry.blobId,
          ...(entry.sizeBytes !== undefined
            ? { sizeBytes: entry.sizeBytes }
            : {}),
        },
      });
    } else {
      setFields(node.data, entry);
    }
    return node.id;
  }

  renameManifestEntry(id: TreeID, name: string): void {
    if (!isLogicalName(name)) throw new Error('Invalid manifest name');
    nodeData(this.manifest, id).set('name', name);
  }

  moveManifestEntry(id: TreeID, parent?: TreeID): void {
    this.manifest.move(id, parent);
  }

  deleteManifestEntry(id: TreeID): void {
    this.manifest.delete(id);
  }

  ensureManifestFolder(
    root: 'notes' | 'sources' | 'typst',
    folder?: string,
  ): TreeID {
    const selectWinner = (
      nodes: readonly LoroTreeNode[],
      targetName: string,
      rootLevel: boolean,
    ) => {
      const targetFolded = foldedName(targetName);
      const candidates: {
        node: LoroTreeNode;
        docId: string;
        kind: string;
        name: string;
      }[] = [];
      for (const node of nodes) {
        if (node.isDeleted()) continue;
        const docId = node.data.get('docId');
        const name = node.data.get('name');
        const kind = node.data.get('kind');
        if (
          !isLogicalName(docId) ||
          !isLogicalName(name) ||
          (kind !== 'folder' &&
            kind !== 'text' &&
            kind !== 'canvas' &&
            kind !== 'blob')
        )
          continue;
        if (rootLevel) {
          if (kind !== 'folder' || !isManifestRoot(name) || name !== targetName)
            continue;
        } else if (foldedName(name) !== targetFolded) {
          continue;
        }
        candidates.push({ node, docId, kind, name });
      }
      candidates.sort(
        (a, b) =>
          compareId(a.docId, b.docId) || compareId(a.node.id, b.node.id),
      );
      return candidates[0];
    };

    const rootWinner = selectWinner(this.manifest.roots(), root, true);
    const parent =
      rootWinner?.node.id ??
      this.createManifestEntry({
        docId: crypto.randomUUID(),
        kind: 'folder',
        name: root,
      });
    if (!folder) return parent;
    const childWinner = selectWinner(
      this.manifest.getNodeByID(parent)?.children() ?? [],
      folder,
      false,
    );
    if (childWinner) {
      if (childWinner.kind !== 'folder' || childWinner.name !== folder)
        throw new Error(`Folder unavailable: ${root}/${folder}`);
      return childWinner.node.id;
    }
    return this.createManifestEntry(
      { docId: crypto.randomUUID(), kind: 'folder', name: folder },
      parent,
    );
  }

  setManifestBlob(id: TreeID, blobId: string, sizeBytes?: number): void {
    const data = nodeData(this.manifest, id);
    if (data.get('kind') !== 'blob')
      throw new Error('Expected blob manifest node');
    // Store the reference as one register so concurrent replacements keep the size with its blob.
    data.set(
      'blob',
      stripUndefined({
        blobId,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      }),
    );
  }

  setNoteMembership(id: TreeID, collectionId: string, present: boolean): void {
    const node = nodeData(this.manifest, id);
    const kind = node.get('kind');
    if (kind !== 'text' && kind !== 'canvas')
      throw new Error('Expected note or canvas manifest node');
    changeMembership(node, 'noteCollectionIds', collectionId, present);
  }

  setSource(
    source: Omit<SourceItem, 'highlights' | 'collectionIds' | 'readBy'>,
    primaryAttachmentDocId?: string,
  ): void {
    if (!sourceFilePath(source.id)) throw new Error('Invalid source ID');
    const { id, attachments, ...fields } = source;
    const record = this.sources.ensureMergeableMap(id);
    try {
      setFields(record, {
        ...fields,
        primaryAttachmentDocId,
      });
    } finally {
      record.free();
    }
    if (primaryAttachmentDocId) {
      this.setAttachment(id, primaryAttachmentDocId, attachments[0] ?? {});
    }
  }

  setPrimaryAttachment(id: string, docId?: string): void {
    const source = this.sources.ensureMergeableMap(id);
    try {
      if (docId) source.set('primaryAttachmentDocId', docId);
      else source.delete('primaryAttachmentDocId');
    } finally {
      source.free();
    }
  }

  setAttachment(
    id: string,
    docId: string,
    file?: Pick<SourceAttachment, 'name' | 'pageLabels'>,
    previous?: Pick<SourceAttachment, 'name' | 'pageLabels'>,
  ) {
    const source = this.sources.ensureMergeableMap(id);
    const files = source.ensureMergeableMap('attachmentDocs');
    try {
      if (!file) {
        files.delete(docId);
        if (source.get('primaryAttachmentDocId') === docId)
          source.delete('primaryAttachmentDocId');
      } else {
        // Preserve concurrent changes to fields untouched by a stale disk edit.
        const fields = files.ensureMergeableMap(docId);
        try {
          if (!previous || previous.name !== file.name)
            setFields(fields, { name: file.name });
          if (
            !previous ||
            JSON.stringify(previous.pageLabels) !==
              JSON.stringify(file.pageLabels)
          )
            setFields(fields, { pageLabels: file.pageLabels });
        } finally {
          fields.free();
        }
      }
    } finally {
      files.free();
      source.free();
    }
  }

  setSourceCitekey(id: string, citekey: string): void {
    const source = this.sources.get(id);
    if (!(source instanceof LoroMap)) throw new Error('Unknown source');
    try {
      source.set('citekey', citekey);
    } finally {
      source.free();
    }
  }

  updateSourceFields(id: string, fields: Record<string, unknown>): void {
    if (!sourceFilePath(id)) throw new Error('Invalid source ID');
    const source = this.sources.ensureMergeableMap(id);
    try {
      for (const [key, value] of Object.entries(fields)) {
        if (reservedSourceMapKeys.has(key)) continue;
        if (value === undefined) source.delete(key);
        else source.set(key, stripUndefined(value));
      }
    } finally {
      source.free();
    }
  }

  setSourceMembership(
    sourceId: string,
    collectionId: string,
    present: boolean,
  ): void {
    const source = this.sources.get(sourceId);
    if (!(source instanceof LoroMap)) throw new Error('Unknown source');
    try {
      changeMembership(source, 'collectionIds', collectionId, present);
    } finally {
      source.free();
    }
  }

  setSourceMemberships(
    sourceId: string,
    previous: readonly string[],
    next: readonly string[],
  ): void {
    diffMembershipSet(previous, next, (collectionId, present) =>
      this.setSourceMembership(sourceId, collectionId, present),
    );
  }

  setSourceReadBy(sourceId: string, userId: string, read: boolean): void {
    if (!sourceFilePath(sourceId)) throw new Error('Invalid source ID');
    const source = this.sources.get(sourceId);
    if (!(source instanceof LoroMap)) throw new Error('Unknown source');
    source.free();
    changeMembership(this.sourceReadBy, sourceId, userId, read);
  }

  setSourceReadByMemberships(
    sourceId: string,
    previous: readonly string[],
    next: readonly string[],
  ): void {
    diffMembershipSet(previous, next, (userId, present) =>
      this.setSourceReadBy(sourceId, userId, present),
    );
  }

  deleteSource(id: string): void {
    this.sources.delete(id);
    this.sourceReadBy.delete(id);
  }

  setHighlight(highlight: SourceHighlight): void {
    this.highlights.set(highlight.id, stripUndefined(highlight));
  }

  deleteHighlight(id: string): void {
    this.highlights.delete(id);
  }

  recordPeerAuthor(
    peerId: string,
    author: { id: string; name: string },
  ): boolean {
    const trimmedPeer = peerId.trim();
    const id = author.id.trim();
    const name = author.name.trim();
    if (!trimmedPeer || !id || !name) return false;
    const existing = this.peers.get(trimmedPeer);
    if (
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      (existing as Record<string, unknown>).id === id &&
      (existing as Record<string, unknown>).name === name
    ) {
      return false;
    }
    this.peers.set(trimmedPeer, { id, name });
    return true;
  }

  getPeerAuthors(): Record<string, { id: string; name: string }> {
    const result: Record<string, { id: string; name: string }> = {};
    for (const [peerId, value] of this.peers.entries()) {
      if (
        typeof peerId === 'string' &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        const record = value as Record<string, unknown>;
        if (
          typeof record.id === 'string' &&
          record.id.trim() &&
          typeof record.name === 'string' &&
          record.name.trim()
        ) {
          result[peerId] = { id: record.id, name: record.name };
        }
      }
    }
    return result;
  }

  static bootstrap(
    workspace: WorkspaceData,
    files: readonly BootstrapEntry[],
  ): MetaCrdtDoc {
    const doc = new MetaCrdtDoc();
    doc.setWorkspaceMeta(workspace.meta);
    for (const entry of workspace.smartCollections ?? [])
      doc.smartCollections.set(entry.id, stripUndefined(entry));
    doc.meta.set('appSchemaVersion', APP_SCHEMA_VERSION);
    for (const tree of ['collections', 'noteCollections'] as const) {
      const pending = new Map(
        workspace[tree].map((collection) => [collection.id, collection]),
      );
      const created = new Map<string, TreeID>();
      while (pending.size) {
        const before = pending.size;
        for (const { parentId, ...collection } of pending.values()) {
          if (parentId && !created.has(parentId)) continue;
          created.set(
            collection.id,
            doc.createCollection(
              tree,
              collection,
              parentId ? created.get(parentId) : undefined,
            ),
          );
          pending.delete(collection.id);
        }
        if (before === pending.size)
          throw new Error('Missing or cyclic collection parent');
      }
    }

    const nodes = new Map<
      string,
      { id: TreeID; docId: string; kind: ManifestEntry['kind'] }
    >();
    const entries = new Map(files.map((file) => [file.path, file]));
    for (const { path } of files) {
      if (!isManifestPath(path))
        throw new Error(`Invalid manifest path: ${path}`);
      let parent = path.split('/').slice(0, -1).join('/');
      while (parent && !entries.has(parent)) {
        entries.set(parent, {
          path: parent,
          kind: 'folder',
          docId: crypto.randomUUID(),
        });
        parent = parent.split('/').slice(0, -1).join('/');
      }
    }
    const usedIds = new Set<string>();
    for (const [path, { path: _, ...file }] of [...entries].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const segments = path.split('/');
      const name = segments.pop() ?? '';
      const parent = nodes.get(segments.join('/'));
      if (
        (!parent && file.kind !== 'folder') ||
        (parent && parent.kind !== 'folder') ||
        usedIds.has(file.docId)
      ) {
        throw new Error(`Invalid manifest file tree: ${path}`);
      }
      usedIds.add(file.docId);
      const id = doc.createManifestEntry({ ...file, name }, parent?.id);
      nodes.set(path, { id, docId: file.docId, kind: file.kind });
      if (
        (file.kind === 'text' || file.kind === 'canvas') &&
        path.startsWith('notes/')
      ) {
        for (const collectionId of workspace.noteCollectionIds[path] ?? [])
          doc.setNoteMembership(id, collectionId, true);
      }
    }
    for (const {
      highlights,
      collectionIds,
      readBy,
      ...source
    } of workspace.sources) {
      const primary = source.attachments[0]
        ? nodes.get(source.attachments[0].path)
        : undefined;
      doc.setSource(
        source,
        primary?.kind === 'blob' ? primary.docId : undefined,
      );
      for (const file of source.attachments) {
        const node = nodes.get(file.path);
        if (node?.kind === 'blob')
          doc.setAttachment(source.id, node.docId, file);
      }
      for (const id of collectionIds)
        doc.setSourceMembership(source.id, id, true);
      for (const userId of readBy ?? [])
        doc.setSourceReadBy(source.id, userId, true);
      for (const highlight of highlights) doc.setHighlight(highlight);
    }
    return doc;
  }
}

function nodeData(tree: LoroTree, id: TreeID): LoroMap {
  const node = tree.getNodeByID(id);
  if (!node || node.isDeleted()) throw new Error('Unknown tree node');
  return node.data;
}
