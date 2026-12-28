import { pdfPageLabel } from '@ziegel/shared';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  wheelZoomFactor,
} from '../../../../shared/document-wheel';

export { highlightColors as colors, pdfPageLabel } from '@ziegel/shared';

import type {
  FreehandPoint,
  FreehandStroke,
  FreehandTool,
  HighlightRect,
  PdfHighlightAnchor,
  SourceHighlight,
} from '@ziegel/shared';

export const FREEHAND_STROKE_WIDTHS: Record<FreehandTool, number> = {
  highlighter: 0.026,
  pen: 0.0036,
};
export { MAX_ZOOM, MIN_ZOOM };
export const zoomSteps = [
  50, 67, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400,
];

export function resolvePdfPageInput(
  input: string,
  page: number,
  count: number,
  labels: readonly string[] | null | undefined,
): number | undefined {
  const value = input.trim().replace(/\s+/g, ' ');
  if (!value) return;
  const physical = /^#(\d+)$/.exec(value);
  if (!physical) {
    if (value === pdfPageLabel(page, labels) && page <= count) return page;
    const index =
      labels?.findIndex(
        (_, index) => pdfPageLabel(index + 1, labels) === value,
      ) ?? -1;
    if (index >= 0 && index < count) return index + 1;
  }
  const number = physical
    ? Number(physical[1])
    : /^\d+$/.test(value)
      ? Number(value)
      : NaN;
  if (number >= 1 && number <= count) return number;
}

export function clampZoom(percent: number) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, percent));
}

export function stepZoom(percent: number, direction: number) {
  return direction > 0
    ? (zoomSteps.find((step) => step > percent + 0.5) ?? MAX_ZOOM)
    : (zoomSteps.filter((step) => step < percent - 0.5).at(-1) ?? MIN_ZOOM);
}

export function zoomFromWheel(percent: number, deltaY: number, deltaMode = 0) {
  return clampZoom(percent * wheelZoomFactor(deltaY, deltaMode));
}

export function normalizedRects(
  rects: DOMRectList,
  page: DOMRect,
): HighlightRect[] {
  return Array.from(rects).flatMap((rect) => {
    const left = Math.max(page.left, rect.left);
    const top = Math.max(page.top, rect.top);
    const right = Math.min(page.right, rect.right);
    const bottom = Math.min(page.bottom, rect.bottom);
    if (right - left < 0.5 || bottom - top < 0.5) return [];
    return [
      {
        x: (left - page.left) / page.width,
        y: (top - page.top) / page.height,
        width: (right - left) / page.width,
        height: (bottom - top) / page.height,
      },
    ];
  });
}

export function highlightLineRects(
  rects: HighlightRect[],
  pageHeightToWidth: number,
): HighlightRect[] {
  const lines: { bounds: HighlightRect; firstIndex: number }[] = [];
  const fragments = Array.from(rects.entries()).sort((a, b) => a[1].x - b[1].x);
  // The PDF text layer can return both span and glyph boxes for one selection.
  for (const [index, rect] of fragments) {
    const bottom = rect.y + rect.height;
    const line = lines.find(({ bounds }) => {
      const tolerance = Math.min(bounds.height, rect.height) / 4;
      return (
        Math.abs(bounds.y - rect.y) <= tolerance &&
        Math.abs(bounds.y + bounds.height - bottom) <= tolerance &&
        rect.x <= bounds.x + bounds.width + tolerance * pageHeightToWidth
      );
    });
    if (line) {
      const { bounds } = line;
      const top = Math.min(bounds.y, rect.y);
      bounds.height = Math.max(bounds.y + bounds.height, bottom) - top;
      bounds.y = top;
      bounds.width = Math.max(bounds.width, rect.x + rect.width - bounds.x);
      line.firstIndex = Math.min(line.firstIndex, index);
    } else {
      lines.push({ bounds: { ...rect }, firstIndex: index });
    }
  }
  return lines
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map(({ bounds }) => bounds);
}

