import type { PdfHighlightAnchor } from '@ziegel/shared';
import { normalizedRects, rotateRect } from './pdf-model';

type Caret = { node: Text; offset: number };

export type Orientation = 'horizontal' | 'vertical' | 'diagonal';

export type RunBox = {
  hitTarget: boolean;
  orientation: Orientation;
  ascending: boolean;
  left: number;
  right: number;
  top: number;
  bottom: number;
  breakBefore: boolean;
};

type Run = RunBox & {
  node: Text;
  start: number;
};

export type VisualLine<R extends RunBox = RunBox> = {
  orientation: Orientation;
  runs: R[];
  inlineStart: number;
  inlineEnd: number;
  blockStart: number;
  blockEnd: number;
  blockCenter: number;
  maxBlockStart: number;
  maxBlockEnd: number;
  weightSum: number;
  weightedBlockStart: number;
  weightedBlockEnd: number;
};

type PageText = {
  runs: Run[];
  lines: VisualLine<Run>[];
  linesByOrientation: Record<Orientation, VisualLine<Run>[]>;
  byNode: Map<Text, Run>;
  lineByNode: Map<Text, VisualLine<Run>>;
  segments: Intl.Segments;
  sideways: boolean;
  rotation: number;
  width: number;
  height: number;
};

type Position = Caret & { page: PageText; line?: VisualLine<Run> };

type Options = {
  wholeWords: boolean;
  disabled: boolean;
  onDragStart: () => void;
};

const layerSelector = '[data-pdf-text-layer]';
const pageSelector = '[data-pdf-page]';
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
let probeRange: Range | undefined;

export function pdfSelectionRange(
  scroll: HTMLElement,
  selection: Selection | null,
) {
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  const { startContainer, endContainer } = range;
  const first = (
    startContainer instanceof Element
      ? startContainer
      : startContainer.parentElement
  )?.closest(pageSelector);
  const last = (
    endContainer instanceof Element ? endContainer : endContainer.parentElement
  )?.closest(pageSelector);
  if (!first || !last || !scroll.contains(first) || !scroll.contains(last))
    return;
  return { range, first, last };
}

export function pdfSelectionGeometry(
  scroll: HTMLElement,
  selection: Selection,
  rotation: number,
) {
  if (selection.isCollapsed) return;
  const selected = pdfSelectionRange(scroll, selection);
  if (!selected) return;
  const { range, first, last } = selected;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const forward =
    selection.anchorNode === startContainer &&
    selection.anchorOffset === startOffset;
  const parts: NonNullable<PdfHighlightAnchor['continuations']> = [];
  let focus: DOMRect | undefined;
  const pageRange = range.cloneRange();
  for (let page: Element | null = first; page; page = page.nextElementSibling) {
    const layer = page.querySelector(layerSelector);
    if (layer && range.intersectsNode(layer)) {
      // Limit geometry to the text layer so fully selected pages don't
      // contribute canvas, overlay, or page-sized element boxes.
      pageRange.selectNodeContents(layer);
      if (layer.contains(startContainer))
        pageRange.setStart(startContainer, startOffset);
      if (layer.contains(endContainer))
        pageRange.setEnd(endContainer, endOffset);
      const bounds = page.getBoundingClientRect();
      const rects = normalizedRects(pageRange.getClientRects(), bounds);
      const edge = forward ? rects.at(-1) : rects[0];
      if (edge) {
        parts.push({
          page: Number(page.getAttribute('data-pdf-page')),
          rects: rects.map((rect) => rotateRect(rect, -rotation)),
        });
        if (forward || !focus) {
          focus = new DOMRect(
            bounds.left + edge.x * bounds.width,
            bounds.top + edge.y * bounds.height,
            edge.width * bounds.width,
            edge.height * bounds.height,
          );
        }
      }
    }
    if (page === last) break;
  }
  const [primary, ...continuations] = parts;
  if (!primary || !focus) return;
  const anchor: PdfHighlightAnchor = {
    kind: 'pdf',
    ...primary,
    ...(continuations.length ? { continuations } : {}),
  };
  return { anchor, focus };
}

