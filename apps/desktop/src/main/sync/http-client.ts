import type { BlobTransferAdapter } from '@ziegel/sync-core';
import {
  type AccountStorage,
  type ApiErrorResponse,
  type BillingCheckoutResponse,
  type BillingInterval,
  type BillingPortalResponse,
  type BlobMeta,
  type CreateInviteRequest,
  type CreateInviteResponse,
  type CreateWorkspaceResponse,
  EMAIL_OTP_PATTERN,
  type EmailChangeRequestResponse,
  type EmailChangeVerifyResponse,
  type GetWorkspaceResponse,
  INVITE_LINK_TOKEN_PATTERN,
  type InvitePreviewResponse,
  type ListInvitesResponse,
  type ListMembersResponse,
  type ListWorkspacesResponse,
  type MemberRole,
  type MeResponse,
  normalizeInviteCode,
  type OtpRequestResponse,
  type OtpVerifyResponse,
  type PasskeyExchangeResponse,
  type PasskeyHandoffResponse,
  type PatchMemberResponse,
  type PatchMeResponse,
  type PatchWorkspaceResponse,
  type PutBlobResponse,
  type RedeemInviteResponse,
  routes,
  type WsTicketResponse,
} from '@ziegel-app/sync-protocol';

declare const __ZIEGEL_SYNC_URL__: string | undefined;

export const DEFAULT_SYNC_URL = normalizeSyncUrl(
  typeof __ZIEGEL_SYNC_URL__ === 'string' && __ZIEGEL_SYNC_URL__.trim()
    ? __ZIEGEL_SYNC_URL__
    : 'https://sync.ziegel.app',
);
const CLOCK_SKEW_THRESHOLD_MS = 2_000;

export function serverClockSkewMs(
  response: Response,
  sentAt: number,
  receivedAt: number,
): number {
  const header = response.headers.get('date');
  if (!header) return 0;
  const serverMs = Date.parse(header);
  if (!Number.isFinite(serverMs)) return 0;
  // HTTP Date headers have 1-second resolution (truncated down); compare the
  // request midpoint against the midpoint of that server second and ignore small jitter.
  const localMid = Math.round((sentAt + receivedAt) / 2);
  const skew = localMid - (serverMs + 500);
  return Math.abs(skew) > CLOCK_SKEW_THRESHOLD_MS ? skew : 0;
}

export function adjustExpiryForClockSkew(
  expiresAt: string,
  skewMs: number,
): string {
  if (!skewMs) return expiresAt;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? new Date(ms + skewMs).toISOString() : expiresAt;
}

export function normalizeSyncUrl(value: string) {
  const url = new URL(value.trim());
  if (
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Enter an HTTPS sync server URL or a local development URL.',
    );
  return url.origin;
}

export function parseInviteToken(value: string, endpoint?: string) {
  let token = value.trim();
  let isWebJoinUrl = false;
  if (token.includes('://')) {
    const url = new URL(token);
    if (
      endpoint &&
      ['https:', 'http:'].includes(url.protocol) &&
      url.origin !== endpoint
    )
      throw new Error('This invite belongs to a different sync server.');
    const isHttp = ['https:', 'http:'].includes(url.protocol);
    isWebJoinUrl = isHttp;
    const match =
      url.protocol === 'ziegel:' && url.host === 'join'
        ? /^\/([^/]+)$/.exec(url.pathname)
        : isHttp
          ? /^\/join\/([^/]+)$/.exec(url.pathname)
          : null;
    token = match?.[1] ?? '';
  }
  if (INVITE_LINK_TOKEN_PATTERN.test(token)) return token;
  if (!isWebJoinUrl) {
    const code = normalizeInviteCode(token);
    if (code) return code;
  }
  throw new Error('Invalid sync invite.');
}

export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly response?: ApiErrorResponse,
  ) {
    super(response?.message ?? `Sync server returned HTTP ${status}`);
  }
}

export class SyncNetworkError extends Error {
  constructor(cause: unknown) {
    super('Could not reach sync server', { cause });
  }
}

export function isBillingRequiredError(error: unknown): error is SyncHttpError {
  return (
    error instanceof SyncHttpError &&
    (error.status === 402 || error.response?.code === 'subscription_required')
  );
}

function parseAccountStorage(value: unknown): AccountStorage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const fields = [
    raw.blobBytes,
    raw.blobQuotaBytes,
    raw.docBytes,
    raw.docQuotaBytes,
  ];
  if (
    !fields.every(
      (field) =>
        typeof field === 'number' && Number.isFinite(field) && field >= 0,
    )
  ) {
    return undefined;
  }
  const [blobBytes, blobQuotaBytes, docBytes, docQuotaBytes] =
    fields as number[];
  return { blobBytes, blobQuotaBytes, docBytes, docQuotaBytes };
}

function parseSessionExpiresAt(
  value: unknown,
  skewMs: number,
): string | undefined {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    return undefined;
  }
  return adjustExpiryForClockSkew(value, skewMs);
}

