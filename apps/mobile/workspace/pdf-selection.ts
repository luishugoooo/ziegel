import type { HighlightRect, PdfHighlightAnchor } from '@ziegel/shared';
import {
  clamp,
  highlightLineRects,
  normalizedRects,
  turnRect,
} from './geometry';

export type Caret = { node: Text; offset: number };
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
  text: string;
  segments?: Intl.Segments;
  sideways: boolean;
  rotation: number;
  width: number;
  height: number;
};

export type TextPosition = Caret & { page: PageText; line?: VisualLine<Run> };

export interface SelectionExtract {
  text: string;
  anchor: PdfHighlightAnchor;
  rectsByPage: Map<number, HighlightRect[]>;
  focusRect?: DOMRect;
}

const wordSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : undefined;

let probeRange: Range | undefined;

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
  blockPad = 4,
): VisualLine<R> | undefined {
  if (orientation === 'diagonal') {
    let best: VisualLine<R> | undefined;
    let bestDist = Infinity;
    for (const line of lines) {
      if (line.orientation !== 'diagonal') continue;
      for (const run of line.runs) {
        if (
          localX < run.left - blockPad ||
          localX > run.right + blockPad ||
          localY < run.top - blockPad ||
          localY > run.bottom + blockPad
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
    let hitBlock =
      block >= line.blockStart - blockPad && block <= line.blockEnd + blockPad;
    if (
      !hitBlock &&
      block >= line.maxBlockStart - blockPad &&
      block <= line.maxBlockEnd + blockPad &&
      inline >= line.inlineStart &&
      inline <= line.inlineEnd
    ) {
      hitBlock = line.runs.some((run) => {
        const axes = runAxes(run);
        return (
          inline >= axes.inlineStart &&
          inline <= axes.inlineEnd &&
          block >= axes.blockStart - blockPad &&
          block <= axes.blockEnd + blockPad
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
    if (
      (above || below) &&
      !(above && linesOverlapInline(above, line)) &&
      !(below && linesOverlapInline(below, line))
    ) {
      return false;
    }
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
    text,
    segments: wordSegmenter?.segment(text),
    sideways: pageRotation % 180 !== 0,
    rotation: pageRotation,
    width: bounds.width,
    height: bounds.height,
  };
}

function caretFromPoint(x: number, y: number): Caret | undefined {
  const doc = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode instanceof Text) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range?.startContainer instanceof Text) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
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
    const caret = caretFromPoint(x, y);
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
      const fallback = caretFromPoint(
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
  blockPad = 6,
): TextPosition | undefined {
  const localX = x - bounds.left;
  const localY = y - bounds.top;
  const line = findTargetLine(
    page.linesByOrientation[orientation],
    localX,
    localY,
    orientation,
    lastLine,
    blockPad,
  );
  if (!line) return;
  const run = findRunInLine(line, localX, localY);
  const offset = caretOffsetInRun(run, bounds, x, y);
  return { node: run.node, offset, page, line };
}

function snapToWord(caret: TextPosition, edge: 'start' | 'end'): Caret {
  const run = caret.page.byNode.get(caret.node);
  if (!run) return caret;
  const offset = run.start + caret.offset;
  let snapped: number | undefined;
  if (caret.page.segments) {
    const word = caret.page.segments.containing(offset);
    if (word?.isWordLike && offset !== word.index) {
      snapped =
        edge === 'start' ? word.index : word.index + word.segment.length;
    }
  } else {
    const text = caret.page.text;
    const isWord = (ch: string) => /[\p{L}\p{N}_]/u.test(ch);
    if (offset < text.length && isWord(text[offset])) {
      let start = offset;
      while (start > 0 && isWord(text[start - 1])) start--;
      let end = offset;
      while (end < text.length && isWord(text[end])) end++;
      snapped = edge === 'start' ? start : end;
    }
  }
  if (snapped === undefined) return caret;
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

export function rangeFromPositions(
  anchor: TextPosition,
  focus: TextPosition,
  wholeWords = true,
): Range {
  const forward =
    anchor.node === focus.node
      ? anchor.offset <= focus.offset
      : Boolean(
          anchor.node.compareDocumentPosition(focus.node) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        );
  let start: Caret = forward ? anchor : focus;
  let end: Caret = forward ? focus : anchor;
  if (
    wholeWords &&
    (anchor.node !== focus.node || anchor.offset !== focus.offset)
  ) {
    start = snapToWord(forward ? anchor : focus, 'start');
    end = snapToWord(forward ? focus : anchor, 'end');
  }
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/**
 * Extracts normalized, unrotated, line-merged PDF highlight geometry and text
 * from a DOM Range intersecting one or more `.textLayer` elements inside `root`.
 */
export function extractRangeSelection(
  range: Range,
  root: ParentNode = document,
): SelectionExtract | undefined {
  const text = range.toString().replace(/\s+/g, ' ').trim();
  if (!text) return;
  const parts: { page: number; rects: HighlightRect[] }[] = [];
  const rectsByPage = new Map<number, HighlightRect[]>();
  const pageRange = range.cloneRange();
  let focusRect: DOMRect | undefined;

  for (const layer of root.querySelectorAll<HTMLElement>('.textLayer')) {
    if (!range.intersectsNode(layer)) continue;
    const surface = layer.parentElement;
    if (!surface) continue;
    const pageNum = Number(surface.parentElement?.dataset.page);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1) continue;

    pageRange.selectNodeContents(layer);
    if (layer.contains(range.startContainer)) {
      pageRange.setStart(range.startContainer, range.startOffset);
    }
    if (layer.contains(range.endContainer)) {
      pageRange.setEnd(range.endContainer, range.endOffset);
    }
    const box = surface.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    const rotation = Number(surface.dataset.rotation) || 0;
    const screenRects = normalizedRects(pageRange.getClientRects(), box);
    if (!screenRects.length) continue;

    const mergedScreen = highlightLineRects(
      screenRects,
      box.height / box.width,
    );
    const unrotated = mergedScreen.map((r) => turnRect(r, -rotation));
    parts.push({ page: pageNum, rects: unrotated });
    rectsByPage.set(pageNum, unrotated);

    const last = mergedScreen.at(-1);
    if (last) {
      focusRect = new DOMRect(
        box.left + last.x * box.width,
        box.top + last.y * box.height,
        last.width * box.width,
        last.height * box.height,
      );
    }
  }

  parts.sort((a, b) => a.page - b.page);
  const [first, ...continuations] = parts;
  if (!first) return;
  return {
    text,
    anchor: {
      kind: 'pdf',
      ...first,
      ...(continuations.length ? { continuations } : {}),
    },
    rectsByPage,
    focusRect,
  };
}

export function extractDomSelection(
  root: ParentNode = document,
): SelectionExtract | undefined {
  const sel = window.getSelection();
  if (!sel?.rangeCount || sel.isCollapsed) return;
  const range = sel.getRangeAt(0);
  return extractRangeSelection(range, root);
}

/**
 * Stateful cache & pointer-driven text selection highlighter for Apple Pencil
 * (and trackpad/mouse when in `text-highlight` mode).
 */
export class PencilTextSelector {
  private readonly cache = new WeakMap<HTMLElement, PageText>();

  private pageText(layer: HTMLElement, bounds: DOMRect): PageText {
    const rotation = Number(layer.dataset.mainRotation) || 0;
    let page = this.cache.get(layer);
    if (
      !page?.runs.length ||
      !layer.contains(page.runs[0].node) ||
      page.rotation !== rotation ||
      Math.abs(page.width - bounds.width) > 0.5 ||
      Math.abs(page.height - bounds.height) > 0.5
    ) {
      page = measureText(layer, bounds);
      this.cache.set(layer, page);
    }
    return page;
  }

  locatePoint(
    root: HTMLElement,
    clientX: number,
    clientY: number,
    preferredOrientation?: Orientation,
    lastLayer?: HTMLElement,
    lastLine?: VisualLine<Run>,
  ): { position: TextPosition; layer: HTMLElement } | undefined {
    for (const layer of root.querySelectorAll<HTMLElement>('.textLayer')) {
      const rect = layer.getBoundingClientRect();
      if (
        clientY < rect.top - 12 ||
        clientY > rect.bottom + 12 ||
        clientX < rect.left - 24 ||
        clientX > rect.right + 24
      ) {
        continue;
      }
      const page = this.pageText(layer, rect);
      if (!page.lines.length) continue;
      const orientation: Orientation =
        preferredOrientation ?? (page.sideways ? 'vertical' : 'horizontal');
      const pos = caretOnLine(
        page,
        rect,
        clientX,
        clientY,
        orientation,
        lastLayer === layer ? lastLine : undefined,
        8,
      );
      if (pos) return { position: pos, layer };
    }
  }
}
