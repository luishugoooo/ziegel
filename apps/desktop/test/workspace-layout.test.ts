import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  LayoutStore,
  TabHandles,
} from '../src/renderer/src/lib/stores/layout.svelte';
import {
  collectFailedTabFlushes,
  computePaneWidths,
  computeRoundedPaneWidths,
  equalizeAdjacentPanes,
  equalizeAllPanes,
  hasUnsavedTabChanges,
  insertPaneWeight,
  loadWorkspaceLayout,
  MIN_PANE_WIDTH,
  maxPanesForWidth,
  normalizePaneWeights,
  type Pane,
  removePaneWeight,
  reorderTabIndex,
  resizeAdjacentPanes,
  resolveOpenTabTarget,
  resolveSiblingPaneIndex,
  saveWorkspaceLayout,
} from '../src/renderer/src/lib/workspace-layout';
import type { WorkspaceSnapshot } from '../src/shared/ipc';
import { makeSnapshot, makeSource } from './helpers/fixtures';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeWorkspaceSnapshot(): WorkspaceSnapshot {
  const now = '2026-11-22T00:00:00.000Z';
  const snapshot = makeSnapshot('ws-1', '/tmp/workspace', [
    makeSource('src-1', {
      citekey: 'smith2024',
      type: 'article',
      title: 'Smith 2024',
      authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
      year: '2024',
      abstract: undefined,
      attachments: [
        {
          kind: 'pdf',
          path: 'sources/smith2024.pdf',
          sha256: 'a'.repeat(64),
        },
      ],
      createdAt: now,
      updatedAt: now,
    }),
  ]);
  return {
    ...snapshot,
    workspace: {
      ...snapshot.workspace,
      meta: {
        ...snapshot.workspace.meta,
        name: 'Test Workspace',
        createdAt: now,
        updatedAt: now,
      },
    },
    notes: [
      {
        path: 'notes/a.md',
        title: 'Note A',
        sourceId: 'src-1',
        collectionIds: [],
        updatedAt: now,
      },
      {
        path: 'notes/b.md',
        title: 'Note B',
        collectionIds: [],
        updatedAt: now,
      },
    ],
    typstFiles: [
      { path: 'typst/main.typ', name: 'main.typ', updatedAt: now },
      { path: 'typst/chapter.typ', name: 'chapter.typ', updatedAt: now },
    ],
    typstAssets: [],
    typstFolders: [],
  };
}

