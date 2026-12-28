import { sourceAttachment } from '@ziegel/shared';
import { LayoutStore } from './layout.svelte';
import { errorMessage, ProjectStore } from './project.svelte';
import { SemanticStore, sameCitationFields } from './semantic.svelte';
import { SourcesStore } from './sources.svelte';
import { TypstStore } from './typst.svelte';

export { errorMessage } from './project.svelte';
export type { AttachmentConflict, ConflictAction } from './sources.svelte';

import type { NoscoBBox } from '@ziegel/shared';
import type { HostedProject } from '@ziegel-app/sync-protocol';
import type {
  ProjectChangeEvent,
  ProjectSnapshot,
  SyncAccount,
  SyncStatus,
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
  chunkIds?: string[];
  snippet?: string;
  highlightId?: string;
}

class Workbench {
  readonly project: ProjectStore = new ProjectStore(
    async () => {
      await this.layout.flushTabSaves(this.layout.allTabs);
      return this.layout.confirmClose(this.layout.allTabs);
    },
    (snapshot) => this.acceptSnapshot(snapshot),
  );
  readonly layout = new LayoutStore(this.project);
  readonly semantic = new SemanticStore(this.project, this.layout);
  readonly sources = new SourcesStore(
    this.project,
    this.layout,
    () => this.syncStatus,
    () => this.syncAccount,
  );
  readonly typst = new TypstStore(this.project, this.layout);

  syncAccount = $state.raw<SyncAccount | null>(null);
  syncStatus = $state.raw<SyncStatus>({ state: 'unlinked' });
  syncProgress = $state.raw<SyncStatus['progress']>();
  syncRemoteProjectId = $derived(this.syncStatus.remoteProjectId);
  remoteProjects = $state.raw<HostedProject[]>([]);
  openingRemoteProjectId = $state<string | null>(null);
  private remoteProjectRequest = 0;
  private lastRemoteProjectsFetch = 0;
  private initialLoadDone?: () => void;
  private initialLoad = new Promise<void>((resolve) => {
    this.initialLoadDone = resolve;
  });
  private deepLinkSourceQueue: Promise<unknown> = Promise.resolve();

