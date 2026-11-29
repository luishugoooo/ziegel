type Caret = { node: Text; offset: number };
type Run = {
  node: Text;
  start: number;
  hitTarget: boolean;
  left: number;
  right: number;
  top: number;
  bottom: number;
};
type PageText = {
  runs: Run[];
  byNode: Map<Text, Run>;
  segments: Intl.Segments;
  sideways: boolean;
  width: number;
  height: number;
};
type Position = Caret & { page: PageText };
type Options = {
  wholeWords: boolean;
  disabled: boolean;
  onDragStart: () => void;
};

const layerSelector = '[data-pdf-text-layer]';
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function measureText(layer: HTMLElement, bounds: DOMRect): PageText {
  const runs: Run[] = [];
  let text = '';
  for (const element of layer.querySelectorAll('span, br')) {
    if (element.tagName === 'BR') text += '\n';
    const node = element.firstChild;
    if (!(node instanceof Text) || !node.length) continue;
    const rect = element.getBoundingClientRect();
    runs.push({
      node,
      start: text.length,
      hitTarget: rect.width > 0 && rect.height > 0 && Boolean(node.data.trim()),
      left: rect.left - bounds.left,
      right: rect.right - bounds.left,
      top: rect.top - bounds.top,
      bottom: rect.bottom - bounds.top,
    });
    text += node.data;
  }
  return {
    runs,
    byNode: new Map(runs.map((run) => [run.node, run])),
    segments: wordSegmenter.segment(text),
    sideways: Number(layer.dataset.mainRotation) % 180 !== 0,
    width: bounds.width,
    height: bounds.height,
  };
}

function caretAt(x: number, y: number): Caret | undefined {
  const caret = document.caretPositionFromPoint(x, y);
  if (caret?.offsetNode instanceof Text)
    return { node: caret.offsetNode, offset: caret.offset };
}

function clamp(value: number, start: number, end: number) {
  return Math.max(start, Math.min(value, end));
}

function caretOnLine(
  page: PageText,
  bounds: DOMRect,
  x: number,
  y: number,
): Position | undefined {
  const localX = x - bounds.left;
  const localY = y - bounds.top;
  const block = page.sideways ? localX : localY;
  let best: Run | undefined;
  let bestGap = Infinity;
  let bestCenter = Infinity;
  for (const run of page.runs) {
    const start = page.sideways ? run.left : run.top;
    const end = page.sideways ? run.right : run.bottom;
    if (!run.hitTarget || block < start || block > end) continue;
    const gap = page.sideways
      ? Math.max(run.top - localY, localY - run.bottom, 0)
      : Math.max(run.left - localX, localX - run.right, 0);
    const center = Math.abs(block - (start + end) / 2);
    if (gap < bestGap || (gap === bestGap && center < bestCenter)) {
      best = run;
      bestGap = gap;
      bestCenter = center;
    }
  }
  // In a gap between lines, keep the last focus instead of asking the browser
  // for a caret on the page container.
  if (!best) return;
  const insetX = Math.min(0.5, (best.right - best.left) / 2);
  const insetY = Math.min(0.5, (best.bottom - best.top) / 2);
  const caret = caretAt(
    bounds.left +
      (page.sideways
        ? (best.left + best.right) / 2
        : clamp(localX, best.left + insetX, best.right - insetX)),
    bounds.top +
      (page.sideways
        ? clamp(localY, best.top + insetY, best.bottom - insetY)
        : (best.top + best.bottom) / 2),
  );
  if (caret?.node === best.node) return { ...caret, page };
}

function snapToWord(caret: Position, edge: 'start' | 'end'): Caret {
  const run = caret.page.byNode.get(caret.node);
  if (!run) return caret;
  const offset = run.start + caret.offset;
  const word = caret.page.segments.containing(offset);
  if (!word?.isWordLike || offset === word.index) return caret;
  const end = word.index + word.segment.length;
  const snapped = edge === 'start' ? word.index : end;
  const target =
    snapped >= run.start && snapped <= run.start + run.node.length
      ? run
      : caret.page.runs.find(({ start, node }) =>
          edge === 'start'
            ? start <= snapped && snapped < start + node.length
            : start < snapped && snapped <= start + node.length,
        );
  return target ? { node: target.node, offset: snapped - target.start } : caret;
}

function applySelection(
  anchor: Position,
  focus: Position,
  wholeWords: boolean,
) {
  const selection = document.getSelection();
  if (!selection) return;
  let base: Caret = anchor;
  let extent: Caret = focus;
  if (
    wholeWords &&
    (anchor.node !== focus.node || anchor.offset !== focus.offset)
  ) {
    const forward =
      anchor.node === focus.node
        ? anchor.offset < focus.offset
        : Boolean(
            anchor.node.compareDocumentPosition(focus.node) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          );
    base = snapToWord(anchor, forward ? 'start' : 'end');
    extent = snapToWord(focus, forward ? 'end' : 'start');
  }

  if (
    selection.anchorNode === base.node &&
    selection.anchorOffset === base.offset &&
    selection.focusNode === extent.node &&
    selection.focusOffset === extent.offset
  )
    return;
  selection.setBaseAndExtent(
    base.node,
    base.offset,
    extent.node,
    extent.offset,
  );
}

