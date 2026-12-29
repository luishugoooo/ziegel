import { isDeepStrictEqual } from 'node:util';
import {
  type Collection,
  isValidSourceItem,
  type SourceItem,
  stripUndefined,
  type WorkspaceData,
} from '@ziegel/shared';
import {
  type MetaCrdtDoc,
  type ProjectedEntry,
  projectMetadata,
  sourceFilePath,
} from '@ziegel/sync-core';
import { LoroMap } from 'loro-crdt';

export function isSyncSource(source: SourceItem) {
  return isValidSourceItem(source);
}

type TreeId = ReturnType<MetaCrdtDoc['createManifestEntry']>;
type CollectionTree = 'collections' | 'noteCollections';

export class ManifestEditor {
  private readonly replacedBlobs = new Map<
    string,
    { docId: string; blobId: string }
  >();
  private nodes: Map<string, ProjectedEntry & { nodeId: TreeId }>;

  constructor(
    private readonly meta: MetaCrdtDoc,
    projection?: ReturnType<typeof projectMetadata>,
    existingNodeIds?: ReadonlyMap<string, TreeId>,
  ) {
    const nodeIds =
      existingNodeIds ??
      new Map(
        meta.manifest
          .nodes()
          .filter((node) => !node.isDeleted())
          .map((node) => [String(node.data.get('docId')), node.id]),
      );
    const resolved = projection ?? projectMetadata(meta);
    this.nodes = new Map(
      resolved.entries.map((entry) => [
        entry.path,
        { ...entry, nodeId: nodeIds.get(entry.docId) as TreeId },
      ]),
    );
  }

  get(path: string) {
    return this.nodes.get(path);
  }

  ensure(
    path: string,
    kind: 'text' | 'canvas' | 'folder',
  ): NonNullable<ReturnType<ManifestEditor['get']>>;
  ensure(
    path: string,
    kind: 'blob',
    blobId: string,
    sizeBytes: number,
  ): NonNullable<ReturnType<ManifestEditor['get']>>;
  ensure(
    path: string,
    kind: 'text' | 'canvas' | 'folder' | 'blob',
    blobId?: string,
    sizeBytes?: number,
  ) {
    const existing = this.nodes.get(path);
    if (existing?.kind === kind) {
      if ('blobId' in existing && blobId && existing.blobId !== blobId) {
        this.replacedBlobs.set(path, {
          docId: existing.docId,
          blobId: existing.blobId,
        });
        this.meta.setManifestBlob(existing.nodeId, blobId, sizeBytes);
        existing.blobId = blobId;
      }
      return existing;
    }
    if (kind === 'blob' && !blobId) throw new Error('Missing blob hash');
    if (existing && existing.kind !== 'folder' && kind !== 'folder') {
      const data = this.meta.manifest.getNodeByID(existing.nodeId)?.data;
      data?.set('kind', kind);
      const identity = {
        path,
        nodeId: existing.nodeId,
        docId: existing.docId,
        name: existing.name,
      };
      const node =
        kind === 'blob'
          ? { ...identity, kind, blobId: blobId as string, sizeBytes }
          : { ...identity, kind };
      if ('blobId' in node)
        this.meta.setManifestBlob(existing.nodeId, node.blobId, sizeBytes);
      this.nodes.set(path, node);
      return node;
    }
    if (existing) this.remove(path);
    const slash = path.lastIndexOf('/');
    const parent =
      slash === -1 ? undefined : this.ensure(path.slice(0, slash), 'folder');
    const identity = {
      docId: crypto.randomUUID(),
      name: path.slice(slash + 1),
    };
    const entry =
      kind === 'blob'
        ? { ...identity, kind, blobId: blobId as string, sizeBytes }
        : { ...identity, kind };
    const nodeId = this.meta.createManifestEntry(entry, parent?.nodeId);
    const node = { ...entry, path, nodeId };
    this.nodes.set(path, node);
    return node;
  }

  move(path: string, next: string) {
    const entry = this.nodes.get(path);
    if (!entry || path === next) return;
    const slash = next.lastIndexOf('/');
    const parent = this.ensure(next.slice(0, slash), 'folder');
    this.meta.moveManifestEntry(entry.nodeId, parent.nodeId);
    this.meta.renameManifestEntry(entry.nodeId, next.slice(slash + 1));
    for (const [previous, node] of [...this.nodes]) {
      if (previous !== path && !previous.startsWith(`${path}/`)) continue;
      this.nodes.delete(previous);
      const projected = next + previous.slice(path.length);
      this.nodes.set(projected, { ...node, path: projected });
    }
  }

