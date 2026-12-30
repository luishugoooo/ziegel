import { isMac } from '@ziegel/editor/core';
import { sourceAttachment } from '@ziegel/shared';
import { tick } from 'svelte';
import type {
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from '../../../../shared/ipc';
import { isTypstImageAsset, remapTypstPath } from '../typst-tree';
import { chromeViewKey, readViewState } from '../view-state';
import {
  collectFailedTabFlushes,
  createEmptyPane,
  equalizeAdjacentPanes,
  equalizeAllPanes,
  hasUnsavedTabChanges,
  insertPaneWeight,
  loadWorkspaceLayout,
  maxPanesForWidth,
  type OpenTab,
  type OpenTabOptions,
  type Pane,
  type PaneId,
  removePaneWeight,
  reorderTabIndex,
  resizeAdjacentPanes,
  resolveOpenTabTarget,
  saveWorkspaceLayout,
  type Tab,
  tabId,
} from '../workspace-layout';

import type { WorkspaceStore } from './workspace.svelte';

const chromeState = readViewState(chromeViewKey);

import type { ReaderJumpLocation } from './workbench.svelte';

export type TabJump =
  | { kind: 'reader'; location: ReaderJumpLocation }
  | { kind: 'note'; highlightId: string; occurrence?: number }
  | { kind: 'typst'; line: number; column?: number };

export interface TabHandle {
  flush?: () => Promise<boolean>;
  openFind?: () => boolean;
  insertTable?: () => boolean;
  jump?: (target: TabJump) => void;
  format?: (save: boolean) => Promise<void>;
  diagnostics?: () => void;
  appendMarkdown?: (block: string) => void;
  updateNote?: (content: string) => void;
  updateTypst?: (content: string) => void;
  discard?: () => void;
}

type QueuedAction = Pick<
  TabHandle,
  'appendMarkdown' | 'jump' | 'diagnostics' | 'updateNote' | 'updateTypst'
>;
type Action = keyof QueuedAction;

export class TabHandles {
  private handles = new Map<string, TabHandle>();
  private pending = new Map<string, Map<Action, (handle: TabHandle) => void>>();

  get(id: string) {
    return this.handles.get(id);
  }

  register(id: string, handle: TabHandle) {
    this.handles.set(id, handle);
    const queued = this.pending.get(id);
    for (const [action, invoke] of queued ?? []) {
      if (!handle[action]) continue;
      queued?.delete(action);
      invoke(handle);
    }
    if (!queued?.size) this.pending.delete(id);
    return () => {
      if (this.handles.get(id) === handle) this.handles.delete(id);
    };
  }

  dispatch<K extends Action>(
    id: string,
    action: K,
    ...args: Parameters<NonNullable<QueuedAction[K]>>
  ) {
    const invoke = (handle: TabHandle) => {
      const callback = handle[action] as
        | ((...values: typeof args) => void)
        | undefined;
      callback?.(...args);
    };
    const handle = this.handles.get(id);
    if (handle?.[action]) {
      invoke(handle);
      return;
    }
    const queued = this.pending.get(id) ?? new Map();
    const previous = action === 'appendMarkdown' && queued.get(action);
    queued.set(
      action,
      previous
        ? (handle: TabHandle) => {
            previous(handle);
            invoke(handle);
          }
        : invoke,
    );
    this.pending.set(id, queued);
  }

  retain(ids: Set<string>) {
    for (const id of this.pending.keys()) {
      if (!ids.has(id)) this.pending.delete(id);
    }
  }

  clear() {
    this.handles.clear();
    this.pending.clear();
  }
}

export class LayoutStore {
  constructor(private readonly workspace: WorkspaceStore) {}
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
  workbenchWidth = $state(0);
  draggedTab = $state<string | null>(null);
  readonly handles = new TabHandles();
  private mountedTabIds = $state<string[]>([]);
  private closedTabs: { tab: Tab; paneId: PaneId; index: number }[] = [];
  private nextPaneSeq = 2;
  get maxPanes() {
    return maxPanesForWidth(this.workbenchWidth);
  }

  showSidebarMeta = $derived(this.sidebarWidth >= 280);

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
   * panes never moves mounted iframe/editor DOM nodes. Inactive restored tabs
   * stay unmounted until first activation to avoid startup storms.
   */
  get mountedTabs(): OpenTab[] {
    const byId = new Map<string, OpenTab>();
    for (const pane of this.panes) {
      for (const tab of pane.tabs) byId.set(tab.instanceId, tab);
    }
    const ordered: OpenTab[] = [];
    for (const id of this.mountedTabIds) {
      const tab = byId.get(id);
      if (tab) {
        ordered.push(tab);
        byId.delete(id);
      }
    }
    for (const pane of this.panes) {
      const active = pane.tabs.find((tab) => tab.id === pane.activeId);
      if (active && byId.has(active.instanceId)) {
        ordered.push(active);
        byId.delete(active.instanceId);
      }
    }
    return ordered;
  }

  isTabMounted(instanceId: string): boolean {
    if (this.mountedTabIds.includes(instanceId)) return true;
    return this.panes.some((pane) => {
      const active = pane.tabs.find((tab) => tab.id === pane.activeId);
      return active?.instanceId === instanceId;
    });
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

  remapNotePath(from: string, to: string) {
    if (from === to) return;
    for (const { tab } of this.closedTabs) {
      if (tab.kind === 'note' && tab.notePath === from) tab.notePath = to;
    }
    let changed = false;
    for (const pane of this.panes) {
      for (const tab of pane.tabs) {
        if (tab.kind !== 'note' || tab.notePath !== from) continue;
        const oldId = tab.id;
        tab.notePath = to;
        const newId = tabId(tab);
        tab.id = newId;
        if (pane.activeId === oldId) pane.activeId = newId;
        if (this.draggedTab === oldId) this.draggedTab = newId;
        changed = true;
      }
    }
    if (changed) this.persistLayout();
  }

  remapTypstTabs(from: string, to: string) {
    for (const { tab } of this.closedTabs) {
      if ('filePath' in tab)
        tab.filePath = remapTypstPath(tab.filePath, from, to) ?? tab.filePath;
    }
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
        if (pane.activeId === oldId) pane.activeId = newId;
        if (this.draggedTab === oldId) this.draggedTab = newId;
        changed = true;
      }
    }
    if (changed) this.persistLayout();
  }

  closeRemovedTabs(
    previous: WorkspaceSnapshot,
    next: WorkspaceSnapshot,
    delta?: WorkspaceChangeEvent,
  ) {
    const hasOpenTabs = this.panes.some((pane) => pane.tabs.length > 0);
    if (!hasOpenTabs && !this.closedTabs.length) return;
    const trackedTabs: Tab[] = [
      ...this.allTabs,
      ...this.closedTabs.map(({ tab }) => tab),
    ];
    const staleReaders = trackedTabs.filter((tab) => {
      if (tab.kind !== 'reader' || !tab.attachmentSha256) return false;
      const source = next.workspace.sources.find(
        (item) => item.id === tab.sourceId,
      );
      return !source || !sourceAttachment(source, tab.attachmentSha256);
    });
    let removedIds: Set<string>;
    if (delta) {
      const deletedSources = delta.deletedSourceIds;
      const deletedNotes = delta.deletedNotePaths;
      if (
        !staleReaders.length &&
        !deletedSources?.length &&
        !deletedNotes?.length &&
        !delta.typstChanged
      ) {
        return;
      }
      removedIds = new Set<string>();
      for (const id of deletedSources ?? []) {
        removedIds.add(`reader:${id}`);
        removedIds.add(`source:${id}`);
        removedIds.add(`paper-graph:${id}`);
      }
      for (const path of deletedNotes ?? []) {
        removedIds.add(`note:${path}`);
      }
      if (delta.typstChanged) {
        const nextTypstFiles = new Set(next.typstFiles.map(({ path }) => path));
        for (const { path } of previous.typstFiles) {
          if (!nextTypstFiles.has(path)) {
            removedIds.add(`typst:${path}`);
            removedIds.add(`typst-preview:${path}`);
          }
        }
        const nextTypstAssets = new Set(
          (next.typstAssets ?? [])
            .filter(({ path }) => isTypstImageAsset(path))
            .map(({ path }) => path),
        );
        for (const { path } of previous.typstAssets ?? []) {
          if (isTypstImageAsset(path) && !nextTypstAssets.has(path)) {
            removedIds.add(`typst-asset:${path}`);
          }
        }
      }
      if (removedIds.size === 0 && !staleReaders.length) return;
    } else {
      const knownTabs = (snapshot: WorkspaceSnapshot) =>
        new Set([
          ...snapshot.workspace.sources.flatMap(({ id }) => [
            `reader:${id}`,
            `source:${id}`,
            `paper-graph:${id}`,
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
      removedIds = new Set<string>();
      for (const id of before) {
        if (!after.has(id)) removedIds.add(id);
      }
      if (removedIds.size === 0 && !staleReaders.length) return;
    }
    for (const tab of staleReaders) removedIds.add(tabId(tab));
    this.closedTabs = this.closedTabs.filter(
      ({ tab }) => !removedIds.has(tabId(tab)),
    );
    let removed = false;
    for (const pane of [...this.panes]) {
      let emptied = false;
      for (const tab of [...pane.tabs]) {
        if (removedIds.has(tab.id)) {
          this.handles.get(tab.instanceId)?.discard?.();
          this.detachTab(pane, tab.id);
          removed = true;
          if (pane.tabs.length === 0) emptied = true;
        }
      }
      if (emptied) this.pruneEmptyPane(pane.id);
    }
    if (removed) {
      this.syncMountedTabIds();
      this.persistLayout();
    }
  }

  private activeInstanceIds(): string[] {
    const ids: string[] = [];
    for (const pane of this.panes) {
      const active = pane.tabs.find((tab) => tab.id === pane.activeId);
      if (active) ids.push(active.instanceId);
    }
    return ids;
  }

  private ensureActiveMounted() {
    const activeIds = this.activeInstanceIds();
    let changed = false;
    const next = [...this.mountedTabIds];
    for (const id of activeIds) {
      if (!next.includes(id)) {
        next.push(id);
        changed = true;
      }
    }
    if (changed) this.mountedTabIds = next;
  }

  private syncMountedTabIds() {
    const allIds = new Set(
      this.panes.flatMap((pane) => pane.tabs.map((tab) => tab.instanceId)),
    );
    const kept = this.mountedTabIds.filter((id) => allIds.has(id));
    const keptSet = new Set(kept);
    for (const id of this.activeInstanceIds()) {
      if (!keptSet.has(id)) {
        kept.push(id);
        keptSet.add(id);
      }
    }
    this.mountedTabIds = kept;
    this.handles.retain(allIds);
  }

  private requestPaneFocus(paneId: PaneId) {
    const generation = this.workspace.generation;
    void tick().then(() => {
      if (
        this.workspace.generation !== generation ||
        this.focusedPaneId !== paneId
      )
        return;
      const pane = this.getPane(paneId);
      if (!pane) return;
      const target = document.getElementById(
        pane.activeId ? `panel-${pane.activeId}` : `empty-pane-${pane.id}`,
      );
      if (target && !target.contains(document.activeElement))
        target.focus({ preventScroll: true });
    });
  }

  private persistTimer: ReturnType<typeof setTimeout> | undefined;

  private persistLayout() {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (workspaceId)
      saveWorkspaceLayout(workspaceId, this.panes, this.focusedPaneId);
  }

  private persistLayoutDebounced() {
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistLayout();
    }, 150);
  }

  flushPersistLayout() {
    if (this.persistTimer !== undefined) {
      this.persistLayout();
    }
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
    this.persistLayoutDebounced();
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
    this.persistLayoutDebounced();
  }

  resizeSplitter(splitterIndex: number, deltaPx: number) {
    const nextWeights = resizeAdjacentPanes(
      this.panes.map((pane) => pane.weight),
      splitterIndex,
      this.workbenchWidth,
      deltaPx,
    );
    this.applyWeights(nextWeights);
    this.persistLayoutDebounced();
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

  activate(paneId: PaneId, id: string, pin = false, focus = true) {
    const pane = this.getPane(paneId);
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (!pane || !tab) return;
    if (pin) tab.preview = false;
    pane.activeId = id;
    this.ensureActiveMounted();
    if (focus) this.focusedPaneId = paneId;
    this.persistLayoutDebounced();
  }

  revealTabInPane(paneId: PaneId, id: string) {
    this.activate(paneId, id, false, false);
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
    if (tab.kind === 'reader' && !tab.attachmentSha256) {
      const hash = this.workspace.sourcesById.get(tab.sourceId)?.attachments[0]
        ?.sha256;
      if (hash) tab = { ...tab, attachmentSha256: hash };
    }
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
    const shouldFocus = options.focus !== false;
    const targetId = plan.split
      ? (this.splitRight(anchorPaneId, {
          silent: true,
          focus: shouldFocus,
        }) ?? anchorPaneId)
      : (plan.paneId ?? anchorPaneId);

    if (existing) {
      if (plan.move && existing.pane.id !== targetId) {
        this.moveTab(id, targetId, undefined, shouldFocus);
      }
      this.activate(targetId, id, !options.preview, shouldFocus);
      return id;
    }

    const pane = this.getPane(targetId) ?? this.focusedPane;
    const entry: OpenTab = {
      ...tab,
      id,
      instanceId: crypto.randomUUID(),
      dirty: false,
      preview: options.preview ?? false,
    };
    const previewIndex = entry.preview
      ? pane.tabs.findIndex((item) => item.preview && !item.dirty)
      : -1;
    if (previewIndex >= 0) pane.tabs.splice(previewIndex, 1, entry);
    else pane.tabs.splice(options.index ?? pane.tabs.length, 0, entry);
    this.syncMountedTabIds();
    this.activate(pane.id, id, false, shouldFocus);
    return id;
  }

  splitRight(
    fromPaneId = this.focusedPaneId,
    options: { silent?: boolean; focus?: boolean } = {},
  ): PaneId | null {
    if (!this.canSplit) {
      if (!options.silent) {
        this.workspace.notify('Not enough space for another pane', 'info');
      }
      return null;
    }
    const fromIndex = this.getPaneIndex(fromPaneId);
    const insertIndex =
      fromIndex >= 0 ? fromIndex + 1 : this.focusedPaneIndex + 1;
    const paneId = this.createPaneAt(insertIndex);
    if (options.focus !== false) {
      this.focusedPaneId = paneId;
      this.requestPaneFocus(paneId);
    }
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

  moveTab(
    id: string,
    targetPaneId: PaneId,
    targetIndex?: number,
    focus = true,
  ) {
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
      this.activate(target.id, id, false, focus);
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
    this.activate(target.id, id, false, focus);
  }

  moveTabToNewPane(id: string, anchorPaneId: PaneId, side: 'left' | 'right') {
    const origin = this.findTabLocation(id);
    if (!origin || !this.getPane(anchorPaneId)) return;
    if (!this.canEdgeSplitTab(id, anchorPaneId)) {
      if (origin.pane.id !== anchorPaneId || origin.pane.tabs.length > 1) {
        this.workspace.notify('Not enough space for another pane', 'info');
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

  registerTabHandle(id: string, handle: TabHandle) {
    return this.handles.register(id, handle);
  }

  registerTabSave(tab: Tab, flush: () => Promise<boolean>) {
    const id = this.findTabLocation(tabId(tab))?.tab.instanceId;
    return id ? this.registerTabHandle(id, { flush }) : () => {};
  }

  openTabFind() {
    const tab = this.activeTab;
    return tab
      ? (this.handles.get(tab.instanceId)?.openFind?.() ?? false)
      : false;
  }

  insertTabTable() {
    const tab = this.activeTab;
    return tab
      ? (this.handles.get(tab.instanceId)?.insertTable?.() ?? false)
      : false;
  }

  async flushWindowSaves() {
    const results = await Promise.allSettled(
      this.tabSavePromises(this.allTabs),
    );
    return (
      results.every(
        (result) => result.status === 'fulfilled' && result.value,
      ) && !this.allTabs.some(({ dirty }) => dirty)
    );
  }

  tabSavePromises(tabs: OpenTab[]) {
    return tabs.flatMap(({ instanceId }) => {
      const flush = this.handles.get(instanceId)?.flush;
      return flush ? [flush()] : [];
    });
  }

  flushTabSaves(tabs: OpenTab[]) {
    const saves = this.tabSavePromises(tabs);
    if (saves.length) return Promise.all(saves);
  }

  confirmClose(tabs: OpenTab[], failedSaves?: ReadonlySet<string>) {
    return (
      !hasUnsavedTabChanges(tabs, failedSaves) ||
      window.confirm('Close tabs with unsaved changes?')
    );
  }

  private async closeTabs(
    pane: Pane,
    tabs: OpenTab[],
    options: { keep?: OpenTab; nearest?: boolean; entirePane?: boolean } = {},
  ) {
    const failedSaves = await collectFailedTabFlushes(
      tabs,
      (instanceId) => this.handles.get(instanceId)?.flush,
    );
    if (this.getPane(pane.id) !== pane) return;
    if (options.keep && !pane.tabs.includes(options.keep)) return;
    if (
      options.entirePane &&
      (this.panes.length <= 1 || pane.tabs.some((tab) => !tabs.includes(tab)))
    )
      return;
    const closing = options.entirePane
      ? pane.tabs
      : pane.tabs.filter((tab) => tabs.includes(tab));
    if (!this.confirmClose(closing, failedSaves)) return;
    // Account for earlier removals so undoing a bulk close preserves tab order.
    closing.forEach((tab, offset) => {
      this.closedTabs.push({
        tab: { ...tab },
        paneId: pane.id,
        index: pane.tabs.indexOf(tab) - offset,
      });
    });
    this.closedTabs = this.closedTabs.slice(-50);
    if (options.entirePane) this.removePaneAt(this.getPaneIndex(pane.id));
    else {
      const activeIndex = pane.tabs.findIndex(({ id }) => id === pane.activeId);
      pane.tabs = pane.tabs.filter((tab) => !closing.includes(tab));
      if (options.keep) pane.activeId = options.keep.id;
      else if (!pane.tabs.some(({ id }) => id === pane.activeId)) {
        const lastIndex = pane.tabs.length - 1;
        pane.activeId =
          pane.tabs[
            options.nearest ? Math.min(activeIndex, lastIndex) : lastIndex
          ]?.id ?? null;
      }
      if (!pane.tabs.length && !this.pruneEmptyPane(pane.id))
        this.requestPaneFocus(pane.id);
    }
    this.syncMountedTabIds();
    this.persistLayout();
  }

  reopenClosedTab() {
    while (this.closedTabs.length) {
      const entry = this.closedTabs.pop();
      if (!entry || this.findTabLocation(tabId(entry.tab))) continue;
      const pane = this.getPane(entry.paneId);
      this.openTab(entry.tab, {
        target: pane?.id,
        index: pane ? entry.index : undefined,
      });
      return;
    }
  }

  closeTab(paneId: PaneId, id: string) {
    const pane = this.getPane(paneId);
    const tab = pane?.tabs.find((entry) => entry.id === id);
    if (pane && tab) return this.closeTabs(pane, [tab], { nearest: true });
  }

  closeActiveOrPane(paneId = this.focusedPaneId) {
    const pane = this.getPane(paneId);
    if (!pane) return;
    if (pane.activeId) return this.closeTab(paneId, pane.activeId);
    return this.closePane(paneId);
  }

  closeOthers(paneId: PaneId, keepTabId?: string) {
    const pane = this.getPane(paneId);
    const keep = pane?.tabs.find(
      ({ id }) => id === (keepTabId ?? pane.activeId),
    );
    if (pane && keep && pane.tabs.length > 1)
      return this.closeTabs(
        pane,
        pane.tabs.filter((tab) => tab !== keep),
        { keep },
      );
  }

  closeTabsToRight(paneId: PaneId, id: string) {
    const pane = this.getPane(paneId);
    if (!pane) return;
    const index = pane.tabs.findIndex((tab) => tab.id === id);
    if (index >= 0 && index < pane.tabs.length - 1)
      return this.closeTabs(pane, pane.tabs.slice(index + 1));
  }

  closeAllTabs(paneId: PaneId) {
    const pane = this.getPane(paneId);
    if (pane?.tabs.length) return this.closeTabs(pane, [...pane.tabs]);
  }

  closePane(paneId: PaneId) {
    const pane = this.getPane(paneId);
    if (pane && this.panes.length > 1)
      return this.closeTabs(pane, [...pane.tabs], { entirePane: true });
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

  private fileMutations = new Map<string, Promise<void>>();

  currentFilePath(instanceId: string) {
    const tab = this.allTabs.find((entry) => entry.instanceId === instanceId);
    if (tab?.kind === 'note') return tab.notePath;
    return tab?.kind === 'typst' ? tab.filePath : undefined;
  }

  fileMutation(instanceId: string) {
    return this.fileMutations.get(instanceId);
  }

  async mutateFiles<T>(
    tabs: OpenTab[],
    mutation: () => Promise<T>,
    saveFirst = true,
  ): Promise<T> {
    const ids = tabs.map(({ instanceId }) => instanceId);
    // Disk writes started during a move wait for the tab to receive its new path.
    // Wait for earlier moves and any in-flight save before claiming these tabs.
    for (;;) {
      const earlier = ids.flatMap((id) => {
        const pending = this.fileMutations.get(id);
        return pending ? [pending] : [];
      });
      if (earlier.length) {
        await Promise.all(earlier);
        continue;
      }
      if (saveFirst && (await this.flushTabSaves(tabs))?.includes(false))
        throw new Error('Could not save an open file before moving.');
      if (!ids.some((id) => this.fileMutations.has(id))) break;
    }
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
      resolve = complete;
    });
    for (const id of ids) this.fileMutations.set(id, promise);
    try {
      return await mutation();
    } finally {
      for (const id of ids) this.fileMutations.delete(id);
      resolve();
    }
  }

  async flushEditor(path: string): Promise<void> {
    const tab =
      this.findTabLocation(`note:${path}`)?.tab ??
      this.findTabLocation(`typst:${path}`)?.tab;
    if (tab) await this.handles.get(tab.instanceId)?.flush?.();
  }

  reset(snapshot: WorkspaceSnapshot | null, includeGraph: boolean) {
    this.persistLayout();
    this.closedTabs = [];
    const saved = snapshot && loadWorkspaceLayout(snapshot, { includeGraph });
    this.panes = saved?.panes ?? [createEmptyPane('pane-1', 1)];
    this.focusedPaneId = saved?.focusedPaneId ?? this.panes[0].id;
    this.nextPaneSeq = saved?.nextPaneSeq ?? 2;
    this.mountedTabIds = this.activeInstanceIds();
    this.draggedTab = null;
    this.handles.clear();
  }

  closeGraphTabs() {
    this.closedTabs = this.closedTabs.filter(({ tab }) => tab.kind !== 'graph');
    for (const pane of [...this.panes]) {
      if (!pane.tabs.some((tab) => tab.kind === 'graph')) continue;
      this.detachTab(pane, 'graph');
      this.pruneEmptyPane(pane.id);
    }
    this.syncMountedTabIds();
    this.persistLayout();
  }
}
