import {
  type AttachmentImportResult,
  type BibliographicFields,
  type DuplicateMatch,
  LOCAL_READ_KEY,
  type NoscoBBox,
  type NoscoBibItem,
  noscoBibItemToSourceFields,
  type ProjectCitationGraph,
  type ProjectRegistryEntry,
  type SemanticPdfIndex,
  type SourceItem,
  type VisualCitationGraph,
} from '@ziegel/shared';
import type { HostedProject } from '@ziegel-app/sync-protocol';
import type {
  CitationEnrichmentStatusEvent,
  NoscoAvailability,
  NoteUpdatedEvent,
  PdfFetchStatusEvent,
  ProjectChangeEvent,
  ProjectSnapshot,
  PromoteGraphNodeResult,
  SyncAccount,
  SyncStatus,
  TypstDiagnosticsEvent,
  TypstPreviewStatusEvent,
} from '../../../../shared/ipc';
import {
  createNoteLinkIndex,
  noteTitleKey,
} from '../../../../shared/note-links';
import { setAutoReadSuppressed } from '../auto-read';
import { isMac } from '../platform';
import {
  isTypstImageAsset,
  isTypstPathInside,
  remapTypstPath,
} from '../typst-tree';
import { chromeViewKey, readViewState } from '../view-state';
import {
  createEmptyPane,
  equalizeAdjacentPanes,
  equalizeAllPanes,
  insertPaneWeight,
  loadWorkspaceLayout,
  maxPanesForWidth,
  type OpenTab,
  type OpenTabOptions,
  type OpenTabTarget,
  type Pane,
  type PaneId,
  removePaneWeight,
  reorderTabIndex,
  resizeAdjacentPanes,
  resolveOpenTabTarget,
  resolveSiblingPaneIndex,
  saveWorkspaceLayout,
  type Tab,
  tabId,
} from '../workspace-layout';

export type { OpenTab, OpenTabOptions, OpenTabTarget, Pane, PaneId, Tab };

function sameCitationFields(before: SourceItem, after: SourceItem) {
  return (
    before.citekey === after.citekey &&
    before.type === after.type &&
    before.title === after.title &&
    before.year === after.year &&
    before.venue === after.venue &&
    before.doi === after.doi &&
    before.arxivId === after.arxivId &&
    before.pmid === after.pmid &&
    before.pmcid === after.pmcid &&
    before.isbn === after.isbn &&
    before.openAlexId === after.openAlexId &&
    before.attachment?.path === after.attachment?.path &&
    before.attachment?.sha256 === after.attachment?.sha256 &&
    before.collectionIds.length === after.collectionIds.length &&
    before.collectionIds.every(
      (id, index) => id === after.collectionIds[index],
    ) &&
    before.authors.length === after.authors.length &&
    before.authors.every((author, index) => {
      const other = after.authors[index];
      if (author.kind === 'org')
        return other.kind === 'org' && author.name === other.name;
      return (
        other.kind === 'person' &&
        author.first === other.first &&
        author.last === other.last
      );
    })
  );
}

export interface TypstDraftSnapshot {
  content: string;
  dirty: boolean;
  selection: { anchor: number; head: number };
}
export interface TypstEditorHandle {
  flush: () => Promise<boolean>;
  format: (save: boolean) => Promise<void>;
  snapshotDraft: () => TypstDraftSnapshot | null;
  setSaveSuppressed: (suppressed: boolean) => void;
}
type ToastKind = 'info' | 'success' | 'error';
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}
export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      )
    : String(error);
}

export interface AttachmentConflict {
  path: string;
  match: DuplicateMatch;
  existingSource: SourceItem;
  collectionId?: string;
}

export type ConflictAction = 'open' | 'upgrade' | 'separate' | 'skip';

export interface ReaderJumpLocation {
  page?: number;
  sectionIndex?: number;
  fragment?: string;
  y?: number;
  bboxes?: NoscoBBox[];
  chunkIds?: string[];
  snippet?: string;
  highlightId?: string;
}

const chromeState = readViewState(chromeViewKey);

class Workbench {
  snapshot = $state.raw<ProjectSnapshot | null>(null);

  noteLinks = $derived(createNoteLinkIndex(this.snapshot?.notes ?? []));
  noteLinkOptions = $derived.by(() => {
    const snapshot = this.snapshot;
    if (!snapshot) return [];
    const noteCollections = new Map(
      snapshot.project.noteCollections.map(({ id, name }) => [id, name]),
    );
    const sourceKeys = new Map(
      snapshot.project.sources.map(({ id, citekey }) => [id, citekey]),
    );
    const titleCounts = new Map<string, number>();
    for (const { title } of snapshot.notes) {
      const key = noteTitleKey(title);
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
    }
    return snapshot.notes
      .map((note) => {
        const grouping = note.sourceId
          ? sourceKeys.get(note.sourceId)
          : note.collectionIds
              .map((id) => noteCollections.get(id))
              .filter(Boolean)
              .join(', ');
        const duplicate = (titleCounts.get(noteTitleKey(note.title)) ?? 0) > 1;
        const detail =
          duplicate || !grouping
            ? [grouping, note.path].filter(Boolean).join(' · ')
            : grouping;
        return { note, detail };
      })
      .sort(
        (left, right) =>
          left.note.title.localeCompare(right.note.title) ||
          left.note.path.localeCompare(right.note.path),
      );
  });
  recentProjects = $state.raw<ProjectRegistryEntry[]>([]);
  loading = $state(true);
  error = $state<string | null>(null);
  sidebarOpen = $state(chromeState.sidebarOpen !== false);
  sidebarWidth = $state(
    typeof chromeState.sidebarWidth === 'number' &&
      Number.isFinite(chromeState.sidebarWidth)
      ? Math.round(Math.max(200, Math.min(400, chromeState.sidebarWidth)))
      : isMac
        ? 264
        : 248,
  );
  panes = $state<Pane[]>([createEmptyPane('pane-1', 1)]);
  focusedPaneId = $state<PaneId>('pane-1');
  paneFocusRequest = $state<{ paneId: PaneId; nonce: number } | null>(null);
  workbenchWidth = $state(0);
  draggedTab = $state<string | null>(null);
  private tabSaves = new Map<string, () => Promise<boolean>>();
  private mountedTabIds = $state<string[]>([]);
  noteJumpTarget = $state<{
    path: string;
    highlightId: string;
    nonce: number;
  } | null>(null);
  readerJumpTargets = $state<
    Record<string, ReaderJumpLocation & { nonce: number }>
  >({});
  noteExternalUpdates = $state<
    Record<string, NoteUpdatedEvent & { nonce: number }>
  >({});
  typstDiagnostics = $state<
    Record<string, TypstDiagnosticsEvent['diagnostics']>
  >({});
  typstPreviewStatus = $state<Record<string, TypstPreviewStatusEvent>>({});
  typstSyncScroll = $state(chromeState.typstSyncScroll !== false);
  autoMarkAsRead = $state(chromeState.autoMarkAsRead === true);
  readOverrideSeq = $state(0);
  typstJumpTargets = $state<
    Record<string, { line: number; column?: number; nonce: number }>
  >({});
  typstDiagnosticsOpenNonce = $state<Record<string, number>>({});
  typstExporting = $state<Record<string, boolean>>({});
  private noteEditors = new Map<string, () => Promise<boolean>>();
  private pendingNoteRemaps: Array<{ from: string; to: string }> = [];
  private typstEditors = new Map<string, TypstEditorHandle>();
  private pendingTypstDrafts = new Map<string, TypstDraftSnapshot>();
  private pendingTypstRemaps: Array<{ from: string; to: string }> = [];
  toasts = $state<Toast[]>([]);
  semanticIndices = $state<Record<string, SemanticPdfIndex | null>>({});
  citationGraph = $state.raw<ProjectCitationGraph | null>(null);
  noscoFullStatus = $state<'unknown' | 'available' | 'unavailable'>('unknown');
  visualCitationGraph = $state.raw<VisualCitationGraph | null>(null);
  citationEnrichmentStatus = $state.raw<CitationEnrichmentStatusEvent | null>(
    null,
  );
  pendingConflicts = $state<AttachmentConflict[]>([]);
  resolvingConflict = $state(false);
  pdfFetchStatus = $state<Record<string, PdfFetchStatusEvent>>({});
  syncAccount = $state.raw<SyncAccount | null>(null);
  syncStatus = $state.raw<SyncStatus>({ state: 'unlinked' });
  syncRemoteProjectId = $derived(this.syncStatus.remoteProjectId);
  remoteProjects = $state.raw<HostedProject[]>([]);
  openingRemoteProjectId = $state<string | null>(null);
  private graphRequest = 0;
  private visualGraphRequest = 0;
  private noscoRequest = 0;
  private indexRequests = new Map<string, Promise<void>>();
  private nonce = 0;
  private generation = 0;
  private recentRequest = 0;
  private remoteProjectRequest = 0;
  private lastRemoteProjectsFetch = 0;
  private nextPaneSeq = 2;
  private initialLoadDone?: () => void;
  private initialLoad = new Promise<void>((resolve) => {
    this.initialLoadDone = resolve;
  });
  private activeProjectTransition: Promise<unknown> | null = null;
  private deepLinkSourceQueue: Promise<unknown> = Promise.resolve();

