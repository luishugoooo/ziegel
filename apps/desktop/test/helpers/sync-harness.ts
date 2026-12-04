import { ProjectManager } from '../../src/main/project-manager';
import { SettingsStore } from '../../src/main/settings-store';
import { SyncAuthStore } from '../../src/main/sync/auth-store';
import { SyncService } from '../../src/main/sync/sync-service';

type ProjectOptions = ConstructorParameters<typeof ProjectManager>[0];
type SyncOptions = ConstructorParameters<typeof SyncService>[0];

export function createSyncHarness(
  registryDir: string,
  projectsDir: string,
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
  projectOptions: Pick<ProjectOptions, 'onNoteUpdated'> = {},
) {
  const getProjectsDir = () => projectsDir;
  const manager = new ProjectManager({
    registryDir,
    getProjectsDir,
    ...projectOptions,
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
    getProjectsDir,
    openExternal: async () => {},
    appVersion: '0.1.0',
    ...syncOptions,
  });
  return { manager, settings, authStore, sync };
}