function getProbeRange() {
  if (!probeRange) probeRange = document.createRange();
  return probeRange;
}

export function classifyOrientation(
  totalDegrees: number,
  rtl = false,
): { orientation: Orientation; ascending: boolean } {
  const rad = (totalDegrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  if (Math.abs(sin) < 0.25) {
    return { orientation: 'horizontal', ascending: rtl ? cos < 0 : cos >= 0 };
  }
  if (Math.abs(cos) < 0.25) {
    return { orientation: 'vertical', ascending: rtl ? sin < 0 : sin >= 0 };
  }
  return { orientation: 'diagonal', ascending: rtl ? cos < 0 : cos >= 0 };
}

function runAxes(run: RunBox) {
  if (run.orientation === 'vertical') {
    return {
      inlineStart: run.top,
      inlineEnd: run.bottom,
      blockStart: run.left,
      blockEnd: run.right,
    };
  }
  return {
    inlineStart: run.left,
    inlineEnd: run.right,
    blockStart: run.top,
    blockEnd: run.bottom,
  };
}

function linesOverlapInline(a: VisualLine, b: VisualLine): boolean {
  return (
    Math.min(a.inlineEnd, b.inlineEnd) > Math.max(a.inlineStart, b.inlineStart)
  );
}

function createLine<R extends RunBox>(run: R): VisualLine<R> {
  const { inlineStart, inlineEnd, blockStart, blockEnd } = runAxes(run);
  const weight = Math.max(1, inlineEnd - inlineStart);
  return {
    orientation: run.orientation,
    runs: [run],
    inlineStart,
    inlineEnd,
    blockStart,
    blockEnd,
    blockCenter: (blockStart + blockEnd) / 2,
    maxBlockStart: blockStart,
    maxBlockEnd: blockEnd,
    weightSum: weight,
    weightedBlockStart: blockStart * weight,
    weightedBlockEnd: blockEnd * weight,
  };
}

export function canJoinLine<R extends RunBox>(
  line: VisualLine<R>,
  run: R,
): boolean {
  if (
    run.breakBefore ||
    run.orientation === 'diagonal' ||
    line.orientation !== run.orientation
  ) {
    return false;
  }
  const { inlineStart, inlineEnd, blockStart, blockEnd } = runAxes(run);
  const lineH = Math.max(1, line.blockEnd - line.blockStart);
  const runH = Math.max(1, blockEnd - blockStart);
  const overlap =
    Math.min(line.blockEnd, blockEnd) - Math.max(line.blockStart, blockStart);
  if (overlap < Math.min(lineH, runH) * 0.4) return false;
  const inlineGap = Math.max(
    inlineStart - line.inlineEnd,
    line.inlineStart - inlineEnd,
    0,
  );
  const refHeight = Math.max(lineH, runH);
  return inlineGap <= Math.max(24, refHeight * 2.5);
}

function appendRunToLine<R extends RunBox>(line: VisualLine<R>, run: R) {
  const { inlineStart, inlineEnd, blockStart, blockEnd } = runAxes(run);
  const weight = Math.max(1, inlineEnd - inlineStart);
  line.runs.push(run);
  line.inlineStart = Math.min(line.inlineStart, inlineStart);
  line.inlineEnd = Math.max(line.inlineEnd, inlineEnd);
  line.maxBlockStart = Math.min(line.maxBlockStart, blockStart);
  line.maxBlockEnd = Math.max(line.maxBlockEnd, blockEnd);
  line.weightSum += weight;
  line.weightedBlockStart += blockStart * weight;
  line.weightedBlockEnd += blockEnd * weight;
  line.blockStart = line.weightedBlockStart / line.weightSum;
  line.blockEnd = line.weightedBlockEnd / line.weightSum;
  line.blockCenter = (line.blockStart + line.blockEnd) / 2;
}

export function buildVisualLines<R extends RunBox>(runs: R[]): VisualLine<R>[] {
  const lines: VisualLine<R>[] = [];
  let current: VisualLine<R> | undefined;
  for (const run of runs) {
    if (!run.hitTarget) continue;
    if (current && canJoinLine(current, run)) {
      appendRunToLine(current, run);
    } else {
      current = createLine(run);
      lines.push(current);
    }
  }
  return lines;
}

export function findTargetLine<R extends RunBox>(
  lines: VisualLine<R>[],
  localX: number,
  localY: number,
  orientation: Orientation,
  lastLine?: VisualLine<R>,
): VisualLine<R> | undefined {
  if (orientation === 'diagonal') {
    let best: VisualLine<R> | undefined;
    let bestDist = Infinity;
    for (const line of lines) {
      if (line.orientation !== 'diagonal') continue;
      for (const run of line.runs) {
        if (
          localX < run.left ||
          localX > run.right ||
          localY < run.top ||
          localY > run.bottom
        )
          continue;
        const dist = Math.hypot(
          localX - (run.left + run.right) / 2,
          localY - (run.top + run.bottom) / 2,
        );
        if (dist < bestDist) {
          bestDist = dist;
          best = line;
        }
      }
    }
    return best;
  }

  const sideways = orientation === 'vertical';
  const inline = sideways ? localY : localX;
  const block = sideways ? localX : localY;

  const candidates: Array<{ line: VisualLine<R>; inlineGap: number }> = [];
  for (const line of lines) {
    if (line.orientation !== orientation) continue;
    let hitBlock = block >= line.blockStart && block <= line.blockEnd;
    if (
      !hitBlock &&
      block >= line.maxBlockStart &&
      block <= line.maxBlockEnd &&
      inline >= line.inlineStart &&
      inline <= line.inlineEnd
    ) {
      hitBlock = line.runs.some((run) => {
        const axes = runAxes(run);
        return (
          inline >= axes.inlineStart &&
          inline <= axes.inlineEnd &&
          block >= axes.blockStart &&
          block <= axes.blockEnd
        );
      });
    }
    if (!hitBlock) continue;
    const inlineGap = Math.max(
      line.inlineStart - inline,
      inline - line.inlineEnd,
      0,
    );
    candidates.push({ line, inlineGap });
  }
  if (!candidates.length) return;

  let neighborsResolved = false;
  let above: VisualLine<R> | undefined;
  let below: VisualLine<R> | undefined;
  const resolveNeighbors = () => {
    if (neighborsResolved) return;
    neighborsResolved = true;
    let aboveDist = Infinity;
    let belowDist = Infinity;
    for (const line of lines) {
      if (line.orientation !== orientation) continue;
      if (inline < line.inlineStart || inline > line.inlineEnd) continue;
      if (line.blockEnd < block) {
        const dist = block - line.blockEnd;
        if (dist < aboveDist) {
          aboveDist = dist;
          above = line;
        }
      } else if (line.blockStart > block) {
        const dist = line.blockStart - block;
        if (dist < belowDist) {
          belowDist = dist;
          below = line;
        }
      }
    }
  };

  const valid = candidates.filter(({ line, inlineGap }) => {
    if (inlineGap === 0) return true;
    resolveNeighbors();
    // If text directly above or below the pointer belongs to a different column
    // (horizontally disjoint from this line), do not jump across columns.
    if (
      (above || below) &&
      !(above && linesOverlapInline(above, line)) &&
      !(below && linesOverlapInline(below, line))
    ) {
      return false;
    }
    // Stay in the current column unless the pointer actually enters the other
    // column, or a shared full-width neighbor bridges both lines.
    if (
      lastLine &&
      lastLine.orientation === orientation &&
      !linesOverlapInline(lastLine, line)
    ) {
      const bridged =
        (above &&
          linesOverlapInline(above, lastLine) &&
          linesOverlapInline(above, line)) ||
        (below &&
          linesOverlapInline(below, lastLine) &&
          linesOverlapInline(below, line));
      if (!bridged) return false;
    }
    return true;
  });
  if (!valid.length) return;

  let primary = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const candidate = valid[i];
    if (
      candidate.inlineGap < primary.inlineGap ||
      (candidate.inlineGap === primary.inlineGap &&
        Math.abs(block - candidate.line.blockCenter) <
          Math.abs(block - primary.line.blockCenter))
    ) {
      primary = candidate;
    }
  }

  // Among vertically overlapping lines in the same column, vertical center
  // proximity takes precedence over horizontal overhang (e.g. a short last line
  // of a paragraph slightly overlapping the full-width line below it).
  let best = primary.line;
  let bestCenter = Math.abs(block - best.blockCenter);
  for (const { line } of valid) {
    if (line === best || !linesOverlapInline(line, primary.line)) continue;
    const center = Math.abs(block - line.blockCenter);
    if (center < bestCenter) {
      best = line;
      bestCenter = center;
    }
  }
  return best;
}