describe('workspace-layout math', () => {
  test('maxPanesForWidth respects MIN_PANE_WIDTH and 1px splitters', () => {
    expect(maxPanesForWidth(0)).toBe(Infinity);
    expect(maxPanesForWidth(300)).toBe(1);
    expect(maxPanesForWidth(640)).toBe(1); // needs 320 + 1 + 320 = 641 for 2
    expect(maxPanesForWidth(641)).toBe(2);
    expect(maxPanesForWidth(961)).toBe(2);
    expect(maxPanesForWidth(962)).toBe(3); // 3 * 320 + 2 = 962
    expect(maxPanesForWidth(1112)).toBe(3);
    expect(maxPanesForWidth(1283)).toBe(4); // 4 * 320 + 3 = 1283
  });

  test('computePaneWidths enforces min width at exact fit and with skewed weights', () => {
    // Exact fit: 3 * 320 + 2 = 962
    const exactFit = computePaneWidths([0.7, 0.2, 0.1], 962);
    expect(exactFit).toEqual([MIN_PANE_WIDTH, MIN_PANE_WIDTH, MIN_PANE_WIDTH]);

    const widths = computePaneWidths([0.05, 0.85, 0.1], 1202);
    // available = 1200
    expect(widths[0]).toBe(MIN_PANE_WIDTH);
    expect(widths[2]).toBe(MIN_PANE_WIDTH);
    expect(widths[1]).toBeCloseTo(1200 - 2 * MIN_PANE_WIDTH, 5);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(1200, 5);
  });

  test('computeRoundedPaneWidths preserves exact sum and min width on remainder column', () => {
    const rounded = computeRoundedPaneWidths([0.3335, 0.3335, 0.333], 963);
    // available = 961
    expect(rounded.reduce((a, b) => a + b, 0)).toBe(961);
    for (const w of rounded) {
      expect(w).toBeGreaterThanOrEqual(MIN_PANE_WIDTH);
    }
  });

  test('computePaneWidths scales proportionally when container shrinks below min total', () => {
    const widths = computePaneWidths([0.5, 0.25, 0.25], 602);
    // available = 600 < 3 * 320
    expect(widths[0]).toBeCloseTo(300, 5);
    expect(widths[1]).toBeCloseTo(150, 5);
    expect(widths[2]).toBeCloseTo(150, 5);
  });

  test('resizeAdjacentPanes only adjusts the two panes around the splitter', () => {
    const initial = [1 / 3, 1 / 3, 1 / 3];
    const width = 1202; // available = 1200 => 400, 400, 400
    const nextWeights = resizeAdjacentPanes(initial, 0, width, 50);
    const nextWidths = computePaneWidths(nextWeights, width);
    expect(nextWidths[0]).toBeCloseTo(450, 4);
    expect(nextWidths[1]).toBeCloseTo(350, 4);
    expect(nextWidths[2]).toBeCloseTo(400, 4);

    // Clamping at MIN_PANE_WIDTH
    const clampedWeights = resizeAdjacentPanes(initial, 0, width, 500);
    const clampedWidths = computePaneWidths(clampedWeights, width);
    expect(clampedWidths[0]).toBeCloseTo(480, 4);
    expect(clampedWidths[1]).toBeCloseTo(MIN_PANE_WIDTH, 4);
    expect(clampedWidths[2]).toBeCloseTo(400, 4);
  });

  test('equalizeAdjacentPanes resets only the two neighboring rendered panes', () => {
    const next = equalizeAdjacentPanes([0.2, 0.4, 0.4], 0);
    expect(next[0]).toBeCloseTo(0.3, 5);
    expect(next[1]).toBeCloseTo(0.3, 5);
    expect(next[2]).toBeCloseTo(0.4, 5);

    // When pane 0 was min-clamped at 320px, equalizing splitter 0 must not shift pane 2.
    const width = 1202;
    const before = computePaneWidths([0.05, 0.55, 0.4], width);
    const equalized = equalizeAdjacentPanes([0.05, 0.55, 0.4], 0, width);
    const after = computePaneWidths(equalized, width);
    expect(after[2]).toBeCloseTo(before[2], 4);
    expect(after[0]).toBeCloseTo(after[1], 4);
    expect(after[0] + after[1]).toBeCloseTo(before[0] + before[1], 4);
  });

  test('insertPaneWeight and removePaneWeight keep weights normalized', () => {
    const afterInsert = insertPaneWeight([0.6, 0.4], 1);
    expect(afterInsert).toHaveLength(3);
    expect(afterInsert.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(afterInsert[1]).toBeCloseTo(1 / 3, 5);

    const afterRemoveMiddle = removePaneWeight([0.3, 0.2, 0.5], 1);
    expect(afterRemoveMiddle).toHaveLength(2);
    expect(afterRemoveMiddle[0]).toBeCloseTo(0.5, 5);
    expect(afterRemoveMiddle[1]).toBeCloseTo(0.5, 5);

    const afterRemoveFirst = removePaneWeight([0.3, 0.2, 0.5], 0);
    expect(afterRemoveFirst[0]).toBeCloseTo(0.5, 5);
    expect(afterRemoveFirst[1]).toBeCloseTo(0.5, 5);
  });

  test('resolveSiblingPaneIndex prefers right neighbor then left neighbor', () => {
    expect(resolveSiblingPaneIndex(1, 0)).toBeNull();
    expect(resolveSiblingPaneIndex(2, 0)).toBe(1);
    expect(resolveSiblingPaneIndex(2, 1)).toBe(0);
    expect(resolveSiblingPaneIndex(3, 0)).toBe(1);
    expect(resolveSiblingPaneIndex(3, 1)).toBe(2);
    expect(resolveSiblingPaneIndex(3, 2)).toBe(1);
  });

  test('resolveOpenTabTarget prevents empty splits and avoids yanking already-open tabs', () => {
    // 1. Sibling open on an empty focused pane opens in place without splitting.
    const emptySingle = [{ id: 'pane-1', tabs: [], activeId: null }];
    expect(
      resolveOpenTabTarget(emptySingle, 'pane-1', 'note:a.md', 'sibling'),
    ).toEqual({ paneId: 'pane-1', move: false, split: false });

    // 2. Sibling open from a non-empty single pane requests a split.
    const nonEmptySingle = [
      {
        id: 'pane-1',
        tabs: [{ id: 'reader:src-1' }],
        activeId: 'reader:src-1',
      },
    ];
    expect(
      resolveOpenTabTarget(nonEmptySingle, 'pane-1', 'note:a.md', 'sibling'),
    ).toEqual({ paneId: null, move: false, split: true });

    // 3. Sibling open for the active/sole tab in focused pane keeps it in place (no yank/collapse).
    expect(
      resolveOpenTabTarget(nonEmptySingle, 'pane-1', 'reader:src-1', 'sibling'),
    ).toEqual({ paneId: 'pane-1', move: false, split: false });

    // 4. Sibling open for a background tab in focused pane moves it into a split (or sibling pane).
    const pairedInOnePane = [
      {
        id: 'pane-1',
        tabs: [{ id: 'reader:src-1' }, { id: 'note:a.md' }],
        activeId: 'reader:src-1',
      },
    ];
    expect(
      resolveOpenTabTarget(pairedInOnePane, 'pane-1', 'note:a.md', 'sibling'),
    ).toEqual({ paneId: null, move: true, split: true });

    const twoPanes = [
      {
        id: 'pane-1',
        tabs: [{ id: 'reader:src-1' }, { id: 'note:a.md' }],
        activeId: 'reader:src-1',
      },
      {
        id: 'pane-2',
        tabs: [{ id: 'reader:src-2' }],
        activeId: 'reader:src-2',
      },
    ];
    expect(
      resolveOpenTabTarget(twoPanes, 'pane-1', 'note:a.md', 'sibling'),
    ).toEqual({ paneId: 'pane-2', move: true, split: false });

    // 5. Sibling open when target already exists in a non-focused pane reveals it in place.
    expect(
      resolveOpenTabTarget(twoPanes, 'pane-1', 'reader:src-2', 'sibling'),
    ).toEqual({ paneId: 'pane-2', move: false, split: false });

    // 6. Focused target when tab already exists in another pane reveals it in place (no yank).
    expect(
      resolveOpenTabTarget(twoPanes, 'pane-1', 'reader:src-2', 'focused'),
    ).toEqual({ paneId: 'pane-2', move: false, split: false });

    // 7. Focused target for a new tab opens in the focused pane.
    expect(
      resolveOpenTabTarget(twoPanes, 'pane-1', 'note:b.md', 'focused'),
    ).toEqual({ paneId: 'pane-1', move: false, split: false });

    // 8. Default target reveals existing tab in its pane, else opens in focused pane.
    expect(resolveOpenTabTarget(twoPanes, 'pane-1', 'reader:src-2')).toEqual({
      paneId: 'pane-2',
      move: false,
      split: false,
    });
    expect(resolveOpenTabTarget(twoPanes, 'pane-1', 'note:b.md')).toEqual({
      paneId: 'pane-1',
      move: false,
      split: false,
    });

    // 9. Explicit PaneId moves existing tab when in a different pane.
    expect(
      resolveOpenTabTarget(twoPanes, 'pane-1', 'reader:src-2', 'pane-1'),
    ).toEqual({ paneId: 'pane-1', move: true, split: false });
  });

  test('reorderTabIndex computes insertion index accurately for left and right drags', () => {
    expect(reorderTabIndex(0, 2, 4)).toBe(1);
    expect(reorderTabIndex(0, 4, 4)).toBe(3);
    expect(reorderTabIndex(2, 0, 4)).toBe(0);
    expect(reorderTabIndex(1, 1, 4)).toBe(1);
    expect(reorderTabIndex(1, 2, 4)).toBe(1);
  });

  test('normalizePaneWeights and equalizeAllPanes handle invalid values', () => {
    expect(normalizePaneWeights([Number.NaN, -1, 0])).toEqual([
      1 / 3,
      1 / 3,
      1 / 3,
    ]);
    expect(equalizeAllPanes(4)).toEqual([0.25, 0.25, 0.25, 0.25]);
  });
});

describe('workspace-layout persistence', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  test('round-trips a 3-pane layout with weights, focus, and preview flags', () => {
    const snapshot = makeWorkspaceSnapshot();
    const panes: Pane[] = [
      {
        id: 'pane-1',
        tabs: [
          {
            kind: 'reader',
            sourceId: 'src-1',
            id: 'reader:src-1',
            instanceId: 'original-reader:src-1',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'reader:src-1',
        weight: 0.4,
      },
      {
        id: 'pane-2',
        tabs: [
          {
            kind: 'note',
            notePath: 'notes/a.md',
            id: 'note:notes/a.md',
            instanceId: 'original-note:notes/a.md',
            preview: true,
            dirty: true,
          },
        ],
        activeId: 'note:notes/a.md',
        weight: 0.35,
      },
      {
        id: 'pane-3',
        tabs: [
          {
            kind: 'typst',
            filePath: 'typst/main.typ',
            id: 'typst:typst/main.typ',
            instanceId: 'original-typst:typst/main.typ',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'typst:typst/main.typ',
        weight: 0.25,
      },
    ];

    saveWorkspaceLayout(snapshot.workspace.meta.id, panes, 'pane-2');
    const loaded = loadWorkspaceLayout(snapshot);
    expect(loaded).toBeDefined();
    expect(loaded?.panes).toHaveLength(3);
    expect(loaded?.focusedPaneId).toBe('pane-2');
    expect(loaded?.panes[0].weight).toBeCloseTo(0.4, 5);
    expect(loaded?.panes[1].tabs[0].preview).toBe(true);
    expect(loaded?.panes[1].tabs[0].dirty).toBe(false);
    expect(loaded?.panes[2].activeId).toBe('typst:typst/main.typ');
    expect(loaded?.nextPaneSeq).toBe(4);
    const ids = loaded?.panes.flatMap(({ tabs }) =>
      tabs.map(({ instanceId }) => instanceId),
    );
    expect(new Set(ids).size).toBe(3);
    expect(ids?.every((id) => !id.startsWith('original-'))).toBe(true);
  });

  test('preserves intentionally saved empty splits and their focus on reload', () => {
    const snapshot = makeWorkspaceSnapshot();
    const panes: Pane[] = [
      {
        id: 'pane-1',
        tabs: [
          {
            kind: 'note',
            notePath: 'notes/a.md',
            id: 'note:notes/a.md',
            instanceId: 'original-note:notes/a.md',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'note:notes/a.md',
        weight: 0.5,
      },
      {
        id: 'pane-2',
        tabs: [],
        activeId: null,
        weight: 0.5,
      },
    ];

    saveWorkspaceLayout(snapshot.workspace.meta.id, panes, 'pane-2');
    const loaded = loadWorkspaceLayout(snapshot);
    expect(loaded?.panes).toHaveLength(2);
    expect(loaded?.focusedPaneId).toBe('pane-2');
    expect(loaded?.panes[1].tabs).toEqual([]);
    expect(loaded?.panes[1].activeId).toBeNull();
  });

  test('drops panes emptied by removed files and deduplicates tabs across panes', () => {
    const snapshot = makeWorkspaceSnapshot();
    const panes: Pane[] = [
      {
        id: 'pane-1',
        tabs: [
          {
            kind: 'note',
            notePath: 'notes/a.md',
            id: 'note:notes/a.md',
            instanceId: 'original-note:notes/a.md',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'note:notes/a.md',
        weight: 0.3,
      },
      {
        id: 'pane-2',
        tabs: [
          {
            kind: 'note',
            notePath: 'notes/deleted.md',
            id: 'note:notes/deleted.md',
            instanceId: 'original-note:notes/deleted.md',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'note:notes/deleted.md',
        weight: 0.3,
      },
      {
        id: 'pane-3',
        tabs: [
          {
            kind: 'note',
            notePath: 'notes/a.md',
            id: 'note:notes/a.md',
            instanceId: 'original-note:notes/a.md',
            preview: false,
            dirty: false,
          },
          {
            kind: 'typst',
            filePath: 'typst/chapter.typ',
            id: 'typst:typst/chapter.typ',
            instanceId: 'original-typst:typst/chapter.typ',
            preview: false,
            dirty: false,
          },
        ],
        activeId: 'note:notes/a.md',
        weight: 0.4,
      },
    ];

    saveWorkspaceLayout(snapshot.workspace.meta.id, panes, 'pane-3');
    const loaded = loadWorkspaceLayout(snapshot);
    expect(loaded?.panes).toHaveLength(2);
    expect(loaded?.focusedPaneId).toBe('pane-2');
    expect(loaded?.panes[0].tabs.map((t) => t.id)).toEqual(['note:notes/a.md']);
    expect(loaded?.panes[1].tabs.map((t) => t.id)).toEqual([
      'typst:typst/chapter.typ',
    ]);
    expect(loaded?.panes[1].activeId).toBe('typst:typst/chapter.typ');
    expect(loaded?.panes.reduce((sum, p) => sum + p.weight, 0)).toBeCloseTo(
      1,
      5,
    );
  });
});

test('all additions to a loading note reach its editor once and in order', () => {
  const handles = new TabHandles();
  const added: string[] = [];
  handles.dispatch('note', 'appendMarkdown', 'first');
  handles.dispatch('note', 'appendMarkdown', 'second');
  handles.register('note', { appendMarkdown: (block) => added.push(block) })();
  handles.register('note', { appendMarkdown: (block) => added.push(block) });
  handles.dispatch('note', 'appendMarkdown', 'third');
  expect(added).toEqual(['first', 'second', 'third']);
});

test('queued tab actions survive path changes and are dropped when a tab closes', () => {
  const handles = new TabHandles();
  const jumps: string[] = [];
  handles.dispatch('note-instance', 'jump', {
    kind: 'note',
    highlightId: 'first',
  });
  handles.dispatch('note-instance', 'jump', {
    kind: 'note',
    highlightId: 'latest',
  });
  handles.dispatch('closed-instance', 'jump', {
    kind: 'note',
    highlightId: 'closed',
  });
  handles.retain(new Set(['note-instance']));
  const handle = {
    jump: (
      target: Parameters<
        NonNullable<
          import('../src/renderer/src/lib/stores/layout.svelte').TabHandle['jump']
        >
      >[0],
    ) => {
      if (target.kind === 'note') jumps.push(target.highlightId);
    },
  };
  const dispose = handles.register('note-instance', handle);
  handles.register('closed-instance', handle);
  expect(jumps).toEqual(['latest']);
  const replacement = { ...handle };
  handles.register('note-instance', replacement);
  dispose();
  expect(handles.get('note-instance')).toBe(replacement);
});

test('collectFailedTabFlushes marks tabs whose flush returns false or rejects as unsaved', async () => {
  const handles = new TabHandles();
  handles.register('ok-tab', { flush: async () => true });
  handles.register('false-tab', { flush: async () => false });
  handles.register('reject-tab', {
    flush: async () => {
      throw new Error('disk offline');
    },
  });

  const tabs = [
    { instanceId: 'ok-tab', dirty: false },
    { instanceId: 'false-tab', dirty: false },
    { instanceId: 'reject-tab', dirty: false },
  ];
  const failed = await collectFailedTabFlushes(
    tabs,
    (id) => handles.get(id)?.flush,
  );
  expect([...failed].sort()).toEqual(['false-tab', 'reject-tab']);
  expect(hasUnsavedTabChanges([tabs[0]], failed)).toBe(false);
  expect(hasUnsavedTabChanges([tabs[1]], failed)).toBe(true);
  expect(hasUnsavedTabChanges([tabs[2]], failed)).toBe(true);
  expect(
    hasUnsavedTabChanges([{ instanceId: 'ok-tab', dirty: true }], new Set()),
  ).toBe(true);
});

// Bun loads the store without Svelte's rune transform.
function createLayout() {
  const identity = (value: unknown) => value;
  Object.assign(globalThis, { $state: identity, $derived: identity });
  try {
    return new LayoutStore({} as ConstructorParameters<typeof LayoutStore>[0]);
  } finally {
    Reflect.deleteProperty(globalThis, '$state');
    Reflect.deleteProperty(globalThis, '$derived');
  }
}

test('reopens closed tabs in reverse order with fresh instances at their old positions', async () => {
  const layout = createLayout();
  const pane = layout.focusedPane;
  const first = layout.openTab({ kind: 'library' });
  const second = layout.openTab({ kind: 'note', notePath: 'a.md' });
  const third = layout.openTab({ kind: 'graph' });
  const oldInstance = layout.activeTab?.instanceId;
  await layout.closeTabsToRight(pane.id, first);
  layout.reopenClosedTab();
  expect(layout.activeTab?.id).toBe(third);
  expect(layout.activeTab?.instanceId).not.toBe(oldInstance);
  layout.reopenClosedTab();
  expect(layout.activeTab?.id).toBe(second);
  expect(pane.tabs.map((tab) => tab.id)).toEqual([first, second, third]);
  layout.flushPersistLayout();
});

test('skips manually reopened tabs, tracks renames and clears history on reset', async () => {
  const layout = createLayout();
  layout.openTab({ kind: 'library' });
  layout.openTab({ kind: 'note', notePath: 'a.md' });
  await layout.closeActiveOrPane();
  layout.remapNotePath('a.md', 'b.md');
  layout.openTab({ kind: 'graph' });
  await layout.closeActiveOrPane();
  layout.openTab({ kind: 'graph' });
  layout.reopenClosedTab();
  expect(layout.activeTab?.id).toBe('note:b.md');
  expect(layout.allTabs).toHaveLength(3);
  await layout.closeActiveOrPane();
  layout.reset(null, true);
  layout.reopenClosedTab();
  expect(layout.allTabs).toHaveLength(0);
});

test('skips deleted notes and restores tabs from a closed split into the focused pane', async () => {
  const layout = createLayout();
  const firstPane = layout.focusedPaneId;
  layout.openTab({ kind: 'library' });
  const split = layout.splitRight(firstPane, { focus: false });
  if (!split) throw new Error('Expected split pane');
  layout.openTab({ kind: 'graph' }, { target: split, focus: false });
  layout.openTab(
    { kind: 'note', notePath: 'notes/a.md' },
    { target: split, focus: false },
  );
  await layout.closePane(split);
  const snapshot = makeWorkspaceSnapshot();
  layout.closeRemovedTabs(snapshot, { ...snapshot, notes: [] });
  layout.reopenClosedTab();
  expect(layout.focusedPaneId).toBe(firstPane);
  expect(layout.activeTab?.id).toBe('graph');
  layout.reopenClosedTab();
  expect(layout.allTabs.map((tab) => tab.id)).toEqual(['library', 'graph']);
  layout.flushPersistLayout();
});
