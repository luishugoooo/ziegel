import {
  isLegalFilenameSegment,
  storedAttachmentKindForPath,
} from '@ziegel/shared';

export const WORKSPACE_FILE_PATH = '.ziegel/workspace.json';
export const REFERENCES_FILE_PATH = 'references.bib';

const roots = new Set(['notes', 'sources', 'typst']);
export function isLogicalName(value: unknown): value is string {
  return isLegalFilenameSegment(value);
}

export function isManifestRoot(name: string): boolean {
  return roots.has(name);
}

export function isManifestPath(path: string): boolean {
  const parts = path.split('/');
  return isManifestRoot(parts[0]) && parts.every(isLogicalName);
}

export function sourceFilePath(id: unknown): string | undefined {
  if (!isLogicalName(id) || !isLogicalName(`${id}.json`)) return undefined;
  return `.ziegel/sources/${id}.json`;
}

export function foldedName(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function compareId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export const attachmentKindForPath = storedAttachmentKindForPath;