export function findRunInLine<R extends RunBox>(
  line: VisualLine<R>,
  localX: number,
  localY: number,
): R {
  const inline = line.orientation === 'vertical' ? localY : localX;
  let best = line.runs[0];
  let bestGap = Infinity;
  let bestCenter = Infinity;
  for (const run of line.runs) {
    const { inlineStart, inlineEnd } = runAxes(run);
    const gap = Math.max(inlineStart - inline, inline - inlineEnd, 0);
    const center = Math.abs(inline - (inlineStart + inlineEnd) / 2);
    if (gap < bestGap || (gap === bestGap && center < bestCenter)) {
      best = run;
      bestGap = gap;
      bestCenter = center;
    }
  }
  return best;
}

function measureText(layer: HTMLElement, bounds: DOMRect): PageText {
  const pageRotation = Number(layer.dataset.mainRotation) || 0;
  const runs: Run[] = [];
  const lines: VisualLine<Run>[] = [];
  const lineByNode = new Map<Text, VisualLine<Run>>();
  let currentLine: VisualLine<Run> | undefined;
  let prevHitRun: Run | undefined;
  let hadBreak = false;
  let text = '';

  for (const element of layer.querySelectorAll('span, br')) {
    if (element.tagName === 'BR') {
      hadBreak = true;
      if (text.length && !text.endsWith('\n')) text += '\n';
      continue;
    }
    const node = element.firstChild;
    if (!(node instanceof Text) || !node.length) continue;
    const rect = element.getBoundingClientRect();
    const localAngle =
      Number.parseFloat(
        (element as HTMLElement).style.getPropertyValue('--rotate'),
      ) || 0;
    const { orientation, ascending } = classifyOrientation(
      pageRotation + localAngle,
      (element as HTMLElement).dir === 'rtl',
    );
    const hitTarget =
      rect.width > 0 && rect.height > 0 && Boolean(node.data.trim());
    const run: Run = {
      node,
      start: text.length,
      hitTarget,
      orientation,
      ascending,
      left: rect.left - bounds.left,
      right: rect.right - bounds.left,
      top: rect.top - bounds.top,
      bottom: rect.bottom - bounds.top,
      breakBefore: hadBreak,
    };

    if (hitTarget) {
      const joinsCurrent = Boolean(
        currentLine && canJoinLine(currentLine, run),
      );
      if (!joinsCurrent) {
        if (text.length && !/\s$/u.test(text) && !/^\s/u.test(node.data)) {
          text += '\n';
        }
        currentLine = createLine(run);
        lines.push(currentLine);
      } else if (currentLine) {
        if (prevHitRun && !/\s$/u.test(text) && !/^\s/u.test(node.data)) {
          const prevAxes = runAxes(prevHitRun);
          const nextAxes = runAxes(run);
          const inlineGap = Math.max(
            nextAxes.inlineStart - prevAxes.inlineEnd,
            prevAxes.inlineStart - nextAxes.inlineEnd,
            0,
          );
          const lineH = Math.max(
            1,
            currentLine.blockEnd - currentLine.blockStart,
          );
          if (inlineGap > Math.max(2, lineH * 0.22)) {
            text += ' ';
          }
        }
        appendRunToLine(currentLine, run);
      }
      if (currentLine) lineByNode.set(node, currentLine);
      prevHitRun = run;
      hadBreak = false;
    }

    run.start = text.length;
    runs.push(run);
    text += node.data;
  }

  const linesByOrientation: Record<Orientation, VisualLine<Run>[]> = {
    horizontal: [],
    vertical: [],
    diagonal: [],
  };
  for (const line of lines) {
    linesByOrientation[line.orientation].push(line);
  }

  return {
    runs,
    lines,
    linesByOrientation,
    byNode: new Map(runs.map((run) => [run.node, run])),
    lineByNode,
    segments: wordSegmenter.segment(text),
    sideways: pageRotation % 180 !== 0,
    rotation: pageRotation,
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

function codePointBoundaries(data: string): number[] | undefined {
  let hasSurrogate = false;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      hasSurrogate = true;
      break;
    }
  }
  if (!hasSurrogate) return;
  const boundaries = [0];
  for (let i = 0; i < data.length; ) {
    const code = data.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff && i + 1 < data.length ? 2 : 1;
    boundaries.push(i);
  }
  return boundaries;
}

