import { SettingsStore } from '../../src/main/settings-store';
import { SyncAuthStore } from '../../src/main/sync/auth-store';
import { SyncService } from '../../src/main/sync/sync-service';
import { WorkspaceManager } from '../../src/main/workspace-manager';

type WorkspaceOptions = ConstructorParameters<typeof WorkspaceManager>[0];
type SyncOptions = ConstructorParameters<typeof SyncService>[0];

export function createSyncHarness(
  registryDir: string,
  workspacesDir: string,
  syncOptions: Partial<
    Pick<
      SyncOptions,
      | 'endpointOverride'
      | 'openExternal'
      | 'onAccount'
      | 'onStatus'
      | 'onNotification'
    >
  > = {},
  workspaceOptions: Pick<WorkspaceOptions, 'onNoteUpdated'> = {},
) {
  const getWorkspacesDir = () => workspacesDir;
  const manager = new WorkspaceManager({
    registryDir,
    getWorkspacesDir,
    ...workspaceOptions,
  });
  const settings = new SettingsStore(registryDir);
  const authStore = new SyncAuthStore(registryDir, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8'),
    decryptString: (value) => value.toString('utf8'),
  });
  const sync = new SyncService({
    manager,
    settings,
    authStore,
    getWorkspacesDir,
    openExternal: async () => {},
    appVersion: '0.1.0',
    ...syncOptions,
  });
  return { manager, settings, authStore, sync };
}

export async function browserSignIn(sync: SyncService) {
  await sync.startBrowserSignIn();
  return sync.completeBrowserSignIn('s'.repeat(43));
}
export function handoff(url: URL) {
  return Response.json({
    browserUrl: `${url.origin}/sign-in#${'h'.repeat(43)}`,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  });
}