export function selectPdfText(scroll: HTMLElement, options: Options) {
  const abort = new AbortController();
  const listener = { signal: abort.signal };
  const cache = new WeakMap<HTMLElement, PageText>();
  let mousePointer: number | undefined;
  let drag:
    | {
        pointer: number;
        target: Element;
        anchor: Position;
        x: number;
        y: number;
        moved: boolean;
      }
    | undefined;
  let frame = 0;

  function pageText(layer: HTMLElement, bounds: DOMRect) {
    let page = cache.get(layer);
    if (
      !page?.runs.length ||
      !layer.contains(page.runs[0].node) ||
      page.width !== bounds.width ||
      page.height !== bounds.height
    ) {
      page = measureText(layer, bounds);
      cache.set(layer, page);
    }
    return page;
  }

  function stop() {
    if (drag?.target.hasPointerCapture(drag.pointer))
      drag.target.releasePointerCapture(drag.pointer);
    drag = undefined;
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function updateFocus() {
    if (!drag?.moved) return;
    if (!scroll.contains(drag.anchor.node)) {
      stop();
      return;
    }
    const bounds = scroll.getBoundingClientRect();
    const x = clamp(drag.x, bounds.left, bounds.left + scroll.clientWidth - 1);
    const y = clamp(drag.y, bounds.top, bounds.top + scroll.clientHeight - 1);
    for (const layer of scroll.querySelectorAll<HTMLElement>(layerSelector)) {
      const rect = layer.getBoundingClientRect();
      if (y < rect.top || y > rect.bottom) continue;
      const focus = caretOnLine(pageText(layer, rect), rect, x, y);
      if (focus) applySelection(drag.anchor, focus, options.wholeWords);
      break;
    }
  }

  function scrollAtEdge() {
    frame = 0;
    if (!drag?.moved) return;
    const bounds = scroll.getBoundingClientRect();
    const dx =
      drag.x - clamp(drag.x, bounds.left, bounds.left + scroll.clientWidth);
    const dy =
      drag.y - clamp(drag.y, bounds.top, bounds.top + scroll.clientHeight);
    if (!dx && !dy) return;
    const { scrollLeft, scrollTop } = scroll;
    scroll.scrollBy(clamp(dx, -24, 24), clamp(dy, -24, 24));
    if (scroll.scrollLeft !== scrollLeft || scroll.scrollTop !== scrollTop) {
      frame = requestAnimationFrame(scrollAtEdge);
    }
  }

  scroll.addEventListener(
    'pointerdown',
    (event) => {
      mousePointer =
        event.pointerType === 'mouse' && event.button === 0
          ? event.pointerId
          : undefined;
    },
    listener,
  );
  scroll.addEventListener(
    'mousedown',
    (event) => {
      const pointer = mousePointer;
      mousePointer = undefined;
      if (
        pointer === undefined ||
        options.disabled ||
        event.detail !== 1 ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !(event.target instanceof Element)
      )
        return;
      const pageElement = event.target.closest('[data-pdf-page]');
      const onPaper =
        event.target === pageElement ||
        event.target instanceof HTMLCanvasElement;
      const layer =
        event.target.closest<HTMLElement>(layerSelector) ??
        (onPaper
          ? pageElement?.querySelector<HTMLElement>(layerSelector)
          : undefined);
      if (!layer) return;
      const bounds = layer.getBoundingClientRect();
      const page = pageText(layer, bounds);
      const caret = onPaper ? undefined : caretAt(event.clientX, event.clientY);
      const anchor =
        caret && page.byNode.has(caret.node)
          ? { ...caret, page }
          : caretOnLine(page, bounds, event.clientX, event.clientY);
      if (!anchor) return;
      event.preventDefault();
      scroll.focus({ preventScroll: true });
      document.getSelection()?.collapse(anchor.node, anchor.offset);
      drag = {
        pointer,
        target: event.target,
        anchor,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
    },
    listener,
  );
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!(event.buttons & 1)) {
        stop();
        return;
      }
      if (!drag.moved) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3)
          return;
        drag.moved = true;
        drag.target.setPointerCapture(drag.pointer);
        options.onDragStart();
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateFocus();
      if (!frame) frame = requestAnimationFrame(scrollAtEdge);
    },
    listener,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!drag || event.pointerId !== drag.pointer || event.button !== 0)
        return;
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateFocus();
      stop();
    },
    { ...listener, capture: true },
  );
  window.addEventListener(
    'pointercancel',
    (event) => {
      if (event.pointerId === drag?.pointer) stop();
    },
    listener,
  );
  window.addEventListener('blur', stop, listener);
  scroll.addEventListener('scroll', updateFocus, listener);

  return {
    update(next: Options) {
      options = next;
      if (options.disabled) stop();
    },
    destroy() {
      stop();
      abort.abort();
    },
  };
}
