import type {
  HighlightColor,
  SourceAttachment,
  SourceHighlight,
  SourceItem,
} from '@ziegel/shared';
import { untrack } from 'svelte';
import type { HighlightInput } from '../../../../shared/ipc';
import { copyHighlight } from '../../lib/copy-highlight';
import { workbench } from '../../lib/stores/workbench.svelte';

export type ReaderAnchor = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
type Selection = Omit<HighlightInput, 'color'>;
type Popup = { anchor: ReaderAnchor } & (
  | { selection: Selection; highlight?: undefined }
  | { highlight: SourceHighlight; selection?: undefined }
);
type Change = {
  before?: SourceHighlight;
  after?: SourceHighlight;
  field?: 'color' | 'annotation';
};
type Direction = 'undo' | 'redo';

export function clampOverlay(
  position: number,
  available: number,
  size: number,
) {
  return Math.max(8, Math.min(position, available - size - 8));
}

export function createHighlightController(options: {
  source: () => SourceItem;
  attachment: () => SourceAttachment | undefined;
  isCurrent: (highlight: SourceHighlight) => boolean;
  clearSelection: () => void;
  focusContent: () => void;
  notify: (message: string) => void;
}) {
  let edits = $state.raw(new Map<string, SourceHighlight | null>());
  let undo = $state.raw<Change[]>([]);
  let redo = $state.raw<Change[]>([]);
  let popup = $state.raw<Popup>();
  let composer = $state(false);
  let annotation = $state('');
  let color = $state<HighlightColor>('amber');
  let autoHighlight = $state(false);
  let busy = $state(false);
  let tempSequence = 0;
  let sourceGeneration = 0;
  let historyVersion = 0;

  const source = $derived(options.source());
  const sourceId = $derived(source.id);
  const attachmentSha = $derived(options.attachment()?.sha256);
  const authoritative = $derived(
    new Map(source.highlights.map((highlight) => [highlight.id, highlight])),
  );
  const highlights = $derived.by(() => {
    const merged = new Map(authoritative);
    for (const [id, highlight] of edits) {
      if (highlight?.sourceId === source.id) merged.set(id, highlight);
      else if (highlight === null) merged.delete(id);
    }
    return [...merged.values()].filter(
      (item) => item.attachmentSha256 === attachmentSha,
    );
  });

  function reconcile(current: Map<string, SourceHighlight>, sourceId: string) {
    let next: Map<string, SourceHighlight | null> | undefined;
    for (const [id, optimistic] of edits) {
      const actual = current.get(id);
      const synced =
        optimistic &&
        actual &&
        (actual.updatedAt > optimistic.updatedAt ||
          (actual.updatedAt === optimistic.updatedAt &&
            actual.color === optimistic.color &&
            actual.annotation === optimistic.annotation));
      if (
        optimistic === null
          ? !actual
          : optimistic.sourceId !== sourceId || synced
      ) {
        next ??= new Map(edits);
        next.delete(id);
      }
    }
    if (next) edits = next;
  }

  $effect(() => {
    const current = authoritative;
    const id = sourceId;
    untrack(() => reconcile(current, id));
  });

  $effect(() => {
    void sourceId;
    void attachmentSha;
    return () => {
      sourceGeneration += 1;
      edits = new Map();
      undo = [];
      redo = [];
      dismiss();
    };
  });

  $effect(() => {
    if (composer) return;
    const latest = highlights;
    untrack(() => {
      const previous = popup?.highlight;
      if (!popup || !previous) return;
      const updated = latest.find((entry) => entry.id === previous.id);
      if (!updated || !options.isCurrent(updated)) dismiss();
      else if (updated !== previous)
        popup = { anchor: popup.anchor, highlight: updated };
    });
  });

  function dismiss() {
    popup = undefined;
    composer = false;
  }

  function show(highlight: SourceHighlight, anchor: ReaderAnchor) {
    if (highlight.id.startsWith('__freehand_')) return;
    options.clearSelection();
    composer = false;
    popup = { highlight, anchor };
  }

  function select(selection: Selection, anchor: ReaderAnchor) {
    composer = false;
    popup = { selection, anchor };
    if (autoHighlight) void save(color);
  }

  function record(change: Change) {
    historyVersion += 1;
    undo = [...undo, change];
    redo = [];
  }

  function applyEdit(
    id: string,
    value: SourceHighlight | null,
    temporaryId?: string,
  ) {
    const next = new Map(edits).set(id, value);
    if (temporaryId) next.delete(temporaryId);
    edits = next;
    reconcile(authoritative, source.id);
  }

  function stillCurrent(generation: number, id: string, sha?: string | null) {
    return (
      generation === sourceGeneration &&
      source.id === id &&
      attachmentSha === sha
    );
  }

  function pin(id: string) {
    workbench.layout.pinOpenTab({
      kind: 'reader',
      sourceId: id,
      attachmentSha256: attachmentSha,
    });
  }

  async function save(selected: HighlightColor, comment?: string) {
    const current = popup;
    if (!current || busy) return;
    const { highlight: before, selection } = current;
    if (comment === undefined) color = selected;
    if (
      before &&
      before.color === selected &&
      (comment === undefined || (before.annotation ?? '') === comment)
    ) {
      composer = false;
      return;
    }
    const generation = sourceGeneration;
    const id = source.id;
    const sha = attachmentSha;
    // Comments and colors can be edited independently from any live embed.
    const field = comment === undefined ? 'color' : 'annotation';
    busy = true;
    pin(id);
    try {
      const after = selection
        ? await window.ziegel.highlights.add(id, {
            ...selection,
            color: selected,
            ...(comment !== undefined ? { annotation: comment } : {}),
          })
        : await window.ziegel.highlights.update(
            id,
            before.id,
            comment === undefined
              ? { color: selected }
              : { annotation: comment },
          );
      if (!stillCurrent(generation, id, sha)) return;
      applyEdit(after.id, after);
      record({ before, after, field });
      if (popup === current && options.isCurrent(after)) {
        const focused = document.activeElement;
        if (
          focused === document.body ||
          focused?.closest('[data-highlight-popup]')
        )
          options.focusContent();
        show(after, current.anchor);
      }
    } catch {
      options.notify('Could not save the highlight.');
    } finally {
      busy = false;
    }
  }

  async function addFreehand(input: HighlightInput) {
    const generation = sourceGeneration;
    const sourceId = source.id;
    const id = `__freehand_${++tempSequence}`;
    const timestamp = new Date().toISOString();
    edits = new Map(edits).set(id, {
      ...input,
      id,
      sourceId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    pin(sourceId);
    try {
      const after = await window.ziegel.highlights.add(sourceId, input);
      if (!stillCurrent(generation, sourceId, input.attachmentSha256)) return;
      applyEdit(after.id, after, id);
      record({ after });
    } catch {
      const next = new Map(edits);
      next.delete(id);
      edits = next;
      options.notify('Could not save the annotation.');
    }
  }

  async function remove() {
    const current = popup;
    const before = current?.highlight;
    if (!before || busy) return;
    const generation = sourceGeneration;
    busy = true;
    pin(before.sourceId);
    try {
      await window.ziegel.highlights.delete(before.sourceId, before.id);
      if (!stillCurrent(generation, before.sourceId, before.attachmentSha256))
        return;
      applyEdit(before.id, null);
      record({ before });
      if (popup === current) {
        options.focusContent();
        dismiss();
      }
    } catch {
      options.notify('Could not delete the highlight.');
    } finally {
      busy = false;
    }
  }

  async function replay(direction: Direction) {
    const history = direction === 'undo' ? undo : redo;
    const change = history.at(-1);
    const version = historyVersion;
    if (busy || composer || !change) return;
    const [from, to] =
      direction === 'undo'
        ? [change.after, change.before]
        : [change.before, change.after];
    const generation = sourceGeneration;
    const id = source.id;
    const sha = attachmentSha;
    busy = true;
    pin(id);
    options.clearSelection();
    dismiss();
    options.focusContent();
    try {
      if (to) {
        const {
          id: highlightId,
          createdAt,
          attachmentSha256,
          anchor,
          text,
          section,
          color,
          annotation,
          author,
        } = to;
        const restored = from
          ? await window.ziegel.highlights.update(
              id,
              highlightId,
              change.field === 'color'
                ? { color }
                : { annotation: annotation ?? '' },
            )
          : await window.ziegel.highlights.add(
              id,
              {
                attachmentSha256,
                anchor,
                text,
                section,
                color,
                annotation,
                author,
              },
              { id: highlightId, createdAt },
            );
        if (!stillCurrent(generation, id, sha)) return;
        applyEdit(highlightId, restored);
      } else if (from) {
        await window.ziegel.highlights.delete(id, from.id);
        if (!stillCurrent(generation, id, sha)) return;
        applyEdit(from.id, null);
      }
      // A freehand creation may finish while history is being replayed.
      if (direction === 'undo') {
        undo = undo.filter((entry) => entry !== change);
        if (historyVersion === version) redo = [...redo, change];
      } else {
        redo = redo.filter((entry) => entry !== change);
        undo = [...undo, change];
      }
    } catch {
      options.notify(`Could not ${direction} the highlight change.`);
    } finally {
      busy = false;
    }
  }

  async function copy(value: string | SourceHighlight) {
    const current = popup;
    try {
      if (typeof value === 'string') await navigator.clipboard.writeText(value);
      else if (!copyHighlight(value)) throw new Error('Clipboard unavailable');
      if (popup === current) {
        options.clearSelection();
        dismiss();
      }
    } catch {
      options.notify('Could not copy to the clipboard.');
    }
  }

  function editComment() {
    if (busy || !popup) return;
    annotation = popup.highlight?.annotation ?? '';
    composer = true;
  }

  function saveComment() {
    if (!composer || busy || !popup) return;
    const value = annotation.trim();
    if (value === (popup.highlight?.annotation ?? '').trim()) {
      composer = false;
      return;
    }
    void save(popup.highlight?.color ?? color, value);
  }

  function cancelComment() {
    composer = false;
    options.focusContent();
  }

  return {
    get highlights() {
      return highlights;
    },
    get popup() {
      return popup;
    },
    get composer() {
      return composer;
    },
    get annotation() {
      return annotation;
    },
    set annotation(value: string) {
      annotation = value;
    },
    get color() {
      return color;
    },
    set color(value: HighlightColor) {
      color = value;
    },
    get autoHighlight() {
      return autoHighlight;
    },
    set autoHighlight(value: boolean) {
      autoHighlight = value;
    },
    get busy() {
      return busy;
    },
    get canUndo() {
      return undo.length > 0;
    },
    get canRedo() {
      return redo.length > 0;
    },
    isCurrent: options.isCurrent,
    clearSelection: options.clearSelection,
    show,
    select,
    dismiss,
    save,
    addFreehand,
    remove,
    replay,
    copy,
    editComment,
    saveComment,
    cancelComment,
  };
}

export type HighlightController = ReturnType<typeof createHighlightController>;
