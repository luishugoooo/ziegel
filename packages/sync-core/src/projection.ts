import type {
  Collection,
  ProjectData,
  SourceAttachment,
  SourceHighlight,
  SourceItem,
} from '@ziegel/shared';
import {
  isSmartCollection,
  isSupportedProjectVersion,
  isValidProjectMeta,
  isValidSourceHighlight,
  isValidSourceItem,
  sourceDataKeys,
} from '@ziegel/shared';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import { LoroMap, type LoroTree, type LoroTreeNode } from 'loro-crdt';
import {
  attachmentKindForPath,
  compareId,
  foldedName,
  isLogicalName,
  isManifestRoot,
  sourceFilePath,
} from './paths.js';
import {
  APP_SCHEMA_VERSION,
  type ManifestEntry,
  type MetaCrdtDoc,
  readMemberships,
} from './schema.js';

export type ProjectedEntry = ManifestEntry & { path: string };
export interface ProjectionWarning {
  kind: 'manifest' | 'source' | 'highlight' | 'collection';
  id: string;
  reason: string;
}
export interface ProjectProjection {
  project: ProjectData;
  entries: ProjectedEntry[];
  sourceFiles: Array<{ path: string; source: SourceItem }>;
  warnings: ProjectionWarning[];
}

function projectCollections(
  tree: LoroTree,
  warn: (id: string, reason: string) => void,
): Collection[] {
  const result: Collection[] = [];
  const ids = new Set<string>();
  const stack = tree
    .roots()
    .reverse()
    .map((node) => ({ node, parentId: null as string | null }));
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { node, parentId } = item;
    const { id, name, createdAt } = node.data.toJSON();
    if (
      typeof id !== 'string' ||
      !id ||
      ids.has(id) ||
      typeof name !== 'string' ||
      typeof createdAt !== 'string'
    ) {
      warn(node.id, 'Invalid or duplicate collection');
      continue;
    }
    ids.add(id);
    result.push({ id, name, createdAt, parentId });
    for (const child of (node.children() ?? []).reverse())
      stack.push({ node: child, parentId: id });
  }
  return result;
}

