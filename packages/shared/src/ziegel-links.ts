function encodeLinkPart(part: string): string {
  return encodeURIComponent(part).replace(/[()]/g, (char) =>
    char === '(' ? '%28' : '%29',
  );
}

export function buildSourceLink(
  sourceId: string,
  options?: Omit<SourceLink, 'sourceId'>,
): string {
  const params: string[] = [];
  if (options?.workspaceId) {
    params.push(`workspace=${encodeLinkPart(options.workspaceId)}`);
  }
  if (
    options?.page !== undefined &&
    Number.isSafeInteger(options.page) &&
    options.page >= 1
  ) {
    params.push(`page=${options.page}`);
  }
  if (options?.attachmentSha256)
    params.push(`file=${encodeLinkPart(options.attachmentSha256)}`);
  if (options?.highlightId) {
    params.push(`hl=${encodeLinkPart(options.highlightId)}`);
  }
  const base = `ziegel://source/${encodeLinkPart(sourceId)}`;
  return params.length ? `${base}?${params.join('&')}` : base;
}

export interface SourceLink {
  sourceId: string;
  workspaceId?: string;
  page?: number;
  highlightId?: string;
  attachmentSha256?: string;
}

const MAX_IDENTIFIER_LENGTH = 256;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidIdentifier(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH &&
    value !== '.' &&
    value !== '..' &&
    !hasControlChars(value)
  );
}

function parseRawPathSegments(rawPath: string): string[] | null {
  if (!rawPath) return [];
  if (!rawPath.startsWith('/')) return null;
  const rawSegments = rawPath.slice(1).split('/');
  const decodedSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const segment = rawSegments[i];
    if (!segment) {
      if (i !== rawSegments.length - 1) return null;
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '.' || decoded === '..') return null;
    decodedSegments.push(decoded);
  }
  return decodedSegments;
}

function parseRawQueryParams(rawQuery: string): Map<string, string> | null {
  const params = new Map<string, string>();
  if (!rawQuery) return params;
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return null;
    }
    if (params.has(key)) return null;
    params.set(key, value);
  }
  return params;
}

export function parseZiegelUrl(raw: string): SourceLink | null {
  const match = /^ziegel:\/\/source(\/[^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(
    raw.trim(),
  );
  if (!match || /[\\\s]/.test(match[1])) return null;
  const pathSegments = parseRawPathSegments(match[1]);
  const query = parseRawQueryParams(match[2] ?? '');
  if (!pathSegments || !query) return null;
  if (pathSegments.length !== 1) return null;
  const sourceId = pathSegments[0];
  if (!isValidIdentifier(sourceId)) return null;

  let workspaceId: string | undefined;
  if (query.has('workspace')) {
    const rawWorkspace = query.get('workspace')?.trim() ?? '';
    if (!isValidIdentifier(rawWorkspace) || /[/\\]/.test(rawWorkspace)) {
      return null;
    }
    workspaceId = rawWorkspace;
  }

  let page: number | undefined;
  if (query.has('page')) {
    const rawPage = query.get('page')?.trim() ?? '';
    const parsed = Number(rawPage);
    if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(parsed) || parsed < 1) {
      return null;
    }
    page = parsed;
  }

  const attachmentSha256 = query.get('file');
  if (
    attachmentSha256 !== undefined &&
    !/^[a-f0-9]{64}$/.test(attachmentSha256)
  )
    return null;
  let highlightId: string | undefined;
  if (query.has('hl')) {
    const rawHighlight = query.get('hl')?.trim() ?? '';
    if (!isValidIdentifier(rawHighlight)) return null;
    highlightId = rawHighlight;
  }

  return {
    sourceId,
    ...(workspaceId ? { workspaceId } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(highlightId ? { highlightId } : {}),
    ...(attachmentSha256 ? { attachmentSha256 } : {}),
  };
}
