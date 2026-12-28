import { type FileRevisionAuthor, projectMetadata } from '@ziegel/sync-core';
import type { WorkspaceMutationObserver } from '../workspace-events';
import type { WorkspaceManager } from '../workspace-manager';
import { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
import { type DiskSyncConfig, DiskSyncStorage } from './storage';

export { type LocalSyncEvent, LocalSyncSession } from './local-sync-session';
export { type DiskSyncConfig, DiskSyncStorage } from './storage';

interface LocalSyncLifecycle {
  activated?: (session: LocalSyncSession) => void | Promise<void>;
  closed?: () => void | Promise<void>;
  renamed?: (name: string) => void;
  beforeOpen?: (workspacePath: string) => void | Promise<void>;
  inactiveCommitted?: (workspaceId: string, workspacePath: string) => void;
  cachedCopyBlob?: WorkspaceMutationObserver['cachedCopyBlob'];
  ensureAttachmentAvailable?: WorkspaceMutationObserver['ensureAttachmentAvailable'];
  getAuthor?: () => Promise<FileRevisionAuthor | undefined>;
}

export function installLocalSync(
  manager: WorkspaceManager,
  emit: (event: LocalSyncEvent) => void,
  lifecycle: LocalSyncLifecycle = {},
) {
  let active: LocalSyncSession | undefined;
  let opening: LocalSyncSession | undefined;
  async function prepareOpening(workspacePath: string) {
    await opening?.close();
    await opening?.storage.close();
    opening = undefined;
    await lifecycle.beforeOpen?.(workspacePath);
    const storage = new DiskSyncStorage(workspacePath);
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
    beforeInactiveWrite: lifecycle.beforeOpen,
    cachedCopyBlob: lifecycle.cachedCopyBlob,
    ensureAttachmentAvailable: lifecycle.ensureAttachmentAvailable,
    assertWritable: (id, path) => {
      if (active?.workspaceId === id && active.storage.root === path)
        active.assertWritable();
    },
    assertInactiveWritable: async (id, path) => {
      if (active?.workspaceId === id && active.storage.root === path) {
        active.assertWritable();
        return;
      }
      const storage = new DiskSyncStorage(path);
      let session: LocalSyncSession | undefined;
      try {
        const config = await storage.loadConfig();
        if (!config) return;
        if (config.updateRequired)
          throw new Error('Workspace is read-only until Ziegel is updated.');
        if (config.role === 'viewer')
          throw new Error('This synced workspace is read-only.');
        if (config.paused)
          throw new Error('Sync is paused for this workspace.');
        session = await LocalSyncSession.open(
          storage,
          config,
          emit,
          lifecycle.getAuthor,
        );
        if (session.workspaceId !== id)
          throw new Error('Sync state belongs to a different workspace.');
        session.assertWritable();
        // An interrupted flush can leave committed changes ahead of the disk
        // projection. Reconcile before choosing names or matching duplicates.
        const { data } = await session.reconcileOnStartup();
        if (!data || !session.canPush)
          throw new Error('Sync is paused for this workspace.');
        return {
          data,
          reservedPaths: session
            .getProjection()
            .entries.map(({ path }) => path),
        };
      } finally {
        try {
          await session?.close();
        } finally {
          await storage.close();
        }
      }
    },
    commit: async (command, data) => {
      if (
        active?.workspaceId === command.workspaceId &&
        active.storage.root === command.workspacePath
      ) {
        await active.commitCommand(command, data);
        for (const mutation of command.mutations) {
          if (mutation.type === 'workspace:renamed') {
            try {
              lifecycle.renamed?.(mutation.name);
            } catch (error) {
              console.warn('Ziegel sync listener:', error);
            }
          }
        }
        return true;
      }
      await lifecycle.beforeOpen?.(command.workspacePath);
      const storage = new DiskSyncStorage(command.workspacePath);
      let committed = false;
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
          if (session.workspaceId !== command.workspaceId)
            throw new Error('Sync state belongs to a different workspace.');
          await session.commitCommand(command, data);
          committed = true;
          return true;
        } finally {
          await session.close();
        }
      } finally {
        await storage.close();
        if (committed) {
          try {
            lifecycle.inactiveCommitted?.(
              command.workspaceId,
              command.workspacePath,
            );
          } catch (error) {
            console.warn('Ziegel sync inactive flush trigger:', error);
          }
        }
      }
    },
    onWorkspaceOpening: async ({ workspacePath, currentData }) => {
      if (active?.storage.root === workspacePath && currentData)
        return { data: currentData };
      return prepareOpening(workspacePath);
    },
    onWorkspaceMutation: async (event, data) => {
      if (event.type === 'workspace:closed') {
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
      } else if (event.type === 'workspace:activated') {
        if (
          opening?.storage.root !== event.workspacePath ||
          opening.workspaceId !== event.workspaceId
        ) {
          // A cancelled deletion can restore the previous activation.
          await prepareOpening(event.workspacePath);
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
        const projected = projectMetadata(session.meta).workspace;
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
            session.workspaceId,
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