export class SyncHttpClient {
  constructor(
    readonly endpointUrl: string,
    private readonly token?: string,
  ) {}

  async request(path: string, options: RequestInit, timeout = 20_000) {
    const headers = new Headers(options.headers);
    if (this.token) headers.set('authorization', `Bearer ${this.token}`);
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(new URL(path, this.endpointUrl), {
      ...options,
      headers,
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, deadline])
        : deadline,
    });
    if (!response.ok) {
      const error = await response.json().catch(() => undefined);
      throw new SyncHttpError(
        response.status,
        error as ApiErrorResponse | undefined,
      );
    }
    return response;
  }

  async downloadBlob(path: string, signal?: AbortSignal, timeout = 300_000) {
    const headers = new Headers();
    if (this.token) headers.set('authorization', `Bearer ${this.token}`);
    const deadline = AbortSignal.timeout(timeout);
    const requestSignal = signal
      ? AbortSignal.any([signal, deadline])
      : deadline;
    const response = await fetch(new URL(path, this.endpointUrl), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: requestSignal,
    });
    if (
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307
    ) {
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => {});
      if (!location) throw new SyncHttpError(response.status);
      const originProtocol = new URL(this.endpointUrl).protocol;
      const target = new URL(location, this.endpointUrl);
      if (
        (target.protocol !== 'https:' &&
          !(target.protocol === 'http:' && originProtocol === 'http:')) ||
        target.username ||
        target.password
      ) {
        throw new Error('Sync server returned an unsafe blob redirect URL.');
      }
      // Never forward the sync server's Authorization header to the presigned S3 URL.
      const redirected = await fetch(target, {
        method: 'GET',
        redirect: 'error',
        signal: requestSignal,
      });
      if (!redirected.ok) {
        void redirected.body?.cancel().catch(() => {});
        throw new SyncHttpError(redirected.status);
      }
      return redirected;
    }
    if (!response.ok) {
      const error = await response.json().catch(() => undefined);
      throw new SyncHttpError(
        response.status,
        error as ApiErrorResponse | undefined,
      );
    }
    return response;
  }

  private async jsonWithSkew<T>(
    method: string,
    path: string,
    data?: object,
    signal?: AbortSignal,
  ): Promise<{ data: T; skewMs: number }> {
    const sentAt = Date.now();
    const response = await this.request(path, {
      method,
      signal,
      ...(data && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
      }),
    });
    const receivedAt = Date.now();
    const skewMs = serverClockSkewMs(response, sentAt, receivedAt);
    const body =
      response.status === 204
        ? (undefined as T)
        : ((await response.json()) as T);
    return { data: body, skewMs };
  }

  private async json<T>(
    method: string,
    path: string,
    data?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    return (await this.jsonWithSkew<T>(method, path, data, signal)).data;
  }

  requestOtp(email: string) {
    return this.json<OtpRequestResponse>('POST', routes.otpRequest, { email });
  }

  verifyOtp(email: string, code: string) {
    if (!EMAIL_OTP_PATTERN.test(code))
      throw new Error('Enter the six-digit sign-in code.');
    return this.json<OtpVerifyResponse>('POST', routes.otpVerify, {
      email,
      code,
    });
  }

  requestEmailChange(email: string) {
    return this.json<EmailChangeRequestResponse>(
      'POST',
      routes.emailChangeRequest,
      { email },
    );
  }

  verifyEmailChange(email: string, code: string) {
    if (!EMAIL_OTP_PATTERN.test(code))
      throw new Error('Enter the six-digit verification code.');
    return this.json<EmailChangeVerifyResponse>(
      'POST',
      routes.emailChangeVerify,
      { email, code },
    );
  }

  async startPasskeyHandoff(
    challenge: string,
  ): Promise<PasskeyHandoffResponse> {
    const { data, skewMs } = await this.jsonWithSkew<PasskeyHandoffResponse>(
      'POST',
      routes.passkeyHandoff,
      { challenge },
    );
    return {
      ...data,
      expiresAt: adjustExpiryForClockSkew(data.expiresAt, skewMs),
    };
  }

  exchangePasskeyCode(code: string, verifier: string) {
    return this.json<PasskeyExchangeResponse>('POST', routes.passkeyExchange, {
      code,
      verifier,
    });
  }

  async getMe(): Promise<MeResponse> {
    const sentAt = Date.now();
    const response = await this.request(routes.me, { method: 'GET' }).catch(
      (error: unknown) => {
        if (
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'TimeoutError')
        )
          throw new SyncNetworkError(error);
        throw error;
      },
    );
    const receivedAt = Date.now();
    const skewMs = serverClockSkewMs(response, sentAt, receivedAt);
    const me = (await response.json()) as MeResponse;
    if (!me?.billing || typeof me.billing.entitled !== 'boolean')
      throw new Error('Invalid billing data from sync server');
    const storage = parseAccountStorage(me.storage);
    const sessionExpiresAt = parseSessionExpiresAt(me.sessionExpiresAt, skewMs);
    return {
      id: me.id,
      email: me.email,
      name: me.name,
      billing: me.billing,
      ...(storage ? { storage } : {}),
      ...(sessionExpiresAt ? { sessionExpiresAt } : {}),
    };
  }
  createBillingCheckout(interval: BillingInterval) {
    return this.json<BillingCheckoutResponse>('POST', routes.billingCheckout, {
      interval,
    });
  }
  createBillingPortal() {
    return this.json<BillingPortalResponse>('POST', routes.billingPortal, {});
  }
  updateMe(name: string | null) {
    return this.json<PatchMeResponse>('PATCH', routes.me, { name });
  }
  logout() {
    return this.json<void>('POST', routes.logout);
  }
  mintWsTicket(workspaceId: string, signal?: AbortSignal) {
    return this.json<WsTicketResponse>(
      'POST',
      routes.wsTicket,
      { workspaceId },
      signal,
    );
  }

  listWorkspaces() {
    return this.json<ListWorkspacesResponse>('GET', routes.workspaces);
  }
  createWorkspace(name: string) {
    return this.json<CreateWorkspaceResponse>('POST', routes.workspaces, {
      name,
    });
  }

  getWorkspace(id: string) {
    return this.json<GetWorkspaceResponse>('GET', routes.workspace(id));
  }
  patchWorkspace(id: string, name: string) {
    return this.json<PatchWorkspaceResponse>('PATCH', routes.workspace(id), {
      name,
    });
  }

  deleteWorkspace(id: string) {
    return this.json<void>('DELETE', routes.workspace(id));
  }
  listMembers(id: string) {
    return this.json<ListMembersResponse>('GET', routes.members(id));
  }
  updateMemberRole(id: string, userId: string, role: MemberRole) {
    return this.json<PatchMemberResponse>('PATCH', routes.member(id, userId), {
      role,
    });
  }

  removeMember(id: string, userId: string) {
    return this.json<void>('DELETE', routes.member(id, userId));
  }

  leaveWorkspace(id: string) {
    return this.json<void>('POST', routes.leave(id));
  }
  async createInvite(
    id: string,
    invite: CreateInviteRequest,
  ): Promise<CreateInviteResponse> {
    const { data, skewMs } = await this.jsonWithSkew<CreateInviteResponse>(
      'POST',
      routes.invites(id),
      invite,
    );
    return {
      ...data,
      expiresAt: adjustExpiryForClockSkew(data.expiresAt, skewMs),
    };
  }

  async listInvites(id: string): Promise<ListInvitesResponse> {
    const { data, skewMs } = await this.jsonWithSkew<ListInvitesResponse>(
      'GET',
      routes.invites(id),
    );
    if (!skewMs) return data;
    return {
      invites: data.invites.map((invite) => ({
        ...invite,
        expiresAt: adjustExpiryForClockSkew(invite.expiresAt, skewMs),
      })),
    };
  }
  revokeInvite(id: string, inviteId: string) {
    return this.json<void>('DELETE', routes.invite(id, inviteId));
  }

  async previewInvite(token: string): Promise<InvitePreviewResponse> {
    const { data, skewMs } = await this.jsonWithSkew<InvitePreviewResponse>(
      'GET',
      routes.invitePreview(parseInviteToken(token, this.endpointUrl)),
    );
    return {
      ...data,
      expiresAt: adjustExpiryForClockSkew(data.expiresAt, skewMs),
    };
  }

  redeemInvite(token: string) {
    return this.json<RedeemInviteResponse>(
      'POST',
      routes.inviteRedeem(parseInviteToken(token, this.endpointUrl)),
    );
  }
}

