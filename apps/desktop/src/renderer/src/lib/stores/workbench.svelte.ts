import { sourceAttachment } from '@ziegel/shared';
import { LayoutStore } from './layout.svelte';
import { SemanticStore, sameCitationFields } from './semantic.svelte';
import { SourcesStore } from './sources.svelte';
import { TypstStore } from './typst.svelte';
import { errorMessage, WorkspaceStore } from './workspace.svelte';

export type { AttachmentConflict, ConflictAction } from './sources.svelte';
export { errorMessage } from './workspace.svelte';

import type { NoscoBBox } from '@ziegel/shared';
import type { HostedWorkspace } from '@ziegel-app/sync-protocol';
import type {
  SyncAccount,
  SyncStatus,
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from '../../../../shared/ipc';
import {
  type OpenTab,
  type OpenTabOptions,
  type OpenTabTarget,
  type Pane,
  type PaneId,
  resolveSiblingPaneIndex,
  type Tab,
} from '../workspace-layout';

export type { OpenTab, OpenTabOptions, OpenTabTarget, Pane, PaneId, Tab };

export interface ReaderJumpLocation {
  attachmentSha256?: string;
  page?: number;
  sectionIndex?: number;
  fragment?: string;
  y?: number;
  bboxes?: NoscoBBox[];
  snippet?: string;
  highlightId?: string;
}

class Workbench {
  readonly workspace: WorkspaceStore = new WorkspaceStore(
    async () => {
      await this.layout.flushTabSaves(this.layout.allTabs);
      return this.layout.confirmClose(this.layout.allTabs);
    },
    (snapshot) => this.acceptSnapshot(snapshot),
  );
  readonly layout = new LayoutStore(this.workspace);
  readonly semantic = new SemanticStore(this.workspace, this.layout);
  readonly sources = new SourcesStore(
    this.workspace,
    this.layout,
    () => this.syncStatus,
    () => this.syncAccount,
  );
  readonly typst = new TypstStore(this.workspace, this.layout);

  syncAccount = $state.raw<SyncAccount | null>(null);
  syncStatus = $state.raw<SyncStatus>({ state: 'unlinked' });
  syncProgress = $state.raw<SyncStatus['progress']>();
  syncRemoteWorkspaceId = $derived(this.syncStatus.remoteWorkspaceId);
  remoteWorkspaces = $state.raw<HostedWorkspace[]>([]);
  openingRemoteWorkspaceId = $state<string | null>(null);
  private remoteWorkspaceRequest = 0;
  private lastRemoteWorkspacesFetch = 0;
  private initialLoadDone?: () => void;
  private initialLoad = new Promise<void>((resolve) => {
    this.initialLoadDone = resolve;
  });
  private deepLinkSourceQueue: Promise<unknown> = Promise.resolve();

  connect() {
    const api = window.ziegel;
    let connected = true;
    let receivedWorkspace = false;
    let receivedSyncStatus = false;
    let hydrationWorkspace: string | undefined;
    let hydrationRequest = 0;
    let queuedDeltas: WorkspaceChangeEvent[] = [];

    function clearHydration() {
      hydrationRequest++;
      hydrationWorkspace = undefined;
      queuedDeltas = [];
    }

    const offWorkspace = api.events.onWorkspaceUpdated((event) => {
      if (
        event.workspaceId !== event.activeWorkspaceId &&
        !('kind' in event && event.kind === 'closed')
      )
        return;
      receivedWorkspace = true;
      const previous = this.workspace.snapshot?.workspace.meta;
      if ('kind' in event && event.kind === 'delta') {
        const revision = this.workspace.revision;
        const isCurrent =
          this.workspace.snapshot?.workspace.meta.id === event.workspaceId;
        if (isCurrent && revision !== undefined && event.revision <= revision)
          return;
        if (hydrationWorkspace === event.workspaceId) {
          queuedDeltas.push(event);
        } else if (
          isCurrent &&
          (revision === undefined || event.revision === revision + 1)
        ) {
          const next = this.workspace.applyDelta(event);
          if (next) this.acceptSnapshot(next, event);
        } else {
          hydrationWorkspace = event.workspaceId;
          queuedDeltas = [event];
          const request = ++hydrationRequest;
          void api.workspaces
            .getActive()
            .then((snapshot) => {
              if (!connected || request !== hydrationRequest) return;
              const queued = queuedDeltas.sort(
                (left, right) => left.revision - right.revision,
              );
              clearHydration();
              if (snapshot?.workspace.meta.id !== event.workspaceId) return;
              const currentRevision = this.workspace.revision ?? 0;
              const snapshotRevision = snapshot.revision ?? 0;
              if (
                this.workspace.snapshot?.workspace.meta.id ===
                  event.workspaceId &&
                currentRevision > snapshotRevision
              )
                return;
              const renames = queued.flatMap((delta) =>
                delta.revision <= snapshotRevision
                  ? (delta.renamedPaths ?? [])
                  : [],
              );
              const typstUpdates = queued.flatMap((delta) =>
                delta.revision <= snapshotRevision
                  ? (delta.updatedTypstFiles ?? [])
                  : [],
              );
              this.acceptSnapshot(snapshot, undefined, renames, typstUpdates);
              for (const delta of queued) {
                if (delta.revision <= (this.workspace.revision ?? 0)) continue;
                const next = this.workspace.applyDelta(delta);
                if (next) this.acceptSnapshot(next, delta);
              }
            })
            .catch((error) => {
              if (request === hydrationRequest) clearHydration();
              console.warn(error);
            });
        }
      } else {
        const renames =
          event.snapshot?.workspace.meta.id === hydrationWorkspace
            ? queuedDeltas.flatMap((delta) =>
                delta.revision <= (event.snapshot?.revision ?? 0)
                  ? (delta.renamedPaths ?? [])
                  : [],
              )
            : [];
        const typstUpdates =
          event.snapshot?.workspace.meta.id === hydrationWorkspace
            ? queuedDeltas.flatMap((delta) =>
                delta.revision <= (event.snapshot?.revision ?? 0)
                  ? (delta.updatedTypstFiles ?? [])
                  : [],
              )
            : [];
        clearHydration();
        this.acceptSnapshot(
          event.snapshot ?? null,
          undefined,
          renames,
          typstUpdates,
        );
      }
      if (
        previous?.id !== event.activeWorkspaceId ||
        previous?.name !== this.workspace.snapshot?.workspace.meta.name
      )
        void this.workspace.refreshRecents();
    });
    const offNote = api.events.onNoteUpdated((event) => {
      if (event.workspaceId === this.workspace.snapshot?.workspace.meta.id) {
        const id = this.layout.findTabLocation(`note:${event.path}`)?.tab
          .instanceId;
        if (id && event.content !== null && this.layout.isTabMounted(id))
          this.layout.handles.dispatch(id, 'updateNote', event.content);
      }
    });
    const offIndex = api.events.onPdfIndexUpdated((event) => {
      if (event.workspaceId !== this.workspace.snapshot?.workspace.meta.id)
        return;
      this.semantic.indexUpdated(event.sourceId, event.index);
    });
    const offNosco = api.events.onNoscoAvailabilityUpdated?.((availability) => {
      this.semantic.applyNoscoAvailability(availability);
    });
    const offEnrichment = api.events.onCitationEnrichmentUpdated?.((event) => {
      if (event.workspaceId !== this.workspace.snapshot?.workspace.meta.id)
        return;
      if (event.sourceId) {
        this.semantic.paperEnrichmentStatus = {
          ...this.semantic.paperEnrichmentStatus,
          [event.sourceId]: event,
        };
        if (
          event.state === 'idle' &&
          this.semantic.isPaperGraphOpen(event.sourceId)
        ) {
          void this.semantic.refreshPaperCitationGraph(event.sourceId);
        }
        return;
      }
      if (!this.semantic.noscoFullAvailable) return;
      this.semantic.citationEnrichmentStatus = event;
      if (event.state === 'idle') {
        void this.semantic.refreshVisualCitationGraph();
        void this.semantic.refreshOpenPaperGraphs();
      }
    });
    const offUpgraded = api.events.onSourceUpgraded((event) => {
      if (event.workspaceId === this.workspace.snapshot?.workspace.meta.id)
        this.workspace.notify(
          `Metadata upgraded via ${event.provider}`,
          'info',
        );
    });
    const offPdfFetch = api.events.onPdfFetchStatus((event) => {
      if (event.workspaceId !== this.workspace.snapshot?.workspace.meta.id)
        return;
      this.sources.pdfFetchStatus[event.sourceId] = event;
      if (event.status === 'attached') {
        const title = this.workspace.sourcesById.get(event.sourceId)?.title;
        this.workspace.notify(
          title ? `Attached PDF to ${title}` : 'PDF attached',
          'success',
        );
      }
    });
    const offDiagnostics = api.events.onTypstDiagnostics((event) => {
      if (event.workspaceId === this.workspace.snapshot?.workspace.meta.id)
        this.typst.setDiagnostics(event.path, event.diagnostics);
    });
    const offShowDocument = api.events.onTypstShowDocument((event) => {
      if (event.workspaceId !== this.workspace.snapshot?.workspace.meta.id)
        return;
      const focusedIsPreview =
        this.layout.focusedPane.activeId?.startsWith('typst-preview:') ?? false;
      const matchingIndex = this.layout.panes.findIndex(
        (pane) => pane.activeId === `typst-preview:${event.path}`,
      );
      const previewIndex = focusedIsPreview
        ? this.layout.focusedPaneIndex
        : matchingIndex >= 0
          ? matchingIndex
          : this.layout.panes.findIndex((pane) =>
              pane.activeId?.startsWith('typst-preview:'),
            );
      if (previewIndex >= 0) {
        const siblingIndex = resolveSiblingPaneIndex(
          this.layout.panes.length,
          previewIndex,
        );
        const target =
          siblingIndex !== null
            ? this.layout.panes[siblingIndex].id
            : 'sibling';
        this.typst.jumpToTypst(event.path, event.line, event.column, target);
      } else {
        this.typst.jumpToTypst(event.path, event.line, event.column, 'sibling');
      }
    });
    const offPreview = api.events.onTypstPreviewStatus((event) => {
      if (event.workspaceId === this.workspace.snapshot?.workspace.meta.id)
        this.typst.setPreviewStatus(event.path, event);
    });
    const offSyncAccount = api.events.onSyncAccountUpdated?.((account) => {
      this.syncAccount = account;
      if (account.user) void this.refreshRemoteWorkspaces(true);
      else {
        this.remoteWorkspaceRequest++;
        this.remoteWorkspaces = [];
      }
    });
    const offSyncStatus = api.events.onSyncStatusUpdated?.((status) => {
      receivedSyncStatus = true;
      const linkChanged =
        this.syncStatus.remoteWorkspaceId !== status.remoteWorkspaceId;
      this.applySyncStatus(status);
      if (linkChanged && this.syncAccount?.user) {
        void this.refreshRemoteWorkspaces(true);
      }
    });
    const onFocus = () => {
      if (this.syncAccount?.user) void this.refreshRemoteWorkspaces();
    };
    const onVisibility = () => {
      if (!document.hidden && this.syncAccount?.user)
        void this.refreshRemoteWorkspaces();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const remoteRefreshTimer = setInterval(() => {
      if (!document.hidden && this.syncAccount?.user)
        void this.refreshRemoteWorkspaces(true);
    }, 30_000);
    void api.sync
      ?.getAccount()
      .then((account) => {
        if (!connected) return;
        this.syncAccount = account;
        if (account.user) void this.refreshRemoteWorkspaces(true);
      })
      .catch(() => {});
    void api.sync
      ?.getStatus()
      .then((status) => {
        if (connected && !receivedSyncStatus) this.applySyncStatus(status);
      })
      .catch(() => {});
    void api.workspaces
      .getActive()
      .then((snapshot) => {
        if (connected && !receivedWorkspace) this.acceptSnapshot(snapshot);
      })
      .catch((error) => {
        if (connected) this.workspace.error = errorMessage(error);
      })
      .finally(() => {
        if (connected) this.workspace.loading = false;
        this.initialLoadDone?.();
        this.initialLoadDone = undefined;
      });
    void this.workspace.refreshRecents();
    void this.semantic.refreshNoscoAvailability();
    return () => {
      connected = false;
      offWorkspace();
      offNote();
      offIndex();
      offNosco?.();
      offEnrichment?.();
      offUpgraded();
      offPdfFetch();
      this.semantic.disconnect();
      this.workspace.clearToasts();
      this.remoteWorkspaceRequest++;
      offDiagnostics();
      offShowDocument();
      offPreview();
      offSyncAccount?.();
      offSyncStatus?.();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(remoteRefreshTimer);
    };
  }

  private applySyncStatus({ progress, ...next }: SyncStatus) {
    // Keep progress ticks from reconfiguring open collaborative editors.
    this.syncProgress = progress;
    const prev = this.syncStatus;
    if (
      prev.state === next.state &&
      prev.reason === next.reason &&
      prev.workspaceId === next.workspaceId &&
      prev.remoteWorkspaceId === next.remoteWorkspaceId &&
      prev.role === next.role &&
      prev.blobPolicy === next.blobPolicy
    ) {
      return;
    }
    this.syncStatus = next;
  }

  private acceptSnapshot(
    snapshot: WorkspaceSnapshot | null,
    delta?: WorkspaceChangeEvent,
    renames = delta?.renamedPaths ?? [],
    typstUpdates = delta?.updatedTypstFiles ?? [],
  ) {
    const previous = this.workspace.snapshot;
    const switched =
      previous?.workspace.meta.id !== snapshot?.workspace.meta.id ||
      previous?.path !== snapshot?.path;
    let sourcesChanged = switched;
    if (switched) {
      this.layout.reset(
        snapshot,
        this.semantic.noscoFullStatus !== 'unavailable',
      );
      this.workspace.generation++;
      this.sources.reset();
      this.typst.reset();
      this.semantic.reset();
    } else if (snapshot && previous) {
      for (const { kind, from, to } of renames) {
        if (kind === 'note') this.layout.remapNotePath(from, to);
        else this.typst.remapTypstPaths(from, to);
      }
      this.layout.closeRemovedTabs(previous, snapshot, delta);
      this.typst.removeMissingFiles(previous, snapshot);
      for (const file of typstUpdates) {
        const id = this.layout.findTabLocation(`typst:${file.path}`)?.tab
          .instanceId;
        if (id && this.layout.isTabMounted(id))
          this.layout.handles.dispatch(id, 'updateTypst', file.content);
      }
      if (delta) {
        sourcesChanged = Boolean(delta.deletedSourceIds?.length);
        for (const id of delta.deletedSourceIds ?? []) {
          this.semantic.invalidateIndex(id);
        }
        const previousById = this.workspace.sourcesById;
        for (const after of delta.upsertedSources ?? []) {
          const before = previousById.get(after.id);
          if (!before || !sameCitationFields(before, after))
            sourcesChanged = true;
          if (
            before &&
            (before.attachments[0]?.path !== after.attachments[0]?.path ||
              before.attachments[0]?.sha256 !== after.attachments[0]?.sha256)
          ) {
            this.semantic.invalidateIndex(before.id);
          }
        }
      } else {
        const sources = new Map(
          snapshot.workspace.sources.map((source) => [source.id, source]),
        );
        sourcesChanged =
          previous.workspace.sources.length !==
          snapshot.workspace.sources.length;
        for (const before of previous.workspace.sources) {
          const after = sources.get(before.id);
          if (!after || !sameCitationFields(before, after))
            sourcesChanged = true;
          if (
            !after ||
            before.attachments[0]?.path !== after.attachments[0]?.path ||
            before.attachments[0]?.sha256 !== after.attachments[0]?.sha256
          ) {
            this.semantic.invalidateIndex(before.id);
          }
        }
      }
    }
    this.workspace.commitSnapshot(snapshot, {
      citationSourcesChanged: sourcesChanged,
    });
    if (snapshot && sourcesChanged) {
      void this.semantic.refreshCitationGraph();
      if (this.semantic.shouldRefreshVisualGraph())
        void this.semantic.refreshVisualCitationGraph();
      void this.semantic.refreshOpenPaperGraphs();
    }
  }

  async refreshRemoteWorkspaces(force = false) {
    if (!this.syncAccount?.user) {
      this.remoteWorkspaceRequest++;
      this.remoteWorkspaces = [];
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastRemoteWorkspacesFetch < 3_000) return;
    this.lastRemoteWorkspacesFetch = now;
    const request = ++this.remoteWorkspaceRequest;
    try {
      const workspaces = await window.ziegel.sync?.listRemoteWorkspaces?.();
      if (
        this.remoteWorkspaceRequest === request &&
        this.syncAccount?.user &&
        Array.isArray(workspaces)
      ) {
        this.remoteWorkspaces = workspaces;
      }
    } catch {
      // Keep the last known list while offline or transiently unreachable.
    }
  }

  async openRemoteWorkspace(remoteWorkspaceId: string) {
    if (this.workspace.loading) return false;
    this.openingRemoteWorkspaceId = remoteWorkspaceId;
    try {
      const opened = await this.workspace.changeWorkspace(() =>
        window.ziegel.sync.openRemoteWorkspace({ remoteWorkspaceId }),
      );
      if (opened) {
        this.remoteWorkspaces = this.remoteWorkspaces.filter(
          (entry) => entry.id !== remoteWorkspaceId,
        );
      }
      void this.refreshRemoteWorkspaces(true);
      return opened;
    } finally {
      if (this.openingRemoteWorkspaceId === remoteWorkspaceId) {
        this.openingRemoteWorkspaceId = null;
      }
    }
  }

  async deleteRemoteWorkspace(remoteWorkspaceId: string, name?: string) {
    if (this.workspace.loading) return false;
    return this.workspace.run(async () => {
      const deleted = await window.ziegel.sync.deleteRemoteWorkspace(
        remoteWorkspaceId,
        name,
      );
      if (deleted) {
        this.remoteWorkspaces = this.remoteWorkspaces.filter(
          (entry) => entry.id !== remoteWorkspaceId,
        );
        void this.refreshRemoteWorkspaces(true);
      }
      return deleted;
    });
  }

  private async waitForWorkspaceTransition() {
    await this.initialLoad;
    await this.workspace.waitForTransition();
  }

  openDeepLinkSource(target: {
    sourceId: string;
    workspaceId?: string;
    page?: number;
    highlightId?: string;
    attachmentSha256?: string;
  }): Promise<boolean> {
    const run = this.deepLinkSourceQueue.then(async () => {
      await this.waitForWorkspaceTransition();
      const targetWorkspaceId = target.workspaceId;
      if (
        targetWorkspaceId &&
        this.workspace.snapshot?.workspace.meta.id !== targetWorkspaceId
      ) {
        const opened = await this.workspace.changeWorkspace(() =>
          window.ziegel.workspaces.openRecent(targetWorkspaceId),
        );
        if (!opened) return false;
      }
      if (!this.workspace.snapshot) {
        this.workspace.notify('Open a workspace to view that source.', 'info');
        return false;
      }
      let source = this.workspace.sourcesById.get(target.sourceId);
      if (!source) {
        const latest = await window.ziegel.workspaces
          .getActive()
          .catch(() => null);
        if (
          latest &&
          latest.workspace.meta.id === this.workspace.snapshot.workspace.meta.id
        ) {
          this.acceptSnapshot(latest);
          source = this.workspace.sourcesById.get(target.sourceId);
        }
      }
      if (!source) {
        this.workspace.notify(
          'Could not find that source in the workspace.',
          'info',
        );
        return false;
      }
      if (
        (target.page !== undefined ||
          target.highlightId ||
          target.attachmentSha256) &&
        source.attachments.length > 0
      ) {
        this.jumpToLocation(source.id, {
          page: target.page,
          highlightId: target.highlightId,
          attachmentSha256: target.attachmentSha256,
        });
      } else {
        this.sources.openSource(source);
      }
      return true;
    });
    this.deepLinkSourceQueue = run.catch(() => undefined);
    return run;
  }

  jumpToHighlight(
    sourceId: string,
    page: number | undefined,
    highlightId?: string,
    target: 'sibling' | 'focused' = 'sibling',
  ) {
    this.jumpToLocation(sourceId, { page, highlightId }, { target });
  }

  jumpToLocation(
    sourceId: string,
    location: ReaderJumpLocation,
    options: OpenTabOptions = {},
  ) {
    const source = this.workspace.sourcesById.get(sourceId);
    const highlight = source?.highlights.find(
      ({ id }) => id === location.highlightId,
    );
    const attachmentSha256 =
      highlight?.attachmentSha256 ?? location.attachmentSha256;
    if (
      attachmentSha256 &&
      (!source || !sourceAttachment(source, attachmentSha256))
    ) {
      this.workspace.notify(
        'Original attachment unavailable. Reattach the file to open this location.',
        'info',
      );
      return;
    }
    const id = this.layout.openTab(
      { kind: 'reader', sourceId, attachmentSha256 },
      options,
    );
    const tab = this.layout.findTabLocation(id)?.tab;
    if (tab)
      this.layout.handles.dispatch(tab.instanceId, 'jump', {
        kind: 'reader',
        location,
      });
  }

  async renameNote(from: string, to: string): Promise<boolean> {
    if (from === to || !this.workspace.snapshot || this.workspace.loading)
      return false;
    const generation = this.workspace.generation;
    const tab = this.layout.findTabLocation(`note:${from}`)?.tab;
    return this.layout.mutateFiles(tab ? [tab] : [], async () => {
      if (generation !== this.workspace.generation) return false;
      const renamed = await window.ziegel.notes.rename(from, to);
      if (generation !== this.workspace.generation) return false;
      this.layout.remapNotePath(from, renamed.path);
      return true;
    });
  }

  followNoteLink(from: string, to: string) {
    if (from === to) return;
    this.layout.openTab(
      { kind: 'note', notePath: to },
      {
        target: 'sibling',
        fromPaneId: this.layout.findTabLocation(`note:${from}`)?.pane.id,
      },
    );
  }

  openNoteAtHighlight(
    notePath: string,
    highlightId?: string,
    occurrence = 0,
    target?: OpenTabTarget,
    originPaneId = this.layout.focusedPaneId,
  ) {
    const id = this.layout.openTab(
      { kind: 'note', notePath },
      target ? { target, fromPaneId: originPaneId } : {},
    );
    const tab = this.layout.findTabLocation(id)?.tab;
    if (highlightId && tab)
      this.layout.handles.dispatch(tab.instanceId, 'jump', {
        kind: 'note',
        highlightId,
        occurrence,
      });
  }
}

export const workbench = new Workbench();
