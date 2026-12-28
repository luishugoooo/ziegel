import {
  isDenseArray,
  isValidSourceAttachment,
  isValidSourceHighlight,
} from './attachments.js';
import { isSourceAuthor } from './authors.js';
import { validSmartCollections } from './library.js';
import { isLegalFilenameSegment } from './paths.js';
import {
  type Collection,
  extendedTextFields,
  type SourceAttachment,
  type SourceItem,
  sourceTypeLabels,
  type WorkspaceData,
  type WorkspaceFileData,
  type WorkspaceMeta,
} from './types.js';

export const WORKSPACE_FORMAT_VERSION = 2;

export const optionalSourceTextFields = [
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
] as const;

export const sourceDataKeys = [
  'title',
  'citekey',
  'type',
  'authors',
  'editors',
  'translators',
  'tags',
  'importOrigins',
  'createdAt',
  'updatedAt',
  ...optionalSourceTextFields,
] as const;

const forbiddenSourceKeys = [
  'attachment',
  'additionalAttachments',
  'attachmentDocId',
  'primaryAttachmentDocId',
  'attachmentDocs',
] as const;

export class UnsupportedWorkspaceVersionError extends Error {
  readonly version: number;

  constructor(version: number) {
    super(
      `Unsupported workspace format version ${version} (expected ${WORKSPACE_FORMAT_VERSION}).`,
    );
    this.name = 'UnsupportedWorkspaceVersionError';
    this.version = version;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively omit `undefined` properties from plain objects so serializers
 * like Loro never encode absent optional fields as `null`.
 */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    const dense: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (Object.hasOwn(value, i) && value[i] !== undefined) {
        dense.push(stripUndefined(value[i]));
      }
    }
    return dense as T;
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) result[key] = stripUndefined(entry);
    }
    return result as T;
  }
  return value;
}

export function isSupportedWorkspaceVersion(
  value: unknown,
): value is typeof WORKSPACE_FORMAT_VERSION {
  return value === WORKSPACE_FORMAT_VERSION;
}

export function isValidWorkspaceMetaShape(
  value: unknown,
): value is WorkspaceMeta {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.version === 'number' &&
    Number.isSafeInteger(value.version)
  );
}

export function isValidWorkspaceMeta(value: unknown): value is WorkspaceMeta {
  return (
    isValidWorkspaceMetaShape(value) &&
    isSupportedWorkspaceVersion(value.version)
  );
}

export function isValidCollection(value: unknown): value is Collection {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.createdAt === 'string' &&
    (value.parentId === undefined ||
      value.parentId === null ||
      (typeof value.parentId === 'string' && value.parentId.length > 0))
  );
}

export function isValidCollectionList(value: unknown): value is Collection[] {
  if (!isDenseArray(value)) return false;
  const parents = new Map<string, string | null>();
  for (const row of value) {
    if (!isValidCollection(row) || parents.has(row.id)) return false;
    parents.set(row.id, row.parentId ?? null);
  }
  for (const id of parents.keys()) {
    const seen = new Set<string>();
    let current: string | null = id;
    while (current) {
      if (seen.has(current) || !parents.has(current)) return false;
      seen.add(current);
      current = parents.get(current) ?? null;
    }
  }
  return true;
}

export function isValidNoteCollectionIds(
  value: unknown,
): value is Record<string, string[]> {
  return (
    isPlainObject(value) &&
    Object.values(value).every(
      (ids) =>
        isDenseArray(ids) &&
        ids.every((id) => typeof id === 'string' && id.length > 0),
    )
  );
}

export function isValidWorkspaceFileData(
  value: unknown,
  options?: { expectedWorkspaceId?: string },
): value is WorkspaceFileData {
  if (!isPlainObject(value) || !isValidWorkspaceMeta(value.meta)) return false;
  if (
    options?.expectedWorkspaceId !== undefined &&
    value.meta.id !== options.expectedWorkspaceId
  ) {
    return false;
  }
  return (
    isValidCollectionList(value.collections) &&
    validSmartCollections(value.smartCollections) &&
    isValidCollectionList(value.noteCollections) &&
    isValidNoteCollectionIds(value.noteCollectionIds)
  );
}

export function assertValidWorkspaceFileData(
  value: unknown,
  options?: { expectedWorkspaceId?: string },
): WorkspaceFileData {
  if (
    isPlainObject(value) &&
    isValidWorkspaceMetaShape(value.meta) &&
    !isSupportedWorkspaceVersion(value.meta.version)
  ) {
    throw new UnsupportedWorkspaceVersionError(value.meta.version);
  }
  if (!isValidWorkspaceFileData(value, options)) {
    throw new Error('Invalid Ziegel workspace.');
  }
  return value;
}