export class HttpBlobTransferAdapter implements BlobTransferAdapter {
  constructor(private readonly http: SyncHttpClient) {}

  async head(
    workspaceId: string,
    blobId: string,
    signal?: AbortSignal,
  ): Promise<BlobMeta | undefined> {
    try {
      const { headers } = await this.http.request(
        routes.blob(workspaceId, blobId),
        { method: 'HEAD', signal },
      );
      return {
        blobId,
        sizeBytes: Number(headers.get('content-length')),
        contentType: headers.get('content-type') ?? undefined,
      };
    } catch (error) {
      if (!(error instanceof SyncHttpError && error.status === 404))
        throw error;
    }
  }

  async upload(
    workspaceId: string,
    blob: BlobMeta,
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ) {
    const init = {
      method: 'PUT',
      signal,
      body,
      duplex: 'half' as const,
      headers: {
        'content-type': blob.contentType ?? 'application/octet-stream',
        'content-length': String(blob.sizeBytes),
      },
    };
    const response = await this.http.request(
      routes.blob(workspaceId, blob.blobId),
      init,
      300_000,
    );
    return response.json() as Promise<PutBlobResponse>;
  }

  async download(workspaceId: string, blobId: string, signal?: AbortSignal) {
    const response = await this.http.downloadBlob(
      routes.blob(workspaceId, blobId),
      signal,
      300_000,
    );
    if (!response.body)
      throw new Error('Sync server returned an empty response.');
    return response.body;
  }
}
