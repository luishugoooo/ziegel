import { attachmentKindForFilePath } from '@ziegel/shared';
import { isInternalFileDragActive } from './native-drag';

export function hasOsFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer || isInternalFileDragActive()) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (types.some((type) => type.startsWith('application/x-ziegel-'))) {
    return false;
  }
  return Boolean(dataTransfer.files.length || types.includes('Files'));
}

export function extractFilePaths(dataTransfer: DataTransfer | null): string[] {
  const paths = new Set<string>();
  for (const file of Array.from(dataTransfer?.files ?? [])) {
    const path = window.ziegel.files.getPath(file);
    if (path) paths.add(path);
  }
  return [...paths];
}

export function hasAttachmentFiles(dataTransfer: DataTransfer | null): boolean {
  if (!hasOsFiles(dataTransfer)) return false;
  const files = Array.from(dataTransfer?.files ?? []);
  return (
    files.length === 0 ||
    files.some((file) => attachmentKindForFilePath(file.name))
  );
}

export function extractAttachmentPaths(
  dataTransfer: DataTransfer | null,
): string[] {
  const paths = new Set<string>();
  for (const file of Array.from(dataTransfer?.files ?? [])) {
    if (!attachmentKindForFilePath(file.name)) continue;
    const path = window.ziegel.files.getPath(file);
    if (path) paths.add(path);
  }
  return [...paths];
}
