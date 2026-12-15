import type {
  HighlightRect,
  FreehandPoint as Point,
  SourceHighlight,
} from '@ziegel/shared';
export const clamp = (n: number, min = 0, max = 1) =>
  Math.min(max, Math.max(min, n));
export function rotate({ x, y }: Point, degrees: number): Point {
  switch ((degrees + 360) % 360) {
    case 90:
      return { x: 1 - y, y: x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}
export function turnRect(rect: HighlightRect, degrees: number) {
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
export function hit(
  h: SourceHighlight,
  page: number,
  p: Point,
  w: number,
  height: number,
) {
  const a = h.anchor;
  if (a.kind !== 'pdf') return false;
  if (
    pageRects(h, page).some(
      (r) =>
        p.x >= r.x &&
        p.x <= r.x + r.width &&
        p.y >= r.y &&
        p.y <= r.y + r.height,
    )
  )
    return true;
  return (
    a.page === page &&
    a.strokes?.some((s) =>
      s.points.some((b, i) => {
        const start = s.points[i - 1] ?? b;
        const dx = (b.x - start.x) * w,
          dy = (b.y - start.y) * height,
          x = (p.x - start.x) * w,
          y = (p.y - start.y) * height;
        const t = clamp((x * dx + y * dy) / (dx * dx + dy * dy || 1));
        return (
          Math.hypot(x - dx * t, y - dy * t) <=
          8 + (s.width * Math.min(w, height)) / 2
        );
      }),
    )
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
