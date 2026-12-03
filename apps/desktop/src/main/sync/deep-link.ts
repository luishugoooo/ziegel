import type { SyncAccount, SyncDeepLinkEvent } from '../../shared/ipc';

export type BillingReturnStatus = 'success' | 'cancel' | 'portal';

export type ParsedDeepLink =
  | { kind: 'focus' }
  | { kind: 'join'; token: string }
  | { kind: 'auth-callback'; code: string }
  | { kind: 'billing-return'; status: BillingReturnStatus }
  | {
      kind: 'source';
      sourceId: string;
      projectId?: string;
      page?: number;
      highlightId?: string;
    };

export interface DeepLinkSyncAdapter {
  completePasskeySignIn(code: string): Promise<SyncAccount>;
  handleBillingReturn(status: BillingReturnStatus): Promise<SyncAccount>;
}

export interface DeepLinkControllerDeps {
  focusOrCreateWindow: () => void;
  sendEvent: (event: SyncDeepLinkEvent) => boolean;
}

const SCHEME_PREFIX = /^ziegel:\/\//i;
const JOIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,256}$/;
const AUTH_CODE_PATTERN = /^[A-Za-z0-9._~-]{4,512}$/;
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

/**
 * Parses external `ziegel://` OS deep links.
 * Rejects malformed, credentialed, duplicate-param, or traversal inputs.
 */
