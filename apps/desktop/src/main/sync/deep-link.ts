export type BillingReturnStatus = 'success' | 'cancel' | 'portal';

export type ParsedDeepLink =
  | { kind: 'join'; token: string }
  | { kind: 'auth-callback'; code: string }
  | { kind: 'billing-return'; status: BillingReturnStatus };

const JOIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,256}$/;
const AUTH_CODE_PATTERN = /^[A-Za-z0-9._~-]{4,512}$/;

/**
 * Parses external `ziegel://` OS deep links.
 * Ignores internal `ziegel://source/...` links and malformed URLs.
 */
export function parseZiegelDeepLink(raw: string): ParsedDeepLink | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^ziegel:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'ziegel:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (host === 'source') return null;

  if (host === 'join') {
    const match = /^\/([^/]+)\/?$/.exec(url.pathname);
    const token = match?.[1] ?? '';
    if (!JOIN_TOKEN_PATTERN.test(token)) return null;
    return { kind: 'join', token };
  }

  if (host === 'auth') {
    if (!/^\/callback\/?$/.test(url.pathname)) return null;
    const code = url.searchParams.get('code')?.trim() ?? '';
    if (!AUTH_CODE_PATTERN.test(code)) return null;
    return { kind: 'auth-callback', code };
  }

  if (host === 'billing') {
    if (!/^\/return\/?$/.test(url.pathname)) return null;
    const rawStatus = url.searchParams.get('status')?.trim().toLowerCase();
    const status: BillingReturnStatus =
      rawStatus === 'success' ||
      rawStatus === 'cancel' ||
      rawStatus === 'portal'
        ? rawStatus
        : 'portal';
    return { kind: 'billing-return', status };
  }

  return null;
}

export function findDeepLinkInArgv(
  argv: readonly string[],
): ParsedDeepLink | null {
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    const parsed = parseZiegelDeepLink(arg);
    if (parsed) return parsed;
  }
  return null;
}
