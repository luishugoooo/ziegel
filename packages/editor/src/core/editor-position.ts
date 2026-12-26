import type { EditorView } from '@codemirror/view';

export function savedEditorSelection(
  position: Record<string, unknown>,
  length: number,
) {
  const { anchor, head } = position;
  if (typeof anchor !== 'number' || typeof head !== 'number') return;
  if (!Number.isSafeInteger(anchor) || !Number.isSafeInteger(head)) return;
  return {
    anchor: Math.max(0, Math.min(length, anchor)),
    head: Math.max(0, Math.min(length, head)),
  };
}

export function trackEditorPosition(
  view: EditorView,
  persist: (position: {
    anchor: number;
    head: number;
    top: number;
    left: number;
  }) => void,
  saved: Record<string, unknown>,
  shouldRestoreScroll: () => boolean,
) {
  const scroll = view.scrollDOM;
  let top =
    typeof saved.top === 'number' && Number.isFinite(saved.top)
      ? Math.max(0, saved.top)
      : 0;
  let left =
    typeof saved.left === 'number' && Number.isFinite(saved.left)
      ? Math.max(0, saved.left)
      : 0;
  let pending = shouldRestoreScroll() && (top > 0 || left > 0);
  let observer: ResizeObserver | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  let lastSaved:
    | { anchor: number; head: number; top: number; left: number }
    | undefined;

  function flush() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    // Hidden tabs can report zero scroll offsets while retaining their position.
    if (!pending && scroll.clientHeight) {
      top = scroll.scrollTop;
      left = scroll.scrollLeft;
    }
    const { anchor, head } = view.state.selection.main;
    if (
      lastSaved?.anchor === anchor &&
      lastSaved.head === head &&
      lastSaved.top === top &&
      lastSaved.left === left
    )
      return;
    lastSaved = { anchor, head, top, left };
    persist(lastSaved);
  }

  function save() {
    if (destroyed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!destroyed) flush();
    }, 250);
  }

  function onScroll() {
    if (!pending && scroll.clientHeight) {
      top = scroll.scrollTop;
      left = scroll.scrollLeft;
    }
    save();
  }

  if (pending) {
    observer = new ResizeObserver(() => {
      if (!scroll.clientHeight) return;
      if (shouldRestoreScroll()) scroll.scrollTo(left, top);
      pending = false;
      observer?.disconnect();
      flush();
    });
    observer.observe(scroll);
  }
  scroll.addEventListener('scroll', onScroll, { passive: true });

  return {
    save,
    destroy() {
      destroyed = true;
      flush();
      observer?.disconnect();
      scroll.removeEventListener('scroll', onScroll);
    },
  };
}
