import type { WorkspaceRole } from './frames.js';

export const AUTH_CODE = /^[A-Za-z0-9_-]{43}$/;
export function browserHandoff(origin: string, result: BrowserHandoffResponse) {
  const prefix = `${origin}/sign-in#`;
  if (
    !result.browserUrl.startsWith(prefix) ||
    !AUTH_CODE.test(result.browserUrl.slice(prefix.length)) ||
    !(Date.parse(result.expiresAt) > Date.now())
  )
    throw new Error('Invalid or expired sign-in link.');
  return result.browserUrl;
}
export function callbackCode(url: string) {
  const match = /^ziegel:\/\/auth(\/callback\?code=)([A-Za-z0-9_-]{43})$/i.exec(
    url,
  );
  return match && match[1] === '/callback?code=' ? match[2] : null;
}
export type AccountPage = 'account' | 'subscribe' | 'cancel' | 'withdraw';
export function accountUrl(
  origin: string,
  page: AccountPage,
  accountId?: string,
) {
  if (page === 'cancel' || page === 'withdraw') return `${origin}/${page}`;
  if ((page !== 'account' && page !== 'subscribe') || !accountId)
    throw new Error('Sign in to manage your account.');
  return `${origin}/${page}#app=${encodeURIComponent(accountId)}`;
}
export interface BrowserHandoffRequest {
  challenge: string;
}
export interface BrowserHandoffResponse {
  browserUrl: string;
  expiresAt: string;
}
export interface BrowserExchangeRequest {
  code: string;
  verifier: string;
}
export type BillingInterval = 'monthly' | 'yearly';
export type BillingPlan =
  | { kind: 'monthly-subscription'; renews: boolean }
  | { kind: 'yearly-pass' }
  | { kind: 'complimentary' };
export type BillingStatus =
  | 'none'
  | 'comped'
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'unpaid'
  | 'canceled';
export interface AccountBilling {
  enabled: boolean;
  entitled: boolean;
  status: BillingStatus;
  plan?: BillingPlan;
  currentPeriodEnd?: string;
  graceEndsAt?: string;
  hasCustomer: boolean;
}
export interface AccountStorage {
  blobBytes: number;
  blobQuotaBytes: number;
  docBytes: number;
  docQuotaBytes: number;
}
export interface Account {
  id: string;
  email: string;
  name: string;
}
export interface BearerSession {
  token: string;
  expiresAt: string;
  user: Account;
}

export type BrowserExchangeResponse = BearerSession;
export interface MeResponse extends Account {
  billing: AccountBilling;
  storage?: AccountStorage;
  sessionExpiresAt?: string;
}
export interface WsTicketRequest {
  workspaceId: string;
}
export interface WsTicketResponse {
  ticket: string;
  expiresAt: string;
}
export interface WsTicketClaims {
  userId: string;
  sessionId: string;
  workspaceId: string;
  exp: number;
}

export type WorkspaceSyncAvailability = 'active' | 'billing_paused';
export interface HostedWorkspace {
  id: string;
  name: string;
  role: WorkspaceRole;
  createdAt: string;
  updatedAt: string;
  encryption: 'none';
  syncAvailability: WorkspaceSyncAvailability;
}
export interface CreateWorkspaceRequest {
  name: string;
}
export interface PatchWorkspaceRequest {
  name: string;
}
export interface ListWorkspacesResponse {
  workspaces: HostedWorkspace[];
}
export type GetWorkspaceResponse = HostedWorkspace;
export type CreateWorkspaceResponse = HostedWorkspace;
export type PatchWorkspaceResponse = HostedWorkspace;

export type MemberRole = Exclude<WorkspaceRole, 'owner'>;
export interface WorkspaceMember {
  userId: string;
  name: string;
  role: WorkspaceRole;
}
export interface ListMembersResponse {
  members: WorkspaceMember[];
}
export interface PatchMemberRequest {
  role: MemberRole;
}
export type PatchMemberResponse = WorkspaceMember;

export type InviteKind = 'link' | 'code';
export const INVITE_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const INVITE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const INVITE_CODE_LENGTH = 8;
export const INVITE_CODE_TTL_MS = 10 * 60_000;
export const INVITE_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export function normalizeInviteCode(value: string): string | null {
  const cleaned = value
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1');
  return INVITE_CODE_PATTERN.test(cleaned) ? cleaned : null;
}

