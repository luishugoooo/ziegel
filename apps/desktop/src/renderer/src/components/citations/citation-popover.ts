import type { ChangeDesc } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export interface PopoverAnchor {
  x: number;
  y: number;
  above: boolean;
}

/**
 * Map a pending citation insertion/replacement range through a document edit
 * without swallowing collaborator insertions at either boundary.
 */
export function mapCitationRange<T extends { from: number; to: number }>(
  range: T,
  changes: ChangeDesc,
): T {
  if (range.from === range.to) {
    const pos = changes.mapPos(range.from, 1);
    return { ...range, from: pos, to: pos };
  }
  const from = changes.mapPos(range.from, 1);
  const to = Math.max(from, changes.mapPos(range.to, -1));
  return { ...range, from, to };
}

/**
 * Synchronize listbox ARIA attributes on a CodeMirror editor's content element
 * while the citation autocomplete menu is open, returning a cleanup callback.
 */
export function syncCitationAria(
  view: EditorView,
  listboxId: string,
  activeIndex: number | null,
): () => void {
  const clear = () => {
    view.contentDOM.removeAttribute('aria-controls');
    view.contentDOM.removeAttribute('aria-activedescendant');
  };
  if (activeIndex !== null) {
    view.contentDOM.setAttribute('aria-controls', listboxId);
    view.contentDOM.setAttribute(
      'aria-activedescendant',
      `${listboxId}-opt-${activeIndex}`,
    );
  } else {
    clear();
  }
  return clear;
}

export function computePopoverAnchor(
  root: HTMLElement,
  view: EditorView,
  pos: number,
  options: {
    maxWidth: number;
    menu?: HTMLElement;
    fallbackHeight?: number;
  },
): PopoverAnchor | null {
  const bounds = root.getBoundingClientRect();
  const caret = view.coordsAtPos(pos);
  const viewport = view.scrollDOM.getBoundingClientRect();
  if (
    !caret ||
    caret.bottom <= viewport.top ||
    caret.top >= viewport.bottom ||
    caret.right < viewport.left ||
    caret.left > viewport.right
  ) {
    return null;
  }
  const spaceBelow = bounds.bottom - caret.bottom;
  const spaceAbove = caret.top - bounds.top;
  const requiredHeight = options.menu
    ? options.menu.offsetHeight + 4
    : (options.fallbackHeight ?? Math.min(290, bounds.height * 0.55));
  const above = spaceBelow < requiredHeight && spaceAbove > spaceBelow;
  const width = Math.min(options.maxWidth, bounds.width - 12);
  return {
    x: Math.max(
      6,
      Math.min(caret.left - bounds.left, bounds.width - width - 6),
    ),
    y: above ? bounds.bottom - caret.top + 4 : caret.bottom - bounds.top + 4,
    above,
  };
}