export function isValidSourceId(value: unknown): value is string {
  return (
    isLegalFilenameSegment(value) && isLegalFilenameSegment(`${value}.json`)
  );
}

export function isValidSourceAttachments(
  value: unknown,
): value is SourceAttachment[] {
  if (!isDenseArray(value)) return false;
  const seenHashes = new Set<string>();
  const seenPaths = new Set<string>();
  for (const file of value) {
    if (!isValidSourceAttachment(file)) return false;
    const foldedPath = file.path.normalize('NFC').toLowerCase();
    if (seenHashes.has(file.sha256) || seenPaths.has(foldedPath)) return false;
    seenHashes.add(file.sha256);
    seenPaths.add(foldedPath);
  }
  return true;
}

export function isValidSourceItem(
  value: unknown,
  options?: { expectedId?: string },
): value is SourceItem {
  if (!isPlainObject(value)) return false;
  if (forbiddenSourceKeys.some((key) => key in value)) return false;
  if (
    !isValidSourceId(value.id) ||
    (options?.expectedId !== undefined && value.id !== options.expectedId)
  ) {
    return false;
  }
  const sourceId = value.id;
  if (
    typeof value.title !== 'string' ||
    typeof value.citekey !== 'string' ||
    typeof value.type !== 'string' ||
    !Object.hasOwn(sourceTypeLabels, value.type)
  ) {
    return false;
  }
  if (!isDenseArray(value.authors) || !value.authors.every(isSourceAuthor)) {
    return false;
  }
  if (
    (value.editors !== undefined &&
      (!isDenseArray(value.editors) || !value.editors.every(isSourceAuthor))) ||
    (value.translators !== undefined &&
      (!isDenseArray(value.translators) ||
        !value.translators.every(isSourceAuthor)))
  ) {
    return false;
  }
  if (
    !isDenseArray(value.tags) ||
    !value.tags.every((tag) => typeof tag === 'string')
  ) {
    return false;
  }
  if (
    !isDenseArray(value.collectionIds) ||
    !value.collectionIds.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return false;
  }
  if (
    value.readBy !== undefined &&
    (!isDenseArray(value.readBy) ||
      !value.readBy.every(
        (id) => typeof id === 'string' && id.trim().length > 0,
      ))
  ) {
    return false;
  }
  if (
    value.importOrigins !== undefined &&
    (!isDenseArray(value.importOrigins) ||
      !value.importOrigins.every(
        (id) => typeof id === 'string' && id.length > 0,
      ))
  ) {
    return false;
  }
  if (!isValidSourceAttachments(value.attachments)) return false;
  if (!isDenseArray(value.highlights)) {
    return false;
  }
  const seenHighlightIds = new Set<string>();
  for (const item of value.highlights) {
    if (
      !isValidSourceHighlight(item, sourceId) ||
      !isLegalFilenameSegment(item.id) ||
      seenHighlightIds.has(item.id)
    ) {
      return false;
    }
    seenHighlightIds.add(item.id);
  }
  if (
    !optionalSourceTextFields.every(
      (key) => value[key] === undefined || typeof value[key] === 'string',
    )
  ) {
    return false;
  }
  return (
    typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
  );
}

export function assertUniqueWorkspaceSources(
  sources: readonly SourceItem[],
): void {
  const sourceIds = new Set<string>();
  const highlightIds = new Set<string>();
  for (const source of sources) {
    const foldedId = source.id.normalize('NFC').toLowerCase();
    if (sourceIds.has(foldedId)) {
      throw new Error(`Duplicate source ID: ${source.id}`);
    }
    sourceIds.add(foldedId);
    for (const highlight of source.highlights) {
      if (highlightIds.has(highlight.id)) {
        throw new Error(`Duplicate highlight ID: ${highlight.id}`);
      }
      highlightIds.add(highlight.id);
    }
  }
}

export function isValidWorkspaceData(value: unknown): value is WorkspaceData {
  if (!isValidWorkspaceFileData(value)) return false;
  const sources = (value as unknown as Record<string, unknown>).sources;
  if (!isDenseArray(sources)) return false;
  const ids = new Set<string>();
  const highlightIds = new Set<string>();
  for (const source of sources) {
    if (!isValidSourceItem(source)) return false;
    const foldedId = source.id.normalize('NFC').toLowerCase();
    if (ids.has(foldedId)) return false;
    ids.add(foldedId);
    for (const highlight of source.highlights) {
      if (highlightIds.has(highlight.id)) return false;
      highlightIds.add(highlight.id);
    }
  }
  return true;
}