function charSpanBounds(
  node: Text,
  start: number,
  end: number,
  vertical: boolean,
): { start: number; end: number } | undefined {
  const range = getProbeRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  return vertical
    ? { start: rect.top, end: rect.bottom }
    : { start: rect.left, end: rect.right };
}

function caretOffsetInRun(
  run: Run,
  bounds: DOMRect,
  x: number,
  y: number,
): number {
  const len = run.node.length;
  if (!len) return 0;

  if (run.orientation === 'diagonal') {
    const caret = caretAt(x, y);
    if (caret?.node === run.node) return caret.offset;
    return 0;
  }

  const vertical = run.orientation === 'vertical';
  const pointer = vertical ? y : x;
  const runStart = vertical ? bounds.top + run.top : bounds.left + run.left;
  const runEnd = vertical ? bounds.top + run.bottom : bounds.left + run.right;

  const boundaries = codePointBoundaries(run.node.data);
  const count = boundaries ? boundaries.length - 1 : len;
  const at = (index: number) => (boundaries ? boundaries[index] : index);

  let ascending = run.ascending;
  if (count >= 2) {
    const first = charSpanBounds(run.node, at(0), at(1), vertical);
    const last = charSpanBounds(run.node, at(count - 1), at(count), vertical);
    if (first && last) {
      const firstMid = (first.start + first.end) / 2;
      const lastMid = (last.start + last.end) / 2;
      if (Math.abs(lastMid - firstMid) > 0.5) {
        ascending = lastMid > firstMid;
      }
    }
  }

  if (pointer <= runStart) return ascending ? 0 : len;
  if (pointer >= runEnd) return ascending ? len : 0;

  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const span = charSpanBounds(run.node, at(mid), at(mid + 1), vertical);
    if (!span) {
      const fallback = caretAt(
        clamp(x, bounds.left + run.left, bounds.left + run.right),
        clamp(y, bounds.top + run.top, bounds.top + run.bottom),
      );
      if (fallback?.node === run.node) return fallback.offset;
      return ascending ? at(mid) : at(mid + 1);
    }
    const center = (span.start + span.end) / 2;
    if (ascending ? pointer < center : pointer > center) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return at(lo);
}