  remove(path: string) {
    const entry = this.nodes.get(path);
    if (!entry) return;
    if (entry.kind === 'blob') this.replacedBlobs.set(path, entry);
    this.meta.deleteManifestEntry(entry.nodeId);
    for (const previous of this.nodes.keys()) {
      if (previous === path || previous.startsWith(`${path}/`))
        this.nodes.delete(previous);
    }
  }

  noteMemberships(
    path: string,
    previous: readonly string[],
    next: readonly string[],
  ) {
    const node = this.nodes.get(path);
    if (node?.kind !== 'text' && node?.kind !== 'canvas') return;
    diffMemberships(previous, next, (id, present) =>
      this.meta.setNoteMembership(node.nodeId, id, present),
    );
  }

  sourceAttachment(source: SourceItem, previous?: SourceItem) {
    const data = this.meta.sources.ensureMergeableMap(source.id);
    try {
      const oldFiles = previous?.attachments ?? [];
      const newFiles = source.attachments;
      const existingDocs = data.get('attachmentDocs');
      try {
        const existingDocIds =
          existingDocs instanceof LoroMap
            ? new Set(existingDocs.keys())
            : undefined;
        const removedHashes = new Set(
          oldFiles
            .filter(
              (file) => !newFiles.some((next) => next.sha256 === file.sha256),
            )
            .map((file) => file.sha256),
        );
        for (const file of oldFiles) {
          const current = this.get(file.path);
          if (
            newFiles.some(
              (next) =>
                next.path === file.path &&
                current?.kind === 'blob' &&
                current.blobId === next.sha256,
            )
          )
            continue;
          const node =
            this.replacedBlobs.get(file.path) ??
            (current?.kind === 'blob' ? current : undefined);
          if (node?.blobId === file.sha256 && existingDocIds?.has(node.docId)) {
            this.meta.setAttachment(source.id, node.docId);
            existingDocIds?.delete(node.docId);
          }
        }
        // Detaching a file added concurrently under multiple manifest docIds
        // must remove every docId for the detached hash so no duplicate alias
        // resurfaces on the next projection.
        if (removedHashes.size && existingDocIds) {
          const blobsByDocId = new Map<string, string>();
          for (const node of this.nodes.values()) {
            if (node.kind === 'blob' && node.blobId)
              blobsByDocId.set(node.docId, node.blobId);
          }
          for (const docId of existingDocIds) {
            const blobId = blobsByDocId.get(docId);
            if (blobId && removedHashes.has(blobId)) {
              this.meta.setAttachment(source.id, docId);
              existingDocIds.delete(docId);
            }
          }
        }
        for (const file of newFiles) {
          const node = this.get(file.path);
          if (node?.kind !== 'blob' || node.blobId !== file.sha256) continue;
          const old = oldFiles.find(
            (old) => old.path === file.path && old.sha256 === file.sha256,
          );
          if (
            old
              ? !isDeepStrictEqual(old, file)
              : previous || !existingDocIds?.has(node.docId)
          )
            this.meta.setAttachment(source.id, node.docId, file, old);
        }
      } finally {
        if (existingDocs instanceof LoroMap) existingDocs.free();
      }
      const path = source.attachments[0]?.path;
      const entry = path ? this.get(path) : undefined;
      const docId =
        entry?.kind === 'blob' && entry.blobId === source.attachments[0]?.sha256
          ? entry.docId
          : undefined;
      const primaryChanged =
        !previous ||
        previous.attachments[0]?.path !== path ||
        previous.attachments[0]?.sha256 !== source.attachments[0]?.sha256;
      if (primaryChanged) {
        if (docId && data.get('primaryAttachmentDocId') !== docId)
          data.set('primaryAttachmentDocId', docId);
        else if (!docId && data.get('primaryAttachmentDocId') !== undefined)
          data.delete('primaryAttachmentDocId');
      }
    } finally {
      data.free();
    }
  }
}

function diffMemberships(
  previous: readonly string[],
  next: readonly string[],
  change: (id: string, present: boolean) => void,
) {
  const before = new Set(previous);
  const after = new Set(next);
  for (const id of before) if (!after.has(id)) change(id, false);
  for (const id of after) if (!before.has(id)) change(id, true);
}