export function rotateRect(
  rect: HighlightRect,
  rotation: number,
): HighlightRect {
  const { x, y, width, height } = rect;
  switch ((rotation + 360) % 360) {
    case 90:
      return {
        x: Math.max(0, 1 - (y + height)),
        y: x,
        width: height,
        height: width,
      };
    case 180:
      return {
        x: Math.max(0, 1 - (x + width)),
        y: Math.max(0, 1 - (y + height)),
        width,
        height,
      };
    case 270:
      return {
        x: y,
        y: Math.max(0, 1 - (x + width)),
        width: height,
        height: width,
      };
    default:
      return rect;
  }
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

function roundCoord(value: number) {
  return Math.round(clamp01(value) * 10_000) / 10_000;
}

export function rotatePoint(
  point: FreehandPoint,
  rotation: number,
): FreehandPoint {
  const x = clamp01(point.x);
  const y = clamp01(point.y);
  switch ((rotation + 360) % 360) {
    case 90:
      return { x: clamp01(1 - y), y: x };
    case 180:
      return { x: clamp01(1 - x), y: clamp01(1 - y) };
    case 270:
      return { x: y, y: clamp01(1 - x) };
    default:
      return { x, y };
  }
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

export function simplifyFreehandPoints(
  points: FreehandPoint[],
  epsilon = 0.0012,
  pageHeightToWidth = 1,
): FreehandPoint[] {
  if (points.length <= 2) {
    return points.map(({ x, y }) => ({ x: roundCoord(x), y: roundCoord(y) }));
  }
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const epsSq = epsilon * epsilon;
  const scaleY = pageHeightToWidth > 0 ? pageHeightToWidth : 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length) {
    const segment = stack.pop();
    if (!segment) break;
    const [start, end] = segment;
    const a = points[start];
    const b = points[end];
    let maxDistSq = -1;
    let maxIndex = -1;
    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      const distSq = pointToSegmentDistSq(
        p.x,
        p.y * scaleY,
        a.x,
        a.y * scaleY,
        b.x,
        b.y * scaleY,
      );
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        maxIndex = i;
      }
    }
    if (maxDistSq > epsSq && maxIndex !== -1) {
      keep[maxIndex] = 1;
      stack.push([start, maxIndex], [maxIndex, end]);
    }
  }

  const simplified: FreehandPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) {
      simplified.push({
        x: roundCoord(points[i].x),
        y: roundCoord(points[i].y),
      });
    }
  }
  return simplified;
}

export function freehandPathLength(
  points: FreehandPoint[],
  viewportWidth: number,
  viewportHeight: number,
  rotation = 0,
): number {
  if (points.length < 2) return 0;
  let total = 0;
  let prev = rotatePoint(points[0], rotation);
  for (let i = 1; i < points.length; i++) {
    const curr = rotatePoint(points[i], rotation);
    total += Math.hypot(
      (curr.x - prev.x) * viewportWidth,
      (curr.y - prev.y) * viewportHeight,
    );
    prev = curr;
  }
  return total;
}

export function strokesBoundingRect(
  strokes: FreehandStroke[],
  pageHeightToWidth: number,
): HighlightRect {
  const ratio = pageHeightToWidth > 0 ? pageHeightToWidth : 1;
  const shortToWidth = Math.min(1, ratio);
  const shortToHeight = Math.min(1, 1 / ratio);
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let hasPoint = false;
  for (const stroke of strokes) {
    const padX = (stroke.width / 2) * shortToWidth;
    const padY = (stroke.width / 2) * shortToHeight;
    for (const point of stroke.points) {
      hasPoint = true;
      minX = Math.min(minX, point.x - padX);
      minY = Math.min(minY, point.y - padY);
      maxX = Math.max(maxX, point.x + padX);
      maxY = Math.max(maxY, point.y + padY);
    }
  }
  if (!hasPoint) return { x: 0, y: 0, width: 0.001, height: 0.001 };
  const x = clamp01(minX);
  const y = clamp01(minY);
  const right = clamp01(maxX);
  const bottom = clamp01(maxY);
  const width = Math.min(1 - x, Math.max(0.001, right - x));
  const height = Math.min(1 - y, Math.max(0.001, bottom - y));
  return {
    x: roundCoord(x),
    y: roundCoord(y),
    width: roundCoord(width),
    height: roundCoord(height),
  };
}

function fmtPx(value: number) {
  return String(Math.round(value * 10) / 10);
}

export function strokeSvgPath(
  points: FreehandPoint[],
  rotation: number,
  width: number,
  height: number,
): string {
  if (!points.length) return '';
  const mapped = points.map((point) => {
    const rotated = rotatePoint(point, rotation);
    return { x: rotated.x * width, y: rotated.y * height };
  });
  if (mapped.length === 1) {
    const p = mapped[0];
    return `M ${fmtPx(p.x)} ${fmtPx(p.y)} L ${fmtPx(p.x)} ${fmtPx(p.y)}`;
  }
  if (mapped.length === 2) {
    return `M ${fmtPx(mapped[0].x)} ${fmtPx(mapped[0].y)} L ${fmtPx(mapped[1].x)} ${fmtPx(mapped[1].y)}`;
  }
  let d = `M ${fmtPx(mapped[0].x)} ${fmtPx(mapped[0].y)}`;
  d += ` L ${fmtPx((mapped[0].x + mapped[1].x) / 2)} ${fmtPx((mapped[0].y + mapped[1].y) / 2)}`;
  for (let i = 1; i < mapped.length - 1; i++) {
    const midX = (mapped[i].x + mapped[i + 1].x) / 2;
    const midY = (mapped[i].y + mapped[i + 1].y) / 2;
    d += ` Q ${fmtPx(mapped[i].x)} ${fmtPx(mapped[i].y)} ${fmtPx(midX)} ${fmtPx(midY)}`;
  }
  const last = mapped[mapped.length - 1];
  d += ` L ${fmtPx(last.x)} ${fmtPx(last.y)}`;
  return d;
}

export type PdfAnchoredHighlight = SourceHighlight & {
  anchor: PdfHighlightAnchor;
};