function readEntry(node: LoroTreeNode): ManifestEntry | undefined {
  const { docId, name, kind, blob } = node.data.toJSON();
  if (!isLogicalName(docId) || docId === META_DOC_ID || !isLogicalName(name))
    return;
  if (kind === 'folder' || kind === 'text') return { docId, name, kind };
  if (kind !== 'blob' || !blob || typeof blob !== 'object') return;
  const { blobId, sizeBytes } = blob as {
    blobId?: unknown;
    sizeBytes?: unknown;
  };
  if (typeof blobId !== 'string' || !/^[a-f0-9]{64}$/.test(blobId)) return;
  if (
    sizeBytes !== undefined &&
    (typeof sizeBytes !== 'number' ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0)
  )
    return;
  return {
    docId,
    name,
    kind,
    blobId,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

function suffixedName(name: string, docId: string, index: number): string {
  const extensionIndex = name.lastIndexOf('.');
  const extension = extensionIndex > 0 ? name.slice(extensionIndex) : '';
  const suffix = `~${docId}${index > 1 ? `~${index}` : ''}`;
  const stem = extensionIndex > 0 ? name.slice(0, extensionIndex) : name;
  const full = stem + suffix + extension;
  if (isLogicalName(full)) return full;
  // Truncate by code point to keep Unicode well formed.
  return (
    [...stem].slice(0, 20).join('') +
    '~' +
    [...docId].slice(0, 20).join('') +
    '~' +
    index +
    [...extension]
      .slice(0, 12)
      .join('')
      .replace(/[. ]+$/, '')
  );
}

function projectManifest(
  doc: MetaCrdtDoc,
  collectionIds: Set<string>,
  warnings: ProjectionWarning[],
) {
  const entries: ProjectedEntry[] = [];
  const noteCollectionIds: Record<string, string[]> = {};
  const seenDocIds = new Set<string>();
  const stack = [{ nodes: doc.manifest.roots(), parentPath: '' }];
  const warn = (id: string, reason: string) =>
    warnings.push({ kind: 'manifest', id, reason });
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { nodes, parentPath } = item;
    const siblings = nodes
      .flatMap((node) => {
        const entry = readEntry(node);
        if (node.isDeleted()) return [];
        if (
          !entry ||
          (!parentPath &&
            (entry.kind !== 'folder' || !isManifestRoot(entry.name)))
        ) {
          warn(node.id, 'Invalid manifest entry or root');
          return [];
        }
        return [{ node, entry }];
      })
      .sort(
        (a, b) =>
          compareId(a.entry.docId, b.entry.docId) ||
          compareId(a.node.id, b.node.id),
      );
    const reserved = new Set(
      siblings.map(({ entry }) => foldedName(entry.name)),
    );
    const claimed = new Set<string>();
    for (const { node, entry } of siblings) {
      if (seenDocIds.has(entry.docId)) {
        warn(node.id, 'Duplicate document ID');
        continue;
      }
      let name = entry.name;
      const folded = foldedName(name);
      if (claimed.has(folded)) {
        if (!parentPath) {
          warn(node.id, 'Duplicate manifest root');
          continue;
        }
        let index = 0;
        do {
          name = suffixedName(entry.name, entry.docId, ++index);
        } while (
          reserved.has(foldedName(name)) ||
          claimed.has(foldedName(name))
        );
      }
      claimed.add(foldedName(name));
      seenDocIds.add(entry.docId);
      const path = parentPath ? `${parentPath}/${name}` : name;
      entries.push({ ...entry, path });
      const children = node.children() ?? [];
      // A folder deletion hides its subtree, including concurrent edits to
      // descendant metadata or text. A Loro move out of the subtree can survive.
      if (entry.kind === 'folder')
        stack.push({ nodes: children, parentPath: path });
      else if (children.length)
        warn(node.id, 'Children of a file were quarantined');
      if (entry.kind === 'text' && path.startsWith('notes/')) {
        const ids = readMemberships(node.data, 'noteCollectionIds').filter(
          (id) => collectionIds.has(id),
        );
        if (ids.length) noteCollectionIds[path] = ids;
      }
    }
  }
  entries.sort((a, b) => compareId(a.path, b.path));
  return { entries, noteCollectionIds };
}

export function isSupportedAppSchema(version: unknown): boolean {
  return version === APP_SCHEMA_VERSION;
}

export function isSupportedMetaDoc(doc: MetaCrdtDoc): boolean {
  return (
    isSupportedAppSchema(doc.appSchemaVersion) &&
    isSupportedProjectVersion(doc.meta.get('version'))
  );
}

export function projectMetadata(doc: MetaCrdtDoc): ProjectProjection {
  if (!isSupportedAppSchema(doc.appSchemaVersion))
    throw new Error('Unsupported app schema');
  const { id, name, createdAt, updatedAt, version } = doc.meta.toJSON();
  const meta = { id, name, createdAt, updatedAt, version };
  if (!isValidProjectMeta(meta)) {
    throw new Error('Invalid project metadata');
  }
  const warnings: ProjectionWarning[] = [];
  const warnCollection = (id: string, reason: string) =>
    warnings.push({ kind: 'collection', id, reason });
  const collections = projectCollections(doc.collections, warnCollection);
  const noteCollections = projectCollections(
    doc.noteCollections,
    warnCollection,
  );
  const sourceCollectionIds = new Set(collections.map((item) => item.id));
  const { entries, noteCollectionIds } = projectManifest(
    doc,
    new Set(noteCollections.map((item) => item.id)),
    warnings,
  );
  const highlights = new Map<string, SourceHighlight[]>();
  for (const id of doc.highlights.keys().sort()) {
    const item = doc.highlights.get(id) as Record<string, unknown> | undefined;
    if (
      item?.id !== id ||
      !isLogicalName(id) ||
      !isValidSourceHighlight(item)
    ) {
      warnings.push({ kind: 'highlight', id, reason: 'Invalid highlight' });
      continue;
    }
    const list = highlights.get(item.sourceId);
    if (list) list.push(item);
    else highlights.set(item.sourceId, [item]);
  }
  const sourceFiles: ProjectProjection['sourceFiles'] = [];
  const claimedSourcePaths = new Set<string>();
  const entriesByDocument = new Map(
    entries.map((entry) => [entry.docId, entry]),
  );
  const readByKeys = new Set(doc.sourceReadBy.keys());
  for (const id of doc.sources.keys().sort()) {
    const path = sourceFilePath(id);
    const data = doc.sources.get(id);
    try {
      const folded = path ? foldedName(path) : '';
      if (
        !path ||
        !(data instanceof LoroMap) ||
        claimedSourcePaths.has(folded)
      ) {
        warnings.push({
          kind: 'source',
          id,
          reason: 'Invalid or colliding source path',
        });
        continue;
      }
      const raw = data.toJSON();
      const { primaryAttachmentDocId, attachmentDocs } = raw;
      const fields: Record<string, unknown> = {};
      for (const key of sourceDataKeys) {
        if (Object.hasOwn(raw, key)) fields[key] = raw[key];
      }
      const attachments: SourceAttachment[] = [];
      const docs =
        attachmentDocs &&
        typeof attachmentDocs === 'object' &&
        !Array.isArray(attachmentDocs)
          ? Object.entries(attachmentDocs)
          : [];
      // Promote the same remaining file on every replica if the primary was removed concurrently.
      docs.sort(([a], [b]) =>
        a === primaryAttachmentDocId
          ? -1
          : b === primaryAttachmentDocId
            ? 1
            : compareId(a, b),
      );
      for (const [docId, raw] of docs) {
        const entry = entriesByDocument.get(docId);
        const kind = attachmentKindForPath(entry?.path);
        if (!kind || entry?.kind !== 'blob') {
          warnings.push({
            kind: 'source',
            id,
            reason: 'Invalid attachment document',
          });
          continue;
        }
        if (attachments.some((file) => file.sha256 === entry.blobId)) continue;
        const attachmentMeta =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Partial<SourceAttachment>)
            : undefined;
        const file: SourceAttachment = {
          kind,
          path: entry.path,
          sha256: entry.blobId,
        };
        if (
          typeof attachmentMeta?.name === 'string' &&
          attachmentMeta.name.trim()
        )
          file.name = attachmentMeta.name;
        if (
          kind === 'pdf' &&
          Array.isArray(attachmentMeta?.pageLabels) &&
          attachmentMeta.pageLabels.every((label) => typeof label === 'string')
        )
          file.pageLabels = attachmentMeta.pageLabels;
        attachments.push(file);
      }
      const readBy = readByKeys.has(id)
        ? readMemberships(doc.sourceReadBy, id)
        : [];
      const candidate = {
        ...fields,
        id,
        attachments,
        ...(readBy.length && { readBy }),
        collectionIds: readMemberships(data, 'collectionIds').filter((cid) =>
          sourceCollectionIds.has(cid),
        ),
        highlights: highlights.get(id) ?? [],
      };
      if (!isValidSourceItem(candidate, { expectedId: id })) {
        warnings.push({ kind: 'source', id, reason: 'Invalid source data' });
        continue;
      }
      claimedSourcePaths.add(folded);
      sourceFiles.push({
        path,
        source: candidate,
      });
    } finally {
      if (data instanceof LoroMap) data.free();
    }
  }
  const smartCollections = Object.entries(doc.smartCollections.toJSON())
    .flatMap(([id, entry]) =>
      isSmartCollection(entry) && entry.id === id ? [entry] : [],
    )
    .sort((a, b) => compareId(a.id, b.id));
  return {
    project: {
      meta,
      ...(smartCollections.length ? { smartCollections } : {}),
      collections,
      noteCollections,
      noteCollectionIds,
      sources: sourceFiles.map((file) => file.source),
    },
    entries,
    sourceFiles,
    warnings,
  };
}
