import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LOCAL_READ_KEY } from '@ziegel/shared';
import {
  MetaCrdtDoc,
  type PdfIndexPointer,
  projectMetadata,
  SyncClient,
  type SyncState,
} from '@ziegel/sync-core';
import {
  type AccountBilling,
  type AccountStorage,
  type BearerSession,
  type BillingInterval,
  type BlobDownloadPolicy,
  type CreateInviteRequest,
  type HostedWorkspace,
  META_DOC_ID,
  type MemberRole,
  routes,
} from '@ziegel-app/sync-protocol';
import type {
  FileHistoryListResult,
  FileHistoryPreview,
  FileHistoryRestoreResult,
  FileRevisionFrontier,
  JoinSyncWorkspace,
  OpenRemoteWorkspace,
  SyncAccount,
  SyncMirrorOpenResult,
  SyncNotificationEvent,
  SyncStatus,
} from '../../shared/ipc';
import type { SettingsStore } from '../settings-store';
import type { SyncProjectionUpdate } from '../workspace-events';
import { computeFileSha256, fileInfo, workspacePath } from '../workspace-files';
import {
  slugifyWorkspaceName,
  type WorkspaceManager,
} from '../workspace-manager';
import type { SyncAuthStore, SyncCredential } from './auth-store';
import { manifestBlobs, WorkspaceBlobs } from './blobs';
import {
  DEFAULT_SYNC_URL,
  HttpBlobTransferAdapter,
  isBillingRequiredError,
  normalizeSyncUrl,
  SyncHttpClient,
  SyncHttpError,
  SyncNetworkError,
} from './http-client';
import { installLocalSync, type LocalSyncEvent } from './index';
import { LocalSyncSession } from './local-sync-session';
import { type DiskSyncConfig, DiskSyncStorage } from './storage';

interface SyncServiceOptions {
  manager: WorkspaceManager;
  settings: SettingsStore;
  authStore: SyncAuthStore;
  getWorkspacesDir: () => string | Promise<string>;
  openExternal: (url: string) => Promise<void>;
  appVersion: string;
  endpointOverride?: string;
  inactiveFlushTimeoutMs?: number;
  onAccount?: (account: SyncAccount) => void;
  onStatus?: (status: SyncStatus) => void;
  onLocalEvent?: (event: LocalSyncEvent) => void;
  onNotification?: (event: SyncNotificationEvent) => void;
}

interface ActiveLink {
  session: LocalSyncSession;
  config: DiskSyncConfig;
  openDocs: Map<string, number>;
  pendingIndexes: Set<string>;
  transport?: Transport;
  stopping?: Promise<void>;
  state: SyncStatus['state'];
  reason?: string;
}

interface Transport {
  publishingIndexes?: boolean;
  client: SyncClient;
  blobs: WorkspaceBlobs;
  abort: AbortController;
  subscribed: Set<string>;
  downloaded: Set<string>;
  pendingChanges?: number;
  pendingUploads: number;
  pendingDownloads: number;
  activeUpload?: symbol;
  progress?: SyncStatus['progress'];
  progressTimer?: ReturnType<typeof setTimeout>;
  background?: Promise<void>;
  assetsChanged?: boolean;
  assetRetry?: ReturnType<typeof setTimeout>;
  projectionRetry?: ReturnType<typeof setTimeout>;
  projecting?: boolean;
  projectionRequested?: boolean;
}

const MAX_EPHEMERAL_BYTES = 8 * 1024;
const DESKTOP_MAX_CONCURRENT_CATCHUPS = 3;
const BILLING_REFRESH_INTERVAL_MS = 15 * 60_000;
const BILLING_RETURN_MAX_ATTEMPTS = 6;
const BILLING_RETURN_RETRY_MS = 800;
const SESSION_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SESSION_REFRESH_LEAD_MS = 29 * 24 * 60 * 60 * 1000;
const DEFAULT_INACTIVE_FLUSH_TIMEOUT_MS = 15_000;

type DocumentListener = (
  docId: string,
  bytes: Uint8Array,
  reset?: boolean,
) => void;

export class SyncService {
  private readonly local: ReturnType<typeof installLocalSync>;
  private readonly clientId = randomUUID();
  private readonly presence = new Set<DocumentListener>();
  private readonly mirrors = new Set<DocumentListener>();
  private active?: ActiveLink;
  private staging?: AbortController;
  private readonly inactiveFlushes = new Map<
    string,
    { abort: AbortController; promise: Promise<boolean>; rerun: boolean }
  >();
  private handoff?: { endpoint: string; verifier: string; expiresAt: string };
  private cachedAccountState?: {
    endpointUrl: string;
    userId: string;
    billing: AccountBilling;
    storage?: AccountStorage;
  };
  private billingPollTimer?: ReturnType<typeof setInterval>;
  private sessionRefreshTimer?: ReturnType<typeof setInterval>;
  private sessionRefreshInFlight?: Promise<void>;
  private pausedTransport = false;
  private authRevision = 0;
  private refreshSeq = 0;
  private appliedRefreshSeq = 0;
  private accountMutationSeq = 0;
  private disposed = false;
  private workspaceAction = false;

  constructor(private readonly options: SyncServiceOptions) {
    this.local = installLocalSync(
      options.manager,
      (event) => {
        const link = this.active;
        if (event.type === 'outbox-changed') {
          if (link?.session.workspaceId === event.workspaceId)
            void link.transport?.client.outboxChanged();
        } else if (event.type === 'text-delta') {
          if (link?.session.workspaceId === event.workspaceId) {
            for (const listener of this.mirrors)
              listener(event.docId, event.delta, event.reset);
          }
        } else {
          if (
            event.type === 'git-branch-switched' &&
            link?.session.workspaceId === event.workspaceId
          ) {
            void this.stop(link);
            this.status(link, 'paused');
          } else if (event.type === 'citekey-collision') {
            options.onNotification?.({
              message: `Citekey @${event.previous} collided and was renamed to @${event.next}. Review references from other devices.`,
              kind: 'info',
            });
          } else if (event.type === 'warning') {
            options.onNotification?.({
              message: event.warning.reason,
              kind: 'info',
            });
          }
          options.onLocalEvent?.(event);
        }
      },
      {
        activated: (session) => this.activate(session),
        closed: async () => {
          this.stopBillingPoll();
          const link = this.active;
          this.active = undefined;
          if (link) await this.stop(link);
          this.emit();
        },
        renamed: (name) => {
          const link = this.active;
          if (link?.config.role === 'owner')
            void this.workspaceHttp(link)
              .then((http) =>
                http.patchWorkspace(link.config.remoteWorkspaceId, name),
              )
              .catch(() => {});
        },
        beforeOpen: (workspacePath) => this.cancelInactiveFlush(workspacePath),
        inactiveCommitted: (_workspaceId, workspacePath) => {
          void this.flushInactiveWorkspace(workspacePath).catch(() => {});
        },
        // Copy runs inside the manager queue. Read lazy files straight from
        // the blob cache instead of waiting for a queued projection.
        cachedCopyBlob: async (path, relative) => {
          const link = this.active;
          if (link?.session.storage.root !== path) return;
          const entry = manifestBlobs(link.session.getProjection()).find(
            (blob) => blob.path === relative,
          );
          if (!entry) return;
          await this.cacheBlob(link, entry.blobId);
          return link.session.storage.blobPath(entry.blobId);
        },
        ensureAttachmentAvailable: async (path, attachmentPath) => {
          const link = this.active;
          if (link?.session.storage.root === path)
            return this.ensureAttachment(link, attachmentPath);
        },
        getAuthor: () => this.getHighlightAuthor(),
      },
    );
  }

  async getAccount(): Promise<SyncAccount> {
    const endpointUrl = await this.endpoint();
    const credential = await this.credential(endpointUrl);
    const cached =
      credential &&
      this.cachedAccountState?.endpointUrl === endpointUrl &&
      this.cachedAccountState.userId === credential.user.id
        ? this.cachedAccountState
        : undefined;
    return {
      endpointUrl,
      user: credential?.user,
      expiresAt: credential?.expiresAt,
      ...(cached?.billing ? { billing: cached.billing } : {}),
      ...(cached?.storage ? { storage: cached.storage } : {}),
    };
  }

