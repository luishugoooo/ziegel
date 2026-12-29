import type {
  FreehandStroke,
  FreehandTool,
  HighlightRect,
  FreehandPoint as Point,
  SourceHighlight,
} from '@ziegel/shared';

export const FREEHAND_STROKE_WIDTHS: Record<FreehandTool, number> = {
  highlighter: 0.025,
  pen: 0.0035,
};

export const clamp = (n: number, min = 0, max = 1) =>
  Math.min(max, Math.max(min, n));

export const PDF_STACK_PADDING = 12;
export const PDF_PAGE_GAP = 12;

export interface PinchLayoutSnapshot {
  viewportWidth: number;
  viewportHeight: number;
  startPageWidth: number;
  startNodeOffsetTop: number;
  startNodeHeight: number;
  startStackHeight: number;
  pageIndex: number;
  pageCount: number;
  anchorXFrac: number;
  anchorYFrac: number;
  originX: number;
  originY: number;
}

export interface PinchTransformResult {
  scale: number;
  tx: number;
  ty: number;
  settledScreenX: number;
  settledScreenY: number;
  clampedScrollLeft: number;
  clampedScrollTop: number;
}

/**
 * Computes the GPU preview transform for a two-finger PDF pinch so that the
 * preview respects the exact settled scroll bounds and horizontal centering
 * continuously during the gesture, eliminating post-pinch snap/jank on release.
 */
export function computePinchTransform(
  snapshot: PinchLayoutSnapshot,
  targetZoom: number,
  midX: number,
  midY: number,
  liveScrollLeft: number,
  liveScrollTop: number,
): PinchTransformResult {
  const {
    viewportWidth,
    viewportHeight,
    startPageWidth,
    startNodeOffsetTop,
    startNodeHeight,
    startStackHeight,
    pageIndex,
    pageCount,
    anchorXFrac,
    anchorYFrac,
    originX,
    originY,
  } = snapshot;

  const nextPageWidth = Math.max(
    1,
    (viewportWidth - PDF_STACK_PADDING * 2) * targetZoom,
  );
  const scale = nextPageWidth / Math.max(1, startPageWidth);

  const nextStackWidth = Math.max(
    viewportWidth,
    nextPageWidth + PDF_STACK_PADDING * 2,
  );
  const nextNodeOffsetLeft = (nextStackWidth - nextPageWidth) / 2;
  const nextMaxScrollLeft = Math.max(0, nextStackWidth - viewportWidth);

  const fixedAbove = PDF_STACK_PADDING + pageIndex * PDF_PAGE_GAP;
  const nextNodeOffsetTop =
    fixedAbove + Math.max(0, startNodeOffsetTop - fixedAbove) * scale;
  const nextNodeHeight = startNodeHeight * scale;

  const fixedTotal = PDF_STACK_PADDING * 2 + pageCount * PDF_PAGE_GAP;
  const nextStackHeight =
    fixedTotal + Math.max(0, startStackHeight - fixedTotal) * scale;
  const nextMaxScrollTop = Math.max(0, nextStackHeight - viewportHeight);

  const rawScrollLeft = nextNodeOffsetLeft + nextPageWidth * anchorXFrac - midX;
  const rawScrollTop = nextNodeOffsetTop + nextNodeHeight * anchorYFrac - midY;

  const clampedScrollLeft = clamp(rawScrollLeft, 0, nextMaxScrollLeft);
  const clampedScrollTop = clamp(rawScrollTop, 0, nextMaxScrollTop);

  const settledScreenX =
    nextNodeOffsetLeft + nextPageWidth * anchorXFrac - clampedScrollLeft;
  const settledScreenY =
    nextNodeOffsetTop + nextNodeHeight * anchorYFrac - clampedScrollTop;

  const tx = settledScreenX - originX + liveScrollLeft;
  const ty = settledScreenY - originY + liveScrollTop;

  return {
    scale,
    tx,
    ty,
    settledScreenX,
    settledScreenY,
    clampedScrollLeft,
    clampedScrollTop,
  };
}

/**
 * Generates an RFC-4122 v4 UUID that works in non-secure WebView contexts
 * (e.g. iPadOS WKWebView loaded from inline HTML / about:blank where
 * `crypto.randomUUID` is unavailable).
 */
