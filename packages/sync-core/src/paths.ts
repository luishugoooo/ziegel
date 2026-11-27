import { storedAttachmentKindForPath } from '@ziegel/shared';

export const PROJECT_FILE_PATH = '.ziegel/project.json';
export const REFERENCES_FILE_PATH = 'references.bib';

const roots = new Set(['notes', 'sources', 'typst']);
const windowsDevice =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function isLogicalName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(value) &&
    !/[. ]$/.test(value) &&
    !/^\.(?:ziegel-|git$)/i.test(value) &&
    !windowsDevice.test(value.split('.')[0].trimEnd()) &&
    new TextEncoder().encode(value).length <= 255
  );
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
