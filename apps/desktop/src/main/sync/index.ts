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
  async function prepareOpening(projectPath: string) {
    await opening?.close();
    await opening?.storage.close();
    opening = undefined;
    const storage = new DiskSyncStorage(projectPath);
    let session: LocalSyncSession | undefined;
    try {
      const config = await storage.loadConfig();
      if (!config) {
        await storage.close();
        return;
      }
      session = await LocalSyncSession.open(
        storage,
        config,
        emit,
        lifecycle.getAuthor,
      );
      const { data } = await session.reconcileOnStartup();
      opening = session;
      return { data };
    } catch (error) {
      await session?.close();
      await storage.close();
      throw error;
    }
  }

  const remove = manager.addMutationObserver({
    ensureAttachmentAvailable: lifecycle.ensureAttachmentAvailable,
    assertWritable: (id, path) => {
      if (active?.projectId === id && active.storage.root === path)
        active.assertWritable();
    },
    commit: async (command, data) => {
      if (
        active?.projectId === command.projectId &&
        active.storage.root === command.projectPath
      ) {
        await active.commitCommand(command, data);
        for (const mutation of command.mutations) {
          if (mutation.type === 'project:renamed') {
            try {
              lifecycle.renamed?.(mutation.name);
            } catch (error) {
              console.warn('Ziegel sync listener:', error);
            }
          }
        }
        return true;
      }
      const storage = new DiskSyncStorage(command.projectPath);
      try {
        const config = await storage.loadConfig();
        if (!config) return false;
        const session = await LocalSyncSession.open(
          storage,
          config,
          emit,
          lifecycle.getAuthor,
        );
        try {
          await session.commitCommand(command, data);
          return true;
        } finally {
          await session.close();
        }
      } finally {
        await storage.close();
      }
    },
    onProjectOpening: async ({ projectPath, currentData }) => {
      if (active?.storage.root === projectPath && currentData)
        return { data: currentData };
      return prepareOpening(projectPath);
    },
    onProjectMutation: async (event, data) => {
      if (event.type === 'project:closed') {
        const session = active;
        active = undefined;
        try {
          // Stop transport callbacks before releasing the replica handles.
          await lifecycle.closed?.();
        } finally {
          try {
            await session?.close(true);
          } finally {
            await session?.storage.close();
            if (session) manager.setExternalWatcherManaged(false);
          }
        }
      } else if (event.type === 'project:activated') {
        if (
          opening?.storage.root !== event.projectPath ||
          opening.projectId !== event.projectId
        ) {
          // A cancelled deletion can restore the previous activation.
          await prepareOpening(event.projectPath);
        }
        active = opening;
        opening = undefined;
        if (!active) return;
        manager.setExternalWatcherManaged(true);
        await active.start(manager, data);
        await lifecycle.activated?.(active);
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
      await opening?.close();
      await opening?.storage.close();
      opening = undefined;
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
        await session?.storage.close();
        manager.setExternalWatcherManaged(false);
      }
    },
  };
}
