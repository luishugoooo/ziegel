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
import { LOCAL_READ_KEY } from '@ziegel/shared';
import {
  MetaCrdtDoc,
  projectMetadata,
  SyncClient,
  type SyncState,
} from '@ziegel/sync-core';
import {
  type AccountBilling,
  type BearerSession,
  type BillingInterval,
  type BlobDownloadPolicy,
  type CreateInviteRequest,
  type HostedProject,
  META_DOC_ID,
  type MemberRole,
  routes,
} from '@ziegel-app/sync-protocol';
import type {
  FileHistoryListResult,
  FileHistoryPreview,
  FileHistoryRestoreResult,
  FileRevisionFrontier,
  JoinSyncProject,
  OpenRemoteProject,
  SyncAccount,
  SyncMirrorOpenResult,
  SyncNotificationEvent,
  SyncStatus,
} from '../../shared/ipc';
import type { SyncProjectionUpdate } from '../project-events';
import { computeFileSha256, fileInfo, projectPath } from '../project-files';
import { type ProjectManager, slugifyProjectName } from '../project-manager';
import type { SettingsStore } from '../settings-store';
import type { SyncAuthStore, SyncCredential } from './auth-store';
import { manifestBlobs, ProjectBlobs } from './blobs';
import {
  DEFAULT_SYNC_URL,
  HttpBlobTransferAdapter,
  isBillingRequiredError,
  normalizeSyncUrl,
  SyncHttpClient,
  SyncHttpError,
} from './http-client';
import { installLocalSync, type LocalSyncEvent } from './index';
import { LocalSyncSession } from './local-sync-session';
import { type DiskSyncConfig, DiskSyncStorage } from './storage';

interface SyncServiceOptions {
  manager: ProjectManager;
  settings: SettingsStore;
  authStore: SyncAuthStore;
  getProjectsDir: () => string | Promise<string>;
  openExternal: (url: string) => Promise<void>;
  appVersion: string;
  endpointOverride?: string;
  onAccount?: (account: SyncAccount) => void;
  onStatus?: (status: SyncStatus) => void;
  onLocalEvent?: (event: LocalSyncEvent) => void;
  onNotification?: (event: SyncNotificationEvent) => void;
}

interface ActiveLink {
  session: LocalSyncSession;
  config: DiskSyncConfig;
  openDocs: Map<string, number>;
  transport?: Transport;
  stopping?: Promise<void>;
  state: SyncStatus['state'];
  reason?: string;
}

interface Transport {
  client: SyncClient;
  blobs: ProjectBlobs;
  abort: AbortController;
  subscribed: Set<string>;
  remoteMeta?: Uint8Array;
  background?: Promise<void>;
  pendingDocs: Map<string, Uint8Array>;
  draining?: Promise<void>;
}

const MAX_EPHEMERAL_BYTES = 8 * 1024;
const DESKTOP_MAX_CONCURRENT_CATCHUPS = 3;
const BILLING_REFRESH_INTERVAL_MS = 15 * 60_000;
const BILLING_RETURN_MAX_ATTEMPTS = 6;
const BILLING_RETURN_RETRY_MS = 800;

type DocumentListener = (docId: string, bytes: Uint8Array) => void;

export class SyncService {
  private readonly local: ReturnType<typeof installLocalSync>;
  private readonly clientId = randomUUID();
  private readonly presence = new Set<DocumentListener>();
  private readonly mirrors = new Set<DocumentListener>();
  private active?: ActiveLink;
  private staging?: AbortController;
  private handoff?: { endpoint: string; verifier: string; expiresAt: string };
  private cachedBilling?: {
    endpointUrl: string;
    userId: string;
    billing: AccountBilling;
  };
  private billingPollTimer?: ReturnType<typeof setInterval>;
  private pausedTransport = false;
  private authRevision = 0;
  private refreshSeq = 0;
  private appliedRefreshSeq = 0;
  private accountMutationSeq = 0;
  private disposed = false;
  private projectAction = false;

