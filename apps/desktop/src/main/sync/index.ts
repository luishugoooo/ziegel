import type { ProjectData } from '@ziegel/shared';
import { type FileRevisionAuthor, projectMetadata } from '@ziegel/sync-core';
import type { ProjectMutationObserver } from '../project-events';
import type { ProjectManager } from '../project-manager';
import { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
import { type DiskSyncConfig, DiskSyncStorage } from './storage';

export { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
export { type DiskSyncConfig, DiskSyncStorage } from './storage';

interface LocalSyncLifecycle {
  activated?: (session: LocalSyncSession) => void | Promise<void>;
  closed?: () => void | Promise<void>;
  renamed?: (name: string) => void;
  ensureAttachmentAvailable?: ProjectMutationObserver['ensureAttachmentAvailable'];
  getAuthor?: () => Promise<FileRevisionAuthor | undefined>;
}

export function installLocalSync(
  manager: ProjectManager,
  emit: (event: LocalSyncEvent) => void,
  lifecycle: LocalSyncLifecycle = {},
) {
  let active: LocalSyncSession | undefined;
  let opening: LocalSyncSession | undefined;
  const remove = manager.addMutationObserver({
    ensureAttachmentAvailable: lifecycle.ensureAttachmentAvailable,
    assertWritable: (id, path) => {
      if (active?.projectId === id && active.storage.root === path)
        active.assertWritable();
    },
    onProjectOpening: async ({ projectPath }) => {
      opening = undefined;
      const storage = new DiskSyncStorage(projectPath);
      const config = await storage.loadConfig();
      if (!config) return;
      const session = await LocalSyncSession.open(
        storage,
        config,
        emit,
        lifecycle.getAuthor,
      );
      const { repaired, data } = await session.reconcileOnStartup();
      opening = session;
      return { reload: repaired, data };
    },
    onProjectMutation: async (event, data) => {
      if (event.type === 'project:closed') {
        const session = active;
        active = undefined;
        try {
          await session?.close(true);
        } finally {
          await lifecycle.closed?.();
          if (session) manager.setExternalWatcherManaged(false);
        }
      } else if (event.type === 'project:activated') {
        if (
          opening?.storage.root !== event.projectPath ||
          opening.projectId !== event.projectId
        ) {
          // Activation can be restored after a cancelled project deletion.
          const storage = new DiskSyncStorage(event.projectPath);
          const config = await storage.loadConfig();
          if (!config) return;
          opening = await LocalSyncSession.open(
            storage,
            config,
            emit,
            lifecycle.getAuthor,
          );
        }
        active = opening;
        opening = undefined;
        manager.setExternalWatcherManaged(true);
        await active.start(manager, data);
        await lifecycle.activated?.(active);
      } else if (
        active?.projectId === event.projectId &&
        active.storage.root === event.projectPath
      ) {
        await active.onMutation(event, data);
        if (event.type === 'project:renamed') lifecycle.renamed?.(event.name);
      }
    },
  });
  return {
    get session() {
      return active;
    },
    async start(
      storage: DiskSyncStorage,
      config: DiskSyncConfig,
      _data: ProjectData,
      bootstrapAuthorId?: string,
    ) {
      const session = await LocalSyncSession.bootstrapFromDisk(
        storage,
        config,
        emit,
        lifecycle.getAuthor,
        bootstrapAuthorId,
      );
      try {
        const projected = projectMetadata(session.meta).project;
        manager.setExternalWatcherManaged(true);
        await session.start(manager, projected);
        active = session;
        return { session, data: projected };
      } catch (error) {
        await session.close();
        manager.setExternalWatcherManaged(false);
        throw error;
      }
    },
    async detach() {
      const session = active;
      if (!session) return;
      await session.storage.unlink();
      await session.close();
      active = undefined;
      manager.setExternalWatcherManaged(false);
    },
    async dispose() {
      remove();
      const session = active;
      active = undefined;
      try {
        if (session)
          await manager.applySyncProjection(
            session.projectId,
            async ({ path }) => {
              await session.close(path === session.storage.root);
              return undefined;
            },
          );
      } finally {
        await session?.close();
        manager.setExternalWatcherManaged(false);
      }
    },
  };
}
