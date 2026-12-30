import { sourceAttachments } from '@ziegel/shared';
import type { WorkspaceSnapshot } from '../../../shared/ipc';
import { isTypstImageAsset } from './typst-tree';

export const MIN_PANE_WIDTH = 320;
export const SPLITTER_WIDTH = 1;
export const TAB_DRAG_MIME = 'application/x-ziegel-tab';

export type PaneId = string;

export type Tab =
  | { kind: 'reader' | 'source'; sourceId: string; attachmentSha256?: string }
  | { kind: 'note'; notePath: string }
  | { kind: 'typst' | 'typst-preview' | 'typst-asset'; filePath: string }
  | { kind: 'library' }
  | { kind: 'graph' }
  | { kind: 'paper-graph'; sourceId: string };

export type OpenTab = Tab & {
  id: string;
  instanceId: string;
  preview: boolean;
  dirty: boolean;
};

export interface Pane {
  id: PaneId;
  tabs: OpenTab[];
  activeId: string | null;
  weight: number;
}

export function readerId(id: string, hash?: string) {
  return hash ? `reader:${id}:${hash}` : `reader:${id}`;
}

export function tabId(tab: Tab) {
  if (tab.kind === 'reader' && tab.attachmentSha256)
    return readerId(tab.sourceId, tab.attachmentSha256);
  if ('sourceId' in tab) return `${tab.kind}:${tab.sourceId}`;
  if ('notePath' in tab) return `note:${tab.notePath}`;
  if ('filePath' in tab) return `${tab.kind}:${tab.filePath}`;
  return tab.kind;
}

export function createEmptyPane(id: PaneId, weight = 1): Pane {
  return { id, tabs: [], activeId: null, weight };
}

export function maxPanesForWidth(
  containerWidth: number,
  minPaneWidth = MIN_PANE_WIDTH,
) {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return Infinity;
  return Math.max(
    1,
    Math.floor(
      (containerWidth + SPLITTER_WIDTH) / (minPaneWidth + SPLITTER_WIDTH),
    ),
  );
}

export function normalizePaneWeights(weights: number[]): number[] {
  const count = weights.length;
  if (count === 0) return [];
  const sanitized = weights.map((w) =>
    typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 1,
  );
  const total = sanitized.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return Array.from({ length: count }, () => 1 / count);
  return sanitized.map((w) => w / total);
}

export function computePaneWidths(
  weights: number[],
  containerWidth: number,
  minPaneWidth = MIN_PANE_WIDTH,
): number[] {
  const count = weights.length;
  if (count === 0) return [];
  const available = Math.max(0, containerWidth - (count - 1) * SPLITTER_WIDTH);
  if (count === 1) return [available];
  const normalized = normalizePaneWeights(weights);
  if (available <= 0) return Array.from({ length: count }, () => 0);

  if (available < count * minPaneWidth) {
    return normalized.map((w) => w * available);
  }

  const widths = normalized.map((w) => w * available);
  const clamped = new Set<number>();

  while (clamped.size < count) {
    let clampedThisPass = false;
    for (let i = 0; i < count; i++) {
      if (!clamped.has(i) && widths[i] < minPaneWidth) {
        widths[i] = minPaneWidth;
        clamped.add(i);
        clampedThisPass = true;
      }
    }
    if (!clampedThisPass) break;

    const remainingSpace = available - clamped.size * minPaneWidth;
    let freeWeightSum = 0;
    for (let i = 0; i < count; i++) {
      if (!clamped.has(i)) freeWeightSum += normalized[i];
    }
    for (let i = 0; i < count; i++) {
      if (!clamped.has(i)) {
        widths[i] =
          freeWeightSum > 0
            ? (normalized[i] / freeWeightSum) * remainingSpace
            : remainingSpace / (count - clamped.size);
      }
    }
  }

  return widths;
}

/**
 * Largest-remainder integer pixel widths summing to `Math.floor(available)`.
 * Guarantees every pane (including the trailing `1fr` remainder column) keeps
 * at least `minPaneWidth` whenever `available >= count * minPaneWidth`.
 */
export function computeRoundedPaneWidths(
  weights: number[],
  containerWidth: number,
  minPaneWidth = MIN_PANE_WIDTH,
): number[] {
  const exact = computePaneWidths(weights, containerWidth, minPaneWidth);
  const count = exact.length;
  if (count <= 1) return exact.map((w) => Math.floor(w));

  const targetTotal = Math.floor(exact.reduce((sum, w) => sum + w, 0));
  const floors = exact.map((w) => Math.floor(w));
  let remainder = targetTotal - floors.reduce((sum, w) => sum + w, 0);

  const byFraction = exact
    .map((w, index) => ({ index, frac: w - floors[index] }))
    .sort((a, b) => b.frac - a.frac);

  for (let i = 0; i < byFraction.length && remainder > 0; i++) {
    floors[byFraction[i].index] += 1;
    remainder -= 1;
  }

  return floors;
}

