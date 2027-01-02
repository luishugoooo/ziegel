import type { SyncAccount, SyncStatus } from '../../../../shared/ipc';
import { workbench } from './workbench.svelte';

export const statusLabel = {
  unlinked: 'Local workspace',
  offline: 'Offline',
  'signed-out': 'Sign in to sync',
  paused: 'Paused',
  'billing-paused': 'Paused (billing)',
  connecting: 'Connecting…',
  backoff: 'Reconnecting…',
  'catching-up': 'Syncing…',
  ready: 'Connected',
  revoked: 'Access removed',
  'fenced-update-required': 'Update required',
  failed: 'Sync failed',
} satisfies Record<SyncStatus['state'], string>;

export function isReadOnly({ role, state }: SyncStatus) {
  return (
    role === 'viewer' ||
    state === 'paused' ||
    state === 'fenced-update-required' ||
    state === 'revoked'
  );
}

const ACCOUNT_REFRESH_COOLDOWN_MS = 15_000;

// The workbench owns the renderer's account, workspace status and workspace list
// subscriptions. Read its state directly so the UI shares the same updates.
class SyncStore {
  shareRequest = $state(0);
  pendingSignInExpiresAt = $state<number | null>(null);
  private lastRefreshAt = 0;
  private refreshInFlight?: Promise<void>;

  get account() {
    return workbench.syncAccount;
  }
  set account(account: SyncAccount | null) {
    workbench.syncAccount = account;
    if (account?.user) this.pendingSignInExpiresAt = null;
  }
  get status() {
    return workbench.syncStatus;
  }
  get remoteWorkspaces() {
    return workbench.remoteWorkspaces;
  }

  async refreshAccount(options?: { force?: boolean }) {
    if (this.refreshInFlight) return this.refreshInFlight;
    const now = Date.now();
    if (
      !options?.force &&
      now - this.lastRefreshAt < ACCOUNT_REFRESH_COOLDOWN_MS
    )
      return;
    const current = this.account;
    const api = window.ziegel.sync;
    const job = (async () => {
      try {
        const account = await api
          .refreshAccount()
          .catch(() => api.getAccount());
        if (this.account === current) this.account = account;
      } finally {
        this.lastRefreshAt = Date.now();
        this.refreshInFlight = undefined;
      }
    })();
    this.refreshInFlight = job;
    return job;
  }

  openWorkspaceSettings() {
    this.shareRequest += 1;
  }
}

export const syncStore = new SyncStore();