function caretOnLine(
  page: PageText,
  bounds: DOMRect,
  x: number,
  y: number,
  orientation: Orientation,
  lastLine?: VisualLine<Run>,
): Position | undefined {
  const localX = x - bounds.left;
  const localY = y - bounds.top;
  const line = findTargetLine(
    page.linesByOrientation[orientation],
    localX,
    localY,
    orientation,
    lastLine,
  );
  // In a gap between lines or in another column's gap, keep the last focus.
  if (!line) return;
  const run = findRunInLine(line, localX, localY);
  const offset = caretOffsetInRun(run, bounds, x, y);
  return { node: run.node, offset, page, line };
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
        anchor?: Position;
        orientation: Orientation;
        lastLayer?: HTMLElement;
        lastLine?: VisualLine<Run>;
        x: number;
        y: number;
        moved: boolean;
      }
    | undefined;
  let frame = 0;

  function pageText(layer: HTMLElement, bounds: DOMRect) {
    const rotation = Number(layer.dataset.mainRotation) || 0;
    let page = cache.get(layer);
    if (
      !page?.runs.length ||
      !layer.contains(page.runs[0].node) ||
      page.rotation !== rotation ||
      page.width !== bounds.width ||
      page.height !== bounds.height
    ) {
      page = measureText(layer, bounds);
      cache.set(layer, page);
    }
    return page;
  }

  function stop() {
    if (drag) {
      try {
        if (scroll.hasPointerCapture(drag.pointer)) {
          scroll.releasePointerCapture(drag.pointer);
        }
      } catch {
        // Ignore if capture was never acquired or already released.
      }
    }
    drag = undefined;
    cancelAnimationFrame(frame);
    frame = 0;
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
  }

  let moveFrame = 0;

  function scheduleUpdateFocus() {
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      updateFocus();
    });
  }

  function updateFocus() {
    if (!drag?.moved) return;
    if (drag.anchor && !scroll.contains(drag.anchor.node)) {
      stop();
      return;
    }
    const bounds = scroll.getBoundingClientRect();
    const x = clamp(drag.x, bounds.left, bounds.left + scroll.clientWidth - 1);
    const y = clamp(drag.y, bounds.top, bounds.top + scroll.clientHeight - 1);
    for (const layer of scroll.querySelectorAll<HTMLElement>(layerSelector)) {
      const rect = layer.getBoundingClientRect();
      if (y < rect.top || y > rect.bottom) continue;
      const page = pageText(layer, rect);
      const lastLine = drag.lastLayer === layer ? drag.lastLine : undefined;
      const focus = caretOnLine(page, rect, x, y, drag.orientation, lastLine);
      if (focus) {
        if (!drag.anchor) {
          drag.anchor = focus;
          document.getSelection()?.collapse(focus.node, focus.offset);
        } else {
          applySelection(drag.anchor, focus, options.wholeWords);
        }
        if (focus.line) {
          drag.lastLayer = layer;
          drag.lastLine = focus.line;
        }
      }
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
        event.target.classList.contains('pdf-page') ||
        event.target instanceof HTMLCanvasElement;
      const layer =
        event.target.closest<HTMLElement>(layerSelector) ??
        (onPaper
          ? pageElement?.querySelector<HTMLElement>(layerSelector)
          : undefined);
      if (!layer) return;
      const bounds = layer.getBoundingClientRect();
      const page = pageText(layer, bounds);
      const primaryOrientation: Orientation = page.sideways
        ? 'vertical'
        : 'horizontal';

      let anchor: Position | undefined;
      let orientation: Orientation = primaryOrientation;
      if (!onPaper) {
        const directNode = event.target.firstChild;
        const directRun =
          directNode instanceof Text ? page.byNode.get(directNode) : undefined;
        if (directRun?.hitTarget) {
          orientation = directRun.orientation;
          anchor = {
            node: directRun.node,
            offset: caretOffsetInRun(
              directRun,
              bounds,
              event.clientX,
              event.clientY,
            ),
            page,
            line: page.lineByNode.get(directRun.node),
          };
        } else {
          const caret = caretAt(event.clientX, event.clientY);
          const caretRun = caret ? page.byNode.get(caret.node) : undefined;
          if (caret && caretRun?.hitTarget) {
            orientation = caretRun.orientation;
            anchor = {
              ...caret,
              page,
              line: page.lineByNode.get(caretRun.node),
            };
          }
        }
      }
      if (!anchor) {
        anchor = caretOnLine(
          page,
          bounds,
          event.clientX,
          event.clientY,
          primaryOrientation,
        );
      }
      event.preventDefault();
      scroll.focus({ preventScroll: true });
      if (anchor) {
        document.getSelection()?.collapse(anchor.node, anchor.offset);
      } else {
        document.getSelection()?.removeAllRanges();
      }
      drag = {
        pointer,
        anchor,
        orientation,
        lastLayer: anchor?.line ? layer : undefined,
        lastLine: anchor?.line,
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
        try {
          scroll.setPointerCapture(drag.pointer);
        } catch {
          // Synthetic events or unsupported environments may not support pointer capture.
        }
        options.onDragStart();
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      scheduleUpdateFocus();
      if (!frame) frame = requestAnimationFrame(scrollAtEdge);
    },
    listener,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!drag || event.pointerId !== drag.pointer || event.button !== 0)
        return;
      cancelAnimationFrame(moveFrame);
      moveFrame = 0;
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
