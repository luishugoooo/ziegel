import type { ProjectSnapshot } from '../../../shared/ipc';
import type { Pane, PaneId, Tab } from './stores/workbench.svelte';
import { isTypstImageAsset } from './typst-tree';

export function tabId(tab: Tab) {
  if ('sourceId' in tab) return `${tab.kind}:${tab.sourceId}`;
  if ('notePath' in tab) return `note:${tab.notePath}`;
  if ('filePath' in tab) return `${tab.kind}:${tab.filePath}`;
  return tab.kind;
}

interface PersistedPane {
  tabs: Array<Tab & { preview?: boolean }>;
  activeId: string | null;
}

interface PersistedWorkspaceLayout {
  left: PersistedPane;
  right: PersistedPane | null;
  focusedPane: PaneId;
  splitRatio: number;
}

function storageKey(projectId: string) {
  return `maple:workspace:v1:${projectId}`;
}

function persistPane(pane: Pane): PersistedPane {
  return {
    tabs: pane.tabs.map(({ id: _id, dirty: _dirty, ...tab }) => tab),
    activeId: pane.activeId,
  };
}

export function saveWorkspaceLayout(
  projectId: string,
  left: Pane,
  right: Pane | null,
  focusedPane: PaneId,
  splitRatio: number,
) {
  try {
    const layout: PersistedWorkspaceLayout = {
      left: persistPane(left),
      right: right && persistPane(right),
      focusedPane,
      splitRatio,
    };
    localStorage.setItem(storageKey(projectId), JSON.stringify(layout));
  } catch {
    // The workspace remains usable when storage is unavailable.
  }
}

export function clampSplitRatio(ratio: unknown) {
  return typeof ratio === 'number' && Number.isFinite(ratio)
    ? Math.max(0.2, Math.min(0.8, ratio))
    : 0.5;
}

export function loadWorkspaceLayout(snapshot: ProjectSnapshot) {
  try {
    const stored = localStorage.getItem(storageKey(snapshot.project.meta.id));
    if (!stored) return;
    const layout = JSON.parse(stored) as PersistedWorkspaceLayout | null;
    const available: Tab[] = [
      { kind: 'library' },
      ...snapshot.project.sources.flatMap<Tab>(({ id }) => [
        { kind: 'pdf', sourceId: id },
        { kind: 'source', sourceId: id },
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
    function restorePane(saved?: PersistedPane | null): Pane {
      const tabs: Pane['tabs'] = [];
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
            preview: entry.preview === true,
            dirty: false,
          });
        }
      }
      return {
        tabs,
        activeId:
          tabs.find(({ id }) => id === saved?.activeId)?.id ??
          tabs[0]?.id ??
          null,
      };
    }
    const left = restorePane(layout?.left);
    const right = restorePane(layout?.right);
    const focusedPane: PaneId =
      right.tabs.length && layout?.focusedPane === 'right' ? 'right' : 'left';
    return {
      left,
      right: right.tabs.length ? right : null,
      focusedPane,
      splitRatio: clampSplitRatio(layout?.splitRatio),
    };
  } catch {
    // A missing, malformed or inaccessible layout falls back to an empty workspace.
  }
}
