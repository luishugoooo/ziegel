import {
  type DuplicateMatch,
  type NoscoBibItem,
  noscoBibItemToSourceFields,
  type PdfImportResult,
  type ProjectCitationGraph,
  type ProjectRegistryEntry,
  type SemanticPdfIndex,
  type SourceItem,
} from '@maple/shared';
import type {
  NoteUpdatedEvent,
  ProjectSnapshot,
  TypstDiagnosticsEvent,
  TypstPreviewStatusEvent,
} from '../../../../shared/ipc';

import { isMac } from '../platform';
import {
  isTypstImageAsset,
  isTypstPathInside,
  remapTypstPath,
} from '../typst-tree';
import {
  clampSplitRatio,
  loadWorkspaceLayout,
  saveWorkspaceLayout,
  tabId,
} from '../workspace-layout';

function sameCitationFields(before: SourceItem, after: SourceItem) {
  return (
    before.title === after.title &&
    before.year === after.year &&
    before.doi === after.doi &&
    before.arxivId === after.arxivId &&
    before.isbn === after.isbn &&
    before.pdfPath === after.pdfPath &&
    before.pdfSha256 === after.pdfSha256 &&
    before.authors.length === after.authors.length &&
    before.authors.every((author, index) => {
      const other = after.authors[index];
      return (
        author.first === other.first &&
        author.last === other.last &&
        author.literal === other.literal
      );
    })
  );
}

export type PaneId = 'left' | 'right';
export type Tab =
  | { kind: 'pdf' | 'source'; sourceId: string }
  | { kind: 'note'; notePath: string }
  | { kind: 'typst' | 'typst-preview' | 'typst-asset'; filePath: string }
  | { kind: 'library' };
export type OpenTab = Tab & { id: string; preview: boolean; dirty: boolean };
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
export interface Pane {
  tabs: OpenTab[];
  activeId: string | null;
}
type ToastKind = 'info' | 'success' | 'error';
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}
const emptyPane = (): Pane => ({ tabs: [], activeId: null });
export const siblingPane = (pane: PaneId): PaneId =>
  pane === 'left' ? 'right' : 'left';
export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      )
    : String(error);
}

export interface PdfConflict {
  path: string;
  match: DuplicateMatch;
  existingSource: SourceItem;
  collectionId?: string;
}

export type ConflictAction = 'open' | 'upgrade' | 'separate' | 'skip';

class Workbench {
  snapshot = $state.raw<ProjectSnapshot | null>(null);
  recentProjects = $state.raw<ProjectRegistryEntry[]>([]);
  loading = $state(true);
  error = $state<string | null>(null);
  sidebarOpen = $state(true);
  sidebarWidth = $state(isMac ? 264 : 248);
  left = $state<Pane>(emptyPane());
  right = $state<Pane | null>(null);
  focusedPane = $state<PaneId>('left');
  splitRatio = $state(0.5);
  draggedTab = $state<string | null>(null);
  pdfJumpTargets = $state<
    Record<
      string,
      { page: number; y?: number; highlightId?: string; nonce: number }
    >
  >({});
  noteExternalUpdates = $state<
    Record<string, NoteUpdatedEvent & { nonce: number }>
  >({});
  typstDiagnostics = $state<
    Record<string, TypstDiagnosticsEvent['diagnostics']>
  >({});
  typstPreviewStatus = $state<Record<string, TypstPreviewStatusEvent>>({});
  typstSyncScroll = $state(true);
  typstJumpTargets = $state<
    Record<string, { line: number; column?: number; nonce: number }>
  >({});
  typstDiagnosticsOpenNonce = $state<Record<string, number>>({});
  typstExporting = $state<Record<string, boolean>>({});
  private typstEditors = new Map<string, TypstEditorHandle>();
  private pendingTypstDrafts = new Map<string, TypstDraftSnapshot>();
  private pendingTypstRemaps: Array<{ from: string; to: string }> = [];
  toasts = $state<Toast[]>([]);
  semanticIndices = $state<Record<string, SemanticPdfIndex | null>>({});
  citationGraph = $state.raw<ProjectCitationGraph | null>(null);
  pendingConflicts = $state<PdfConflict[]>([]);
  resolvingConflict = $state(false);
  private graphRequest = 0;
  private indexRequests = new Map<string, Promise<void>>();
  private nonce = 0;
  private generation = 0;
  private recentRequest = 0;

  get projectKey() {
    return this.snapshot
      ? `${this.snapshot.project.meta.id}\0${this.snapshot.path}`
      : '';
  }

  isTabVisible(tab: Tab) {
    const id = tabId(tab);
    return this.left.activeId === id || this.right?.activeId === id;
  }