  get projectKey() {
    return this.snapshot
      ? `${this.snapshot.project.meta.id}\0${this.snapshot.path}`
      : '';
  }

  get noscoFullAvailable() {
    return this.noscoFullStatus === 'available';
  }

  get maxPanes() {
    return maxPanesForWidth(this.workbenchWidth);
  }

  get canSplit() {
    return this.panes.length < this.maxPanes;
  }

  get focusedPane(): Pane {
    return (
      this.panes.find((pane) => pane.id === this.focusedPaneId) ?? this.panes[0]
    );
  }

  get focusedPaneIndex(): number {
    const index = this.panes.findIndex(
      (pane) => pane.id === this.focusedPaneId,
    );
    return Math.max(index, 0);
  }

  get allTabs(): OpenTab[] {
    return this.panes.flatMap((pane) => pane.tabs);
  }

  /**
   * Tabs in stable DOM-insertion order so reordering or moving tabs across
   * panes never moves mounted iframe/editor DOM nodes.
   */
  get mountedTabs(): OpenTab[] {
    const byId = new Map<string, OpenTab>();
    for (const pane of this.panes) {
      for (const tab of pane.tabs) byId.set(tab.id, tab);
    }
    const ordered: OpenTab[] = [];
    for (const id of this.mountedTabIds) {
      const tab = byId.get(id);
      if (tab) {
        ordered.push(tab);
        byId.delete(id);
      }
    }
    for (const tab of byId.values()) ordered.push(tab);
    return ordered;
  }

  isTabVisible(tab: Tab) {
    const id = tabId(tab);
    return this.panes.some((pane) => pane.activeId === id);
  }

  get activeTab() {
    const pane = this.focusedPane;
    return pane?.tabs.find((tab) => tab.id === pane.activeId);
  }

  getPane(paneId: PaneId) {
    return this.panes.find((pane) => pane.id === paneId);
  }

  getPaneIndex(paneId: PaneId) {
    return this.panes.findIndex((pane) => pane.id === paneId);
  }

  findTabLocation(id: string) {
    for (let paneIndex = 0; paneIndex < this.panes.length; paneIndex++) {
      const pane = this.panes[paneIndex];
      const tabIndex = pane.tabs.findIndex((entry) => entry.id === id);
      if (tabIndex >= 0) {
        return { pane, paneIndex, tab: pane.tabs[tabIndex], tabIndex };
      }
    }
    return null;
  }

  canEdgeSplitTab(id: string, anchorPaneId: PaneId) {
    const origin = this.findTabLocation(id);
    if (!origin) return false;
    if (origin.pane.id === anchorPaneId && origin.pane.tabs.length <= 1) {
      return false;
    }
    if (origin.pane.id !== anchorPaneId && origin.pane.tabs.length === 1) {
      // Moving the sole tab from another pane auto-closes the origin pane,
      // keeping total pane count unchanged.
      return true;
    }
    return this.canSplit;
  }

  setWorkbenchWidth(width: number) {
    if (Number.isFinite(width) && width >= 0) {
      this.workbenchWidth = width;
    }
  }

