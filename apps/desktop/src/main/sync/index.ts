import type { ProjectManager } from '../project-manager';
import { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
import { DiskSyncStorage } from './storage';

export { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
export { type DiskSyncConfig, DiskSyncStorage } from './storage';

export function installLocalSync(
  manager: ProjectManager,
  emit: (event: LocalSyncEvent) => void,
) {
  let active: LocalSyncSession | undefined;
  let opening: LocalSyncSession | undefined;
  const remove = manager.addMutationObserver({
    assertWritable: (id, path) => {
      if (active?.projectId === id && active.storage.root === path)
        active.assertWritable();
    },
    onProjectOpening: async ({ projectPath }) => {
      opening = undefined;
      const storage = new DiskSyncStorage(projectPath);
      const config = await storage.loadConfig();
      if (!config) return;
      const session = await LocalSyncSession.open(storage, config, emit);
      const { repaired, data } = await session.reconcileOnStartup();
      opening = session;
      return { reload: repaired, data };
    },
    onProjectMutation: async (event, data) => {
      if (event.type === 'project:closed') {
        const session = active;
        active = undefined;
        await session?.close();
        if (session) manager.setExternalWatcherManaged(false);
      } else if (event.type === 'project:activated') {
        if (
          opening?.storage.root !== event.projectPath ||
          opening.projectId !== event.projectId
        ) {
          // Activation can be restored after a cancelled project deletion.
          const storage = new DiskSyncStorage(event.projectPath);
          const config = await storage.loadConfig();
          if (!config) return;
          opening = await LocalSyncSession.open(storage, config, emit);
        }
        active = opening;
        opening = undefined;
        manager.setExternalWatcherManaged(true);
        await active.start(manager, data);
      } else if (
        active?.projectId === event.projectId &&
        active.storage.root === event.projectPath
      ) {
        await active.onMutation(event, data);
      }
    },
  });
  return {
    get session() {
      return active;
    },
    async dispose() {
      remove();
      await active?.close();
      active = undefined;
      manager.setExternalWatcherManaged(false);
    },
  };
}