export function minAdjacentPaneWidth(
  combinedWidth: number,
  minPaneWidth = MIN_PANE_WIDTH,
) {
  return combinedWidth >= 2 * minPaneWidth
    ? minPaneWidth
    : Math.min(minPaneWidth, Math.max(80, combinedWidth * 0.2));
}

export function resizeAdjacentPanes(
  weights: number[],
  splitterIndex: number,
  containerWidth: number,
  deltaPx: number,
  minPaneWidth = MIN_PANE_WIDTH,
): number[] {
  const count = weights.length;
  if (splitterIndex < 0 || splitterIndex >= count - 1) {
    return normalizePaneWeights(weights);
  }
  const available = Math.max(0, containerWidth - (count - 1) * SPLITTER_WIDTH);
  if (available <= 0) return normalizePaneWeights(weights);

  const widths = computePaneWidths(weights, containerWidth, minPaneWidth);
  const left = widths[splitterIndex];
  const right = widths[splitterIndex + 1];
  const combined = left + right;
  if (combined <= 0) return normalizePaneWeights(weights);

  const minAllowed = minAdjacentPaneWidth(combined, minPaneWidth);
  const nextLeft = Math.max(
    minAllowed,
    Math.min(combined - minAllowed, left + deltaPx),
  );
  const nextRight = combined - nextLeft;

  const nextWidths = [...widths];
  nextWidths[splitterIndex] = nextLeft;
  nextWidths[splitterIndex + 1] = nextRight;
  return normalizePaneWeights(nextWidths);
}

export function equalizeAdjacentPanes(
  weights: number[],
  splitterIndex: number,
  containerWidth = 0,
  minPaneWidth = MIN_PANE_WIDTH,
): number[] {
  const count = weights.length;
  if (splitterIndex < 0 || splitterIndex >= count - 1) {
    return normalizePaneWeights(weights);
  }
  const base =
    containerWidth > 0
      ? computePaneWidths(weights, containerWidth, minPaneWidth)
      : normalizePaneWeights(weights);
  const avg = (base[splitterIndex] + base[splitterIndex + 1]) / 2;
  const next = [...base];
  next[splitterIndex] = avg;
  next[splitterIndex + 1] = avg;
  return normalizePaneWeights(next);
}

export function equalizeAllPanes(count: number): number[] {
  if (count <= 0) return [];
  return Array.from({ length: count }, () => 1 / count);
}

export function insertPaneWeight(
  weights: number[],
  insertIndex: number,
): number[] {
  const count = weights.length;
  if (count === 0) return [1];
  const clampedIndex = Math.max(0, Math.min(count, insertIndex));
  const normalized = normalizePaneWeights(weights);
  const scale = count / (count + 1);
  const next = normalized.map((w) => w * scale);
  next.splice(clampedIndex, 0, 1 / (count + 1));
  return normalizePaneWeights(next);
}

export function removePaneWeight(
  weights: number[],
  removeIndex: number,
): number[] {
  const count = weights.length;
  if (count <= 1) return count === 1 ? [1] : [];
  if (removeIndex < 0 || removeIndex >= count) {
    return normalizePaneWeights(weights);
  }
  const normalized = normalizePaneWeights(weights);
  const removed = normalized[removeIndex];
  const next = normalized.filter((_, i) => i !== removeIndex);
  const recipient = removeIndex > 0 ? removeIndex - 1 : 0;
  next[recipient] += removed;
  return normalizePaneWeights(next);
}

export function resolveSiblingPaneIndex(
  panesCount: number,
  focusedIndex: number,
): number | null {
  if (panesCount <= 1) return null;
  if (focusedIndex + 1 < panesCount) return focusedIndex + 1;
  return Math.max(0, focusedIndex - 1);
}

export type OpenTabTarget = 'focused' | 'sibling' | PaneId;

export interface OpenTabOptions {
  target?: OpenTabTarget;
  index?: number;
  preview?: boolean;
  fromPaneId?: PaneId;
  focus?: boolean;
}

export interface OpenTabPlan {
  paneId: PaneId | null;
  move: boolean;
  split: boolean;
}

