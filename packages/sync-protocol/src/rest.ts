import type { ProjectRole } from './frames.js';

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
  projectId: string;
}
export interface WsTicketResponse {
  ticket: string;
  expiresAt: string;
}
export interface WsTicketClaims {
  userId: string;
  sessionId: string;
  projectId: string;
  exp: number;
}

export type ProjectSyncAvailability = 'active' | 'billing_paused';
export interface HostedProject {
  id: string;
  name: string;
  role: ProjectRole;
  createdAt: string;
  updatedAt: string;
  encryption: 'none';
  syncAvailability: ProjectSyncAvailability;
}
export interface CreateProjectRequest {
  name: string;
}
export interface PatchProjectRequest {
  name: string;
}
export interface ListProjectsResponse {
  projects: HostedProject[];
}
export type GetProjectResponse = HostedProject;
export type CreateProjectResponse = HostedProject;
export type PatchProjectResponse = HostedProject;

export type MemberRole = Exclude<ProjectRole, 'owner'>;
export interface ProjectMember {
  userId: string;
  name: string;
  role: ProjectRole;
}
export interface ListMembersResponse {
  members: ProjectMember[];
}
export interface PatchMemberRequest {
  role: MemberRole;
}
export type PatchMemberResponse = ProjectMember;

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
export interface ProjectInvite {
  id: string;
  kind: InviteKind;
  role: MemberRole;
  expiresAt: string;
  maxUses: number;
  uses: number;
  revokedAt?: string;
}
export interface CreateInviteResponse extends ProjectInvite {
  token: string;
}
export interface ListInvitesResponse {
  invites: ProjectInvite[];
}
export interface InvitePreviewResponse {
  projectName: string;
  role: MemberRole;
  expiresAt: string;
}
export interface RedeemInviteResponse {
  project: HostedProject;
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
const projectsPath = '/v1/projects';
const projectPath = `${projectsPath}/:projectId`;
const membersPath = `${projectPath}/members`;
const invitesPath = `${projectPath}/invites`;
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
  projects: projectsPath,
} as const;

export const routeTemplates = {
  ...staticRoutes,
  project: projectPath,
  members: membersPath,
  member: `${membersPath}/:userId`,
  leave: `${projectPath}/leave`,
  invites: invitesPath,
  invite: `${invitesPath}/:inviteId`,
  invitePreview: '/v1/invites/:token/preview',
  inviteRedeem: '/v1/invites/:token/redeem',
  blob: `${projectPath}/blobs/:blobId`,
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
  project: (projectId: string) => fill(routeTemplates.project, { projectId }),
  members: (projectId: string) => fill(routeTemplates.members, { projectId }),
  member: (projectId: string, userId: string) =>
    fill(routeTemplates.member, { projectId, userId }),
  leave: (projectId: string) => fill(routeTemplates.leave, { projectId }),
  invites: (projectId: string) => fill(routeTemplates.invites, { projectId }),
  invite: (projectId: string, inviteId: string) =>
    fill(routeTemplates.invite, { projectId, inviteId }),
  invitePreview: (token: string) =>
    fill(routeTemplates.invitePreview, { token }),
  inviteRedeem: (token: string) => fill(routeTemplates.inviteRedeem, { token }),
  blob: (projectId: string, blobId: string) =>
    fill(routeTemplates.blob, { projectId, blobId }),
} as const;
