import type {
  Collection,
  PdfHighlight,
  ProjectData,
  ProjectMeta,
  SourceItem,
} from '@ziegel/shared';
import { META_DOC_ID } from '@ziegel-app/sync-protocol';
import { LoroMap, type LoroTree, type LoroTreeNode } from 'loro-crdt';
import {
  compareId,
  foldedName,
  isLogicalName,
  isManifestPath,
  isManifestRoot,
  sourceFilePath,
} from './paths.js';
import {
  MAX_SUPPORTED_APP_SCHEMA_VERSION,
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
  const size = sizeBytes ?? undefined;
  if (typeof blobId !== 'string' || !/^[a-f0-9]{64}$/.test(blobId)) return;
  if (
    size !== undefined &&
    (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
  )
    return;
  return { docId, name, kind, blobId, sizeBytes: size };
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
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version >= 1 &&
    version <= MAX_SUPPORTED_APP_SCHEMA_VERSION
  );
}

export function projectMetadata(doc: MetaCrdtDoc): ProjectProjection {
  if (!isSupportedAppSchema(doc.appSchemaVersion))
    throw new Error('Unsupported app schema');
  const { id, name, createdAt, updatedAt, version } = doc.meta.toJSON();
  if (
    [id, name, createdAt, updatedAt].some(
      (value) => typeof value !== 'string',
    ) ||
    !Number.isSafeInteger(version)
  ) {
    throw new Error('Invalid project metadata');
  }
  const meta = { id, name, createdAt, updatedAt, version } as ProjectMeta;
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
    new Set([
      ...sourceCollectionIds,
      ...noteCollections.map((item) => item.id),
    ]),
    warnings,
  );
  const highlights = new Map<string, PdfHighlight[]>();
  for (const id of doc.highlights.keys().sort()) {
    const item = doc.highlights.get(id) as Partial<PdfHighlight> | undefined;
    if (
      !item ||
      typeof item !== 'object' ||
      item.id !== id ||
      typeof item.sourceId !== 'string' ||
      typeof item.text !== 'string' ||
      !Number.isSafeInteger(item.page) ||
      !Array.isArray(item.rects)
    ) {
      warnings.push({ kind: 'highlight', id, reason: 'Invalid highlight' });
      continue;
    }
    const list = highlights.get(item.sourceId) ?? [];
    list.push(item as PdfHighlight);
    highlights.set(item.sourceId, list);
  }
  const sourceFiles: ProjectProjection['sourceFiles'] = [];
  const claimedSourcePaths = new Set<string>();
  const pathsByDocument = new Map(
    entries.map((entry) => [entry.docId, entry.path]),
  );
  for (const id of doc.sources.keys().sort()) {
    const path = sourceFilePath(id);
    const data = doc.sources.get(id);
    if (
      !path ||
      !(data instanceof LoroMap) ||
      claimedSourcePaths.has(foldedName(path))
    ) {
      warnings.push({
        kind: 'source',
        id,
        reason: 'Invalid or colliding source path',
      });
      continue;
    }
    const { collectionIds: _, noteDocId, pdfDocId, ...fields } = data.toJSON();
    if (
      typeof fields.title !== 'string' ||
      typeof fields.citekey !== 'string' ||
      typeof fields.type !== 'string' ||
      !Array.isArray(fields.authors) ||
      !Array.isArray(fields.tags)
    ) {
      warnings.push({ kind: 'source', id, reason: 'Invalid source data' });
      continue;
    }
    for (const [field, root, docId] of [
      ['notePath', 'notes/', noteDocId],
      ['pdfPath', 'sources/', pdfDocId],
    ] as const) {
      const value =
        typeof docId === 'string' ? pathsByDocument.get(docId) : fields[field];
      if (value === undefined) {
        delete fields[field];
        continue;
      }
      if (
        typeof value !== 'string' ||
        !value.startsWith(root) ||
        !isManifestPath(value)
      ) {
        warnings.push({ kind: 'source', id, reason: `Invalid ${field}` });
        delete fields[field];
      } else {
        fields[field] = value;
      }
    }
    claimedSourcePaths.add(foldedName(path));
    sourceFiles.push({
      path,
      source: {
        ...fields,
        id,
        collectionIds: readMemberships(data, 'collectionIds').filter((id) =>
          sourceCollectionIds.has(id),
        ),
        highlights: highlights.get(id) ?? [],
      } as SourceItem,
    });
  }
  return {
    project: {
      meta,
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
