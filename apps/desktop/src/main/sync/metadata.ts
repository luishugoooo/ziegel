import { isDeepStrictEqual } from 'node:util';
import {
  type Collection,
  extendedTextFields,
  isSourceAuthor,
  isValidSourceAttachment,
  isValidSourceHighlight,
  type ProjectData,
  type SourceItem,
  sourceAttachments,
  sourceTypeLabels,
} from '@ziegel/shared';
import {
  isLogicalName,
  type MetaCrdtDoc,
  type ProjectedEntry,
  projectMetadata,
  sourceFilePath,
} from '@ziegel/sync-core';
import { LoroMap } from 'loro-crdt';

const sourceTypes = new Set(Object.keys(sourceTypeLabels));

export function isSyncSource(source: SourceItem) {
  return Boolean(
    source &&
      sourceFilePath(source.id) &&
      typeof source.title === 'string' &&
      typeof source.citekey === 'string' &&
      sourceTypes.has(source.type) &&
      Array.isArray(source.authors) &&
      source.authors.every(isSourceAuthor) &&
      [source.editors, source.translators].every(
        (list) =>
          list === undefined ||
          (Array.isArray(list) && list.every(isSourceAuthor)),
      ) &&
      Array.isArray(source.tags) &&
      source.tags.every((tag) => typeof tag === 'string') &&
      Array.isArray(source.collectionIds) &&
      source.collectionIds.every(
        (id) => typeof id === 'string' && id.length > 0,
      ) &&
      Array.isArray(source.highlights) &&
      source.highlights.every(
        (item) =>
          isValidSourceHighlight(item, source.id) && isLogicalName(item.id),
      ) &&
      (source.attachment === undefined ||
        isValidSourceAttachment(source.attachment)) &&
      (source.additionalAttachments === undefined ||
        (!!source.attachment &&
          Array.isArray(source.additionalAttachments) &&
          source.additionalAttachments.every(isValidSourceAttachment))) &&
      [
        ...extendedTextFields,
        'year',
        'venue',
        'volume',
        'issue',
        'pages',
        'publisher',
        'doi',
        'arxivId',
        'pmid',
        'pmcid',
        'isbn',
        'openAlexId',
        'url',
        'abstract',
      ].every(
        (key) =>
          !Object.hasOwn(source, key) ||
          typeof Reflect.get(source, key) === 'string',
      ) &&
      (source.readBy === undefined ||
        (Array.isArray(source.readBy) &&
          source.readBy.every(
            (id) => typeof id === 'string' && id.length > 0,
          ))) &&
      typeof source.createdAt === 'string' &&
      typeof source.updatedAt === 'string',
  );
}

type TreeId = ReturnType<MetaCrdtDoc['createManifestEntry']>;
type CollectionTree = 'collections' | 'noteCollections';

export class ManifestEditor {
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
    kind: 'text' | 'folder',
  ): NonNullable<ReturnType<ManifestEditor['get']>>;
  ensure(
    path: string,
    kind: 'blob',
    blobId: string,
    sizeBytes: number,
  ): NonNullable<ReturnType<ManifestEditor['get']>>;
  ensure(
    path: string,
    kind: 'text' | 'folder' | 'blob',
    blobId?: string,
    sizeBytes?: number,
  ) {
    const existing = this.nodes.get(path);
    if (existing?.kind === kind) {
      if ('blobId' in existing && blobId && existing.blobId !== blobId) {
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
    if (node?.kind !== 'text') return;
    diffMemberships(previous, next, (id, present) =>
      this.meta.setNoteMembership(node.nodeId, id, present),
    );
  }

  sourceAttachment(source: SourceItem, previous?: SourceItem) {
    const data = this.meta.sources.ensureMergeableMap(source.id);
    const oldFiles = previous ? sourceAttachments(previous) : [];
    const newFiles = sourceAttachments(source);
    for (const file of oldFiles) {
      if (newFiles.some((next) => next.path === file.path)) continue;
      const node = this.get(file.path);
      if (node?.kind === 'blob') this.meta.setAttachment(source.id, node.docId);
    }
    const existingDocs = data.get('attachmentDocs');
    try {
      const existingDocIds =
        existingDocs instanceof LoroMap
          ? new Set(existingDocs.keys())
          : undefined;
      for (const file of newFiles) {
        const node = this.get(file.path);
        if (
          node?.kind === 'blob' &&
          (!oldFiles.some((old) => isDeepStrictEqual(old, file)) ||
            !existingDocIds?.has(node.docId))
        )
          this.meta.setAttachment(source.id, node.docId, file);
      }
    } finally {
      if (existingDocs instanceof LoroMap) existingDocs.free();
    }
    const path = source.attachment?.path;
    const entry = path ? this.get(path) : undefined;
    const docId = entry?.kind === 'blob' ? entry.docId : undefined;
    if (docId && data.get('attachmentDocId') !== docId)
      data.set('attachmentDocId', docId);
    else if (
      !docId &&
      previous?.attachment?.path !== path &&
      data.get('attachmentDocId') !== undefined
    )
      data.delete('attachmentDocId');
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

export function diffProject(
  meta: MetaCrdtDoc,
  manifest: ManifestEditor,
  previous: Omit<ProjectData, 'sources'>,
  next: Omit<ProjectData, 'sources'>,
) {
  for (const key of ['name', 'updatedAt', 'version'] as const) {
    if (previous.meta[key] !== next.meta[key])
      meta.setProjectMeta({ [key]: next.meta[key] });
  }
  const oldSmart = new Map(
    previous.smartCollections?.map((item) => [item.id, item]),
  );
  for (const entry of next.smartCollections ?? []) {
    if (!isDeepStrictEqual(oldSmart.get(entry.id), entry))
      meta.smartCollections.set(entry.id, entry);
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
  const source = meta.sources.ensureMergeableMap(id);
  const {
    id: _id,
    highlights: _highlights,
    collectionIds: _collections,
    readBy: _readBy,
    ...before
  } = previous ?? {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(fields)])) {
    if (
      [
        'attachmentDocId',
        'attachmentDocs',
        'attachment',
        'additionalAttachments',
      ].includes(key)
    )
      continue;
    const old = Object.hasOwn(before, key)
      ? Reflect.get(before, key)
      : undefined;
    const value = Object.hasOwn(fields, key)
      ? Reflect.get(fields, key)
      : undefined;
    if (isDeepStrictEqual(old, value)) continue;
    if (value === undefined) source.delete(key);
    else source.set(key, value);
  }
  manifest.sourceAttachment(next, previous);
  diffMemberships(
    previous?.collectionIds ?? [],
    collectionIds,
    (collectionId, present) =>
      meta.setSourceMembership(id, collectionId, present),
  );
  diffMemberships(previous?.readBy ?? [], readBy ?? [], (userId, present) =>
    meta.setSourceReadBy(id, userId, present),
  );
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
