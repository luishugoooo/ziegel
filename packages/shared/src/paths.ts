const windowsDevice =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function isLegalFilenameSegment(
  value: unknown,
  options?: { allowInternal?: boolean },
): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(value) &&
    !/[. ]$/.test(value) &&
    (options?.allowInternal || !/^\.(?:ziegel-|git$)/i.test(value)) &&
    !windowsDevice.test(value.split('.')[0].trimEnd()) &&
    new TextEncoder().encode(value).length <= 255
  );
}

/**
 * Decode a `file://` URI into a local filesystem path, preserving UNC hostnames
 * (`file://server/share/a.pdf` -> `//server/share/a.pdf`) and Windows drive letters
 * (`file:///C:/My%20Papers/a.pdf` -> `C:/My Papers/a.pdf`).
 */
export function decodeFileUri(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'file:') return undefined;
    let pathname = decodeURIComponent(url.pathname);
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      return `//${url.hostname}${pathname}`;
    }
    if (/^\/[a-zA-Z]:/.test(pathname)) pathname = pathname.slice(1);
    return pathname || undefined;
  } catch {
    return undefined;
  }
}

export function normalizeImportFilePath(raw: string): string | undefined {
  const value = raw.trim();
  if (!value || value.includes('\0') || /^https?:\/\//i.test(value)) return;
  return /^file:\/\//i.test(value) ? decodeFileUri(value) : value;
}