export function formatInviteCode(value: string): string {
  const normalized = normalizeInviteCode(value);
  return normalized
    ? `${normalized.slice(0, 4)}-${normalized.slice(4)}`
    : value;
}

export interface CreateInviteRequest {
  role: MemberRole;
  expiresAt?: string;
  maxUses: number;
  kind?: InviteKind;
}
export interface WorkspaceInvite {
  id: string;
  kind: InviteKind;
  role: MemberRole;
  expiresAt: string;
  maxUses: number;
  uses: number;
  revokedAt?: string;
}
export interface CreateInviteResponse extends WorkspaceInvite {
  token: string;
}
export interface ListInvitesResponse {
  invites: WorkspaceInvite[];
}
export interface InvitePreviewResponse {
  workspaceName: string;
  role: MemberRole;
  expiresAt: string;
}
export interface RedeemInviteResponse {
  workspace: HostedWorkspace;
}

export type BlobDownloadPolicy = 'lazy' | 'offline-all';
export interface BlobMeta {
  blobId: string;
  sizeBytes: number;
  contentType?: string;
}
export type PutBlobResponse = BlobMeta;

export const API_ERROR_CODES = [
  'invalid_request',

  'invalid_exchange_code',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'invite_unavailable',
  'quota_exceeded',
  'subscription_required',
  'payload_too_large',
  'hash_mismatch',
  'rate_limited',
  'incompatible_version',
  'history_generation_mismatch',
  'internal_error',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
export interface ApiErrorResponse {
  code: ApiErrorCode;
  message: string;
}

function segment(value: string): string {
  if (!value || value === '.' || value === '..')
    throw new RangeError('Invalid route segment');
  return encodeURIComponent(value);
}
const workspacesPath = '/v1/workspaces';
const workspacePath = `${workspacesPath}/:workspaceId`;
const membersPath = `${workspacePath}/members`;
const invitesPath = `${workspacePath}/invites`;
const staticRoutes = {
  browserHandoff: '/v1/auth/handoff',
  browserExchange: '/v1/auth/exchange',
  me: '/v1/auth/me',
  wsTicket: '/v1/auth/ws-ticket',
  logout: '/v1/auth/logout',
  websocket: '/v1/ws',
  workspaces: workspacesPath,
} as const;

export const routeTemplates = {
  ...staticRoutes,
  workspace: workspacePath,
  members: membersPath,
  member: `${membersPath}/:userId`,
  leave: `${workspacePath}/leave`,
  invites: invitesPath,
  invite: `${invitesPath}/:inviteId`,
  invitePreview: '/v1/invites/:token/preview',
  inviteRedeem: '/v1/invites/:token/redeem',
  blob: `${workspacePath}/blobs/:blobId`,
  billingWebhook: '/v1/billing/webhook',
  billingReturn: '/billing/return',
  health: '/healthz',
  ready: '/readyz',
  metrics: '/metrics',
  join: '/join/:token',
} as const;

function fill(template: string, params: Record<string, string>): string {
  return template.replace(/:(\w+)/g, (_, key: string) => segment(params[key]));
}

export const routes = {
  ...staticRoutes,
  workspace: (workspaceId: string) =>
    fill(routeTemplates.workspace, { workspaceId }),
  members: (workspaceId: string) =>
    fill(routeTemplates.members, { workspaceId }),
  member: (workspaceId: string, userId: string) =>
    fill(routeTemplates.member, { workspaceId, userId }),
  leave: (workspaceId: string) => fill(routeTemplates.leave, { workspaceId }),
  invites: (workspaceId: string) =>
    fill(routeTemplates.invites, { workspaceId }),
  invite: (workspaceId: string, inviteId: string) =>
    fill(routeTemplates.invite, { workspaceId, inviteId }),
  invitePreview: (token: string) =>
    fill(routeTemplates.invitePreview, { token }),
  inviteRedeem: (token: string) => fill(routeTemplates.inviteRedeem, { token }),
  blob: (workspaceId: string, blobId: string) =>
    fill(routeTemplates.blob, { workspaceId, blobId }),
} as const;