  get activeTab() {
    const pane = this[this.focusedPane];
    return pane?.tabs.find((tab) => tab.id === pane.activeId);
  }

  connect() {
    const api = window.maple;
    let connected = true;
    let receivedProject = false;
    const offProject = api.events.onProjectUpdated((event) => {
      if (event.projectId !== event.activeProjectId) return;
      receivedProject = true;
      const previous = this.snapshot?.project.meta;
      this.acceptSnapshot(event.snapshot);
      if (
        previous?.id !== event.activeProjectId ||
        previous?.name !== event.snapshot?.project.meta.name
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
    });
    const offUpgraded = api.events.onSourceUpgraded((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.notify(`Metadata upgraded via ${event.provider}`, 'info');
    });
    const offDiagnostics = api.events.onTypstDiagnostics((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.typstDiagnostics[event.path] = event.diagnostics;
    });
    const offShowDocument = api.events.onTypstShowDocument((event) => {
      if (event.projectId !== this.snapshot?.project.meta.id) return;
      const sibling = siblingPane(this.focusedPane);
      const preview = [this.focusedPane, sibling].find((pane) =>
        this[pane]?.activeId?.startsWith('typst-preview:'),
      );
      const target = preview ? siblingPane(preview) : sibling;
      this.jumpToTypst(event.path, event.line, event.column, target);
    });
    const offPreview = api.events.onTypstPreviewStatus((event) => {
      if (event.projectId === this.snapshot?.project.meta.id)
        this.typstPreviewStatus[event.path] = event;
    });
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
      });
    void this.refreshRecents();
    return () => {
      connected = false;
      offProject();
      offNote();
      offIndex();
      offUpgraded();
      this.graphRequest++;
      this.indexRequests.clear();
      offDiagnostics();
      offShowDocument();
      offPreview();
    };
  }

  private acceptSnapshot(snapshot: ProjectSnapshot | null) {
    const previous = this.snapshot;
    const switched =
      previous?.project.meta.id !== snapshot?.project.meta.id ||
      previous?.path !== snapshot?.path;
    let sourcesChanged = switched;
    if (switched) {
      this.persistLayout();
      const layout = snapshot && loadWorkspaceLayout(snapshot);
      this.generation++;
      this.left = layout?.left ?? emptyPane();
      this.right = layout?.right ?? null;
      this.focusedPane = layout?.focusedPane ?? 'left';
      this.splitRatio = layout?.splitRatio ?? 0.5;
      this.draggedTab = null;
      this.pdfJumpTargets = {};
      this.semanticIndices = {};
      this.indexRequests.clear();
      this.citationGraph = null;
      this.pendingConflicts = [];
      this.resolvingConflict = false;
      this.noteExternalUpdates = {};
      this.typstDiagnostics = {};
      this.typstPreviewStatus = {};
      this.typstJumpTargets = {};
      this.typstDiagnosticsOpenNonce = {};
      this.typstExporting = {};
      this.typstEditors.clear();
      this.pendingTypstDrafts.clear();
      this.pendingTypstRemaps = [];
    } else if (snapshot && previous) {
      this.applyMatchingTypstRemaps(previous, snapshot);
      this.closeRemovedTabs(previous, snapshot);
      const sources = new Map(
        snapshot.project.sources.map((source) => [source.id, source]),
      );
      sourcesChanged =
        previous.project.sources.length !== snapshot.project.sources.length;
      for (const before of previous.project.sources) {
        const after = sources.get(before.id);
        if (!after || !sameCitationFields(before, after)) sourcesChanged = true;
        if (
          !after ||
          before.pdfPath !== after.pdfPath ||
          before.pdfSha256 !== after.pdfSha256
        ) {
          delete this.semanticIndices[before.id];
          this.indexRequests.delete(before.id);
        }
      }
    }
    this.snapshot = snapshot;
    if (snapshot && sourcesChanged) void this.refreshCitationGraph();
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
    for (const pane of [this.left, this.right]) {
      if (!pane) continue;
      for (const tab of pane.tabs) {
        if (!('filePath' in tab)) continue;
        const mapped = remapTypstPath(tab.filePath, from, to);
        if (!mapped) continue;
        const oldId = tab.id;
        tab.filePath = mapped;
        const newId = tabId(tab);
        tab.id = newId;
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
          `pdf:${id}`,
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
    for (const pane of [this.left, this.right]) {
      if (!pane) continue;
      for (const tab of [...pane.tabs]) {
        if (before.has(tab.id) && !after.has(tab.id)) {
          this.detachTab(pane, tab.id);
          removed = true;
        }
      }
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
    if (removed) this.persistLayout();
  }

  private persistLayout() {
    const projectId = this.snapshot?.project.meta.id;
    if (projectId)
      saveWorkspaceLayout(
        projectId,
        this.left,
        this.right,
        this.focusedPane,
        this.splitRatio,
      );
  }

  focusPane(pane: PaneId) {
    if (this.focusedPane === pane) return;
    this.focusedPane = pane;
    this.persistLayout();
  }

  setSplitRatio(ratio: number) {
    const clamped = clampSplitRatio(ratio);
    if (this.splitRatio === clamped) return;
    this.splitRatio = clamped;
    this.persistLayout();
  }

  async refreshRecents() {
    const request = ++this.recentRequest;
    await this.run(async () => {
      const projects = await window.maple.projects.listRecent();
      if (this.recentRequest === request) this.recentProjects = projects;
    });
  }

  async closeProject() {
    await this.changeProject(async () => {
      await window.maple.projects.close();
      return undefined;
    });
  }

  async changeProject(
    action: () => Promise<ProjectSnapshot | null | undefined>,
  ) {
    if (
      this.loading ||
      !this.confirmClose([...this.left.tabs, ...(this.right?.tabs ?? [])])
    )
      return false;
    this.loading = true;
    this.error = null;
    try {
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
    const pane = this[paneId];
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (!pane || !tab) return;
    if (pin) tab.preview = false;
    pane.activeId = id;
    this.focusedPane = paneId;
    this.persistLayout();
  }

  openTab(
    tab: Tab,
    options: {
      target?: 'focused' | 'sibling' | PaneId;
      preview?: boolean;
    } = {},
  ) {
    const id = tabId(tab);
    const existing = this.left.tabs.some((entry) => entry.id === id)
      ? 'left'
      : this.right?.tabs.some((entry) => entry.id === id)
        ? 'right'
        : undefined;
    const target =
      options.target === 'sibling'
        ? siblingPane(this.focusedPane)
        : options.target === 'left' || options.target === 'right'
          ? options.target
          : options.target === 'focused'
            ? this.focusedPane
            : (existing ?? this.focusedPane);
    if (existing) {
      if (existing !== target) this.moveTab(id, target);
      this.activate(target, id, !options.preview);
      return id;
    }
    const pane = this.ensurePane(target);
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
    this.activate(target, id);
    return id;
  }

  private ensurePane(pane: PaneId) {
    if (pane === 'left') return this.left;
    this.right ??= emptyPane();
    return this.right;
  }

  splitRight() {
    this.ensurePane('right');
    this.focusedPane = 'right';
    this.persistLayout();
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

  moveTab(id: string, target: PaneId) {
    if (this[target]?.tabs.some((tab) => tab.id === id))
      return this.activate(target, id);
    const origin = this[siblingPane(target)];
    const tab = origin && this.detachTab(origin, id);
    if (!tab) return;
    tab.preview = false;
    this.ensurePane(target).tabs.push(tab);
    this.activate(target, id);
  }

  private confirmClose(tabs: OpenTab[]) {
    return (
      !tabs.some(({ dirty }) => dirty) ||
      window.confirm('Close tabs with unsaved changes?')
    );
  }

  closeTab(paneId: PaneId, id: string) {
    const pane = this[paneId];
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (pane && tab && this.confirmClose([tab])) {
      this.detachTab(pane, id);
      this.persistLayout();
    }
  }

  closeOthers(paneId: PaneId) {
    const pane = this[paneId];
    if (!pane?.activeId) return;
    const others = pane.tabs.filter((tab) => tab.id !== pane.activeId);
    if (this.confirmClose(others)) {
      pane.tabs = pane.tabs.filter((tab) => tab.id === pane.activeId);
      this.persistLayout();
    }
  }

  closePane(paneId: PaneId) {
    if (!this.right || !this.confirmClose(this[paneId]?.tabs ?? [])) return;
    if (paneId === 'left') this.left = this.right;
    this.right = null;
    this.focusedPane = 'left';
    this.splitRatio = 0.5;
    this.persistLayout();
  }

  setTabDirty(tab: Tab | string, dirty: boolean) {
    const id = typeof tab === 'string' ? tab : tabId(tab);
    for (const pane of [this.left, this.right]) {
      const entry = pane?.tabs.find((item) => item.id === id);
      if (entry) {
        entry.dirty = dirty;
        if (dirty) entry.preview = false;
      }
    }
  }

  openSource(source: SourceItem, preview = false) {
    return this.openTab(
      { kind: source.pdfPath ? 'pdf' : 'source', sourceId: source.id },
      { preview },
    );
  }

  jumpToHighlight(
    sourceId: string,
    page: number,
    highlightId?: string,
    target: 'sibling' | 'focused' = 'sibling',
  ) {
    this.jumpToLocation(sourceId, { page, highlightId }, target);
  }

  jumpToLocation(
    sourceId: string,
    location: { page: number; y?: number; highlightId?: string },
    target: 'sibling' | 'focused' = 'sibling',
  ) {
    this.openTab({ kind: 'pdf', sourceId }, { target });
    this.pdfJumpTargets[sourceId] = { ...location, nonce: ++this.nonce };
  }

  ensureSemanticIndex(sourceId: string) {
    if (Object.hasOwn(this.semanticIndices, sourceId)) return;
    if (this.indexRequests.has(sourceId))
      return this.indexRequests.get(sourceId);
    const request = window.maple.semantic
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
      const graph = await window.maple.semantic.getCitationGraph();
      if (request === this.graphRequest && generation === this.generation)
        this.citationGraph = graph;
    } catch {
      // Keep the last graph while the semantic service is unavailable.
    }
  }

  private acceptPdfImports(
    results: PdfImportResult[],
    collectionId?: string,
    openSingle = true,
  ) {
    let imported = 0;
    for (const result of results) {
      if (result.status === 'conflict') {
        this.pendingConflicts.push({
          path: result.localPdfPath,
          match: result.match,
          existingSource: result.existingSource,
          collectionId,
        });
      } else {
        if (result.status === 'imported') imported++;
        else this.notify('PDF upgraded in place', 'success');
        if (openSingle && results.length === 1) this.openSource(result.source);
      }
    }
    if (imported > 1) this.notify(`Imported ${imported} PDFs`, 'success');
  }

  async importPdfPaths(
    paths: string[],
    options?: { collectionId?: string; openSingle?: boolean },
  ) {
    if (!paths.length || !this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const results = await window.maple.sources.importPdfPaths(paths, {
        collectionId: options?.collectionId,
      });
      if (generation === this.generation)
        this.acceptPdfImports(
          results,
          options?.collectionId,
          paths.length === 1 && options?.openSingle !== false,
        );
    });
  }

  async importPdfsDialog(collectionId?: string) {
    if (!this.snapshot || this.loading) return;
    const generation = this.generation;
    await this.run(async () => {
      const results = await window.maple.sources.importPdfs(collectionId);
      if (generation === this.generation)
        this.acceptPdfImports(results, collectionId);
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
        window.maple.sources.importPdfPaths(
          [conflict.path],
          action === 'upgrade'
            ? { replaceSourceId: conflict.existingSource.id }
            : { collectionId: conflict.collectionId, forceDuplicate: true },
        ),
      );
      if (results && generation === this.generation) {
        this.pendingConflicts.shift();
        this.acceptPdfImports(results, conflict.collectionId);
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
    const added = await this.run(() => window.maple.sources.add(fields));
    if (!added || generation !== this.generation) return null;
    void window.maple.sources.consolidate(added.id).catch(() => {});
    this.notify('Added reference to project', 'success');
    return added;
  }

  async openLinkedNote(sourceId: string) {
    const generation = this.generation;
    const target = siblingPane(this.focusedPane);
    const note = await this.run(() =>
      window.maple.sources.ensureLinkedNote(sourceId),
    );
    if (note && generation === this.generation)
      this.openTab({ kind: 'note', notePath: note.path }, { target });
  }

  get hasTypstPreview() {
    return (
      this.left.tabs.some((tab) => tab.kind === 'typst-preview') ||
      this.right?.tabs.some((tab) => tab.kind === 'typst-preview')
    );
  }

  openTypstPreview(filePath: string) {
    this.openTab({ kind: 'typst-preview', filePath }, { target: 'sibling' });
  }

  private openTypstSource(filePath: string, target?: 'sibling' | PaneId) {
    const tab = { kind: 'typst', filePath } as const;
    const id = tabId(tab);
    const existing =
      this.left.tabs.some((entry) => entry.id === id) ||
      this.right?.tabs.some((entry) => entry.id === id);
    this.openTab(tab, existing ? {} : { target });
  }

  jumpToTypst(
    filePath: string,
    line: number,
    column?: number,
    target?: PaneId,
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
    return [...this.left.tabs, ...(this.right?.tabs ?? [])].filter(
      (tab) =>
        tab.kind === 'typst' &&
        tab.dirty &&
        isTypstPathInside(tab.filePath, targetPath),
    );
  }

  openTypstAsset(filePath: string, preview = false) {
    if (isTypstImageAsset(filePath)) {
      this.openTab({ kind: 'typst-asset', filePath }, { preview });
    } else {
      void this.run(() => window.maple.typst.openExternal(filePath));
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
      await window.maple.typst.move(from, to);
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
      await window.maple.typst.delete(targetPath);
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
      const imported = await window.maple.typst.importPaths(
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
      const imported = await window.maple.typst.importFiles(targetFolder);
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
      const result = await window.maple.typst.exportPdf(path);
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