  connect() {
    const api = window.ziegel;
    let connected = true;
    let receivedProject = false;
    let receivedSyncStatus = false;
    let hydrationProject: string | undefined;
    let hydrationRequest = 0;
    let queuedDeltas: ProjectChangeEvent[] = [];

    function clearHydration() {
      hydrationRequest++;
      hydrationProject = undefined;
      queuedDeltas = [];
    }

    const offProject = api.events.onProjectUpdated((event) => {
      if (
        event.projectId !== event.activeProjectId &&
        !('kind' in event && event.kind === 'closed')
      )
        return;
      receivedProject = true;
      const previous = this.project.snapshot?.project.meta;
      if ('kind' in event && event.kind === 'delta') {
        const revision = this.project.revision;
        const isCurrent =
          this.project.snapshot?.project.meta.id === event.projectId;
        if (isCurrent && revision !== undefined && event.revision <= revision)
          return;
        if (hydrationProject === event.projectId) {
          queuedDeltas.push(event);
        } else if (
          isCurrent &&
          (revision === undefined || event.revision === revision + 1)
        ) {
          const next = this.project.applyDelta(event);
          if (next) this.acceptSnapshot(next, event);
        } else {
          hydrationProject = event.projectId;
          queuedDeltas = [event];
          const request = ++hydrationRequest;
          void api.projects
            .getActive()
            .then((snapshot) => {
              if (!connected || request !== hydrationRequest) return;
              const queued = queuedDeltas.sort(
                (left, right) => left.revision - right.revision,
              );
              clearHydration();
              if (snapshot?.project.meta.id !== event.projectId) return;
              const currentRevision = this.project.revision ?? 0;
              const snapshotRevision = snapshot.revision ?? 0;
              if (
                this.project.snapshot?.project.meta.id === event.projectId &&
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
                if (delta.revision <= (this.project.revision ?? 0)) continue;
                const next = this.project.applyDelta(delta);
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
          event.snapshot?.project.meta.id === hydrationProject
            ? queuedDeltas.flatMap((delta) =>
                delta.revision <= (event.snapshot?.revision ?? 0)
                  ? (delta.renamedPaths ?? [])
                  : [],
              )
            : [];
        const typstUpdates =
          event.snapshot?.project.meta.id === hydrationProject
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
        previous?.id !== event.activeProjectId ||
        previous?.name !== this.project.snapshot?.project.meta.name
      )
        void this.project.refreshRecents();
    });
    const offNote = api.events.onNoteUpdated((event) => {
      if (event.projectId === this.project.snapshot?.project.meta.id) {
        const id = this.layout.findTabLocation(`note:${event.path}`)?.tab
          .instanceId;
        if (id && event.content !== null && this.layout.isTabMounted(id))
          this.layout.handles.dispatch(id, 'updateNote', event.content);
      }
    });
    const offIndex = api.events.onSemanticIndexUpdated((event) => {
      if (event.projectId !== this.project.snapshot?.project.meta.id) return;
      this.semantic.indexUpdated(event.sourceId, event.index);
    });
    const offNosco = api.events.onNoscoAvailabilityUpdated?.((availability) => {
      this.semantic.applyNoscoAvailability(availability);
    });
    const offEnrichment = api.events.onCitationEnrichmentUpdated?.((event) => {
      if (
        event.projectId !== this.project.snapshot?.project.meta.id ||
        !this.semantic.noscoFullAvailable
      )
        return;
      this.semantic.citationEnrichmentStatus = event;
      if (event.state === 'idle') {
        void this.semantic.refreshVisualCitationGraph();
      }
    });
    const offUpgraded = api.events.onSourceUpgraded((event) => {
      if (event.projectId === this.project.snapshot?.project.meta.id)
        this.project.notify(`Metadata upgraded via ${event.provider}`, 'info');
    });
    const offPdfFetch = api.events.onPdfFetchStatus((event) => {
      if (event.projectId !== this.project.snapshot?.project.meta.id) return;
      this.sources.pdfFetchStatus[event.sourceId] = event;
      if (event.status === 'attached') {
        const title = this.project.sourcesById.get(event.sourceId)?.title;
        this.project.notify(
          title ? `Attached PDF to ${title}` : 'PDF attached',
          'success',
        );
      }
    });
    const offDiagnostics = api.events.onTypstDiagnostics((event) => {
      if (event.projectId === this.project.snapshot?.project.meta.id)
        this.typst.setDiagnostics(event.path, event.diagnostics);
    });
    const offShowDocument = api.events.onTypstShowDocument((event) => {
      if (event.projectId !== this.project.snapshot?.project.meta.id) return;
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
      if (event.projectId === this.project.snapshot?.project.meta.id)
        this.typst.setPreviewStatus(event.path, event);
    });
    const offSyncAccount = api.events.onSyncAccountUpdated?.((account) => {
      this.syncAccount = account;
      if (account.user) void this.refreshRemoteProjects(true);
      else {
        this.remoteProjectRequest++;
        this.remoteProjects = [];
      }
    });
    const offSyncStatus = api.events.onSyncStatusUpdated?.((status) => {
      receivedSyncStatus = true;
      const linkChanged =
        this.syncStatus.remoteProjectId !== status.remoteProjectId;
      this.applySyncStatus(status);
      if (linkChanged && this.syncAccount?.user) {
        void this.refreshRemoteProjects(true);
      }
    });
    const onFocus = () => {
      if (this.syncAccount?.user) void this.refreshRemoteProjects();
    };
    const onVisibility = () => {
      if (!document.hidden && this.syncAccount?.user)
        void this.refreshRemoteProjects();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const remoteRefreshTimer = setInterval(() => {
      if (!document.hidden && this.syncAccount?.user)
        void this.refreshRemoteProjects(true);
    }, 30_000);
    void api.sync
      ?.getAccount()
      .then((account) => {
        if (!connected) return;
        this.syncAccount = account;
        if (account.user) void this.refreshRemoteProjects(true);
      })
      .catch(() => {});
    void api.sync
      ?.getStatus()
      .then((status) => {
        if (connected && !receivedSyncStatus) this.applySyncStatus(status);
      })
      .catch(() => {});
    void api.projects
      .getActive()
      .then((snapshot) => {
        if (connected && !receivedProject) this.acceptSnapshot(snapshot);
      })
      .catch((error) => {
        if (connected) this.project.error = errorMessage(error);
      })
      .finally(() => {
        if (connected) this.project.loading = false;
        this.initialLoadDone?.();
        this.initialLoadDone = undefined;
      });
    void this.project.refreshRecents();
    void this.semantic.refreshNoscoAvailability();
    return () => {
      connected = false;
      offProject();
      offNote();
      offIndex();
      offNosco?.();
      offEnrichment?.();
      offUpgraded();
      offPdfFetch();
      this.semantic.disconnect();
      this.project.clearToasts();
      this.remoteProjectRequest++;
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
      prev.projectId === next.projectId &&
      prev.remoteProjectId === next.remoteProjectId &&
      prev.role === next.role &&
      prev.blobPolicy === next.blobPolicy
    ) {
      return;
    }
    this.syncStatus = next;
  }

  private acceptSnapshot(
    snapshot: ProjectSnapshot | null,
    delta?: ProjectChangeEvent,
    renames = delta?.renamedPaths ?? [],
    typstUpdates = delta?.updatedTypstFiles ?? [],
  ) {
    const previous = this.project.snapshot;
    const switched =
      previous?.project.meta.id !== snapshot?.project.meta.id ||
      previous?.path !== snapshot?.path;
    let sourcesChanged = switched;
    if (switched) {
      this.layout.reset(
        snapshot,
        this.semantic.noscoFullStatus !== 'unavailable',
      );
      this.project.generation++;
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
        const previousById = this.project.sourcesById;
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
          snapshot.project.sources.map((source) => [source.id, source]),
        );
        sourcesChanged =
          previous.project.sources.length !== snapshot.project.sources.length;
        for (const before of previous.project.sources) {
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
    this.project.commitSnapshot(snapshot, {
      citationSourcesChanged: sourcesChanged,
    });
    if (snapshot && sourcesChanged) {
      void this.semantic.refreshCitationGraph();
      if (this.semantic.shouldRefreshVisualGraph())
        void this.semantic.refreshVisualCitationGraph();
    }
  }

  async refreshRemoteProjects(force = false) {
    if (!this.syncAccount?.user) {
      this.remoteProjectRequest++;
      this.remoteProjects = [];
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastRemoteProjectsFetch < 3_000) return;
    this.lastRemoteProjectsFetch = now;
    const request = ++this.remoteProjectRequest;
    try {
      const projects = await window.ziegel.sync?.listRemoteProjects?.();
      if (
        this.remoteProjectRequest === request &&
        this.syncAccount?.user &&
        Array.isArray(projects)
      ) {
        this.remoteProjects = projects;
      }
    } catch {
      // Keep the last known list while offline or transiently unreachable.
    }
  }

  async openRemoteProject(remoteProjectId: string) {
    if (this.project.loading) return false;
    this.openingRemoteProjectId = remoteProjectId;
    try {
      const opened = await this.project.changeProject(() =>
        window.ziegel.sync.openRemoteProject({ remoteProjectId }),
      );
      if (opened) {
        this.remoteProjects = this.remoteProjects.filter(
          (entry) => entry.id !== remoteProjectId,
        );
      }
      void this.refreshRemoteProjects(true);
      return opened;
    } finally {
      if (this.openingRemoteProjectId === remoteProjectId) {
        this.openingRemoteProjectId = null;
      }
    }
  }

  async deleteRemoteProject(remoteProjectId: string, name?: string) {
    if (this.project.loading) return false;
    return this.project.run(async () => {
      const deleted = await window.ziegel.sync.deleteRemoteProject(
        remoteProjectId,
        name,
      );
      if (deleted) {
        this.remoteProjects = this.remoteProjects.filter(
          (entry) => entry.id !== remoteProjectId,
        );
        void this.refreshRemoteProjects(true);
      }
      return deleted;
    });
  }

  private async waitForProjectTransition() {
    await this.initialLoad;
    await this.project.waitForTransition();
  }

  openDeepLinkSource(target: {
    sourceId: string;
    projectId?: string;
    page?: number;
    highlightId?: string;
    attachmentSha256?: string;
  }): Promise<boolean> {
    const run = this.deepLinkSourceQueue.then(async () => {
      await this.waitForProjectTransition();
      const targetProjectId = target.projectId;
      if (
        targetProjectId &&
        this.project.snapshot?.project.meta.id !== targetProjectId
      ) {
        const opened = await this.project.changeProject(() =>
          window.ziegel.projects.openRecent(targetProjectId),
        );
        if (!opened) return false;
      }
      if (!this.project.snapshot) {
        this.project.notify('Open a project to view that source.', 'info');
        return false;
      }
      let source = this.project.sourcesById.get(target.sourceId);
      if (!source) {
        const latest = await window.ziegel.projects
          .getActive()
          .catch(() => null);
        if (
          latest &&
          latest.project.meta.id === this.project.snapshot.project.meta.id
        ) {
          this.acceptSnapshot(latest);
          source = this.project.sourcesById.get(target.sourceId);
        }
      }
      if (!source) {
        this.project.notify(
          'Could not find that source in the project.',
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
    const source = this.project.sourcesById.get(sourceId);
    const highlight = source?.highlights.find(
      ({ id }) => id === location.highlightId,
    );
    const attachmentSha256 =
      highlight?.attachmentSha256 ?? location.attachmentSha256;
    if (
      attachmentSha256 &&
      (!source || !sourceAttachment(source, attachmentSha256))
    ) {
      this.project.notify(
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
    if (from === to || !this.project.snapshot || this.project.loading)
      return false;
    const generation = this.project.generation;
    const tab = this.layout.findTabLocation(`note:${from}`)?.tab;
    return this.layout.mutateFiles(tab ? [tab] : [], async () => {
      if (generation !== this.project.generation) return false;
      const renamed = await window.ziegel.notes.rename(from, to);
      if (generation !== this.project.generation) return false;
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