  constructor(private readonly options: SyncServiceOptions) {
    this.local = installLocalSync(
      options.manager,
      (event) => {
        const link = this.active;
        if (event.type === 'outbox-changed') {
          if (link?.session.projectId === event.projectId)
            void link.transport?.client.outboxChanged();
        } else if (event.type === 'text-delta') {
          if (link?.session.projectId === event.projectId) {
            for (const listener of this.mirrors)
              listener(event.docId, event.delta);
          }
        } else {
          if (
            event.type === 'git-branch-switched' &&
            link?.session.projectId === event.projectId
          ) {
            void this.stop(link);
            this.status(link, 'paused');
          } else if (event.type === 'citekey-collision') {
            options.onNotification?.({
              message: `Citekey @${event.previous} collided and was renamed to @${event.next}.`,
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
            void this.projectHttp(link)
              .then((http) =>
                http.patchProject(link.config.remoteProjectId, name),
              )
              .catch(() => {});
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
    const billing =
      credential &&
      this.cachedBilling?.endpointUrl === endpointUrl &&
      this.cachedBilling.userId === credential.user.id
        ? this.cachedBilling.billing
        : undefined;
    return {
      endpointUrl,
      user: credential?.user,
      expiresAt: credential?.expiresAt,
      ...(billing ? { billing } : {}),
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
        this.cachedBilling = undefined;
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
    this.cachedBilling = me.billing
      ? { endpointUrl: endpoint, userId: me.id, billing: me.billing }
      : undefined;
    const account = await this.getAccount();
    this.emitAccount(account);
    if (
      reconnectIfEntitled &&
      this.active?.state === 'billing-paused' &&
      this.active.config.role === 'owner' &&
      me.billing?.entitled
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
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.disposed || revision !== this.authRevision) break;
      try {
        account = await this.refreshAccount({ reconnectIfEntitled: true });
      } catch {
        break;
      }
      if (account.billing?.entitled || attempt + 1 >= maxAttempts) break;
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
    this.cachedBilling = undefined;
    const credential = await this.options.authStore
      .load()
      .catch(() => undefined);
    if (revision !== this.authRevision) return this.getAccount();
    await this.options.authStore.clear();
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

  async setEndpointUrl(value: string | null) {
    const syncUrl = value?.trim() ? normalizeSyncUrl(value) : undefined;
    this.authRevision++;
    this.appliedRefreshSeq = ++this.refreshSeq;
    this.accountMutationSeq++;
    this.handoff = undefined;
    this.cachedBilling = undefined;
    await this.options.settings.update({ syncUrl });
    this.staging?.abort();
    const link = this.active;
    if (link) {
      await this.stop(link);
      await this.connect(link);
    }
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
          projectId: link.session.projectId,
          remoteProjectId: link.config.remoteProjectId,
          role: link.config.role,
          blobPolicy: link.config.blobPolicy,
        }
      : { state: 'unlinked' };
  }

  shareActiveProject() {
    return this.withProjectAction(async () => {
      const project = await this.options.manager.getActiveProject();
      if (!project) throw new Error('Open a project first.');
      if (this.active) throw new Error('This project is already linked.');
      const http = await this.accountHttp();
      const account = await this.getAccount().catch(() => undefined);
      const hosted = await http.createProject(project.project.meta.name);
      let linked = false;
      try {
        await this.options.manager.applySyncProjection(
          project.project.meta.id,
          async ({ path, data }) => {
            if (path !== project.path || this.active) return;
            const storage = new DiskSyncStorage(path);
            const config = {
              remoteProjectId: hosted.id,
              role: hosted.role,
              endpointUrl: http.endpointUrl,
              blobPolicy: 'lazy',
            } satisfies DiskSyncConfig;
            await storage.saveConfig(config);
            try {
              const { session, data: projected } = await this.local.start(
                storage,
                config,
                data,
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
          throw new Error('The active project changed while sharing.');
        return hosted;
      } finally {
        if (!linked) await http.deleteProject(hosted.id).catch(() => {});
      }
    });
  }

  async listRemoteProjects(): Promise<HostedProject[]> {
    const endpoint = await this.endpoint();
    const credential = await this.credential(endpoint);
    if (!credential) return [];
    const http = new SyncHttpClient(endpoint, credential.token);
    const [{ projects }, localLinked] = await Promise.all([
      http.listProjects(),
      this.localLinkedProjects(endpoint),
    ]);
    return projects
      .filter((project) => !localLinked.has(project.id))
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          right.createdAt.localeCompare(left.createdAt) ||
          left.name.localeCompare(right.name),
      );
  }

  openRemoteProject(input: OpenRemoteProject) {
    return this.withProjectAction(async () => {
      const { policy, custom } = await this.prepareCloneDestination(input);
      const http = await this.accountHttp();
      if (!custom) {
        const localLinked = await this.localLinkedProjects(http.endpointUrl);
        const existingPath = localLinked.get(input.remoteProjectId);
        if (existingPath) {
          try {
            return await this.options.manager.openProject(existingPath);
          } catch {
            // Fall through to clone from server if the local folder is gone.
          }
        }
      }
      const project = await http.getProject(input.remoteProjectId);
      if (project.syncAvailability === 'billing_paused') {
        throw new Error(
          project.role === 'owner'
            ? 'Restore your Ziegel Sync subscription before opening this project.'
            : 'Sync is paused until the project owner restores billing.',
        );
      }
      return this.cloneHostedProject(project, http, { policy, custom });
    });
  }

  async previewInvite(tokenOrUrl: string) {
    return (await this.accountHttp()).previewInvite(tokenOrUrl);
  }

  joinProject(input: JoinSyncProject) {
    return this.withProjectAction(async () => {
      const { policy, custom } = await this.prepareCloneDestination(input);
      const http = await this.accountHttp();
      const { project } = await http.redeemInvite(input.tokenOrUrl);
      return this.cloneHostedProject(project, http, { policy, custom });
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
        throw new Error('Choose an empty folder for the synced project.');
    }
    return { policy, custom };
  }

  private async cloneHostedProject(
    project: HostedProject,
    http: SyncHttpClient,
    { policy, custom }: { policy: BlobDownloadPolicy; custom?: string },
  ) {
    const parent = custom
      ? dirname(custom)
      : await this.options.getProjectsDir();
    await mkdir(parent, { recursive: true });
    const root = await realpath(await mkdtemp(join(parent, '.ziegel-join-')));
    const storage = new DiskSyncStorage(root);
    const config: DiskSyncConfig = {
      remoteProjectId: project.id,
      role: project.role,
      endpointUrl: http.endpointUrl,
      blobPolicy: policy,
    };
    const abort = new AbortController();
    this.staging = abort;
    const prior = this.active;
    if (prior) await this.stop(prior);
    try {
      await this.initialProjection(storage, config, http, abort);
      abort.signal.throwIfAborted();
      const destination =
        custom || (await this.reserveManagedFolder(parent, project.name));
      const destinationInfo = await fileInfo(destination);
      if (destinationInfo) {
        if (!destinationInfo.isDirectory())
          throw new Error('Choose an empty folder for the synced project.');
        await rmdir(destination);
      }
      try {
        await rename(root, destination);
      } catch (error) {
        if (destinationInfo) await mkdir(destination).catch(() => {});
        throw error;
      }
      this.staging = undefined;
      return await this.options.manager.openProject(destination);
    } finally {
      if (this.staging === abort) this.staging = undefined;
      await rm(root, { recursive: true, force: true });
      if (prior && this.active === prior) await this.connect(prior);
    }
  }

  private async localLinkedProjects(
    endpointUrl: string,
  ): Promise<Map<string, string>> {
    const linked = new Map<string, string>();
    const active = this.active;
    if (active && active.config.endpointUrl === endpointUrl) {
      linked.set(active.config.remoteProjectId, active.session.storage.root);
    }
    const recents = await this.options.manager
      .listRecentProjects()
      .catch(() => []);
    await Promise.all(
      recents.map(async (entry) => {
        const config = await new DiskSyncStorage(entry.path)
          .peekConfig()
          .catch(() => undefined);
        if (
          config?.endpointUrl === endpointUrl &&
          !linked.has(config.remoteProjectId)
        ) {
          linked.set(config.remoteProjectId, entry.path);
        }
      }),
    );
    return linked;
  }

  leaveActiveProject() {
    return this.withProjectAction(async () => {
      const link = this.requireLink();
      await (await this.projectHttp(link)).leaveProject(
        link.config.remoteProjectId,
      );
      await this.detach(link);
    });
  }

  unlinkActiveProject() {
    return this.withProjectAction(() => this.detach(this.requireLink()));
  }

  deleteActiveProject() {
    return this.withProjectAction(async () => {
      const link = this.requireLink();
      const http = await this.projectHttp(link);
      await this.stop(link);
      try {
        await http.deleteProject(link.config.remoteProjectId);
      } catch (error) {
        if (this.active === link)
          void this.connect(link).catch((cause) => this.problem(link, cause));
        throw error;
      }
      await this.detach(link);
    });
  }

  deleteRemoteProject(remoteProjectId: string) {
    return this.withProjectAction(async () => {
      const link =
        this.active?.config.remoteProjectId === remoteProjectId
          ? this.active
          : undefined;
      const http = link
        ? await this.projectHttp(link)
        : await this.accountHttp();
      if (link) await this.stop(link);
      try {
        await http.deleteProject(remoteProjectId);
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
    await this.onProject(link, async () => {
      link.config.blobPolicy = policy;
      await link.session.storage.saveConfig(link.config);
      this.emit();
      if (link.transport) this.downloadAttachments(link, link.transport);
      return undefined;
    });
  }

  async ensureBlobAvailable(blobId: string) {
    const link = this.requireLink();
    await this.onProject(link, async () => {
      const entry = manifestBlobs(link.session.meta).find(
        (blob) => blob.blobId === blobId,
      );
      if (!entry) throw new Error('Unknown project blob.');
      await this.cacheBlob(link, blobId);
      return link.session.projectCachedBlobs();
    });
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
      throw new Error('Sign in to update read status in a synced project.');
    }
    return userId;
  }

  onTextDelta(listener: DocumentListener) {
    this.mirrors.add(listener);
    return () => this.mirrors.delete(listener);
  }

  async dispose() {
    this.disposed = true;
    this.stopBillingPoll();
    this.staging?.abort();
    const link = this.active;
    this.active = undefined;
    if (link) await this.stop(link);
    await this.local.dispose();
    this.presence.clear();
    this.mirrors.clear();
  }

  private endpoint() {
    return this.options.settings
      .get()
      .then((settings) =>
        normalizeSyncUrl(
          settings.syncUrl ??
            this.options.endpointOverride ??
            process.env.ZIEGEL_SYNC_URL ??
            DEFAULT_SYNC_URL,
        ),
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
      throw new Error('This project belongs to a different sync server.');
    const credential = await this.credential(current);
    if (!credential) throw new Error('Sign in to Ziegel Sync first.');
    return new SyncHttpClient(current, credential.token);
  }

  private projectHttp(link: ActiveLink) {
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
    this.cachedBilling = undefined;
    try {
      await this.refreshAccount();
    } catch {
      // Offline or older server without /v1/auth/me billing support.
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
    if (!this.active) throw new Error('Open a linked project first.');
    return this.active;
  }

  private async withRemote<T>(
    action: (http: SyncHttpClient, id: string) => Promise<T>,
  ) {
    const link = this.requireLink();
    return action(await this.projectHttp(link), link.config.remoteProjectId);
  }

  private async withProjectAction<T>(action: () => Promise<T>) {
    if (this.projectAction)
      throw new Error('A sync project operation is already running.');
    this.projectAction = true;
    try {
      return await action();
    } finally {
      this.projectAction = false;
    }
  }

  private onProject(
    link: ActiveLink,
    run: () => Promise<SyncProjectionUpdate | undefined> | undefined,
  ) {
    return this.options.manager.applySyncProjection(
      link.session.projectId,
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
      state: 'offline',
    };
    this.active = link;
    this.ensureBillingPoll(link);
    // Activation runs on the manager queue. Connection and projection follow asynchronously.
    void this.connect(link).catch((error) => this.problem(link, error));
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
      http = await this.projectHttp(link);
    } catch (error) {
      this.status(link, 'signed-out', message(error));
      return;
    }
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
    const blobs = new ProjectBlobs(
      session.storage,
      config.remoteProjectId,
      new HttpBlobTransferAdapter(http),
      abort.signal,
    );
    const transport: Transport = {
      abort,
      blobs,
      subscribed: new Set(),
      pendingDocs: new Map(),
      client: this.makeClient(session.storage, config, http, {
        canSend: () => this.active === link && session.canPush,
        prepareSend: async (entry, signal) => {
          try {
            await blobs.upload(
              entry.blobIds ??
                manifestBlobs(session.meta).map(({ blobId }) => blobId),
              signal,
            );
          } catch (error) {
            if (isBillingRequiredError(error) && link.transport === transport) {
              this.pauseForBilling(link, error.message);
            }
            throw error;
          }
        },
        onDocument: (docId, snapshot) =>
          this.receive(link, transport, docId, snapshot),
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
      projectId: config.remoteProjectId,
      clientId: this.clientId,
      appVersion: this.options.appVersion,
      storage: storage.transport,
      openSocket: async (projectId, signal) => {
        try {
          const { ticket } = await http.mintWsTicket(projectId, signal);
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
    if (state.status === 'billing-paused') {
      this.pauseForBilling(link, state.reason);
      return;
    }
    if (state.status === 'revoked') {
      if (state.reason === 'Project access revoked')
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
          message: 'Your project role changed to viewer (read-only).',
          kind: 'info',
        });
      }
      this.status(link, 'ready');
      this.downloadAttachments(link, transport);
    } else if (state.status === 'fenced-update-required') {
      const wasFenced = link.config.updateRequired;
      link.config.updateRequired = true;
      this.persistConfig(link);
      if (!wasFenced) {
        this.options.onNotification?.({
          message:
            state.reason || 'Update Ziegel to continue syncing this project.',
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

  private receive(
    link: ActiveLink,
    transport: Transport,
    docId: string,
    snapshot: Uint8Array,
  ) {
    if (link.transport !== transport) return;
    transport.pendingDocs.set(docId, snapshot);
    if (docId === META_DOC_ID) {
      transport.remoteMeta = snapshot;
      // Subscribe to any newly added text documents immediately without cloning
      // the full local metadata document. Removals unsubscribe after merge.
      try {
        const remote = new MetaCrdtDoc();
        remote.import(snapshot);
        const added: string[] = [];
        for (const entry of projectMetadata(remote).entries) {
          if (entry.kind === 'text' && !transport.subscribed.has(entry.docId)) {
            added.push(entry.docId);
          }
        }
        const openFirst: string[] = [];
        const rest: string[] = [];
        for (const id of added) {
          if (link.openDocs.has(id)) openFirst.push(id);
          else rest.push(id);
        }
        for (const id of openFirst) {
          transport.subscribed.add(id);
          void transport.client.subscribe(id, { priority: true });
        }
        for (const id of rest) {
          transport.subscribed.add(id);
          void transport.client.subscribe(id);
        }
      } catch {
        // Invalid metadata will be caught and surfaced inside drainProjection.
      }
    }
    this.drainProjection(link, transport);
  }

  private drainProjection(link: ActiveLink, transport: Transport) {
    if (transport.draining) return;
    const { session } = link;
    const current = () =>
      link.transport === transport && !link.config.updateRequired;
    // Coalesce superseded snapshots per document so slow asset downloads never
    // retain an unbounded chain of full snapshots in memory.
    transport.draining = (async () => {
      while (transport.pendingDocs.size > 0 && current()) {
        const docId = transport.pendingDocs.has(META_DOC_ID)
          ? META_DOC_ID
          : (transport.pendingDocs.keys().next().value as string);
        const snapshot = transport.pendingDocs.get(docId);
        transport.pendingDocs.delete(docId);
        if (!snapshot) continue;
        if (docId === META_DOC_ID) {
          const remote = new MetaCrdtDoc();
          remote.import(snapshot);
          if (remote.meta.get('id') !== session.projectId)
            throw new Error('Incoming metadata changes the project ID');
          for (const blob of manifestBlobs(remote)) {
            if (!blob.path.startsWith('sources/'))
              await transport.blobs.download(blob.blobId);
          }
          await session.applyRemoteMetaUpdate(
            this.options.manager,
            snapshot,
            current,
          );
          if (current()) {
            this.subscribe(transport, session.meta, link.openDocs);
            this.downloadAttachments(link, transport);
          }
        } else {
          await session.applyRemoteTextUpdate(
            this.options.manager,
            docId,
            snapshot,
            current,
            (delta) => {
              for (const listener of this.mirrors) listener(docId, delta);
            },
          );
        }
      }
    })()
      .catch((error) => {
        if (!current()) return;
        if (isBillingRequiredError(error)) {
          this.pauseForBilling(link, error.message);
          return;
        }
        this.problem(link, error);
        // Reapply the durable remote snapshot on reconnect.
        void this.retryProjection(link);
      })
      .finally(() => {
        transport.draining = undefined;
        if (transport.pendingDocs.size > 0 && current()) {
          this.drainProjection(link, transport);
        }
      });
  }

  private async retryProjection(link: ActiveLink) {
    await this.stop(link);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1500).unref();
    });
    await this.connect(link).catch((error) => this.problem(link, error));
  }

  private subscribe(
    transport: Pick<Transport, 'client' | 'subscribed'>,
    meta: MetaCrdtDoc,
    openDocs?: ReadonlyMap<string, number>,
  ) {
    const next = new Set(
      projectMetadata(meta)
        .entries.filter((entry) => entry.kind === 'text')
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
    if (
      link.config.blobPolicy !== 'offline-all' ||
      !transport.remoteMeta ||
      transport.background
    )
      return;
    const snapshot = transport.remoteMeta;
    transport.background = (async () => {
      const meta = new MetaCrdtDoc();
      meta.import(snapshot);
      for (const blob of manifestBlobs(meta)) {
        if (
          link.transport !== transport ||
          link.config.blobPolicy !== 'offline-all'
        )
          break;
        if (blob.path.startsWith('sources/'))
          await transport.blobs.download(blob.blobId);
      }
      await this.onProject(link, () => {
        if (
          link.transport === transport &&
          !link.session.paused &&
          !link.config.updateRequired
        )
          return link.session.projectCachedBlobs();
      });
    })()
      .catch((error) => {
        if (link.transport !== transport) return;
        if (isBillingRequiredError(error)) {
          this.pauseForBilling(link, error.message);
          return;
        }
        this.problem(link, error);
      })
      .finally(() => {
        transport.background = undefined;
        if (link.transport === transport && transport.remoteMeta !== snapshot)
          this.downloadAttachments(link, transport);
      });
  }

  private async ensureAttachment(link: ActiveLink, path: string) {
    const entry = manifestBlobs(link.session.meta).find(
      (blob) => blob.path === path,
    );
    if (!entry) return;
    const storage = link.session.storage;
    const absolute = await projectPath(storage.root, path, 'sources');
    const cachedHash = (await storage.loadProjectedHashes()).files[path]
      ?.sha256;
    if (await fileInfo(absolute)) {
      if (cachedHash === entry.blobId) return;
      if ((await computeFileSha256(absolute)) === entry.blobId) return;
    }
    await this.cacheBlob(link, entry.blobId);
    await this.onProject(link, () => link.session.projectCachedBlobs());
  }

  private async cacheBlob(link: ActiveLink, blobId: string) {
    if ((await fileInfo(await link.session.storage.blobPath(blobId)))?.isFile())
      return;
    if (link.state === 'billing-paused')
      throw new Error(
        link.config.role === 'owner'
          ? 'Restore your Ziegel Sync subscription to download this file.'
          : 'Sync is paused until the project owner restores billing.',
      );
    if (link.config.updateRequired || link.session.paused)
      throw new Error('Resume sync or update Ziegel to download this file.');
    const transport = link.transport;
    if (!transport) throw new Error('Connect to sync to download this file.');
    try {
      await transport.blobs.download(blobId);
    } catch (error) {
      if (isBillingRequiredError(error) && link.transport === transport) {
        this.pauseForBilling(link, error.message);
      }
      throw error;
    }
  }

  private async stop(link: ActiveLink) {
    const transport = link.transport;
    if (transport) {
      link.transport = undefined;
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
        ? 'Active subscription required to sync this project.'
        : 'Sync is paused until the project owner restores billing.';
    this.status(link, 'billing-paused', reason || fallback);
    void this.stop(link);
    if (link.config.role === 'owner') {
      void this.refreshAccount({ reconnectIfEntitled: false }).catch(() => {});
    }
  }

  private revoke(link: ActiveLink, reason: string) {
    void this.stop(link);
    this.options.onNotification?.({
      message: reason || 'Project sync access was removed.',
      kind: 'error',
    });
    this.status(link, 'revoked', reason);
    void this.detach(link).catch((error) => this.problem(link, error));
  }

  private async detach(link: ActiveLink) {
    const userId = (await this.getAccount().catch(() => undefined))?.user?.id;
    let detached = false;
    await this.onProject(link, async () => {
      await this.stop(link);
      await this.local.detach();
      this.active = undefined;
      this.emit();
      detached = true;
      return undefined;
    });
    if (detached) {
      await this.options.manager.localizeSourceReadBy(
        link.session.projectId,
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
    const slug = slugifyProjectName(name);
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
    const snapshots = new Map<string, Uint8Array>();
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let manifest: MetaCrdtDoc | undefined;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    const resetInactivity = () => {
      clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        rejectReady(
          !manifest
            ? new Error(
                'This synced project has not finished uploading from its original device yet.',
              )
            : new Error('Timed out waiting for project documents.'),
        );
      }, 30_000);
    };
    const subscription = {
      subscribed: new Set<string>(),
      client: this.makeClient(storage, config, http, {
        onDocument: (docId, bytes) => {
          resetInactivity();
          snapshots.set(docId, bytes);
          if (docId === META_DOC_ID) {
            manifest = new MetaCrdtDoc();
            manifest.import(bytes);
            this.subscribe(subscription, manifest);
          }
          if (
            manifest &&
            [...subscription.subscribed].every((id) => snapshots.has(id))
          )
            resolveReady();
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
      if (!manifest) throw new Error('Hosted project has no metadata.');
      const blobs = new ProjectBlobs(
        storage,
        config.remoteProjectId,
        new HttpBlobTransferAdapter(http),
        abort.signal,
      );
      const files = manifestBlobs(manifest);
      for (const blob of files) {
        if (
          config.blobPolicy === 'offline-all' ||
          !blob.path.startsWith('sources/')
        )
          await blobs.download(blob.blobId);
      }
      await LocalSyncSession.fromRemote(storage, config, snapshots, () => {});
    } finally {
      clearTimeout(inactivityTimer);
      abort.signal.removeEventListener('abort', cancel);
      subscription.client.stop();
      await subscription.client.drain();
    }
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