export function resolveOpenTabTarget(
  panes: ReadonlyArray<{
    id: PaneId;
    tabs: ReadonlyArray<{ id: string }>;
    activeId: string | null;
  }>,
  focusedPaneId: PaneId,
  id: string,
  target?: OpenTabTarget,
): OpenTabPlan {
  if (panes.length === 0) {
    return { paneId: null, move: false, split: false };
  }
  const focusedIndex = Math.max(
    0,
    panes.findIndex((pane) => pane.id === focusedPaneId),
  );
  const focusedPane = panes[focusedIndex];

  let existingPaneId: PaneId | null = null;
  let existingIsActive = false;
  for (const pane of panes) {
    if (pane.tabs.some((tab) => tab.id === id)) {
      existingPaneId = pane.id;
      existingIsActive = pane.activeId === id;
      break;
    }
  }

  if (target === 'sibling') {
    if (existingPaneId && existingPaneId !== focusedPane.id) {
      return { paneId: existingPaneId, move: false, split: false };
    }
    if (
      existingPaneId === focusedPane.id &&
      (existingIsActive || focusedPane.tabs.length <= 1)
    ) {
      return { paneId: focusedPane.id, move: false, split: false };
    }
    if (!existingPaneId && focusedPane.tabs.length === 0) {
      return { paneId: focusedPane.id, move: false, split: false };
    }
    const siblingIndex = resolveSiblingPaneIndex(panes.length, focusedIndex);
    if (siblingIndex !== null) {
      return {
        paneId: panes[siblingIndex].id,
        move: existingPaneId !== null,
        split: false,
      };
    }
    return {
      paneId: null,
      move: existingPaneId !== null,
      split: true,
    };
  }

  if (
    target &&
    target !== 'focused' &&
    panes.some((pane) => pane.id === target)
  ) {
    return {
      paneId: target,
      move: existingPaneId !== null && existingPaneId !== target,
      split: false,
    };
  }

  return {
    paneId: existingPaneId ?? focusedPane.id,
    move: false,
    split: false,
  };
}

export function reorderTabIndex(
  fromIndex: number,
  targetIndex: number,
  length: number,
): number {
  const clampedTarget = Math.max(0, Math.min(length, targetIndex));
  const adjusted =
    clampedTarget > fromIndex ? clampedTarget - 1 : clampedTarget;
  return Math.max(0, Math.min(length - 1, adjusted));
}

interface PersistedPane {
  id: string;
  tabs: Array<Tab & { preview?: boolean }>;
  activeId: string | null;
  weight: number;
}

interface PersistedWorkspaceLayout {
  panes: PersistedPane[];
  focusedPaneId: PaneId;
}

function storageKey(workspaceId: string) {
  return `ziegel:workspace:v2:${workspaceId}`;
}

function persistPane(pane: Pane): PersistedPane {
  return {
    id: pane.id,
    tabs: pane.tabs.map(
      ({ id: _id, instanceId: _instanceId, dirty: _dirty, ...tab }) => tab,
    ),
    activeId: pane.activeId,
    weight: pane.weight,
  };
}

export function saveWorkspaceLayout(
  workspaceId: string,
  panes: Pane[],
  focusedPaneId: PaneId,
) {
  try {
    const layout: PersistedWorkspaceLayout = {
      panes: panes.map(persistPane),
      focusedPaneId,
    };
    localStorage.setItem(storageKey(workspaceId), JSON.stringify(layout));
  } catch {
    // The workspace remains usable when storage is unavailable.
  }
}

export interface LoadedWorkspaceLayout {
  panes: Pane[];
  focusedPaneId: PaneId;
  nextPaneSeq: number;
}