function diffCollections(
  meta: MetaCrdtDoc,
  tree: CollectionTree,
  previous: Collection[],
  next: Collection[],
) {
  const nodes = new Map(
    meta[tree]
      .nodes()
      .filter((node) => !node.isDeleted())
      .map((node) => [node.data.get('id'), node]),
  );
  const before = new Map(previous.map((row) => [row.id, row]));
  const ordered = new Map(next.map((row) => [row.id, row]));
  const visited = new Set<string>();
  // Parents are moved before children so a valid reparenting never introduces
  // a transient cycle, and children survive deleting their previous parent.
  function apply(row: Collection) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    const { parentId, ...fields } = row;
    const parent = parentId ? ordered.get(parentId) : undefined;
    if (parent) apply(parent);
    const parentNode = parentId ? nodes.get(parentId) : undefined;
    const old = before.get(row.id);
    const node = nodes.get(row.id);
    if (!node && !old) {
      const id = meta.createCollection(tree, fields, parentNode?.id);
      const created = meta[tree].getNodeByID(id);
      if (created) nodes.set(row.id, created);
    } else if (node && old) {
      if (old.name !== row.name) meta.renameCollection(tree, node.id, row.name);
      if (old.createdAt !== row.createdAt)
        node.data.set('createdAt', row.createdAt);
      if (old.parentId !== row.parentId)
        meta.moveCollection(tree, node.id, parentNode?.id);
    }
  }
  for (const row of next) apply(row);
  for (const id of before.keys()) {
    const node = nodes.get(id);
    if (!ordered.has(id) && node && !node.isDeleted())
      meta.deleteCollection(tree, node.id);
  }
}

export function diffWorkspace(
  meta: MetaCrdtDoc,
  manifest: ManifestEditor,
  previous: Omit<WorkspaceData, 'sources'>,
  next: Omit<WorkspaceData, 'sources'>,
) {
  for (const key of ['name', 'updatedAt', 'version'] as const) {
    if (previous.meta[key] !== next.meta[key])
      meta.setWorkspaceMeta({ [key]: next.meta[key] });
  }
  const oldSmart = new Map(
    previous.smartCollections?.map((item) => [item.id, item]),
  );
  for (const entry of next.smartCollections ?? []) {
    if (!isDeepStrictEqual(oldSmart.get(entry.id), entry))
      meta.smartCollections.set(entry.id, stripUndefined(entry));
    oldSmart.delete(entry.id);
  }
  for (const id of oldSmart.keys()) meta.smartCollections.delete(id);
  for (const tree of ['collections', 'noteCollections'] as const) {
    if (!isDeepStrictEqual(previous[tree], next[tree]))
      diffCollections(meta, tree, previous[tree], next[tree]);
  }
  for (const path of new Set([
    ...Object.keys(previous.noteCollectionIds),
    ...Object.keys(next.noteCollectionIds),
  ])) {
    manifest.noteMemberships(
      path,
      previous.noteCollectionIds[path] ?? [],
      next.noteCollectionIds[path] ?? [],
    );
  }
}

export function diffSource(
  meta: MetaCrdtDoc,
  manifest: ManifestEditor,
  previous: SourceItem | undefined,
  next: SourceItem | undefined,
) {
  if (!next) {
    if (previous) {
      for (const highlight of previous.highlights)
        meta.deleteHighlight(highlight.id);
      meta.deleteSource(previous.id);
    }
    return;
  }
  const { id, highlights, collectionIds, readBy, ...fields } = next;
  if (!sourceFilePath(id)) throw new Error('Invalid source ID');
  const {
    id: _id,
    highlights: _highlights,
    collectionIds: _collections,
    readBy: _readBy,
    ...before
  } = previous ?? {};
  const changed: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(fields)])) {
    const old = Object.hasOwn(before, key)
      ? Reflect.get(before, key)
      : undefined;
    const value = Object.hasOwn(fields, key)
      ? Reflect.get(fields, key)
      : undefined;
    if (!isDeepStrictEqual(old, value)) changed[key] = value;
  }
  meta.updateSourceFields(id, changed);
  manifest.sourceAttachment(next, previous);
  meta.setSourceMemberships(id, previous?.collectionIds ?? [], collectionIds);
  meta.setSourceReadByMemberships(id, previous?.readBy ?? [], readBy ?? []);
  const previousHighlights = new Map(
    previous?.highlights.map((highlight) => [highlight.id, highlight]),
  );
  for (const highlight of highlights) {
    if (!isDeepStrictEqual(previousHighlights.get(highlight.id), highlight))
      meta.setHighlight(highlight);
    previousHighlights.delete(highlight.id);
  }
  for (const highlightId of previousHighlights.keys())
    meta.deleteHighlight(highlightId);
}
