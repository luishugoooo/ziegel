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

// The workbench owns the renderer's account, workspace status and workspace list
// subscriptions. Read its state directly so the UI shares the same updates.
class SyncStore {
  shareRequest = $state(0);
  get account() {
    return workbench.syncAccount;
  }
  set account(account: SyncAccount | null) {
    workbench.syncAccount = account;
  }
  get status() {
    return workbench.syncStatus;
  }
  get remoteWorkspaces() {
    return workbench.remoteWorkspaces;
  }

  async refreshAccount() {
    const current = this.account;
    const api = window.ziegel.sync;
    const account = await api.refreshAccount().catch(() => api.getAccount());
    if (this.account === current) this.account = account;
  }

  openWorkspaceSettings() {
    this.shareRequest += 1;
  }
}

export const syncStore = new SyncStore();
