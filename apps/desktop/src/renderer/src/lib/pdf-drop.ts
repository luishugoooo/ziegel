export function hasPdfFiles(dataTransfer: DataTransfer | null): boolean {
  return Boolean(
    dataTransfer?.files.length || dataTransfer?.types.includes('Files'),
  );
}

export function extractPdfPaths(dataTransfer: DataTransfer | null): string[] {
  const paths = new Set<string>();
  for (const file of Array.from(dataTransfer?.files ?? [])) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') continue;
    const path = window.maple.files.getPath(file);
    if (path) paths.add(path);
  }
  return [...paths];
}
