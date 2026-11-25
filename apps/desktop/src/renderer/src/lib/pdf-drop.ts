import { isInternalFileDragActive } from './native-drag';

export function hasOsFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer || isInternalFileDragActive()) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (types.some((type) => type.startsWith('application/x-ziegel-'))) {
    return false;
  }
  return Boolean(dataTransfer.files.length || types.includes('Files'));
}

export function hasPdfFiles(dataTransfer: DataTransfer | null): boolean {
  return hasOsFiles(dataTransfer);
}

export function extractFilePaths(dataTransfer: DataTransfer | null): string[] {
  const paths = new Set<string>();
  for (const file of Array.from(dataTransfer?.files ?? [])) {
    const path = window.ziegel.files.getPath(file);
    if (path) paths.add(path);
  }
  return [...paths];
}

export function extractPdfPaths(dataTransfer: DataTransfer | null): string[] {
  const paths = new Set<string>();
  for (const file of Array.from(dataTransfer?.files ?? [])) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') continue;
    const path = window.ziegel.files.getPath(file);
    if (path) paths.add(path);
  }
  return [...paths];
}