export function randomId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function rotate({ x, y }: Point, degrees: number): Point {
  const cx = clamp(x);
  const cy = clamp(y);
  switch ((degrees + 360) % 360) {
    case 90:
      return { x: clamp(1 - cy), y: cx };
    case 180:
      return { x: clamp(1 - cx), y: clamp(1 - cy) };
    case 270:
      return { x: cy, y: clamp(1 - cx) };
    default:
      return { x: cx, y: cy };
  }
}

export function turnRect(rect: HighlightRect, degrees: number): HighlightRect {
  const a = rotate(rect, degrees);
  const b = rotate(
    { x: rect.x + rect.width, y: rect.y + rect.height },
    degrees,
  );
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

export function pageRects(h: SourceHighlight, page: number) {
  const a = h.anchor;
  if (a.kind !== 'pdf') return [];
  return a.page === page
    ? a.rects
    : (a.continuations?.find((c) => c.page === page)?.rects ?? []);
}

export function rectStyle({ x, y, width, height }: HighlightRect): string {
  return `left:${x * 100}%;top:${y * 100}%;width:${width * 100}%;height:${height * 100}%`;
}

export function normalizedRects(
  rects: Iterable<DOMRectReadOnly>,
  page: DOMRectReadOnly,
): HighlightRect[] {
  if (page.width <= 0 || page.height <= 0) return [];
  const result: HighlightRect[] = [];
  for (const rect of rects) {
    const left = Math.max(page.left, rect.left);
    const top = Math.max(page.top, rect.top);
    const right = Math.min(page.right, rect.right);
    const bottom = Math.min(page.bottom, rect.bottom);
    if (right - left < 0.5 || bottom - top < 0.5) continue;
    const x = clamp((left - page.left) / page.width);
    const y = clamp((top - page.top) / page.height);
    result.push({
      x,
      y,
      width: clamp((right - left) / page.width, 0, 1 - x),
      height: clamp((bottom - top) / page.height, 0, 1 - y),
    });
  }
  return result;
}

export function highlightLineRects(
  rects: readonly HighlightRect[],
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

function roundCoord(value: number) {
  return Math.round(clamp(value) * 10_000) / 10_000;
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
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

export function simplifyFreehandPoints(
  points: readonly Point[],
  epsilon = 0.001,
  pageHeightToWidth = 1,
): Point[] {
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

  const simplified: Point[] = [];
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

export function strokesBoundingRect(
  strokes: readonly FreehandStroke[],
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
  const x = clamp(minX);
  const y = clamp(minY);
  const right = clamp(maxX);
  const bottom = clamp(maxY);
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

/** Smooth midpoint quadratic Bézier SVG path in viewBox coordinates. */
export function strokeSvgPath(
  points: readonly Point[],
  rotation: number,
  width: number,
  height: number,
): string {
  if (!points.length) return '';
  const mapped = points.map((point) => {
    const rotated = rotate(point, rotation);
    return { x: rotated.x * width, y: rotated.y * height };
  });
  if (mapped.length === 1) {
    const p = mapped[0];
    return `M ${fmtPx(p.x)} ${fmtPx(p.y)} L ${fmtPx(p.x + 0.01)} ${fmtPx(p.y)}`;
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

export function hit(
  h: SourceHighlight,
  page: number,
  p: Point,
  w: number,
  height: number,
) {
  const a = h.anchor;
  if (a.kind !== 'pdf') return false;
  if (a.strokes?.length) {
    return (
      a.page === page &&
      a.strokes.some((s) =>
        s.points.some((b, i) => {
          const start = s.points[i - 1] ?? b;
          const dx = (b.x - start.x) * w,
            dy = (b.y - start.y) * height,
            x = (p.x - start.x) * w,
            y = (p.y - start.y) * height;
          const t = clamp((x * dx + y * dy) / (dx * dx + dy * dy || 1));
          return (
            Math.hypot(x - dx * t, y - dy * t) <=
            Math.max(10, 8 + (s.width * Math.min(w, height)) / 2)
          );
        }),
      )
    );
  }
  return pageRects(h, page).some(
    (r) =>
      p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height,
  );
}

// Keep corners and stroke endpoints while dropping sub-pixel jitter.
export function appendInkPoint(
  points: Point[],
  point: Point,
  width: number,
  height: number,
  final = false,
) {
  const last = points.at(-1);
  if (last) {
    const distance = Math.hypot(
      (last.x - point.x) * width,
      (last.y - point.y) * height,
    );
    if (distance === 0 || (!final && distance < 0.8)) return;
  }
  points.push(point);
}