  async refreshAccount(options?: {
    reconnectIfEntitled?: boolean;
  }): Promise<SyncAccount> {
    const reconnectIfEntitled = options?.reconnectIfEntitled ?? true;
    const revision = this.authRevision;
    const requestSeq = ++this.refreshSeq;
    const startMutationSeq = this.accountMutationSeq;
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) {
      if (
        revision === this.authRevision &&
        requestSeq >= this.appliedRefreshSeq
      ) {
        this.appliedRefreshSeq = requestSeq;
        this.cachedAccountState = undefined;
      }
      return this.getAccount();
    }
    const me = await new SyncHttpClient(endpoint, credential.token).getMe();
    if (
      this.disposed ||
      revision !== this.authRevision ||
      requestSeq < this.appliedRefreshSeq
    ) {
      return this.getAccount();
    }
    this.appliedRefreshSeq = requestSeq;
    if (this.accountMutationSeq === startMutationSeq) {
      const updated = await this.options.authStore.updateUser(
        endpoint,
        credential.token,
        { id: me.id, email: me.email, name: me.name },
        me.sessionExpiresAt,
      );
      if (
        !updated ||
        this.disposed ||
        revision !== this.authRevision ||
        requestSeq < this.appliedRefreshSeq
      ) {
        return this.getAccount();
      }
    } else {
      if (me.sessionExpiresAt) {
        await this.options.authStore.updateExpiry(
          endpoint,
          credential.token,
          me.sessionExpiresAt,
        );
      }
      const current = await this.credential(endpoint);
      if (
        !current ||
        current.token !== credential.token ||
        this.disposed ||
        revision !== this.authRevision
      ) {
        return this.getAccount();
      }
    }
    this.cachedAccountState = {
      endpointUrl: endpoint,
      userId: me.id,
      billing: me.billing,
      ...(me.storage ? { storage: me.storage } : {}),
    };
    const account = await this.getAccount();
    this.emitAccount(account);
    if (
      reconnectIfEntitled &&
      this.active?.state === 'billing-paused' &&
      this.active.config.role === 'owner' &&
      me.billing.entitled
    ) {
      void this.connect(this.active).catch((error) => {
        if (this.active) this.problem(this.active, error);
      });
    }
    return account;
  }

  async billingCheckout(interval: BillingInterval): Promise<void> {
    const http = await this.accountHttp();
    const { url } = await http.createBillingCheckout(interval);
    await this.openBillingUrl(url, 'checkout', http.endpointUrl);
  }

  async billingPortal(): Promise<void> {
    const http = await this.accountHttp();
    const { url } = await http.createBillingPortal();
    await this.openBillingUrl(url, 'portal', http.endpointUrl);
  }

  async handleBillingReturn(
    status: 'success' | 'cancel' | 'portal',
  ): Promise<SyncAccount> {
    const revision = this.authRevision;
    const maxAttempts =
      status === 'success' || status === 'portal'
        ? BILLING_RETURN_MAX_ATTEMPTS
        : 1;
    let account = await this.getAccount();
    let baseline = account.billing;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.disposed || revision !== this.authRevision) break;
      try {
        account = await this.refreshAccount({ reconnectIfEntitled: true });
      } catch {
        break;
      }
      if (attempt + 1 >= maxAttempts || !account.user) break;
      if (
        (status !== 'portal' && !baseline && account.billing?.entitled) ||
        (baseline &&
          !isDeepStrictEqual(account.billing, baseline) &&
          (status === 'portal' || account.billing?.entitled))
      )
        break;
      baseline ??= account.billing;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, BILLING_RETURN_RETRY_MS).unref();
      });
    }
    if (
      !this.disposed &&
      revision === this.authRevision &&
      this.active?.state === 'billing-paused' &&
      (account.billing?.entitled || this.active.config.role !== 'owner')
    ) {
      void this.connect(this.active).catch((error) => {
        if (this.active) this.problem(this.active, error);
      });
    }
    return account;
  }

  async requestOtp(email: string) {
    return new SyncHttpClient(await this.endpoint()).requestOtp(email.trim());
  }

  async verifyOtp(email: string, code: string) {
    const revision = ++this.authRevision;
    const endpoint = await this.endpoint();
    const session = await new SyncHttpClient(endpoint).verifyOtp(
      email.trim(),
      code.trim(),
    );
    return this.saveAccount(endpoint, session, revision);
  }

  async startPasskeySignIn() {
    const revision = ++this.authRevision;
    const endpoint = await this.endpoint();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const { browserUrl, expiresAt } = await new SyncHttpClient(
      endpoint,
    ).startPasskeyHandoff(challenge);
    const browser = new URL(browserUrl);
    if (browser.origin !== endpoint || browser.username || browser.password)
      throw new Error('The passkey link does not match the sync server.');
    if (revision !== this.authRevision)
      throw new Error('Sign-in was superseded.');
    this.handoff = { endpoint, verifier, expiresAt };
    await this.options.openExternal(browser.href);
    return { expiresAt };
  }

  async completePasskeySignIn(code: string) {
    const revision = ++this.authRevision;
    const pending = this.handoff;
    if (!pending || Date.parse(pending.expiresAt) <= Date.now())
      throw new Error('Start a new passkey sign-in.');
    const session = await new SyncHttpClient(
      pending.endpoint,
    ).exchangePasskeyCode(code.trim(), pending.verifier);
    await this.saveAccount(pending.endpoint, session, revision);
    this.handoff = undefined;
    return this.getAccount();
  }

  async signOut() {
    const revision = ++this.authRevision;
    this.appliedRefreshSeq = ++this.refreshSeq;
    this.accountMutationSeq++;
    this.handoff = undefined;
    this.cachedAccountState = undefined;
    const credential = await this.options.authStore
      .load()
      .catch(() => undefined);
    if (revision !== this.authRevision) return this.getAccount();
    await this.options.authStore.clear();
    await this.stopInactiveFlushes();
    this.staging?.abort();
    if (this.active) {
      await this.stop(this.active);
      if (this.active) this.status(this.active, 'signed-out');
    }
    if (credential)
      await new SyncHttpClient(credential.endpointUrl, credential.token)
        .logout()
        .catch(() => {});
    const account = await this.getAccount();
    this.emitAccount(account);
    return account;
  }

  async updateNickname(value: string | null) {
    const trimmed = value?.trim() ?? '';
    if (trimmed.length > 80 || /\p{Cc}/u.test(trimmed)) {
      throw new Error('Nickname must be 80 characters or fewer.');
    }
    const revision = this.authRevision;
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) throw new Error('Sign in to Ziegel Sync first.');
    const requested = trimmed || null;
    const http = new SyncHttpClient(endpoint, credential.token);
    const updatedUser = await http.updateMe(requested);
    if (
      revision !== this.authRevision ||
      !(await this.options.authStore.updateUser(
        endpoint,
        credential.token,
        updatedUser,
      ))
    ) {
      throw new Error('Sign-in was superseded.');
    }
    this.accountMutationSeq++;
    const account = await this.getAccount();
    this.emitAccount(account);
    return account;
  }

  async requestEmailChange(email: string) {
    const trimmed = email.trim();
    if (!trimmed) throw new Error('Enter a new email address.');
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) throw new Error('Sign in to Ziegel Sync first.');
    return new SyncHttpClient(endpoint, credential.token).requestEmailChange(
      trimmed,
    );
  }

  async verifyEmailChange(email: string, code: string) {
    const trimmedEmail = email.trim();
    const trimmedCode = code.trim();
    if (!trimmedEmail) throw new Error('Enter a new email address.');
    const revision = this.authRevision;
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) throw new Error('Sign in to Ziegel Sync first.');
    const updatedUser = await new SyncHttpClient(
      endpoint,
      credential.token,
    ).verifyEmailChange(trimmedEmail, trimmedCode);
    if (
      revision !== this.authRevision ||
      !(await this.options.authStore.updateUser(
        endpoint,
        credential.token,
        updatedUser,
      ))
    ) {
      throw new Error('Sign-in was superseded.');
    }
    this.accountMutationSeq++;
    const account = await this.getAccount();
    this.emitAccount(account);
    return account;
  }

  notify(message: string, kind: SyncNotificationEvent['kind'] = 'info') {
    this.options.onNotification?.({ message, kind });
  }

  getStatus(): SyncStatus {
    const link = this.active;
    return link
      ? {
          state: link.state,
          reason: link.reason,
          workspaceId: link.session.workspaceId,
          remoteWorkspaceId: link.config.remoteWorkspaceId,
          role: link.config.role,
          blobPolicy: link.config.blobPolicy,
          progress:
            link.state === 'ready' ? link.transport?.progress : undefined,
        }
      : { state: 'unlinked' };
  }

  shareActiveWorkspace() {
    return this.withWorkspaceAction(async () => {
      const workspace = await this.options.manager.getActiveWorkspace();
      if (!workspace) throw new Error('Open a workspace first.');
      if (this.active) throw new Error('This workspace is already linked.');
      const http = await this.accountHttp();
      const account = await this.getAccount().catch(() => undefined);
      const hosted = await http.createWorkspace(workspace.workspace.meta.name);
      let linked = false;
      try {
        await this.options.manager.applySyncProjection(
          workspace.workspace.meta.id,
          async ({ path }) => {
            if (path !== workspace.path || this.active) return;
            const storage = new DiskSyncStorage(path);
            const config = {
              remoteWorkspaceId: hosted.id,
              role: hosted.role,
              endpointUrl: http.endpointUrl,
              blobPolicy: 'lazy',
            } satisfies DiskSyncConfig;
            await storage.saveConfig(config);
            try {
              const { session, data: projected } = await this.local.start(
                storage,
                config,
                account?.user?.id,
              );
              linked = true;
              this.activate(session);
              return { data: projected };
            } catch (error) {
              await storage.unlink();
              throw error;
            }
          },
        );
        if (!linked)
          throw new Error('The active workspace changed while sharing.');
        return hosted;
      } finally {
        if (!linked) await http.deleteWorkspace(hosted.id).catch(() => {});
      }
    });
  }

  async listRemoteWorkspaces(): Promise<HostedWorkspace[]> {
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) return [];
    const http = new SyncHttpClient(endpoint, credential.token);
    const [{ workspaces }, localLinked] = await Promise.all([
      http.listWorkspaces(),
      this.localLinkedWorkspaces(endpoint),
    ]);
    return workspaces
      .filter((workspace) => !localLinked.has(workspace.id))
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          right.createdAt.localeCompare(left.createdAt) ||
          left.name.localeCompare(right.name),
      );
  }

  openRemoteWorkspace(input: OpenRemoteWorkspace) {
    return this.withWorkspaceAction(async () => {
      const { policy, custom } = await this.prepareCloneDestination(input);
      const http = await this.accountHttp();
      if (!custom) {
        const localLinked = await this.localLinkedWorkspaces(http.endpointUrl);
        const existingPath = localLinked.get(input.remoteWorkspaceId);
        if (existingPath) {
          try {
            return await this.options.manager.openWorkspace(existingPath);
          } catch {
            // Fall through to clone from server if the local folder is gone.
          }
        }
      }
      const workspace = await http.getWorkspace(input.remoteWorkspaceId);
      if (workspace.syncAvailability === 'billing_paused') {
        throw new Error(
          workspace.role === 'owner'
            ? 'Restore billing before opening this workspace.'
            : 'Sync is paused until the workspace owner restores billing.',
        );
      }
      return this.cloneHostedWorkspace(workspace, http, { policy, custom });
    });
  }

  async previewInvite(tokenOrUrl: string) {
    return (await this.accountHttp()).previewInvite(tokenOrUrl);
  }

  joinWorkspace(input: JoinSyncWorkspace) {
    return this.withWorkspaceAction(async () => {
      const { policy, custom } = await this.prepareCloneDestination(input);
      const http = await this.accountHttp();
      const { workspace } = await http.redeemInvite(input.tokenOrUrl);
      return this.cloneHostedWorkspace(workspace, http, { policy, custom });
    });
  }

  private async prepareCloneDestination(input: {
    customFolderPath?: string;
    blobPolicy?: BlobDownloadPolicy;
  }) {
    const policy = input.blobPolicy ?? 'lazy';
    if (policy !== 'lazy' && policy !== 'offline-all')
      throw new Error('Invalid PDF download policy.');
    const custom = input.customFolderPath
      ? resolve(input.customFolderPath)
      : undefined;
    if (custom && (await fileInfo(custom))) {
      const info = await fileInfo(custom);
      if (!info?.isDirectory() || (await readdir(custom)).length)
        throw new Error('Choose an empty folder for the synced workspace.');
    }
    return { policy, custom };
  }

  private async cloneHostedWorkspace(
    workspace: HostedWorkspace,
    http: SyncHttpClient,
    { policy, custom }: { policy: BlobDownloadPolicy; custom?: string },
  ) {
    const parent = custom
      ? dirname(custom)
      : await this.options.getWorkspacesDir();
    await mkdir(parent, { recursive: true });
    const root = await realpath(await mkdtemp(join(parent, '.ziegel-join-')));
    const storage = new DiskSyncStorage(root);
    const config: DiskSyncConfig = {
      remoteWorkspaceId: workspace.id,
      role: workspace.role,
      endpointUrl: http.endpointUrl,
      blobPolicy: policy,
    };
    const abort = new AbortController();
    this.staging = abort;
    const prior = this.active;
    if (prior) await this.stop(prior);
    try {
      await this.initialProjection(storage, config, http, abort);
      await storage.close();
      abort.signal.throwIfAborted();
      const destination =
        custom || (await this.reserveManagedFolder(parent, workspace.name));
      const destinationInfo = await fileInfo(destination);
      if (destinationInfo) {
        if (!destinationInfo.isDirectory())
          throw new Error('Choose an empty folder for the synced workspace.');
        await rmdir(destination);
      }
      try {
        await rename(root, destination);
      } catch (error) {
        if (destinationInfo) await mkdir(destination).catch(() => {});
        throw error;
      }
      this.staging = undefined;
      return await this.options.manager.openWorkspace(destination);
    } finally {
      if (this.staging === abort) this.staging = undefined;
      await storage.close();
      await rm(root, { recursive: true, force: true });
      if (prior && this.active === prior) await this.connect(prior);
    }
  }

  private async localLinkedWorkspaces(
    endpointUrl: string,
  ): Promise<Map<string, string>> {
    const linked = new Map<string, string>();
    const active = this.active;
    if (active && active.config.endpointUrl === endpointUrl) {
      linked.set(active.config.remoteWorkspaceId, active.session.storage.root);
    }
    const recents = await this.options.manager
      .listRecentWorkspaces()
      .catch(() => []);
    await Promise.all(
      recents.map(async (entry) => {
        const config = await new DiskSyncStorage(entry.path)
          .peekConfig()
          .catch(() => undefined);
        if (
          config?.endpointUrl === endpointUrl &&
          !linked.has(config.remoteWorkspaceId)
        ) {
          linked.set(config.remoteWorkspaceId, entry.path);
        }
      }),
    );
    return linked;
  }

  leaveActiveWorkspace() {
    return this.withWorkspaceAction(async () => {
      const link = this.requireLink();
      await (await this.workspaceHttp(link)).leaveWorkspace(
        link.config.remoteWorkspaceId,
      );
      await this.detach(link);
    });
  }

  unlinkActiveWorkspace() {
    return this.withWorkspaceAction(() => this.detach(this.requireLink()));
  }

  deleteActiveWorkspace() {
    return this.withWorkspaceAction(async () => {
      const link = this.requireLink();
      const http = await this.workspaceHttp(link);
      await this.stop(link);
      try {
        await http.deleteWorkspace(link.config.remoteWorkspaceId);
      } catch (error) {
        if (this.active === link)
          void this.connect(link).catch((cause) => this.problem(link, cause));
        throw error;
      }
      await this.detach(link);
    });
  }

  deleteRemoteWorkspace(remoteWorkspaceId: string) {
    return this.withWorkspaceAction(async () => {
      const link =
        this.active?.config.remoteWorkspaceId === remoteWorkspaceId
          ? this.active
          : undefined;
      const http = link
        ? await this.workspaceHttp(link)
        : await this.accountHttp();
      if (link) await this.stop(link);
      try {
        await http.deleteWorkspace(remoteWorkspaceId);
      } catch (error) {
        if (link && this.active === link)
          void this.connect(link).catch((cause) => this.problem(link, cause));
        throw error;
      }
      if (link) await this.detach(link);
    });
  }

  listMembers() {
    return this.withRemote((http, id) => http.listMembers(id));
  }
  updateMemberRole(userId: string, role: MemberRole) {
    return this.withRemote((http, id) =>
      http.updateMemberRole(id, userId, role),
    );
  }
  removeMember(userId: string) {
    return this.withRemote((http, id) => http.removeMember(id, userId));
  }
  createInvite(invite: CreateInviteRequest) {
    return this.withRemote((http, id) => http.createInvite(id, invite));
  }
  listInvites() {
    return this.withRemote((http, id) => http.listInvites(id));
  }
  revokeInvite(inviteId: string) {
    return this.withRemote((http, id) => http.revokeInvite(id, inviteId));
  }

  async setBlobPolicy(policy: BlobDownloadPolicy) {
    if (policy !== 'lazy' && policy !== 'offline-all')
      throw new Error('Invalid PDF download policy.');
    const link = this.requireLink();
    await this.onWorkspace(link, async () => {
      link.config.blobPolicy = policy;
      await link.session.storage.saveConfig(link.config);
      this.emit();
      if (link.transport) this.downloadAttachments(link, link.transport);
      return undefined;
    });
  }

  async ensureBlobAvailable(blobId: string) {
    const link = this.requireLink();
    if (
      !manifestBlobs(link.session.getProjection()).some(
        (blob) => blob.blobId === blobId,
      )
    )
      throw new Error('Unknown workspace blob.');
    await this.cacheBlob(link, blobId);
    await this.onWorkspace(link, () => link.session.workspaceCachedBlobs());
  }

  async resumePaused() {
    const link = this.requireLink();
    if (link.state === 'billing-paused') {
      await this.refreshAccount().catch(() => undefined);
    }
    if (link.session.paused) {
      await link.session.resume(this.options.manager);
    }
    await this.connect(link);
  }

  /** Leaves local persistence and ingestion running while transport is offline. */
  async setOnline(online: boolean) {
    this.pausedTransport = !online;
    if (!online) await this.stopInactiveFlushes();
    const link = this.active;
    if (!link) return;
    if (online) await this.connect(link);
    else {
      await this.stop(link);
      this.status(link, 'offline');
    }
  }

  sendEphemeral(docId: string, payload: Uint8Array) {
    if (payload.byteLength === 0 || payload.byteLength > MAX_EPHEMERAL_BYTES)
      return;
    this.active?.transport?.client.sendEphemeral(docId, payload);
  }

  onEphemeral(listener: DocumentListener) {
    this.presence.add(listener);
    return () => this.presence.delete(listener);
  }

  getTextSnapshot(docId: string) {
    return this.active?.session.exportTextSnapshot(docId);
  }

  async openMirror(path: string): Promise<SyncMirrorOpenResult | null> {
    const link = this.active;
    if (!link) return null;
    const docId = link.session.findTextDocId(path);
    if (!docId) return null;
    const snapshot = await link.session.exportTextSnapshot(docId);
    if (!snapshot) return null;
    const account = await this.getAccount().catch(() => undefined);
    if (this.active !== link) return null;
    link.openDocs.set(docId, (link.openDocs.get(docId) ?? 0) + 1);
    if (link.transport) {
      if (link.transport.subscribed.has(docId)) {
        void link.transport.client.setPriority(docId, true);
      } else {
        link.transport.subscribed.add(docId);
        void link.transport.client.subscribe(docId, { priority: true });
      }
    }
    const user = account?.user
      ? {
          id: account.user.id,
          name: account.user.name || account.user.email,
        }
      : undefined;
    return {
      docId,
      snapshot,
      readOnly: link.session.isReadOnly,
      ...(user ? { user } : {}),
    };
  }

  closeMirror(docId: string): void {
    const link = this.active;
    if (!link) return;
    const count = link.openDocs.get(docId) ?? 0;
    if (count <= 1) {
      link.openDocs.delete(docId);
      if (count === 1 && link.transport) {
        void link.transport.client.setPriority(docId, false);
      }
    } else {
      link.openDocs.set(docId, count - 1);
    }
  }

  async applyMirrorDelta(docId: string, delta: Uint8Array): Promise<void> {
    const link = this.requireLink();
    await link.session.applyLocalMirrorDelta(
      this.options.manager,
      docId,
      delta,
      (outDelta) => {
        for (const listener of this.mirrors) listener(docId, outDelta);
      },
    );
  }

  async listFileHistory(path: string): Promise<FileHistoryListResult> {
    const link = this.active;
    if (!link) return { revisions: [], readOnly: true };
    return link.session.listFileHistory(path);
  }

  async previewFileRevision(
    path: string,
    frontiers: FileRevisionFrontier[],
    previousFrontiers?: FileRevisionFrontier[] | null,
  ): Promise<FileHistoryPreview> {
    const link = this.requireLink();
    return link.session.previewFileRevision(path, frontiers, previousFrontiers);
  }

  async restoreFileRevision(
    path: string,
    frontiers: FileRevisionFrontier[],
  ): Promise<FileHistoryRestoreResult> {
    const link = this.requireLink();
    return link.session.restoreFileRevision(
      this.options.manager,
      path,
      frontiers,
    );
  }

  async getHighlightAuthor(): Promise<
    { id: string; name: string } | undefined
  > {
    if (!this.active) return undefined;
    const account = await this.getAccount().catch(() => undefined);
    if (!account?.user) return undefined;
    return {
      id: account.user.id,
      name: account.user.name || account.user.email,
    };
  }

  async getReadActor(): Promise<string> {
    if (!this.active) return LOCAL_READ_KEY;
    if (this.active.config.role === 'viewer') {
      throw new Error('Viewers cannot update read status.');
    }
    const account = await this.getAccount().catch(() => undefined);
    const userId = account?.user?.id?.trim();
    if (!userId) {
      throw new Error('Sign in to update read status in a synced workspace.');
    }
    return userId;
  }

  onTextDelta(listener: DocumentListener) {
    this.mirrors.add(listener);
    return () => this.mirrors.delete(listener);
  }

  startSessionRefresh() {
    if (this.disposed || this.sessionRefreshTimer) return;
    void this.refreshSessionIfDue().catch(() => {});
    this.sessionRefreshTimer = setInterval(() => {
      if (this.disposed) {
        this.stopSessionRefresh();
        return;
      }
      void this.refreshSessionIfDue().catch(() => {});
    }, SESSION_REFRESH_INTERVAL_MS);
    this.sessionRefreshTimer.unref();
  }

  async refreshSessionIfDue(): Promise<boolean> {
    if (this.disposed) return false;
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) return false;
    if (
      Date.parse(credential.expiresAt) >
      Date.now() + SESSION_REFRESH_LEAD_MS
    ) {
      return false;
    }
    if (!this.sessionRefreshInFlight) {
      const task = this.refreshAccount({ reconnectIfEntitled: false }).then(
        () => undefined,
      );
      this.sessionRefreshInFlight = task.finally(() => {
        if (this.sessionRefreshInFlight === task) {
          this.sessionRefreshInFlight = undefined;
        }
      });
    }
    await this.sessionRefreshInFlight;
    return true;
  }

  async flushInactiveWorkspace(workspacePath: string): Promise<boolean> {
    if (this.disposed || this.pausedTransport) return false;
    if (this.active?.session.storage.root === workspacePath) return false;
    const existing = this.inactiveFlushes.get(workspacePath);
    if (existing) {
      existing.rerun = true;
      return existing.promise;
    }

    const abort = new AbortController();
    const entry = {
      abort,
      rerun: false,
      promise: Promise.resolve(false),
    };
    const task = this.runInactiveFlush(workspacePath, abort).finally(() => {
      if (this.inactiveFlushes.get(workspacePath) === entry) {
        this.inactiveFlushes.delete(workspacePath);
      }
      if (
        entry.rerun &&
        !this.disposed &&
        !this.pausedTransport &&
        this.active?.session.storage.root !== workspacePath
      ) {
        void this.flushInactiveWorkspace(workspacePath).catch(() => {});
      }
    });
    entry.promise = task;
    this.inactiveFlushes.set(workspacePath, entry);
    return task;
  }

  async waitForInactiveFlushes(): Promise<void> {
    while (this.inactiveFlushes.size > 0) {
      await Promise.allSettled(
        [...this.inactiveFlushes.values()].map((entry) => entry.promise),
      );
    }
  }

  private async stopInactiveFlushes() {
    for (const entry of this.inactiveFlushes.values()) {
      entry.rerun = false;
      entry.abort.abort();
    }
    await this.waitForInactiveFlushes();
  }

  private async cancelInactiveFlush(workspacePath: string): Promise<void> {
    while (true) {
      const entry = this.inactiveFlushes.get(workspacePath);
      if (!entry) return;
      entry.rerun = false;
      entry.abort.abort();
      await entry.promise.catch(() => {});
    }
  }

  private async runInactiveFlush(
    workspacePath: string,
    abort: AbortController,
  ): Promise<boolean> {
    const timeoutMs =
      this.options.inactiveFlushTimeoutMs ?? DEFAULT_INACTIVE_FLUSH_TIMEOUT_MS;
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    timer.unref();
    const storage = new DiskSyncStorage(workspacePath);
    let session: LocalSyncSession | undefined;
    let client: SyncClient | undefined;
    let blobs: WorkspaceBlobs | undefined;
    const uploads = new Set<Promise<void>>();
    let flushed = false;
    try {
      const config = await storage.loadConfig();
      if (
        !config ||
        config.paused ||
        config.updateRequired ||
        config.role === 'viewer'
      ) {
        return false;
      }
      const http = await this.accountHttp(config.endpointUrl).catch(
        () => undefined,
      );
      if (!http || abort.signal.aborted) return false;
      const pending = await storage.listOutbox(config.remoteWorkspaceId, true);
      if (!pending.length || abort.signal.aborted) return false;

      session = await LocalSyncSession.open(
        storage,
        config,
        () => {},
        () => this.getHighlightAuthor(),
      );
      if (!session.canPush || abort.signal.aborted) return false;
      const activeSession = session;
      const activeBlobs = new WorkspaceBlobs(
        storage,
        config.remoteWorkspaceId,
        new HttpBlobTransferAdapter(http),
        abort.signal,
      );
      blobs = activeBlobs;

      let resolveDone!: (value: boolean) => void;
      const done = new Promise<boolean>((resolve) => {
        resolveDone = resolve;
      });
      const onAbort = () => resolveDone(false);
      abort.signal.addEventListener('abort', onAbort, { once: true });

      try {
        client = this.makeClient(storage, config, http, {
          canSend: () =>
            !abort.signal.aborted &&
            !this.disposed &&
            !this.pausedTransport &&
            activeSession.canPush,
          prepareSend: async (entry, signal, generation) => {
            const upload = activeBlobs.upload(
              entry.blobIds ??
                manifestBlobs(activeSession.getProjection()).map(
                  ({ blobId }) => blobId,
                ),
              signal,
              generation,
            );
            uploads.add(upload);
            try {
              await upload;
            } finally {
              uploads.delete(upload);
            }
          },
          replica: {
            loadCursor: (docId) => storage.loadCursor(docId),
            commit: (docId, frame, signal) => {
              // drain() must wait for the actual durable write before freeing Loro.
              signal.throwIfAborted();
              return activeSession.commitRemote(docId, frame.payload, frame);
            },
            onReady: () => {},
          },
          onPendingWork: (count) => {
            if (count === 0) resolveDone(true);
          },
          onState: (state) => {
            if (state.status === 'ready') {
              if (config.role !== state.role) {
                config.role = state.role;
                void storage.saveConfig(config).catch(() => resolveDone(false));
              }
              if (state.role === 'viewer') resolveDone(false);
            } else if (state.status === 'fenced-update-required') {
              config.updateRequired = true;
              void storage.saveConfig(config).catch(() => {});
              resolveDone(false);
            } else if (
              state.status === 'backoff' ||
              state.status === 'revoked' ||
              state.status === 'billing-paused' ||
              state.status === 'failed'
            ) {
              resolveDone(false);
            }
          },
          onError: () => resolveDone(false),
          onTicketDenied: () => resolveDone(false),
        });
        client.start();
        flushed = await done;
        return flushed;
      } finally {
        abort.signal.removeEventListener('abort', onAbort);
      }
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      abort.abort();
      client?.stop();
      await Promise.allSettled([
        client?.drain(),
        blobs?.drain(),
        ...uploads,
        storage.drainConfig(),
      ]);
      if (flushed && session && !this.disposed) {
        await session.workspaceCachedBlobs().catch(() => {});
      }
      await session?.close().catch(() => {});
      await storage.close().catch(() => {});
    }
  }

  async dispose() {
    this.disposed = true;
    this.stopBillingPoll();
    this.stopSessionRefresh();
    this.staging?.abort();
    await this.stopInactiveFlushes();
    const link = this.active;
    this.active = undefined;
    if (link) await this.stop(link);
    await this.local.dispose();
    this.presence.clear();
    this.mirrors.clear();
  }

  private stopSessionRefresh() {
    if (this.sessionRefreshTimer) {
      clearInterval(this.sessionRefreshTimer);
      this.sessionRefreshTimer = undefined;
    }
  }

  private endpoint() {
    return Promise.resolve(
      normalizeSyncUrl(this.options.endpointOverride ?? DEFAULT_SYNC_URL),
    );
  }

  private async credential(endpoint: string) {
    const session: SyncCredential | undefined =
      await this.options.authStore.load();
    if (session?.endpointUrl === endpoint) return session;
  }

  private async accountHttp(endpoint?: string) {
    const current = await this.endpoint();
    if (endpoint && endpoint !== current)
      throw new Error('This workspace belongs to a different sync server.');
    const credential = await this.credential(current);
    if (!credential) throw new Error('Sign in to Ziegel Sync first.');
    return new SyncHttpClient(current, credential.token);
  }

  private workspaceHttp(link: ActiveLink) {
    return this.accountHttp(link.config.endpointUrl);
  }

  private async saveAccount(
    endpoint: string,
    session: BearerSession,
    revision: number,
  ) {
    if (endpoint !== (await this.endpoint()) || revision !== this.authRevision)
      throw new Error('Sign-in was superseded.');
    await this.options.authStore.save({ ...session, endpointUrl: endpoint });
    this.appliedRefreshSeq = ++this.refreshSeq;
    this.accountMutationSeq++;
    this.cachedAccountState = undefined;
    try {
      await this.refreshAccount();
    } catch (error) {
      if (!(error instanceof SyncNetworkError)) throw error;
    }
    const link = this.active;
    if (link) {
      await this.stop(link);
      await this.connect(link);
    }
    const account = await this.getAccount();
    this.emitAccount(account);
    return account;
  }

  private requireLink() {
    if (!this.active) throw new Error('Open a linked workspace first.');
    return this.active;
  }

  private async withRemote<T>(
    action: (http: SyncHttpClient, id: string) => Promise<T>,
  ) {
    const link = this.requireLink();
    return action(
      await this.workspaceHttp(link),
      link.config.remoteWorkspaceId,
    );
  }

  private async withWorkspaceAction<T>(action: () => Promise<T>) {
    if (this.workspaceAction)
      throw new Error('A sync workspace operation is already running.');
    this.workspaceAction = true;
    try {
      return await action();
    } finally {
      this.workspaceAction = false;
    }
  }

  private onWorkspace(
    link: ActiveLink,
    run: () => Promise<SyncProjectionUpdate | undefined> | undefined,
  ) {
    return this.options.manager.applySyncProjection(
      link.session.workspaceId,
      (context) => {
        if (this.active === link && context.path === link.session.storage.root)
          return run();
      },
    );
  }

  private activate(session: LocalSyncSession) {
    const link: ActiveLink = {
      session,
      config: session.syncConfig,
      openDocs: new Map(),
      pendingIndexes: new Set(session.syncConfig.pendingReindexes),
      state: 'offline',
    };
    this.active = link;
    this.ensureBillingPoll(link);
    // Activation runs on the manager queue. Connection and projection follow asynchronously.
    void this.connect(link).catch((error) => this.problem(link, error));
  }

  pdfIndexed(workspaceId: string, hash: string) {
    const link = this.active;
    if (
      !link ||
      link.session.workspaceId !== workspaceId ||
      link.config.role === 'viewer'
    )
      return;
    link.pendingIndexes.add(hash);
    // Missing pointers are discovered on connect. Remember replacements too,
    // even if the workspace is closed while offline or during an upload.
    if (
      link.session.meta.pdfIndexBlob(hash) &&
      !link.config.pendingReindexes?.includes(hash)
    ) {
      link.config.pendingReindexes = [
        ...(link.config.pendingReindexes ?? []),
        hash,
      ];
      this.persistConfig(link);
    }
    if (link.transport)
      void this.publishIndexes(link, link.transport).catch(console.warn);
  }

  // Keep cache reads and compression off the manager queue. Batch metadata writes
  // so linking a large library doesn't create one full CRDT snapshot per PDF.
  private async publishIndexes(link: ActiveLink, transport: Transport) {
    const ready = () =>
      this.active === link &&
      link.transport === transport &&
      link.state === 'ready' &&
      link.session.canPush;
    if (transport.publishingIndexes || !ready()) return;
    transport.publishingIndexes = true;
    const retry = new Set<string>();
    try {
      while (ready() && link.pendingIndexes.size) {
        const batch = new Map<string, PdfIndexPointer>();
        const hashes = link.session.pdfHashes();
        const pending = Array.from(link.pendingIndexes).slice(0, 32);
        for (const hash of pending) {
          if (!ready()) break;
          link.pendingIndexes.delete(hash);
          if (!hashes.has(hash)) continue;
          try {
            const pointer = await transport.blobs.uploadPdfIndex(
              hash,
              link.session.meta.pdfIndexBlob(hash),
            );
            if (pointer) batch.set(hash, pointer);
          } catch (error) {
            retry.add(hash);
            if (!transport.abort.signal.aborted)
              console.warn('PDF index sync:', error);
          }
        }
        if (!batch.size) continue;
        for (const hash of batch.keys()) retry.add(hash);
        await this.onWorkspace(link, async () => {
          if (ready()) {
            await link.session.publishPdfIndexes(batch);
            for (const hash of batch.keys()) retry.delete(hash);
          }
          return undefined;
        });
      }
    } finally {
      for (const hash of retry) link.pendingIndexes.add(hash);
      transport.publishingIndexes = false;
      if (ready() && link.config.pendingReindexes?.length) {
        link.config.pendingReindexes = link.config.pendingReindexes.filter(
          (hash) => link.pendingIndexes.has(hash),
        );
        this.persistConfig(link);
      }
    }
  }

  private ensureBillingPoll(link: ActiveLink) {
    if (link.config.role !== 'owner') {
      this.stopBillingPoll();
      return;
    }
    if (this.billingPollTimer) return;
    this.billingPollTimer = setInterval(() => {
      if (this.disposed || this.active?.config.role !== 'owner') {
        this.stopBillingPoll();
        return;
      }
      void this.refreshAccount().catch(() => {});
    }, BILLING_REFRESH_INTERVAL_MS);
    this.billingPollTimer.unref();
  }

  private stopBillingPoll() {
    if (this.billingPollTimer) {
      clearInterval(this.billingPollTimer);
      this.billingPollTimer = undefined;
    }
  }

  private async openBillingUrl(
    rawUrl: string,
    kind: 'checkout' | 'portal',
    endpointUrl: string,
  ) {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      throw new Error('Sync server returned an invalid billing URL.');
    }
    const expectedHost =
      kind === 'checkout' ? 'checkout.stripe.com' : 'billing.stripe.com';
    const endpoint = new URL(endpointUrl);
    const isLocalEndpoint =
      endpoint.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    const isLocalTarget =
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    const allowed =
      (parsed.protocol === 'https:' && parsed.hostname === expectedHost) ||
      (isLocalEndpoint && isLocalTarget);
    if (!allowed) {
      throw new Error('Sync server returned an untrusted billing URL.');
    }
    await this.options.openExternal(parsed.href);
  }

  private async connect(link: ActiveLink) {
    await link.stopping;
    if (this.disposed || this.active !== link || link.transport || this.staging)
      return;
    if (link.session.paused || this.pausedTransport) {
      this.status(link, link.session.paused ? 'paused' : 'offline');
      return;
    }
    let http: SyncHttpClient;
    try {
      http = await this.workspaceHttp(link);
    } catch (error) {
      this.status(link, 'signed-out', message(error));
      return;
    }
    void this.refreshSessionIfDue().catch(() => {});
    if (
      this.active !== link ||
      link.transport ||
      this.disposed ||
      this.staging ||
      this.pausedTransport ||
      link.session.paused
    )
      return;
    const { session, config } = link;
    const abort = new AbortController();
    const blobs = new WorkspaceBlobs(
      session.storage,
      config.remoteWorkspaceId,
      new HttpBlobTransferAdapter(http),
      abort.signal,
    );
    const transport: Transport = {
      abort,
      blobs,
      subscribed: new Set(),
      downloaded: new Set(),
      pendingUploads: 0,
      pendingDownloads: 0,
      client: this.makeClient(session.storage, config, http, {
        canSend: () => this.active === link && session.canPush,
        onPendingWork: (count) => {
          if (transport.pendingChanges === count) return;
          transport.pendingChanges = count;
          this.updateProgress(link, transport);
        },
        prepareSend: async (entry, signal, generation) => {
          const uploadToken = Symbol('upload');
          transport.activeUpload = uploadToken;
          try {
            await blobs.upload(
              entry.blobIds ??
                manifestBlobs(session.getProjection()).map(
                  ({ blobId }) => blobId,
                ),
              signal,
              generation,
              (remaining) => {
                if (signal.aborted || transport.activeUpload !== uploadToken)
                  return;
                transport.pendingUploads = remaining;
                this.updateProgress(link, transport);
              },
            );
          } catch (error) {
            if (isBillingRequiredError(error) && link.transport === transport) {
              this.pauseForBilling(link, error.message);
            }
            throw error;
          } finally {
            if (transport.activeUpload === uploadToken) {
              transport.activeUpload = undefined;
              transport.pendingUploads = 0;
              this.updateProgress(link, transport);
            }
          }
        },
        replica: {
          loadCursor: (docId) => session.storage.loadCursor(docId),
          commit: (docId, frame, signal) => {
            let committed: Awaited<
              ReturnType<LocalSyncSession['commitRemote']>
            >;
            const task = this.onWorkspace(link, async () => {
              signal.throwIfAborted();
              committed = await session.commitRemote(
                docId,
                frame.payload,
                frame,
              );
              return undefined;
            }).then(() => {
              signal.throwIfAborted();
              if (!committed) throw new Error('Workspace is no longer active.');
              return committed;
            });
            // A close or unlink can hold the manager queue while stopping transport.
            return abortable(task, signal);
          },
          onReady: (docId) => {
            if (link.transport !== transport) return;
            if (docId === META_DOC_ID) {
              this.subscribe(transport, session.meta, link.openDocs);
              this.downloadAttachments(link, transport);
            }
            this.requestProjection(link, transport);
          },
        },
        onEphemeral: (docId, bytes) => {
          for (const listener of this.presence) listener(docId, bytes);
        },
        onError: (error) => this.problem(link, error),
        onState: (state) => this.transportState(link, transport, state),
        onTicketDenied: (error) => {
          if (link.transport !== transport) return;
          if (error.status === 401) {
            void this.stop(link);
            this.status(link, 'signed-out');
          } else if (
            error.status === 402 ||
            error.response?.code === 'subscription_required'
          ) {
            this.pauseForBilling(link, error.message);
          } else this.revoke(link, error.message);
        },
      }),
    };
    link.transport = transport;
    this.subscribe(transport, session.meta, link.openDocs);
    transport.client.start();
  }

  private makeClient(
    storage: DiskSyncStorage,
    config: DiskSyncConfig,
    http: SyncHttpClient,
    {
      onTicketDenied,
      ...callbacks
    }: Partial<ConstructorParameters<typeof SyncClient>[0]> & {
      onTicketDenied?: (error: SyncHttpError) => void;
    },
  ) {
    return new SyncClient({
      maxConcurrentCatchups: DESKTOP_MAX_CONCURRENT_CATCHUPS,
      ...callbacks,
      workspaceId: config.remoteWorkspaceId,
      clientId: this.clientId,
      appVersion: this.options.appVersion,
      storage,
      openSocket: async (workspaceId, signal) => {
        try {
          const { ticket } = await http.mintWsTicket(workspaceId, signal);
          const url = new URL(routes.websocket, http.endpointUrl);
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
          url.searchParams.set('ticket', ticket);
          signal.throwIfAborted();
          return new WebSocket(url);
        } catch (error) {
          if (
            error instanceof SyncHttpError &&
            [401, 402, 403, 404].includes(error.status)
          )
            onTicketDenied?.(error);
          throw error;
        }
      },
    });
  }

  private transportState(
    link: ActiveLink,
    transport: Transport,
    state: SyncState,
  ) {
    if (link.transport !== transport) return;
    if (state.status === 'connecting') {
      transport.pendingChanges = undefined;
      transport.activeUpload = undefined;
      transport.pendingUploads = 0;
      transport.pendingDownloads = 0;
      transport.progress = { completed: 0, total: 0 };
    }
    if (state.status === 'billing-paused') {
      this.pauseForBilling(link, state.reason);
      return;
    }
    if (state.status === 'revoked') {
      if (state.reason === 'Workspace access revoked')
        this.revoke(link, state.reason);
      else
        void this.stop(link)
          .then(() => this.connect(link))
          .catch((error) => this.problem(link, error));
      return;
    }
    if (state.status === 'ready') {
      const previousRole = link.config.role;
      const changed = previousRole !== state.role || link.config.updateRequired;
      link.config.role = state.role;
      delete link.config.updateRequired;
      if (changed) this.persistConfig(link);
      if (previousRole !== 'viewer' && state.role === 'viewer') {
        this.options.onNotification?.({
          message: 'Your workspace role changed to viewer (read-only).',
          kind: 'info',
        });
      }
      this.status(link, 'ready');
      this.downloadAttachments(link, transport);
      if (link.session.canPush) {
        for (const hash of link.session.pdfHashes()) {
          if (link.session.meta.pdfIndexes.get(hash) == null)
            link.pendingIndexes.add(hash);
        }
        void this.publishIndexes(link, transport).catch(console.warn);
      }
    } else if (state.status === 'fenced-update-required') {
      const wasFenced = link.config.updateRequired;
      link.config.updateRequired = true;
      this.persistConfig(link);
      if (!wasFenced) {
        this.options.onNotification?.({
          message:
            state.reason || 'Update Ziegel to continue syncing this workspace.',
          kind: 'error',
        });
      }
      this.status(link, state.status, state.reason);
    } else if (state.status !== 'idle') {
      this.status(
        link,
        state.status,
        'reason' in state
          ? state.reason
          : state.status === 'backoff'
            ? link.reason
            : undefined,
      );
    }
  }

  private persistConfig(link: ActiveLink) {
    void link.session.storage
      .saveConfig(link.config)
      .catch((error) => this.problem(link, error));
  }

  private updateProgress(link: ActiveLink, transport: Transport) {
    if (
      link.transport !== transport ||
      link.state !== 'ready' ||
      transport.pendingChanges === undefined
    )
      return;
    const previous = transport.progress;
    const pending =
      transport.pendingChanges +
      transport.pendingUploads +
      transport.pendingDownloads;
    if (pending) {
      // Grow the batch as new work arrives without losing completed items.
      const total = Math.max(
        previous?.total ?? 0,
        (previous?.completed ?? 0) + pending,
      );
      transport.progress = { completed: total - pending, total };
    } else if (
      transport.blobs.downloading ||
      transport.projecting ||
      transport.projectionRetry
    ) {
      transport.progress = { completed: 0, total: 0 };
    } else {
      transport.progress = undefined;
    }
    if (
      transport.progressTimer ||
      (previous?.completed === transport.progress?.completed &&
        previous?.total === transport.progress?.total)
    )
      return;
    // Coalesce bursts of acknowledgements and fast local cache hits.
    transport.progressTimer = setTimeout(() => {
      transport.progressTimer = undefined;
      if (
        this.active === link &&
        link.transport === transport &&
        link.state === 'ready'
      )
        this.emit();
    }, 80);
    transport.progressTimer.unref();
  }

  private requestProjection(link: ActiveLink, transport: Transport) {
    transport.projectionRequested = true;
    if (transport.projecting || transport.projectionRetry) return;
    transport.projecting = true;
    this.updateProgress(link, transport);
    const retry = () => {
      if (link.transport !== transport) return;
      transport.projectionRetry = setTimeout(() => {
        transport.projectionRetry = undefined;
        this.requestProjection(link, transport);
      }, 1000);
      transport.projectionRetry.unref();
    };
    void this.onWorkspace(link, () => {
      transport.projectionRequested = false;
      if (link.transport === transport)
        return link.session.workspaceCachedBlobs();
    })
      .then(() => {
        if (link.session.projectionNeedsRetry) retry();
      })
      .catch((error) => {
        if (link.transport !== transport) return;
        this.problem(link, error);
        retry();
      })
      .finally(() => {
        transport.projecting = false;
        if (link.transport === transport && transport.projectionRequested)
          this.requestProjection(link, transport);
        this.updateProgress(link, transport);
      });
  }

  private subscribe(
    transport: Pick<Transport, 'client' | 'subscribed'>,
    meta: MetaCrdtDoc,
    openDocs?: ReadonlyMap<string, number>,
  ) {
    const next = new Set(
      projectMetadata(meta)
        .entries.filter(
          (entry) => entry.kind === 'text' || entry.kind === 'canvas',
        )
        .map((entry) => entry.docId),
    );
    const openFirst: string[] = [];
    const rest: string[] = [];
    for (const id of next) {
      if (openDocs?.has(id)) openFirst.push(id);
      else rest.push(id);
    }
    for (const id of openFirst) {
      if (!transport.subscribed.has(id))
        void transport.client.subscribe(id, { priority: true });
      else void transport.client.setPriority(id, true);
    }
    for (const id of rest) {
      if (!transport.subscribed.has(id)) void transport.client.subscribe(id);
    }
    for (const id of transport.subscribed)
      if (!next.has(id)) void transport.client.unsubscribe(id);
    transport.subscribed = next;
  }

  private downloadAttachments(link: ActiveLink, transport: Transport) {
    transport.assetsChanged = true;
    if (transport.background || transport.assetRetry) return;
    const blobs = manifestBlobs(link.session.getProjection()).filter(
      (blob) =>
        !blob.path.startsWith('sources/') ||
        link.config.blobPolicy === 'offline-all',
    );
    transport.assetsChanged = false;
    transport.background = (async () => {
      const remaining = blobs.filter(
        ({ blobId }) => !transport.downloaded.has(blobId),
      );
      transport.pendingDownloads = remaining.length;
      this.updateProgress(link, transport);
      // Keep smaller assets independent of a slow source attachment.
      const download = async (sources: boolean) => {
        for (const { path, blobId } of remaining) {
          if (path.startsWith('sources/') !== sources) continue;
          if (
            link.transport !== transport ||
            (sources && link.config.blobPolicy !== 'offline-all')
          )
            return;
          await transport.blobs.download(blobId);
          transport.downloaded.add(blobId);
          transport.pendingDownloads = Math.max(
            0,
            transport.pendingDownloads - 1,
          );
          this.requestProjection(link, transport);
          this.updateProgress(link, transport);
        }
      };
      const results = await Promise.allSettled([
        download(false),
        download(true),
      ]);
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
    })()
      .catch((error) => {
        if (link.transport !== transport) return;
        if (isBillingRequiredError(error)) {
          this.pauseForBilling(link, error.message);
          return;
        }
        this.problem(link, error);
        transport.assetRetry = setTimeout(() => {
          transport.assetRetry = undefined;
          this.downloadAttachments(link, transport);
        }, 1000);
        transport.assetRetry.unref();
      })
      .finally(() => {
        transport.background = undefined;
        transport.pendingDownloads = 0;
        this.updateProgress(link, transport);
        if (link.transport === transport && transport.assetsChanged)
          this.downloadAttachments(link, transport);
      });
  }

  private async ensureAttachment(link: ActiveLink, path: string) {
    const entry = manifestBlobs(link.session.getProjection()).find(
      (blob) => blob.path === path,
    );
    if (!entry) return;
    const storage = link.session.storage;
    const absolute = await workspacePath(storage.root, path, 'sources');
    const cachedHash = (await storage.loadProjectedHashes()).files[path]
      ?.sha256;
    if (await fileInfo(absolute)) {
      if (cachedHash === entry.blobId) return;
      if ((await computeFileSha256(absolute)) === entry.blobId) return;
    }
    await this.cacheBlob(link, entry.blobId);
    await storage.markDirty([{ path, docId: entry.docId }]);
    await this.onWorkspace(link, () => link.session.workspaceCachedBlobs());
  }

  private async cacheBlob(link: ActiveLink, blobId: string) {
    if (
      (await fileInfo(await link.session.storage.blobPath(blobId)))?.isFile()
    ) {
      await link.session.storage.blobAvailable(blobId);
      return;
    }
    if (link.state === 'billing-paused')
      throw new Error(
        link.config.role === 'owner'
          ? 'Restore billing to download this file.'
          : 'Sync is paused until the workspace owner restores billing.',
      );
    if (link.config.updateRequired || link.session.paused)
      throw new Error('Resume sync or update Ziegel to download this file.');
    const transport = link.transport;
    if (!transport) throw new Error('Connect to sync to download this file.');
    try {
      const download = transport.blobs.download(blobId);
      this.updateProgress(link, transport);
      await download;
    } catch (error) {
      if (isBillingRequiredError(error) && link.transport === transport) {
        this.pauseForBilling(link, error.message);
      }
      throw error;
    } finally {
      this.updateProgress(link, transport);
    }
  }

  private async stop(link: ActiveLink) {
    const transport = link.transport;
    if (transport) {
      link.transport = undefined;
      clearTimeout(transport.progressTimer);
      clearTimeout(transport.assetRetry);
      clearTimeout(transport.projectionRetry);
      transport.abort.abort();
      transport.client.stop();
      link.stopping = Promise.all([
        transport.client.drain(),
        transport.blobs.drain(),
      ]).then(() => undefined);
    }
    await link.stopping;
    await link.session.storage.drainConfig();
  }

  private pauseForBilling(link: ActiveLink, reason?: string) {
    if (this.active !== link) return;
    const fallback =
      link.config.role === 'owner'
        ? 'Active Ziegel Sync plan required to sync this workspace.'
        : 'Sync is paused until the workspace owner restores billing.';
    this.status(link, 'billing-paused', reason || fallback);
    void this.stop(link);
    if (link.config.role === 'owner') {
      void this.refreshAccount({ reconnectIfEntitled: false }).catch(() => {});
    }
  }

  private revoke(link: ActiveLink, reason: string) {
    void this.stop(link);
    this.options.onNotification?.({
      message: reason || 'Workspace sync access was removed.',
      kind: 'error',
    });
    this.status(link, 'revoked', reason);
    void this.detach(link).catch((error) => this.problem(link, error));
  }

  private async detach(link: ActiveLink) {
    const userId = (await this.getAccount().catch(() => undefined))?.user?.id;
    let detached = false;
    await this.onWorkspace(link, async () => {
      await this.stop(link);
      await this.local.detach();
      this.active = undefined;
      this.emit();
      detached = true;
      return undefined;
    });
    if (detached) {
      await this.options.manager.localizeSourceReadBy(
        link.session.workspaceId,
        link.session.storage.root,
        userId,
      );
    }
  }

  private emitAccount(account: SyncAccount) {
    this.options.onAccount?.(account);
  }

  private emit() {
    this.options.onStatus?.(this.getStatus());
  }

  private status(
    link: ActiveLink,
    state: SyncStatus['state'],
    reason?: string,
  ) {
    if (this.active !== link) return;
    if (link.state === state && link.reason === reason) return;
    link.state = state;
    link.reason = reason;
    this.emit();
  }

  private problem(link: ActiveLink, error: unknown) {
    if (this.active !== link) return;
    if (isBillingRequiredError(error)) {
      this.pauseForBilling(link, error.message);
      return;
    }
    this.status(link, link.state, message(error));
  }

  private async reserveManagedFolder(parent: string, name: string) {
    const slug = slugifyWorkspaceName(name);
    for (let suffix = 1; ; suffix++) {
      const path = join(parent, suffix === 1 ? slug : `${slug}-${suffix}`);
      try {
        await mkdir(path);
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  private async initialProjection(
    storage: DiskSyncStorage,
    config: DiskSyncConfig,
    http: SyncHttpClient,
    abort: AbortController,
  ) {
    const documents = new Set<string>();
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let hasManifest = false;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    const resetInactivity = () => {
      clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        rejectReady(
          !hasManifest
            ? new Error(
                'This synced workspace has not finished uploading from its original device yet.',
              )
            : new Error('Timed out waiting for workspace documents.'),
        );
      }, 30_000);
    };
    const subscription = {
      subscribed: new Set<string>(),
      client: this.makeClient(storage, config, http, {
        onDocumentReady: (docId) => {
          resetInactivity();
          documents.add(docId);
          if (docId === META_DOC_ID) {
            void storage
              .loadDocument(config.remoteWorkspaceId, docId)
              .then((record) => {
                if (!record)
                  throw new Error('Hosted workspace has no metadata.');
                const manifest = new MetaCrdtDoc();
                try {
                  manifest.import(record.snapshot);
                  this.subscribe(subscription, manifest);
                  hasManifest = true;
                } finally {
                  manifest.free();
                }
                if (
                  [...subscription.subscribed].every((id) => documents.has(id))
                )
                  resolveReady();
              })
              .catch(rejectReady);
          } else if (
            hasManifest &&
            [...subscription.subscribed].every((id) => documents.has(id))
          ) {
            resolveReady();
          }
        },
        onState: (state) => {
          if (state.status === 'ready') config.role = state.role;
          if ('reason' in state) rejectReady(new Error(state.reason));
        },
        onTicketDenied: rejectReady,
      }),
    };
    const cancel = () => rejectReady(abort.signal.reason);
    abort.signal.addEventListener('abort', cancel, { once: true });
    if (abort.signal.aborted) cancel();
    resetInactivity();
    subscription.client.start();
    try {
      await ready;
      clearTimeout(inactivityTimer);
      subscription.client.stop();
      await subscription.client.drain();
      if (!hasManifest) throw new Error('Hosted workspace has no metadata.');
      await LocalSyncSession.fromRemote(storage, config, documents, () => {});
    } finally {
      clearTimeout(inactivityTimer);
      abort.signal.removeEventListener('abort', cancel);
      subscription.client.stop();
      await subscription.client.drain();
    }
  }
}

function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void task
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
