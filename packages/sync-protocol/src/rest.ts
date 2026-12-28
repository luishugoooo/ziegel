import type { WorkspaceRole } from './frames.js';

export const EMAIL_OTP_PATTERN = /^[0-9]{6}(?![\s\S])/;
export interface OtpRequest {
  email: string;
}
export interface OtpRequestResponse {
  expiresAt: string;
}
export interface OtpVerifyRequest extends OtpRequest {
  code: string;
}
export interface EmailChangeRequest {
  email: string;
}
export type EmailChangeRequestResponse = OtpRequestResponse;
export interface EmailChangeVerifyRequest extends EmailChangeRequest {
  code: string;
}
export type EmailChangeVerifyResponse = Account;
export interface PasskeyHandoffRequest {
  challenge: string;
}
export interface PasskeyHandoffResponse {
  browserUrl: string;
  expiresAt: string;
}
export interface PasskeyExchangeRequest {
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
export interface BillingCheckoutRequest {
  interval: BillingInterval;
}
export interface BillingCheckoutResponse {
  url: string;
}
export interface BillingPortalResponse {
  url: string;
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
export type OtpVerifyResponse = BearerSession;
export type PasskeyExchangeResponse = BearerSession;
export interface MeResponse extends Account {
  billing: AccountBilling;
  storage?: AccountStorage;
  sessionExpiresAt?: string;
}
export interface PatchMeRequest {
  name: string | null;
}
export type PatchMeResponse = Account;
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
  'invalid_otp',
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
const authApiPath = '/auth/api';
const staticRoutes = {
  otpRequest: '/v1/auth/otp/request',
  otpVerify: '/v1/auth/otp/verify',
  emailChangeRequest: '/v1/auth/email/request',
  emailChangeVerify: '/v1/auth/email/verify',
  passkeyHandoff: '/v1/auth/passkey/handoff',
  passkeyExchange: '/v1/auth/passkey/exchange',
  me: '/v1/auth/me',
  billingCheckout: '/v1/billing/checkout',
  billingPortal: '/v1/billing/portal',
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
  passkey: '/auth/passkey',
  passkeyStyle: '/auth/passkey/style.css',
  passkeyClient: '/auth/passkey/client.js',
  passkeyWebauthn: '/auth/passkey/webauthn.js',
  passkeyOtpRequest: '/auth/passkey/otp/request',
  passkeyOtpVerify: '/auth/passkey/otp/verify',
  passkeyFinish: '/auth/passkey/finish',
  authApi: authApiPath,
  passkeyRegisterOptions: `${authApiPath}/passkey/generate-register-options`,
  passkeyAuthenticateOptions: `${authApiPath}/passkey/generate-authenticate-options`,
  passkeyVerifyRegistration: `${authApiPath}/passkey/verify-registration`,
  passkeyVerifyAuthentication: `${authApiPath}/passkey/verify-authentication`,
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