export function pdfHighlightRects(anchor: PdfHighlightAnchor, page: number) {
  return anchor.page === page
    ? anchor.rects
    : (anchor.continuations?.find((part) => part.page === page)?.rects ?? []);
}

export function hitTestFreehandHighlight(
  x: number,
  y: number,
  highlight: Pick<PdfHighlightAnchor, 'strokes'>,
  rotation: number,
  viewportWidth: number,
  viewportHeight: number,
  minHitRadius = 7,
): boolean {
  const strokes = highlight.strokes;
  if (!strokes?.length || viewportWidth <= 0 || viewportHeight <= 0)
    return false;
  const shortEdge = Math.min(viewportWidth, viewportHeight);
  for (const stroke of strokes) {
    const radius = Math.max(minHitRadius, (stroke.width * shortEdge) / 2 + 3);
    const radiusSq = radius * radius;
    const pts = stroke.points.map((point) => {
      const rotated = rotatePoint(point, rotation);
      return { x: rotated.x * viewportWidth, y: rotated.y * viewportHeight };
    });
    if (pts.length === 1) {
      const dx = x - pts[0].x;
      const dy = y - pts[0].y;
      if (dx * dx + dy * dy <= radiusSq) return true;
      continue;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      if (
        pointToSegmentDistSq(
          x,
          y,
          pts[i].x,
          pts[i].y,
          pts[i + 1].x,
          pts[i + 1].y,
        ) <= radiusSq
      ) {
        return true;
      }
    }
  }
  return false;
}

export function rectStyle({ x, y, width, height }: HighlightRect) {
  return `left:${x * 100}%;top:${y * 100}%;width:${width * 100}%;height:${height * 100}%`;
}

const nearObservers = new Map<
  string,
  Map<
    Element | null,
    {
      observer: IntersectionObserver;
      resizeObserver?: ResizeObserver;
      callbacks: Map<Element, (visible: boolean) => void>;
    }
  >
>();

export function observeNear(
  node: HTMLElement,
  callback: (visible: boolean) => void,
  rootMargin = '600px 0px',
) {
  const root = node.closest('[data-pdf-scroll]');
  let byRoot = nearObservers.get(rootMargin);
  if (!byRoot) {
    byRoot = new Map();
    nearObservers.set(rootMargin, byRoot);
  }
  let group = byRoot.get(root);
  if (!group) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    let skippedWhileHidden = false;
    const observer = new IntersectionObserver(
      (entries) => {
        // Keep rendered canvases & text layers alive when an inactive tab panel is hidden.
        if (
          root instanceof HTMLElement &&
          root.clientWidth === 0 &&
          root.clientHeight === 0
        ) {
          skippedWhileHidden = true;
          return;
        }
        for (const entry of entries)
          callbacks.get(entry.target)?.(entry.isIntersecting);
      },
      { root, rootMargin },
    );
    let resizeObserver: ResizeObserver | undefined;
    if (root instanceof HTMLElement && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!skippedWhileHidden) return;
        if (root.clientWidth === 0 && root.clientHeight === 0) return;
        skippedWhileHidden = false;
        // Re-observe tracked nodes so pages scrolled/resized off-screen while hidden reconcile cleanly.
        for (const target of callbacks.keys()) {
          observer.unobserve(target);
          observer.observe(target);
        }
      });
      resizeObserver.observe(root);
    }
    group = { observer, resizeObserver, callbacks };
    byRoot.set(root, group);
  }

  const { observer, resizeObserver, callbacks } = group;
  callbacks.set(node, callback);
  observer.observe(node);
  return () => {
    observer.unobserve(node);
    callbacks.delete(node);
    if (callbacks.size) return;
    observer.disconnect();
    resizeObserver?.disconnect();
    byRoot.delete(root);
  };
}

const MAX_CONCURRENT_PDF_RENDERS = 2;
let activePdfRenders = 0;
const pdfRenderQueue: Array<{
  cancelled: boolean;
  start: () => Promise<void>;
}> = [];

function pumpPdfRenderQueue() {
  while (
    activePdfRenders < MAX_CONCURRENT_PDF_RENDERS &&
    pdfRenderQueue.length > 0
  ) {
    const next = pdfRenderQueue.shift();
    if (!next || next.cancelled) continue;
    activePdfRenders++;
    void next
      .start()
      .catch(() => {})
      .finally(() => {
        activePdfRenders--;
        pumpPdfRenderQueue();
      });
  }
}

export function schedulePdfRender(start: () => Promise<void>) {
  const job = { cancelled: false, start };
  pdfRenderQueue.push(job);
  pumpPdfRenderQueue();
  return () => {
    job.cancelled = true;
    const index = pdfRenderQueue.indexOf(job);
    if (index >= 0) pdfRenderQueue.splice(index, 1);
  };
}

export function isPdfRenderCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'RenderingCancelledException' ||
      error.name === 'AbortException')
  );
}

export interface FindHit {
  page: number;
  start: number;
  end: number;
}