export function parseZiegelDeepLink(raw: string): ParsedDeepLink | null {
  const trimmed = raw.trim();
  if (!trimmed || !SCHEME_PREFIX.test(trimmed)) return null;

  const withoutScheme = trimmed.slice('ziegel://'.length);
  const hashIndex = withoutScheme.indexOf('#');
  const beforeHash =
    hashIndex === -1 ? withoutScheme : withoutScheme.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  const rawAuthorityAndPath =
    queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : beforeHash.slice(queryIndex + 1);
  if (rawAuthorityAndPath.includes('\\')) return null;

  const firstSlash = rawAuthorityAndPath.indexOf('/');
  const rawAuthority =
    firstSlash === -1
      ? rawAuthorityAndPath
      : rawAuthorityAndPath.slice(0, firstSlash);
  const rawPath =
    firstSlash === -1 ? '' : rawAuthorityAndPath.slice(firstSlash);
  if (rawAuthority.includes('@') || rawAuthority.includes(':')) return null;

  const pathSegments = parseRawPathSegments(rawPath);
  if (!pathSegments) return null;

  const query = parseRawQueryParams(rawQuery);
  if (!query) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'ziegel:' || url.username || url.password || url.port) {
    return null;
  }
  const host = url.hostname.toLowerCase();

  if (!host) {
    if (pathSegments.length === 0 && !rawQuery && hashIndex === -1) {
      return { kind: 'focus' };
    }
    return null;
  }

  if (host === 'source') {
    if (pathSegments.length !== 1) return null;
    const sourceId = pathSegments[0];
    if (!isValidIdentifier(sourceId)) return null;

    let projectId: string | undefined;
    if (query.has('project')) {
      const rawProject = query.get('project')?.trim() ?? '';
      if (!isValidIdentifier(rawProject) || /[/\\]/.test(rawProject)) {
        return null;
      }
      projectId = rawProject;
    }

    let page: number | undefined;
    if (query.has('page')) {
      const rawPage = query.get('page')?.trim() ?? '';
      const parsed = Number(rawPage);
      if (
        !/^\d+$/.test(rawPage) ||
        !Number.isSafeInteger(parsed) ||
        parsed < 1
      ) {
        return null;
      }
      page = parsed;
    }

    let highlightId: string | undefined;
    if (query.has('hl')) {
      const rawHighlight = query.get('hl')?.trim() ?? '';
      if (!isValidIdentifier(rawHighlight)) return null;
      highlightId = rawHighlight;
    }

    return {
      kind: 'source',
      sourceId,
      ...(projectId ? { projectId } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(highlightId ? { highlightId } : {}),
    };
  }

  if (host === 'join') {
    if (pathSegments.length !== 1) return null;
    const token = pathSegments[0];
    if (!JOIN_TOKEN_PATTERN.test(token)) return null;
    return { kind: 'join', token };
  }

  if (host === 'auth') {
    if (pathSegments.length !== 1 || pathSegments[0] !== 'callback') {
      return null;
    }
    const code = query.get('code')?.trim() ?? '';
    if (!AUTH_CODE_PATTERN.test(code)) return null;
    return { kind: 'auth-callback', code };
  }

  if (host === 'billing') {
    if (pathSegments.length !== 1 || pathSegments[0] !== 'return') return null;
    const rawStatus = query.get('status')?.trim().toLowerCase();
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

export function bindDeepLinkWebContents(
  webContents: {
    on(event: 'did-navigate', listener: () => void): unknown;
    on(event: 'render-process-gone', listener: () => void): unknown;
  },
  controller: Pick<DeepLinkController, 'markRendererNotReady'>,
): void {
  webContents.on('did-navigate', () => {
    controller.markRendererNotReady();
  });
  webContents.on('render-process-gone', () => {
    controller.markRendererNotReady();
  });
}

export class DeepLinkController {
  private rendererReady = false;
  private syncService: DeepLinkSyncAdapter | undefined;
  private readonly pendingRawLinks: ParsedDeepLink[] = [];
  private readonly pendingEvents: SyncDeepLinkEvent[] = [];

  constructor(private readonly deps: DeepLinkControllerDeps) {}

  handleUrl(raw: string): boolean {
    const parsed = parseZiegelDeepLink(raw);
    if (!parsed) return false;
    this.dispatch(parsed);
    return true;
  }

  handleArgv(argv: readonly string[]): boolean {
    const parsed = findDeepLinkInArgv(argv);
    if (!parsed) return false;
    this.dispatch(parsed);
    return true;
  }

  focusWindow(): void {
    this.deps.focusOrCreateWindow();
  }

  setSyncService(service: DeepLinkSyncAdapter): void {
    this.syncService = service;
    while (this.pendingRawLinks.length) {
      const next = this.pendingRawLinks.shift();
      if (next) this.dispatch(next);
    }
  }

  consumePendingEvents(): SyncDeepLinkEvent[] {
    this.rendererReady = true;
    return this.pendingEvents.splice(0, this.pendingEvents.length);
  }

  markRendererNotReady(): void {
    this.rendererReady = false;
  }

  dispatch(parsed: ParsedDeepLink): void {
    this.deps.focusOrCreateWindow();
    if (parsed.kind === 'focus') return;

    if (parsed.kind === 'join') {
      this.emit({ kind: 'join', token: parsed.token });
      return;
    }

    if (parsed.kind === 'source') {
      this.emit({
        kind: 'source',
        sourceId: parsed.sourceId,
        ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
        ...(parsed.page !== undefined ? { page: parsed.page } : {}),
        ...(parsed.highlightId ? { highlightId: parsed.highlightId } : {}),
      });
      return;
    }

    const service = this.syncService;
    if (!service) {
      this.pendingRawLinks.push(parsed);
      return;
    }

    if (parsed.kind === 'billing-return') {
      void service
        .handleBillingReturn(parsed.status)
        .then((account) =>
          this.emit({
            kind: 'billing-return',
            status: parsed.status,
            account,
          }),
        )
        .catch((error: unknown) =>
          this.emit({
            kind: 'billing-error',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      return;
    }

    void service
      .completePasskeySignIn(parsed.code)
      .then((account) => this.emit({ kind: 'auth-completed', account }))
      .catch((error: unknown) =>
        this.emit({
          kind: 'auth-error',
          message: error instanceof Error ? error.message : String(error),
        }),
      );
  }

  private emit(event: SyncDeepLinkEvent): void {
    if (this.rendererReady && this.deps.sendEvent(event)) return;
    this.pendingEvents.push(event);
  }
}