export function loadWorkspaceLayout(
  snapshot: WorkspaceSnapshot,
  options?: { includeGraph?: boolean },
): LoadedWorkspaceLayout | undefined {
  try {
    const stored = localStorage.getItem(storageKey(snapshot.workspace.meta.id));
    if (!stored) return;
    const layout = JSON.parse(stored) as PersistedWorkspaceLayout | null;
    if (!layout || typeof layout !== 'object' || !Array.isArray(layout.panes)) {
      return;
    }

    const available: Tab[] = [
      { kind: 'library' },
      ...(options?.includeGraph === false ? [] : [{ kind: 'graph' as const }]),
      ...snapshot.workspace.sources.flatMap<Tab>((source) => [
        ...sourceAttachments(source).map<Tab>((file) => ({
          kind: 'reader',
          sourceId: source.id,
          attachmentSha256: file.sha256,
        })),
        { kind: 'reader', sourceId: source.id },
        { kind: 'source', sourceId: source.id },
        { kind: 'paper-graph', sourceId: source.id },
      ]),
      ...snapshot.notes.map<Tab>(({ path }) => ({
        kind: 'note',
        notePath: path,
      })),
      ...snapshot.typstFiles.flatMap<Tab>(({ path }) => [
        { kind: 'typst', filePath: path },
        { kind: 'typst-preview', filePath: path },
      ]),
      ...(snapshot.typstAssets ?? [])
        .filter(({ path }) => isTypstImageAsset(path))
        .map<Tab>(({ path }) => ({ kind: 'typst-asset', filePath: path })),
    ];
    const tabsById = new Map(available.map((tab) => [tabId(tab), tab]));
    const seen = new Set<string>();

    function restoreTabs(saved?: PersistedPane | null) {
      const tabs: OpenTab[] = [];
      if (Array.isArray(saved?.tabs)) {
        for (const entry of saved.tabs) {
          if (!entry || typeof entry !== 'object') continue;
          if (
            ('sourceId' in entry && typeof entry.sourceId !== 'string') ||
            ('notePath' in entry && typeof entry.notePath !== 'string') ||
            ('filePath' in entry && typeof entry.filePath !== 'string')
          )
            continue;
          const id = tabId(entry);
          const tab = tabsById.get(id);
          if (!tab || tab.kind !== entry.kind || seen.has(id)) continue;
          seen.add(id);
          tabs.push({
            ...tab,
            id,
            instanceId: crypto.randomUUID(),
            preview: entry.preview === true,
            dirty: false,
          });
        }
      }
      const activeId =
        typeof saved?.activeId === 'string' ? saved.activeId : undefined;
      return {
        tabs,
        activeId:
          tabs.find(({ id }) => id === activeId)?.id ?? tabs[0]?.id ?? null,
      };
    }

    const candidates = layout.panes.map((entry, index) => {
      const hadSavedTabs = Array.isArray(entry?.tabs) && entry.tabs.length > 0;
      const restored = restoreTabs(entry);
      return {
        savedId:
          typeof entry?.id === 'string' && entry.id
            ? entry.id
            : `pane-${index + 1}`,
        weight:
          typeof entry?.weight === 'number' &&
          Number.isFinite(entry.weight) &&
          entry.weight > 0
            ? entry.weight
            : 1,
        hadSavedTabs,
        ...restored,
      };
    });

    // Keep panes with surviving tabs and intentionally saved empty splits;
    // prune panes whose saved tabs were all removed or invalidated.
    const surviving = candidates.filter(
      (pane) => pane.tabs.length > 0 || !pane.hadSavedTabs,
    );
    const kept = surviving.length > 0 ? surviving : candidates.slice(0, 1);

    if (kept.length === 0) {
      return {
        panes: [createEmptyPane('pane-1', 1)],
        focusedPaneId: 'pane-1',
        nextPaneSeq: 2,
      };
    }

    const weights = normalizePaneWeights(kept.map((p) => p.weight));
    const idMap = new Map<string, PaneId>();
    const panes: Pane[] = kept.map((entry, index) => {
      const id = `pane-${index + 1}`;
      idMap.set(entry.savedId, id);
      return {
        id,
        tabs: entry.tabs,
        activeId: entry.activeId,
        weight: weights[index],
      };
    });
    const focusedPaneId =
      (typeof layout.focusedPaneId === 'string' &&
        idMap.get(layout.focusedPaneId)) ||
      panes[0].id;
    return {
      panes,
      focusedPaneId,
      nextPaneSeq: panes.length + 1,
    };
  } catch {
    // A missing, malformed or inaccessible layout falls back to an empty workspace.
  }
}

export async function collectFailedTabFlushes(
  tabs: ReadonlyArray<Pick<OpenTab, 'instanceId'>>,
  getFlush: (instanceId: string) => (() => Promise<boolean>) | undefined,
): Promise<Set<string>> {
  const failed = new Set<string>();
  await Promise.all(
    tabs.map(async (tab) => {
      const flush = getFlush(tab.instanceId);
      if (!flush) return;
      try {
        const ok = await flush();
        if (!ok) failed.add(tab.instanceId);
      } catch {
        failed.add(tab.instanceId);
      }
    }),
  );
  return failed;
}

export function hasUnsavedTabChanges(
  tabs: ReadonlyArray<Pick<OpenTab, 'instanceId' | 'dirty'>>,
  failedSaves?: ReadonlySet<string>,
): boolean {
  return tabs.some((tab) => tab.dirty || failedSaves?.has(tab.instanceId));
}