  connect() {
    const api = window.ziegel;
    let connected = true;
    let receivedProject = false;
    const offProject = api.events.onProjectUpdated((event) => {
      if (
        event.projectId !== event.activeProjectId &&
        !('kind' in event && event.kind === 'closed')
      )
        return;
      receivedProject = true;
      const previous = this.snapshot?.project.meta;
      if ('kind' in event && event.kind === 'delta') {
        const revision = this.snapshot?.revision;
        const isCurrent = this.snapshot?.project.meta.id === event.projectId;
        if (isCurrent && revision !== undefined && event.revision <= revision)
          return;
        if (
          isCurrent &&
          (revision === undefined || event.revision === revision + 1)
        ) {
          this.acceptDelta(event);
        } else {
          void api.projects
            .getActive()
            .then((snapshot) => {
              if (!connected || snapshot?.project.meta.id !== event.projectId)
                return;
              if ((this.snapshot?.revision ?? 0) <= (snapshot.revision ?? 0))
                this.acceptSnapshot(snapshot);
            })
            .catch(console.warn);
        }
      } else {
        this.acceptSnapshot(event.snapshot ?? null);
      }
      if (
        previous?.id !== event.activeProjectId ||
        previous?.name !== this.snapshot?.project.meta.name
      )
        void this.refreshRecents();
    });
    const offNote = api.events.onNoteUpdated((event) => {
      if (event.projectId === this.snapshot?.project.meta.id) {
        this.noteExternalUpdates[event.path] = {
          ...event,
          nonce: ++this.nonce,
        };
      }
    });
    const offIndex = api.events.onSemanticIndexUpdated((event) => {
      if (event.projectId !== this.snapshot?.project.meta.id) return;
      this.indexRequests.delete(event.sourceId);
      this.semanticIndices[event.sourceId] = event.index;
      void this.refreshCitationGraph();
      if (this.shouldRefreshVisualGraph())
        void this.refreshVisualCitationGraph();
    });
    const offNosco = api.events.onNoscoAvailabilityUpdated?.((availability) => {
      this.applyNoscoAvailability(availability);
    });
    const offEnrichment = api.events.onCitationEnrichmentUpdated?.((event) => {
      if (
        event.projectId !== this.snapshot?.project.meta.id ||
        !this.noscoFullAvailable
      )
        return;
      this.citationEnrichmentStatus = event;
      if (event.state === 'idle') {
        void this.refreshVisualCitationGraph();
      }
    });
    const offUpgraded = api.events.onSourceUpgraded((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.notify(`Metadata upgraded via ${event.provider}`, 'info');
    });
    const offPdfFetch = api.events.onPdfFetchStatus((event) => {
      if (event.projectId !== this.snapshot?.project.meta.id) return;
      this.pdfFetchStatus[event.sourceId] = event;
      if (event.status === 'attached') {
        const title = this.snapshot?.project.sources.find(
          (item) => item.id === event.sourceId,
        )?.title;
        this.notify(
          title ? `Attached PDF to ${title}` : 'PDF attached',
          'success',
        );
      }
    });
    const offDiagnostics = api.events.onTypstDiagnostics((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.typstDiagnostics[event.path] = event.diagnostics;
    });
    const offShowDocument = api.events.onTypstShowDocument((event) => {
      if (event.projectId !== this.snapshot?.project.meta.id) return;
      const focusedIsPreview =
        this.focusedPane.activeId?.startsWith('typst-preview:') ?? false;
      const matchingIndex = this.panes.findIndex(
        (pane) => pane.activeId === `typst-preview:${event.path}`,
      );
      const previewIndex = focusedIsPreview
        ? this.focusedPaneIndex
        : matchingIndex >= 0
          ? matchingIndex
          : this.panes.findIndex((pane) =>
              pane.activeId?.startsWith('typst-preview:'),
            );
      if (previewIndex >= 0) {
        const siblingIndex = resolveSiblingPaneIndex(
          this.panes.length,
          previewIndex,
        );
        const target =
          siblingIndex !== null ? this.panes[siblingIndex].id : 'sibling';
        this.jumpToTypst(event.path, event.line, event.column, target);
      } else {
        this.jumpToTypst(event.path, event.line, event.column, 'sibling');
      }
    });
    const offPreview = api.events.onTypstPreviewStatus((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.typstPreviewStatus[event.path] = event;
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
        if (connected) this.applySyncStatus(status);
      })
      .catch(() => {});
    void api.projects
      .getActive()
      .then((snapshot) => {
        if (connected && !receivedProject) this.acceptSnapshot(snapshot);
      })
      .catch((error) => {
        if (connected) this.error = errorMessage(error);
      })
      .finally(() => {
        if (connected) this.loading = false;
        this.initialLoadDone?.();
        this.initialLoadDone = undefined;
      });
    void this.refreshRecents();
    void this.refreshNoscoAvailability();
    return () => {
      connected = false;
      offProject();
      offNote();
      offIndex();
      offNosco?.();
      offEnrichment?.();
      offUpgraded();
      offPdfFetch();
      this.graphRequest++;
      this.visualGraphRequest++;
      this.noscoRequest++;
      this.remoteProjectRequest++;
      this.indexRequests.clear();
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

  private applySyncStatus(next: SyncStatus) {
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

  private acceptDelta(event: ProjectChangeEvent) {
    const current = this.snapshot;
    if (!current) return;
    const upsert = <T>(
      previous: T[],
      edited: T[] | undefined,
      removed: string[] | undefined,
      key: (entry: T) => string,
    ) => {
      if (!edited?.length && !removed?.length) return previous;
      const entries = new Map(previous.map((entry) => [key(entry), entry]));
      for (const id of removed ?? []) entries.delete(id);
      for (const entry of edited ?? []) entries.set(key(entry), entry);
      return [...entries.values()];
    };
    const snapshot = {
      ...current,
      ...event.typstEntries,
      revision: event.revision,
      project: {
        ...current.project,
        ...event.metadata,
        sources: upsert(
          current.project.sources,
          event.upsertedSources,
          event.deletedSourceIds,
          ({ id }) => id,
        ),
      },
      notes: upsert(
        current.notes,
        event.upsertedNotes,
        event.deletedNotePaths,
        ({ path }) => path,
      ),
    };
    for (const { kind, from, to } of event.renamedPaths ?? []) {
      const pending =
        kind === 'note' ? this.pendingNoteRemaps : this.pendingTypstRemaps;
      if (!pending.some((entry) => entry.from === from && entry.to === to))
        pending.push({ from, to });
    }
    this.acceptSnapshot(snapshot, event);
  }

  private acceptSnapshot(
    snapshot: ProjectSnapshot | null,
    delta?: ProjectChangeEvent,
  ) {
    const previous = this.snapshot;
    const switched =
      previous?.project.meta.id !== snapshot?.project.meta.id ||
      previous?.path !== snapshot?.path;
    let sourcesChanged = switched;
    if (switched) {
      this.persistLayout();
      this.pdfFetchStatus = {};
      const layout =
        snapshot &&
        loadWorkspaceLayout(snapshot, {
          includeGraph: this.noscoFullStatus !== 'unavailable',
        });
      this.generation++;
      this.panes = layout?.panes ?? [createEmptyPane('pane-1', 1)];
      this.focusedPaneId = layout?.focusedPaneId ?? this.panes[0].id;
      this.paneFocusRequest = null;
      this.nextPaneSeq = layout?.nextPaneSeq ?? 2;
      this.mountedTabIds = this.panes.flatMap((pane) =>
        pane.tabs.map((tab) => tab.id),
      );
      this.draggedTab = null;
      this.readerJumpTargets = {};
      this.noteJumpTarget = null;
      this.semanticIndices = {};
      this.indexRequests.clear();
      this.citationGraph = null;
      this.visualCitationGraph = null;
      this.citationEnrichmentStatus = null;
      this.pendingConflicts = [];
      this.resolvingConflict = false;
      this.noteExternalUpdates = {};
      this.typstDiagnostics = {};
      this.typstPreviewStatus = {};
      this.typstJumpTargets = {};
      this.typstDiagnosticsOpenNonce = {};
      this.typstExporting = {};
      this.noteEditors.clear();
      this.pendingNoteRemaps = [];
      this.typstEditors.clear();
      this.pendingTypstDrafts.clear();
      this.pendingTypstRemaps = [];
    } else if (snapshot && previous) {
      this.applyMatchingNoteRemaps(previous, snapshot);
      this.applyMatchingTypstRemaps(previous, snapshot);
      this.closeRemovedTabs(previous, snapshot);
      if (delta) {
        sourcesChanged = Boolean(delta.deletedSourceIds?.length);
        for (const id of delta.deletedSourceIds ?? []) {
          delete this.semanticIndices[id];
          this.indexRequests.delete(id);
        }
        for (const after of delta.upsertedSources ?? []) {
          const before = previous.project.sources.find(
            ({ id }) => id === after.id,
          );
          if (!before || !sameCitationFields(before, after))
            sourcesChanged = true;
          if (
            before &&
            (before.attachment?.path !== after.attachment?.path ||
              before.attachment?.sha256 !== after.attachment?.sha256)
          ) {
            delete this.semanticIndices[before.id];
            this.indexRequests.delete(before.id);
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
            before.attachment?.path !== after.attachment?.path ||
            before.attachment?.sha256 !== after.attachment?.sha256
          ) {
            delete this.semanticIndices[before.id];
            this.indexRequests.delete(before.id);
          }
        }
      }
    }
    this.snapshot = snapshot;
    if (snapshot && sourcesChanged) {
      void this.refreshCitationGraph();
      if (this.shouldRefreshVisualGraph())
        void this.refreshVisualCitationGraph();
    }
  }

  private applyMatchingNoteRemaps(
    previous: ProjectSnapshot,
    next: ProjectSnapshot,
  ) {
    if (!this.pendingNoteRemaps.length) return;
    const prevPaths = new Set(previous.notes.map(({ path }) => path));
    const nextPaths = new Set(next.notes.map(({ path }) => path));
    const remaining: Array<{ from: string; to: string }> = [];
    for (const remap of this.pendingNoteRemaps) {
      const moved =
        prevPaths.has(remap.from) &&
        !nextPaths.has(remap.from) &&
        nextPaths.has(remap.to);
      if (moved) this.remapNotePath(remap.from, remap.to);
      else remaining.push(remap);
    }
    this.pendingNoteRemaps = remaining;
  }

  remapNotePath(from: string, to: string) {
    if (from === to) return;
    let changed = false;
    for (const pane of this.panes) {
      for (const tab of pane.tabs) {
        if (tab.kind !== 'note' || tab.notePath !== from) continue;
        const oldId = tab.id;
        tab.notePath = to;
        const newId = tabId(tab);
        tab.id = newId;
        const mountedIndex = this.mountedTabIds.indexOf(oldId);
        if (mountedIndex >= 0) this.mountedTabIds[mountedIndex] = newId;
        if (pane.activeId === oldId) pane.activeId = newId;
        if (this.draggedTab === oldId) this.draggedTab = newId;
        changed = true;
      }
    }
    if (this.noteJumpTarget?.path === from) {
      this.noteJumpTarget = { ...this.noteJumpTarget, path: to };
    }
    if (Object.hasOwn(this.noteExternalUpdates, from)) {
      const update = this.noteExternalUpdates[from];
      delete this.noteExternalUpdates[from];
      this.noteExternalUpdates[to] = { ...update, path: to };
    }
    if (changed) this.persistLayout();
  }

  private applyMatchingTypstRemaps(
    previous: ProjectSnapshot,
    next: ProjectSnapshot,
  ) {
    if (!this.pendingTypstRemaps.length) return;
    const prevPaths = new Set([
      ...previous.typstFiles.map(({ path }) => path),
      ...(previous.typstAssets ?? []).map(({ path }) => path),
      ...(previous.typstFolders ?? []).map(({ path }) => path),
    ]);
    const nextPaths = new Set([
      ...next.typstFiles.map(({ path }) => path),
      ...(next.typstAssets ?? []).map(({ path }) => path),
      ...(next.typstFolders ?? []).map(({ path }) => path),
    ]);
    const remaining: Array<{ from: string; to: string }> = [];
    for (const remap of this.pendingTypstRemaps) {
      const moved =
        (prevPaths.has(remap.from) ||
          [...prevPaths].some((path) => path.startsWith(`${remap.from}/`))) &&
        !nextPaths.has(remap.from) &&
        (nextPaths.has(remap.to) ||
          [...nextPaths].some((path) => path.startsWith(`${remap.to}/`)));
      if (moved) this.remapTypstPaths(remap.from, remap.to);
      else remaining.push(remap);
    }
    this.pendingTypstRemaps = remaining;
  }

  private remapRecord<T>(
    record: Record<string, T>,
    from: string,
    to: string,
    transform?: (value: T) => T,
  ): Record<string, T> {
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
      const mapped = remapTypstPath(key, from, to) ?? key;
      next[mapped] = transform ? transform(value) : value;
    }
    return next;
  }

  remapTypstPaths(from: string, to: string) {
    let changed = false;
    for (const pane of this.panes) {
      for (const tab of pane.tabs) {
        if (!('filePath' in tab)) continue;
        const mapped = remapTypstPath(tab.filePath, from, to);
        if (!mapped) continue;
        const oldId = tab.id;
        tab.filePath = mapped;
        const newId = tabId(tab);
        tab.id = newId;
        const mountedIndex = this.mountedTabIds.indexOf(oldId);
        if (mountedIndex >= 0) this.mountedTabIds[mountedIndex] = newId;
        if (pane.activeId === oldId) pane.activeId = newId;
        if (this.draggedTab === oldId) this.draggedTab = newId;
        changed = true;
      }
    }
    this.typstDiagnostics = this.remapRecord(
      this.typstDiagnostics,
      from,
      to,
      (diagnostics) =>
        diagnostics.map((diagnostic) => ({
          ...diagnostic,
          file: diagnostic.file
            ? (remapTypstPath(diagnostic.file, from, to) ?? diagnostic.file)
            : diagnostic.file,
          relatedPaths: diagnostic.relatedPaths?.map(
            (path) => remapTypstPath(path, from, to) ?? path,
          ),
        })),
    );
    this.typstPreviewStatus = this.remapRecord(
      this.typstPreviewStatus,
      from,
      to,
      (event) => ({
        ...event,
        path: remapTypstPath(event.path, from, to) ?? event.path,
      }),
    );
    this.typstJumpTargets = this.remapRecord(this.typstJumpTargets, from, to);
    this.typstDiagnosticsOpenNonce = this.remapRecord(
      this.typstDiagnosticsOpenNonce,
      from,
      to,
    );
    this.typstExporting = this.remapRecord(this.typstExporting, from, to);
    if (changed) this.persistLayout();
  }

  private closeRemovedTabs(previous: ProjectSnapshot, next: ProjectSnapshot) {
    const knownTabs = (snapshot: ProjectSnapshot) =>
      new Set([
        ...snapshot.project.sources.flatMap(({ id }) => [
          `reader:${id}`,
          `source:${id}`,
        ]),
        ...snapshot.notes.map(({ path }) => `note:${path}`),
        ...snapshot.typstFiles.flatMap(({ path }) => [
          `typst:${path}`,
          `typst-preview:${path}`,
        ]),
        ...(snapshot.typstAssets ?? [])
          .filter(({ path }) => isTypstImageAsset(path))
          .map(({ path }) => `typst-asset:${path}`),
      ]);
    const before = knownTabs(previous);
    const after = knownTabs(next);
    let removed = false;
    for (const pane of [...this.panes]) {
      let emptied = false;
      for (const tab of [...pane.tabs]) {
        if (before.has(tab.id) && !after.has(tab.id)) {
          this.detachTab(pane, tab.id);
          removed = true;
          if (pane.tabs.length === 0) emptied = true;
        }
      }
      if (emptied) this.pruneEmptyPane(pane.id);
    }
    const nextTypstPaths = new Set(next.typstFiles.map(({ path }) => path));
    for (const prev of previous.typstFiles) {
      if (!nextTypstPaths.has(prev.path)) {
        delete this.typstDiagnostics[prev.path];
        delete this.typstPreviewStatus[prev.path];
        delete this.typstJumpTargets[prev.path];
        delete this.typstDiagnosticsOpenNonce[prev.path];
        delete this.typstExporting[prev.path];
      }
    }
    if (removed) {
      this.syncMountedTabIds();
      this.persistLayout();
    }
  }

  private syncMountedTabIds() {
    const activeIds = new Set(
      this.panes.flatMap((pane) => pane.tabs.map((tab) => tab.id)),
    );
    const kept = this.mountedTabIds.filter((id) => activeIds.has(id));
    const keptSet = new Set(kept);
    for (const id of activeIds) {
      if (!keptSet.has(id)) kept.push(id);
    }
    this.mountedTabIds = kept;
    for (const sourceId of Object.keys(this.readerJumpTargets)) {
      if (!activeIds.has(`reader:${sourceId}`)) {
        delete this.readerJumpTargets[sourceId];
      }
    }
  }

  private requestPaneFocus(paneId: PaneId) {
    this.paneFocusRequest = { paneId, nonce: ++this.nonce };
  }

  private persistLayout() {
    const projectId = this.snapshot?.project.meta.id;
    if (projectId)
      saveWorkspaceLayout(projectId, this.panes, this.focusedPaneId);
  }

  private applyWeights(weights: number[]) {
    for (let i = 0; i < this.panes.length; i++) {
      this.panes[i].weight = weights[i] ?? 1 / this.panes.length;
    }
  }

  private pruneEmptyPane(paneId: PaneId) {
    const index = this.getPaneIndex(paneId);
    const pane = this.panes[index];
    if (!pane || pane.tabs.length > 0) return false;
    if (this.panes.length > 1) {
      this.removePaneAt(index);
      return true;
    }
    return false;
  }

  private removePaneAt(index: number) {
    if (this.panes.length <= 1 || index < 0 || index >= this.panes.length) {
      return;
    }
    const removed = this.panes[index];
    const nextWeights = removePaneWeight(
      this.panes.map((pane) => pane.weight),
      index,
    );
    this.panes.splice(index, 1);
    this.applyWeights(nextWeights);
    if (this.focusedPaneId === removed.id) {
      const fallback = Math.max(0, Math.min(index - 1, this.panes.length - 1));
      this.focusedPaneId = this.panes[fallback].id;
      this.requestPaneFocus(this.focusedPaneId);
    }
  }

  private createPaneAt(insertIndex: number, initialTab?: OpenTab): PaneId {
    const id = `pane-${this.nextPaneSeq++}`;
    const clampedIndex = Math.max(0, Math.min(this.panes.length, insertIndex));
    const nextWeights = insertPaneWeight(
      this.panes.map((pane) => pane.weight),
      clampedIndex,
    );
    const pane = createEmptyPane(id, nextWeights[clampedIndex]);
    if (initialTab) {
      pane.tabs.push(initialTab);
      pane.activeId = initialTab.id;
    }
    this.panes.splice(clampedIndex, 0, pane);
    this.applyWeights(nextWeights);
    return id;
  }

  focusPane(paneId: PaneId) {
    if (this.focusedPaneId === paneId || !this.getPane(paneId)) return;
    this.focusedPaneId = paneId;
    this.persistLayout();
  }

  focusPaneByIndex(index: number) {
    const target = this.panes[index];
    if (!target) return;
    this.focusPane(target.id);
    this.requestPaneFocus(target.id);
  }

  focusAdjacentPane(delta: -1 | 1) {
    if (this.panes.length <= 1) return;
    const nextIndex =
      (this.focusedPaneIndex + delta + this.panes.length) % this.panes.length;
    const targetId = this.panes[nextIndex].id;
    this.focusPane(targetId);
    this.requestPaneFocus(targetId);
  }

  cycleTab(delta: -1 | 1, paneId = this.focusedPaneId) {
    const pane = this.getPane(paneId);
    if (!pane || pane.tabs.length < 2) return;
    const currentIndex = pane.tabs.findIndex((tab) => tab.id === pane.activeId);
    const base = Math.max(currentIndex, 0);
    const nextIndex = (base + delta + pane.tabs.length) % pane.tabs.length;
    this.activate(pane.id, pane.tabs[nextIndex].id);
    this.requestPaneFocus(pane.id);
  }

  setPaneWeights(weights: number[]) {
    if (weights.length !== this.panes.length) return;
    this.applyWeights(weights);
    this.persistLayout();
  }

  resizeSplitter(splitterIndex: number, deltaPx: number) {
    const nextWeights = resizeAdjacentPanes(
      this.panes.map((pane) => pane.weight),
      splitterIndex,
      this.workbenchWidth,
      deltaPx,
    );
    this.applyWeights(nextWeights);
    this.persistLayout();
  }

  equalizeSplitter(splitterIndex: number) {
    const nextWeights = equalizeAdjacentPanes(
      this.panes.map((pane) => pane.weight),
      splitterIndex,
      this.workbenchWidth,
    );
    this.applyWeights(nextWeights);
    this.persistLayout();
  }

  equalizePanes() {
    if (this.panes.length <= 1) return;
    this.applyWeights(equalizeAllPanes(this.panes.length));
    this.persistLayout();
  }

  async refreshRecents() {
    const request = ++this.recentRequest;
    await this.run(async () => {
      const projects = await window.ziegel.projects.listRecent();
      if (this.recentRequest === request) this.recentProjects = projects;
    });
    if (this.syncAccount?.user) void this.refreshRemoteProjects(true);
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
    if (this.loading) return false;
    this.openingRemoteProjectId = remoteProjectId;
    try {
      const opened = await this.changeProject(() =>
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
    if (this.loading) return false;
    return this.run(async () => {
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

  async closeProject() {
    await this.changeProject(async () => {
      await window.ziegel.projects.close();
      return undefined;
    });
  }

  async changeProject(
    action: () => Promise<ProjectSnapshot | null | undefined>,
  ) {
    if (this.loading) return false;
    this.loading = true;
    this.error = null;
    const transition = (async () => {
      try {
        const saving = this.flushTabSaves(this.allTabs);
        if (saving) await saving;
        if (!this.confirmClose(this.allTabs)) return false;
        const snapshot = await action();
        if (
          snapshot &&
          (this.snapshot?.project.meta.id !== snapshot.project.meta.id ||
            this.snapshot.path !== snapshot.path)
        ) {
          this.acceptSnapshot(snapshot);
        }
        if (snapshot === undefined) this.acceptSnapshot(null);
        if (snapshot !== null) await this.refreshRecents();
        return snapshot !== null;
      } catch (error) {
        this.error = errorMessage(error);
        this.notify(this.error, 'error');
        return false;
      } finally {
        this.loading = false;
      }
    })();
    this.activeProjectTransition = transition;
    void transition.finally(() => {
      if (this.activeProjectTransition === transition) {
        this.activeProjectTransition = null;
      }
    });
    return transition;
  }

  async run<T>(action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      this.notify(errorMessage(error), 'error');
      return undefined;
    }
  }

  notify(message: string, kind: ToastKind = 'info') {
    const id = ++this.nonce;
    this.toasts = [...this.toasts.slice(-3), { id, message, kind }];
    setTimeout(() => this.dismissToast(id), kind === 'error' ? 7000 : 4200);
  }

  dismissToast(id: number) {
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
  }

  activate(paneId: PaneId, id: string, pin = false) {
    const pane = this.getPane(paneId);
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (!pane || !tab) return;
    if (pin) tab.preview = false;
    pane.activeId = id;
    this.focusedPaneId = paneId;
    this.persistLayout();
  }

  pinTab(paneId: PaneId, id: string) {
    const pane = this.getPane(paneId);
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (!pane || !tab?.preview) return;
    tab.preview = false;
    this.persistLayout();
  }

  pinOpenTab(tab: Tab | string) {
    const id = typeof tab === 'string' ? tab : tabId(tab);
    const location = this.findTabLocation(id);
    if (!location?.tab.preview) return;
    location.tab.preview = false;
    this.persistLayout();
  }

  openTab(tab: Tab, options: OpenTabOptions = {}) {
    const id = tabId(tab);
    const existing = this.findTabLocation(id);
    const anchorPaneId =
      options.fromPaneId && this.getPane(options.fromPaneId)
        ? options.fromPaneId
        : this.focusedPaneId;
    const plan = resolveOpenTabTarget(
      this.panes,
      anchorPaneId,
      id,
      options.target,
    );
    const targetId = plan.split
      ? (this.splitRight(anchorPaneId, { silent: true }) ?? anchorPaneId)
      : (plan.paneId ?? anchorPaneId);

    if (existing) {
      if (plan.move && existing.pane.id !== targetId) {
        this.moveTab(id, targetId);
      }
      this.activate(targetId, id, !options.preview);
      return id;
    }

    const pane = this.getPane(targetId) ?? this.focusedPane;
    const entry: OpenTab = {
      ...tab,
      id,
      dirty: false,
      preview: options.preview ?? false,
    };
    const previewIndex = entry.preview
      ? pane.tabs.findIndex((item) => item.preview && !item.dirty)
      : -1;
    if (previewIndex >= 0) pane.tabs.splice(previewIndex, 1, entry);
    else pane.tabs.push(entry);
    this.syncMountedTabIds();
    this.activate(pane.id, id);
    return id;
  }

  splitRight(
    fromPaneId = this.focusedPaneId,
    options: { silent?: boolean } = {},
  ): PaneId | null {
    if (!this.canSplit) {
      if (!options.silent) {
        this.notify('Not enough space for another pane', 'info');
      }
      return null;
    }
    const fromIndex = this.getPaneIndex(fromPaneId);
    const insertIndex =
      fromIndex >= 0 ? fromIndex + 1 : this.focusedPaneIndex + 1;
    const paneId = this.createPaneAt(insertIndex);
    this.focusedPaneId = paneId;
    this.requestPaneFocus(paneId);
    this.persistLayout();
    return paneId;
  }

  private detachTab(pane: Pane, id: string) {
    const index = pane.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const [tab] = pane.tabs.splice(index, 1);
    if (pane.activeId === id)
      pane.activeId =
        pane.tabs[Math.min(index, pane.tabs.length - 1)]?.id ?? null;
    return tab;
  }

  moveTab(id: string, targetPaneId: PaneId, targetIndex?: number) {
    const origin = this.findTabLocation(id);
    const target = this.getPane(targetPaneId);
    if (!origin || !target) return;

    if (origin.pane.id === target.id) {
      if (targetIndex !== undefined) {
        const dest = reorderTabIndex(
          origin.tabIndex,
          targetIndex,
          target.tabs.length,
        );
        if (dest !== origin.tabIndex) {
          const [moved] = target.tabs.splice(origin.tabIndex, 1);
          target.tabs.splice(dest, 0, moved);
        }
      }
      this.activate(target.id, id);
      return;
    }

    const tab = this.detachTab(origin.pane, id);
    if (!tab) return;
    tab.preview = false;
    this.pruneEmptyPane(origin.pane.id);

    const insertAt =
      targetIndex === undefined
        ? target.tabs.length
        : Math.max(0, Math.min(target.tabs.length, targetIndex));
    target.tabs.splice(insertAt, 0, tab);
    this.activate(target.id, id);
  }

  moveTabToNewPane(id: string, anchorPaneId: PaneId, side: 'left' | 'right') {
    const origin = this.findTabLocation(id);
    if (!origin || !this.getPane(anchorPaneId)) return;
    if (!this.canEdgeSplitTab(id, anchorPaneId)) {
      if (origin.pane.id !== anchorPaneId || origin.pane.tabs.length > 1) {
        this.notify('Not enough space for another pane', 'info');
      }
      return;
    }

    const tab = this.detachTab(origin.pane, id);
    if (!tab) return;
    tab.preview = false;
    this.pruneEmptyPane(origin.pane.id);

    const anchorIndex = this.getPaneIndex(anchorPaneId);
    const insertIndex = side === 'left' ? anchorIndex : anchorIndex + 1;
    const nextPaneId = this.createPaneAt(insertIndex, tab);
    this.activate(nextPaneId, tab.id);
    this.requestPaneFocus(nextPaneId);
  }

  registerTabSave(tab: Tab, save: () => Promise<boolean>) {
    const id = tabId(tab);
    this.tabSaves.set(id, save);
    return () => {
      if (this.tabSaves.get(id) === save) this.tabSaves.delete(id);
    };
  }

  async flushWindowSaves() {
    const saves = [
      ...this.noteEditors.values(),
      ...Array.from(this.typstEditors.values(), ({ flush }) => flush),
      ...this.tabSaves.values(),
    ];
    const results = await Promise.allSettled(saves.map(async (save) => save()));
    return (
      results.every(
        (result) => result.status === 'fulfilled' && result.value,
      ) &&
      !this.pendingTypstDrafts.size &&
      !this.allTabs.some(({ dirty }) => dirty)
    );
  }

  private flushTabSaves(tabs: OpenTab[]) {
    const saves = tabs.flatMap(({ id }) => {
      const save = this.tabSaves.get(id);
      return save ? [save()] : [];
    });
    if (saves.length) return Promise.all(saves);
  }

  private confirmClose(tabs: OpenTab[]) {
    return (
      !tabs.some(({ dirty }) => dirty) ||
      window.confirm('Close tabs with unsaved changes?')
    );
  }

  async closeTab(paneId: PaneId, id: string) {
    const pane = this.getPane(paneId);
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (!pane || !tab) return;
    const saving = this.flushTabSaves([tab]);
    if (saving) await saving;
    if (
      this.getPane(paneId) !== pane ||
      !pane.tabs.includes(tab) ||
      !this.confirmClose([tab])
    )
      return;
    this.detachTab(pane, id);
    const closedPane = this.pruneEmptyPane(paneId);
    this.syncMountedTabIds();
    if (!closedPane && pane.tabs.length === 0) {
      this.requestPaneFocus(pane.id);
    }
    this.persistLayout();
  }

  closeActiveOrPane(paneId = this.focusedPaneId) {
    const pane = this.getPane(paneId);
    if (!pane) return;
    if (pane.activeId) {
      this.closeTab(pane.id, pane.activeId);
    } else if (this.panes.length > 1) {
      this.closePane(pane.id);
    }
  }

  async closeOthers(paneId: PaneId, keepTabId?: string) {
    const pane = this.getPane(paneId);
    const keepId = keepTabId ?? pane?.activeId;
    if (!pane || !keepId) return;
    const others = pane.tabs.filter((tab) => tab.id !== keepId);
    if (!others.length) return;
    const saving = this.flushTabSaves(others);
    if (saving) await saving;
    if (
      this.getPane(paneId) !== pane ||
      !pane.tabs.some((tab) => tab.id === keepId) ||
      !this.confirmClose(others)
    )
      return;
    pane.tabs = pane.tabs.filter((tab) => !others.includes(tab));
    pane.activeId = keepId;
    this.syncMountedTabIds();
    this.persistLayout();
  }

  async closeTabsToRight(paneId: PaneId, id: string) {
    const pane = this.getPane(paneId);
    if (!pane) return;
    const index = pane.tabs.findIndex((tab) => tab.id === id);
    if (index < 0 || index >= pane.tabs.length - 1) return;
    const toClose = pane.tabs.slice(index + 1);
    const saving = this.flushTabSaves(toClose);
    if (saving) await saving;
    if (this.getPane(paneId) !== pane || !this.confirmClose(toClose)) return;
    pane.tabs = pane.tabs.filter((tab) => !toClose.includes(tab));
    if (pane.activeId && !pane.tabs.some((tab) => tab.id === pane.activeId)) {
      pane.activeId = pane.tabs[pane.tabs.length - 1]?.id ?? null;
    }
    this.syncMountedTabIds();
    this.persistLayout();
  }

  async closeAllTabs(paneId: PaneId) {
    const paneIndex = this.getPaneIndex(paneId);
    const pane = this.panes[paneIndex];
    if (!pane?.tabs.length) return;
    const tabs = [...pane.tabs];
    const saving = this.flushTabSaves(tabs);
    if (saving) await saving;
    if (this.getPane(paneId) !== pane || !this.confirmClose(tabs)) return;
    const remaining = pane.tabs.filter((tab) => !tabs.includes(tab));
    if (remaining.length) {
      pane.tabs = remaining;
      if (!remaining.some(({ id }) => id === pane.activeId))
        pane.activeId = remaining[remaining.length - 1].id;
    } else if (this.panes.length > 1) {
      this.removePaneAt(this.getPaneIndex(paneId));
    } else {
      pane.tabs = [];
      pane.activeId = null;
      this.requestPaneFocus(pane.id);
    }
    this.syncMountedTabIds();
    this.persistLayout();
  }

  async closePane(paneId: PaneId) {
    const paneIndex = this.getPaneIndex(paneId);
    const pane = this.panes[paneIndex];
    if (this.panes.length <= 1 || !pane) return;
    const tabs = [...pane.tabs];
    const saving = this.flushTabSaves(tabs);
    if (saving) await saving;
    if (
      this.panes.length <= 1 ||
      this.getPane(paneId) !== pane ||
      pane.tabs.some((tab) => !tabs.includes(tab)) ||
      !this.confirmClose(pane.tabs)
    )
      return;
    this.removePaneAt(this.getPaneIndex(paneId));
    this.syncMountedTabIds();
    this.persistLayout();
  }

  setTabDirty(tab: Tab | string, dirty: boolean) {
    const id = typeof tab === 'string' ? tab : tabId(tab);
    for (const pane of this.panes) {
      const entry = pane.tabs.find((item) => item.id === id);
      if (entry) {
        entry.dirty = dirty;
        if (dirty) entry.preview = false;
      }
    }
  }

  openSource(source: SourceItem, options: OpenTabOptions = {}) {
    delete this.readerJumpTargets[source.id];
    return this.openTab(
      { kind: source.attachment ? 'reader' : 'source', sourceId: source.id },
      options,
    );
  }

  private async waitForProjectTransition() {
    await this.initialLoad;
    while (this.activeProjectTransition) {
      await this.activeProjectTransition;
    }
  }

  openDeepLinkSource(target: {
    sourceId: string;
    projectId?: string;
    page?: number;
    highlightId?: string;
  }): Promise<boolean> {
    const run = this.deepLinkSourceQueue.then(async () => {
      await this.waitForProjectTransition();
      const targetProjectId = target.projectId;
      if (
        targetProjectId &&
        this.snapshot?.project.meta.id !== targetProjectId
      ) {
        const opened = await this.changeProject(() =>
          window.ziegel.projects.openRecent(targetProjectId),
        );
        if (!opened) return false;
      }
      if (!this.snapshot) {
        this.notify('Open a project to view that source.', 'info');
        return false;
      }
      let source = this.snapshot.project.sources.find(
        ({ id }) => id === target.sourceId,
      );
      if (!source) {
        const latest = await window.ziegel.projects
          .getActive()
          .catch(() => null);
        if (
          latest &&
          latest.project.meta.id === this.snapshot.project.meta.id
        ) {
          this.acceptSnapshot(latest);
          source = latest.project.sources.find(
            ({ id }) => id === target.sourceId,
          );
        }
      }
      if (!source) {
        this.notify('Could not find that source in the project.', 'info');
        return false;
      }
      if (
        (target.page !== undefined || target.highlightId) &&
        source.attachment
      ) {
        this.jumpToLocation(source.id, {
          page: target.page,
          highlightId: target.highlightId,
        });
      } else {
        this.openSource(source);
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
    this.openTab({ kind: 'reader', sourceId }, options);
    const source = this.snapshot?.project.sources.find(
      ({ id }) => id === sourceId,
    );
    const highlight = source?.highlights.find(
      ({ id }) => id === location.highlightId,
    );
    if (
      highlight &&
      highlight.attachmentSha256 !== source?.attachment?.sha256
    ) {
      delete this.readerJumpTargets[sourceId];
      this.notify(
        'Original attachment changed; highlight location unavailable',
        'info',
      );
      return;
    }
    this.readerJumpTargets[sourceId] = { ...location, nonce: ++this.nonce };
  }

  consumeReaderJumpTarget(sourceId: string, nonce: number) {
    if (this.readerJumpTargets[sourceId]?.nonce === nonce) {
      delete this.readerJumpTargets[sourceId];
    }
  }

  ensureSemanticIndex(sourceId: string) {
    if (Object.hasOwn(this.semanticIndices, sourceId)) return;
    if (this.indexRequests.has(sourceId))
      return this.indexRequests.get(sourceId);
    const request = window.ziegel.semantic
      .getIndex(sourceId)
      .then((index) => {
        if (this.indexRequests.get(sourceId) === request)
          this.semanticIndices[sourceId] = index;
      })
      .catch(() => {
        // Reading the PDF remains available while the index is unavailable.
      })
      .finally(() => {
        if (this.indexRequests.get(sourceId) === request)
          this.indexRequests.delete(sourceId);
      });
    this.indexRequests.set(sourceId, request);
    return request;
  }

  async refreshCitationGraph() {
    const request = ++this.graphRequest;
    const generation = this.generation;
    try {
      const graph = await window.ziegel.semantic.getCitationGraph();
      if (request === this.graphRequest && generation === this.generation)
        this.citationGraph = graph;
    } catch {
      // Keep the last graph while the semantic service is unavailable.
    }
  }

  private shouldRefreshVisualGraph() {
    return (
      this.noscoFullAvailable &&
      (this.visualCitationGraph !== null ||
        this.allTabs.some((tab) => tab.kind === 'graph'))
    );
  }

  private closeGraphTabs() {
    const targets = this.panes.flatMap((pane) =>
      pane.tabs
        .filter((tab) => tab.kind === 'graph')
        .map((tab) => ({ paneId: pane.id, tabId: tab.id })),
    );
    for (const { paneId, tabId } of targets) {
      this.closeTab(paneId, tabId);
    }
  }

  applyNoscoAvailability(availability: NoscoAvailability | null | undefined) {
    const full = Boolean(
      availability?.available && availability.modelMode === 'full',
    );
    this.noscoFullStatus = full ? 'available' : 'unavailable';
    if (!full) {
      this.visualGraphRequest++;
      this.visualCitationGraph = null;
      this.citationEnrichmentStatus = null;
      this.closeGraphTabs();
    } else if (this.snapshot && this.shouldRefreshVisualGraph()) {
      void this.refreshVisualCitationGraph();
    }
  }

  async refreshNoscoAvailability() {
    const request = ++this.noscoRequest;
    try {
      const availability = await window.ziegel.semantic.checkAvailability();
      if (request === this.noscoRequest) {
        this.applyNoscoAvailability(availability);
      }
    } catch {
      if (request === this.noscoRequest) {
        this.applyNoscoAvailability(null);
      }
    }
  }

  async refreshVisualCitationGraph() {
    if (!this.snapshot || !this.noscoFullAvailable) return;
    const request = ++this.visualGraphRequest;
    const generation = this.generation;
    try {
      const graph = await window.ziegel.semantic.getVisualCitationGraph();
      if (
        request === this.visualGraphRequest &&
        generation === this.generation
      ) {
        this.visualCitationGraph = graph;
      }
    } catch {
      // Keep the last visual graph if a transient read fails.
    }
  }

  async enrichCitationGraph({
    quiet,
    ...options
  }: {
    force?: boolean;
    focusSourceId?: string;
    quiet?: boolean;
  } = {}) {
    const projectId = this.snapshot?.project.meta.id;
    if (
      !projectId ||
      !this.noscoFullAvailable ||
      this.citationEnrichmentStatus?.state === 'enriching'
    )
      return;
    const generation = this.generation;
    this.citationEnrichmentStatus = {
      projectId,
      state: 'enriching',
      message: 'Enriching citation graph…',
    };
    try {
      const result = await window.ziegel.semantic.enrichCitationGraph(options);
      if (generation !== this.generation || !this.noscoFullAvailable) return;
      this.citationEnrichmentStatus = result;
      if (result.state === 'error') {
        if (!quiet && result.error) this.notify(result.error, 'error');
      } else {
        await this.refreshVisualCitationGraph();
      }
    } catch (error) {
      if (generation !== this.generation || !this.noscoFullAvailable) return;
      const message = errorMessage(error);
      this.citationEnrichmentStatus = {
        projectId,
        state: 'error',
        error: message,
      };
      if (!quiet) this.notify(message, 'error');
    }
  }

  async promoteGraphNode(
    payload: BibliographicFields,
  ): Promise<PromoteGraphNodeResult | null> {
    const projectId = this.snapshot?.project.meta.id;
    if (!projectId || !this.noscoFullAvailable) return null;
    const generation = this.generation;
    const result = await this.run(() =>
      window.ziegel.semantic.promoteGraphNode({
        projectId,
        payload,
      }),
    );
    if (!result || generation !== this.generation) return null;
    this.notify(
      result.created
        ? 'Added paper to project'
        : 'Paper is already in this project',
      result.created ? 'success' : 'info',
    );
    await this.refreshVisualCitationGraph();
    return result;
  }

  private acceptAttachmentImports(
    results: AttachmentImportResult[],
    collectionId?: string,
    openSingle = true,
  ) {
    let imported = 0;
    for (const result of results) {
      if (result.status === 'conflict') {
        this.pendingConflicts.push({
          path: result.localFilePath,
          match: result.match,
          existingSource: result.existingSource,
          collectionId,
        });
      } else {
        if (result.status === 'imported') imported++;
        else this.notify(`Attached file to ${result.source.title}`, 'success');
        if (openSingle && results.length === 1) this.openSource(result.source);
      }
    }
    if (imported > 1) this.notify(`Imported ${imported} files`, 'success');
  }

  async importFilePaths(
    paths: string[],
    options?: { collectionId?: string; openSingle?: boolean },
  ) {
    if (!paths.length || !this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const results = await window.ziegel.sources.importFilePaths(paths, {
        collectionId: options?.collectionId,
      });
      if (generation === this.generation)
        this.acceptAttachmentImports(
          results,
          options?.collectionId,
          paths.length === 1 && options?.openSingle !== false,
        );
    });
  }

  async importFilesDialog(collectionId?: string) {
    if (!this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const results = await window.ziegel.sources.importFiles(collectionId);
      if (generation === this.generation)
        this.acceptAttachmentImports(results, collectionId);
    });
  }

  async resolveConflict(action: ConflictAction) {
    const conflict = this.pendingConflicts[0];
    if (!conflict || this.resolvingConflict) return;
    if (action === 'skip' || action === 'open') {
      if (action === 'open')
        this.openSource(
          this.snapshot?.project.sources.find(
            ({ id }) => id === conflict.existingSource.id,
          ) ?? conflict.existingSource,
        );
      this.pendingConflicts.shift();
      return;
    }
    const generation = this.generation;
    this.resolvingConflict = true;
    try {
      const results = await this.run(() =>
        window.ziegel.sources.importFilePaths(
          [conflict.path],
          action === 'upgrade'
            ? { replaceSourceId: conflict.existingSource.id }
            : { collectionId: conflict.collectionId, forceDuplicate: true },
        ),
      );
      if (results && generation === this.generation) {
        this.pendingConflicts.shift();
        this.acceptAttachmentImports(results, conflict.collectionId);
      }
    } finally {
      if (generation === this.generation) this.resolvingConflict = false;
    }
  }

  async addReferenceSource(bib: NoscoBibItem): Promise<SourceItem | null> {
    const generation = this.generation;
    const fields = noscoBibItemToSourceFields(
      bib,
      bib.raw_citation?.trim() || 'Untitled reference',
    );
    const added = await this.run(() =>
      window.ziegel.sources.addReference(fields),
    );
    if (!added || generation !== this.generation) return null;
    this.notify('Added reference to project', 'success');
    return added;
  }

  async findPdf(sourceId: string) {
    const projectId = this.snapshot?.project.meta.id;
    if (!projectId) return;
    const result = await this.run(() =>
      window.ziegel.sources.findPdf(sourceId, projectId),
    );
    if (!result || result.projectId !== this.snapshot?.project.meta.id) return;
    this.pdfFetchStatus[sourceId] = result;
    if (result.status === 'not_found') {
      this.notify(
        result.openUrl
          ? 'No open-access PDF found — try Open in browser'
          : 'No open-access PDF found',
        'info',
      );
    } else if (result.status === 'error') {
      this.notify(result.message ?? 'Could not find PDF', 'error');
    }
  }

  async openSourceInBrowser(sourceId: string) {
    const projectId = this.snapshot?.project.meta.id;
    if (!projectId) return;
    const opened = await this.run(() =>
      window.ziegel.sources.openInBrowser(sourceId, projectId),
    );
    if (opened === null && projectId === this.snapshot?.project.meta.id) {
      this.notify('No DOI or URL available for this source.', 'info');
    }
  }

  get readUserKey(): string | null {
    if (this.syncRemoteProjectId) {
      return this.syncAccount?.user?.id ?? null;
    }
    return LOCAL_READ_KEY;
  }

  get canMarkSourceRead(): boolean {
    if (this.syncRemoteProjectId && this.syncStatus.role === 'viewer') {
      return false;
    }
    return this.readUserKey !== null;
  }

  isSourceRead(source: Pick<SourceItem, 'readBy'>): boolean {
    const readBy = source.readBy;
    const key = this.readUserKey;
    return Boolean(key && readBy?.includes(key));
  }

  async setSourceRead(
    sourceId: string,
    read: boolean,
    options: { manual?: boolean } = {},
  ): Promise<boolean> {
    const snapshot = this.snapshot;
    const source = snapshot?.project.sources.find(
      (item) => item.id === sourceId,
    );
    const key = this.readUserKey;
    if (!snapshot || !source || !key || !this.canMarkSourceRead) return false;
    const manual = options.manual !== false;
    if (manual) {
      setAutoReadSuppressed(
        snapshot.project.meta.id,
        key,
        sourceId,
        source.attachment?.sha256,
        !read,
      );
      this.readOverrideSeq++;
    }
    if (this.isSourceRead(source) === read) return true;
    if (manual) {
      const updated = await this.run(() =>
        window.ziegel.sources.setRead(sourceId, read),
      );
      return updated !== undefined;
    }
    try {
      await window.ziegel.sources.setRead(sourceId, read);
      return true;
    } catch {
      // Automatic background read tracking should stay quiet if read-only or unavailable.
      return false;
    }
  }

  consumeNoteJumpTarget(nonce: number) {
    if (this.noteJumpTarget?.nonce === nonce) this.noteJumpTarget = null;
  }

  registerNoteEditor(path: string, flush: () => Promise<boolean>) {
    this.noteEditors.set(path, flush);
    return () => {
      if (this.noteEditors.get(path) === flush) this.noteEditors.delete(path);
    };
  }

  async flushEditor(path: string): Promise<void> {
    const noteFlush = this.noteEditors.get(path);
    if (noteFlush) {
      await noteFlush().catch(() => {});
      return;
    }
    const typstEditor = this.typstEditors.get(path);
    if (typstEditor) {
      await typstEditor.flush().catch(() => {});
    }
  }

  async renameNote(from: string, to: string): Promise<boolean> {
    if (from === to || !this.snapshot || this.loading) return false;
    const generation = this.generation;
    const flush = this.noteEditors.get(from);
    if (flush) {
      const saved = await flush();
      if (!saved) {
        throw new Error('Could not save the note before renaming.');
      }
    }
    if (generation !== this.generation) return false;
    const remap = { from, to };
    this.pendingNoteRemaps.push(remap);
    try {
      const renamed = await window.ziegel.notes.rename(from, to);
      if (generation !== this.generation) return false;
      const idx = this.pendingNoteRemaps.indexOf(remap);
      if (idx >= 0) {
        this.pendingNoteRemaps.splice(idx, 1);
        this.remapNotePath(from, renamed.path);
      }
      return true;
    } catch (error) {
      const idx = this.pendingNoteRemaps.indexOf(remap);
      if (idx >= 0) this.pendingNoteRemaps.splice(idx, 1);
      throw error;
    }
  }

  followNoteLink(from: string, to: string) {
    if (from === to) return;
    this.openTab(
      { kind: 'note', notePath: to },
      {
        target: 'sibling',
        fromPaneId: this.findTabLocation(`note:${from}`)?.pane.id,
      },
    );
  }

  async openLinkedNote(
    sourceId: string,
    highlightId?: string,
    target?: OpenTabTarget,
  ) {
    const generation = this.generation;
    const originPaneId = this.focusedPaneId;
    const note = await this.run(() =>
      window.ziegel.sources.ensureLinkedNote(sourceId),
    );
    if (!note || generation !== this.generation) return;
    this.openTab(
      { kind: 'note', notePath: note.path },
      target ? { target, fromPaneId: originPaneId } : {},
    );
    if (highlightId) {
      this.noteJumpTarget = {
        path: note.path,
        highlightId,
        nonce: ++this.nonce,
      };
    }
  }

  get hasTypstPreview() {
    return this.panes.some((pane) =>
      pane.tabs.some((tab) => tab.kind === 'typst-preview'),
    );
  }

  openTypstPreview(filePath: string) {
    this.openTab({ kind: 'typst-preview', filePath }, { target: 'sibling' });
  }

  private openTypstSource(filePath: string, target?: 'sibling' | PaneId) {
    const tab = { kind: 'typst', filePath } as const;
    const id = tabId(tab);
    const existing = this.findTabLocation(id);
    this.openTab(tab, existing ? {} : { target });
  }

  jumpToTypst(
    filePath: string,
    line: number,
    column?: number,
    target?: 'sibling' | PaneId,
  ) {
    this.openTypstSource(filePath, target);
    this.typstJumpTargets[filePath] = { line, column, nonce: ++this.nonce };
  }

  revealTypstSource(filePath: string) {
    this.openTypstSource(filePath, 'sibling');
  }

  openTypstDiagnostics(
    filePath: string,
    location?: { line: number; column?: number },
  ) {
    this.revealTypstSource(filePath);
    if (location)
      this.typstJumpTargets[filePath] = { ...location, nonce: ++this.nonce };
    this.typstDiagnosticsOpenNonce[filePath] = ++this.nonce;
  }

  requestTypstFormat(path: string) {
    void this.typstEditors.get(path)?.format(false);
  }

  requestTypstSave(path: string) {
    const editor = this.typstEditors.get(path);
    if (editor) void editor.format(true);
    else this.revealTypstSource(path);
  }

  registerTypstEditor(path: string, handles: TypstEditorHandle) {
    this.typstEditors.set(path, handles);
    return () => {
      if (this.typstEditors.get(path) === handles)
        this.typstEditors.delete(path);
    };
  }

  takePendingTypstDraft(path: string): TypstDraftSnapshot | undefined {
    const draft = this.pendingTypstDrafts.get(path);
    if (draft) this.pendingTypstDrafts.delete(path);
    return draft;
  }

  dirtyTypstTabsUnder(targetPath: string): OpenTab[] {
    return this.allTabs.filter(
      (tab) =>
        tab.kind === 'typst' &&
        tab.dirty &&
        isTypstPathInside(tab.filePath, targetPath),
    );
  }

  openTypstAsset(filePath: string, options: OpenTabOptions = {}) {
    if (isTypstImageAsset(filePath)) {
      this.openTab({ kind: 'typst-asset', filePath }, options);
    } else {
      void this.run(() => window.ziegel.typst.openExternal(filePath));
    }
  }

  async moveTypstEntry(from: string, to: string): Promise<boolean> {
    if (from === to || !this.snapshot || this.loading) return false;
    const generation = this.generation;
    const affected: Array<{
      oldPath: string;
      newPath: string;
      handle: TypstEditorHandle;
    }> = [];
    for (const [path, handle] of this.typstEditors) {
      const mapped = remapTypstPath(path, from, to);
      if (!mapped) continue;
      const draft = handle.snapshotDraft();
      if (draft?.dirty) this.pendingTypstDrafts.set(mapped, draft);
      handle.setSaveSuppressed(true);
      affected.push({ oldPath: path, newPath: mapped, handle });
    }
    const remap = { from, to };
    this.pendingTypstRemaps.push(remap);
    try {
      await window.ziegel.typst.move(from, to);
      if (generation !== this.generation) return false;
      const idx = this.pendingTypstRemaps.indexOf(remap);
      if (idx >= 0) {
        this.pendingTypstRemaps.splice(idx, 1);
        this.remapTypstPaths(from, to);
      }
      return true;
    } catch (error) {
      const idx = this.pendingTypstRemaps.indexOf(remap);
      if (idx >= 0) this.pendingTypstRemaps.splice(idx, 1);
      for (const { newPath, handle } of affected) {
        this.pendingTypstDrafts.delete(newPath);
        handle.setSaveSuppressed(false);
      }
      throw error;
    }
  }

  async deleteTypstEntry(targetPath: string): Promise<boolean> {
    if (!this.snapshot || this.loading) return false;
    const suppressed: TypstEditorHandle[] = [];
    for (const [path, handle] of this.typstEditors) {
      if (isTypstPathInside(path, targetPath)) {
        handle.setSaveSuppressed(true);
        suppressed.push(handle);
      }
    }
    try {
      await window.ziegel.typst.delete(targetPath);
      return true;
    } catch (error) {
      for (const handle of suppressed) handle.setSaveSuppressed(false);
      throw error;
    }
  }

  async importTypstPaths(paths: string[], targetFolder = 'typst') {
    if (!paths.length || !this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const imported = await window.ziegel.typst.importPaths(
        paths,
        targetFolder,
      );
      if (generation !== this.generation || !imported.length) return;
      if (imported.length === 1) {
        const item = imported[0];
        if (item.kind === 'typst')
          this.openTab({ kind: 'typst', filePath: item.path });
        else if (isTypstImageAsset(item.path))
          this.openTab({ kind: 'typst-asset', filePath: item.path });
        this.notify(`Imported ${item.path.slice('typst/'.length)}`, 'success');
      } else {
        this.notify(`Imported ${imported.length} files`, 'success');
      }
    });
  }

  async importTypstDialog(targetFolder = 'typst') {
    if (!this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const imported = await window.ziegel.typst.importFiles(targetFolder);
      if (generation !== this.generation || !imported.length) return;
      if (imported.length === 1) {
        const item = imported[0];
        if (item.kind === 'typst')
          this.openTab({ kind: 'typst', filePath: item.path });
        else if (isTypstImageAsset(item.path))
          this.openTab({ kind: 'typst-asset', filePath: item.path });
        this.notify(`Imported ${item.path.slice('typst/'.length)}`, 'success');
      } else {
        this.notify(`Imported ${imported.length} files`, 'success');
      }
    });
  }

  typstErrorFor(filePath: string) {
    const ownError = this.typstDiagnostics[filePath]?.find(
      (entry) => entry.severity === 'error',
    );
    if (ownError) return { filePath, diagnostic: ownError };
    for (const [path, diagnostics] of Object.entries(this.typstDiagnostics)) {
      const diagnostic = diagnostics.find(
        (entry) =>
          entry.severity === 'error' && entry.relatedPaths?.includes(filePath),
      );
      if (diagnostic) return { filePath: path, diagnostic };
    }
    return undefined;
  }

  async exportTypst(path: string) {
    if (this.typstExporting[path]) return;
    if (
      this.typstDiagnostics[path]?.some((entry) => entry.severity === 'error')
    ) {
      this.notify('Resolve Typst errors before exporting.', 'error');
      return;
    }
    const generation = this.generation;
    this.typstExporting[path] = true;
    try {
      const saved = await Promise.all(
        [...this.typstEditors.values()].map(async ({ flush }) => flush()),
      );
      if (generation !== this.generation) return;
      if (saved.includes(false)) {
        this.notify(
          'Could not save all Typst files before exporting.',
          'error',
        );
        return;
      }
      const result = await window.ziegel.typst.exportPdf(path);
      if (!result || generation !== this.generation) return;
      if (result.success) this.notify('Typst PDF exported', 'success');
      else {
        const errors = result.diagnostics.filter(
          (entry) => entry.severity === 'error',
        );
        const located = errors.find(({ file }) =>
          this.snapshot?.typstFiles.some((entry) => entry.path === file),
        );
        if (located?.file) {
          this.openTypstDiagnostics(
            located.file,
            located.line === undefined
              ? undefined
              : { line: located.line, column: located.column },
          );
        }
        this.notify(errors[0]?.message ?? 'Typst export failed.', 'error');
      }
    } catch (error) {
      if (generation === this.generation)
        this.notify(errorMessage(error), 'error');
    } finally {
      if (generation === this.generation) delete this.typstExporting[path];
    }
  }
}

export const workbench = new Workbench();
