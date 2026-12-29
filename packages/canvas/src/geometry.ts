import { compareCanvasOrder, normalizeFinite } from './schema.js';
import {
  CANVAS_BOTTOM_MARGIN,
  type CanvasAffine,
  type CanvasBounds,
  type CanvasFile,
  type CanvasHighlightPlacement,
  type CanvasInk,
  type CanvasItemRect,
  type CanvasPoint,
  type CanvasResizeEdge,
  type CanvasStroke,
  type CanvasViewport,
  DEFAULT_CANVAS_ITEM_MARGIN,
  DEFAULT_CANVAS_ITEM_WIDTH,
  DEFAULT_CANVAS_WIDTH,
  ESTIMATED_CANVAS_ITEM_HEIGHT,
  MAX_CANVAS_ITEM_WIDTH,
  MIN_CANVAS_ITEM_WIDTH,
} from './types.js';

export interface SampledPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  azimuth: number;
  altitude: number;
}

export interface OutlinePoint {
  x: number;
  y: number;
}

export function applyAffine(
  transform: CanvasAffine,
  x: number,
  y: number,
): OutlinePoint {
  const [a, b, c, d, tx, ty] = transform;
  return {
    x: a * x + c * y + tx,
    y: b * x + d * y + ty,
  };
}

/**
 * Unwraps azimuth angles (radians) so B-spline interpolation never jumps across `±π`.
 */
function unwrapAzimuths(points: readonly CanvasPoint[]): number[] {
  if (points.length === 0) return [];
  const unwrapped = new Array<number>(points.length);
  unwrapped[0] = points[0][7];
  for (let i = 1; i < points.length; i += 1) {
    let delta = (points[i][7] - unwrapped[i - 1]) % (2 * Math.PI);
    if (delta > Math.PI) delta -= 2 * Math.PI;
    if (delta < -Math.PI) delta += 2 * Math.PI;
    unwrapped[i] = unwrapped[i - 1] + delta;
  }
  return unwrapped;
}

function phantomStart(p0: number, p1: number): number {
  return 2 * p0 - p1;
}

function phantomEnd(pn1: number, pn2: number): number {
  return 2 * pn1 - pn2;
}

function evalBSplineScalar(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  u: number,
): number {
  const u2 = u * u;
  const u3 = u2 * u;
  const om = 1 - u;
  const b0 = (om * om * om) / 6;
  const b1 = (3 * u3 - 6 * u2 + 4) / 6;
  const b2 = (-3 * u3 + 3 * u2 + 3 * u + 1) / 6;
  const b3 = u3 / 6;
  return b0 * p0 + b1 * p1 + b2 * p2 + b3 * p3;
}

function getChannel(
  points: readonly CanvasPoint[],
  azimuths: readonly number[],
  index: number,
): SampledPoint {
  const n = points.length;
  if (index >= 0 && index < n) {
    const pt = points[index];
    return {
      x: pt[0],
      y: pt[1],
      width: pt[3],
      height: pt[4],
      opacity: pt[5],
      azimuth: azimuths[index],
      altitude: pt[8],
    };
  }
  if (n === 1) {
    const pt = points[0];
    return {
      x: pt[0],
      y: pt[1],
      width: pt[3],
      height: pt[4],
      opacity: pt[5],
      azimuth: azimuths[0],
      altitude: pt[8],
    };
  }
  if (index < 0) {
    const a = points[0];
    const b = points[1];
    return {
      x: phantomStart(a[0], b[0]),
      y: phantomStart(a[1], b[1]),
      width: Math.max(0.1, phantomStart(a[3], b[3])),
      height: Math.max(0.1, phantomStart(a[4], b[4])),
      opacity: Math.min(1, Math.max(0, phantomStart(a[5], b[5]))),
      azimuth: phantomStart(azimuths[0], azimuths[1]),
      altitude: phantomStart(a[8], b[8]),
    };
  }
  const a = points[n - 1];
  const b = points[n - 2];
  return {
    x: phantomEnd(a[0], b[0]),
    y: phantomEnd(a[1], b[1]),
    width: Math.max(0.1, phantomEnd(a[3], b[3])),
    height: Math.max(0.1, phantomEnd(a[4], b[4])),
    opacity: Math.min(1, Math.max(0, phantomEnd(a[5], b[5]))),
    azimuth: phantomEnd(azimuths[n - 1], azimuths[n - 2]),
    altitude: phantomEnd(a[8], b[8]),
  };
}

/**
 * Evaluates a uniform cubic B-spline at parameter `t ∈ [0, points.length - 1]`
 * using linearly extrapolated phantom endpoints so `t = 0` passes through `P[0]`
 * and `t = n - 1` passes through `P[n - 1]`.
 */
export function evaluateUniformCubicBSpline(
  points: readonly CanvasPoint[],
  t: number,
  unwrappedAzimuths?: readonly number[],
): SampledPoint {
  const n = points.length;
  if (n === 0) {
    throw new Error('Cannot evaluate empty stroke path.');
  }
  const azimuths = unwrappedAzimuths ?? unwrapAzimuths(points);
  if (n === 1) {
    return getChannel(points, azimuths, 0);
  }
  const clamped = Math.max(0, Math.min(n - 1, t));
  const seg = Math.min(Math.floor(clamped), n - 2);
  const u = clamped - seg;

  const p0 = getChannel(points, azimuths, seg - 1);
  const p1 = getChannel(points, azimuths, seg);
  const p2 = getChannel(points, azimuths, seg + 1);
  const p3 = getChannel(points, azimuths, seg + 2);

  return {
    x: evalBSplineScalar(p0.x, p1.x, p2.x, p3.x, u),
    y: evalBSplineScalar(p0.y, p1.y, p2.y, p3.y, u),
    width: Math.max(
      0.1,
      evalBSplineScalar(p0.width, p1.width, p2.width, p3.width, u),
    ),
    height: Math.max(
      0.1,
      evalBSplineScalar(p0.height, p1.height, p2.height, p3.height, u),
    ),
    opacity: Math.min(
      1,
      Math.max(
        0,
        evalBSplineScalar(p0.opacity, p1.opacity, p2.opacity, p3.opacity, u),
      ),
    ),
    azimuth: evalBSplineScalar(
      p0.azimuth,
      p1.azimuth,
      p2.azimuth,
      p3.azimuth,
      u,
    ),
    altitude: evalBSplineScalar(
      p0.altitude,
      p1.altitude,
      p2.altitude,
      p3.altitude,
      u,
    ),
  };
}

/**
 * Adaptively samples a stroke's centerline & appearance attributes.
 */
export function sampleStrokePath(
  stroke: Pick<CanvasStroke, 'points' | 'curve'>,
  stepPx = 2.0,
): SampledPoint[] {
  const { points, curve } = stroke;
  if (points.length === 0) return [];
  const azimuths = unwrapAzimuths(points);
  if (points.length === 1) {
    return [getChannel(points, azimuths, 0)];
  }
  if (curve === 'polyline-v1') {
    return points.map((_, i) => getChannel(points, azimuths, i));
  }

  const samples: SampledPoint[] = [];
  const minStep = Math.max(0.5, stepPx);
  for (let seg = 0; seg < points.length - 1; seg += 1) {
    const a = points[seg];
    const b = points[seg + 1];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const widthDelta = Math.abs(b[3] - a[3]) + Math.abs(b[4] - a[4]);
    const angleDelta = Math.abs(azimuths[seg + 1] - azimuths[seg]);
    const subdivisions = Math.max(
      1,
      Math.min(
        24,
        Math.ceil(
          Math.max(dist / minStep, widthDelta / 0.75, angleDelta / 0.15),
        ),
      ),
    );
    const startStep = seg === 0 ? 0 : 1;
    for (let k = startStep; k <= subdivisions; k += 1) {
      const t = seg + k / subdivisions;
      samples.push(evaluateUniformCubicBSpline(points, t, azimuths));
    }
  }
  return samples;
}

/**
 * Computes the supporting half-width offset along unit normal `(nx, ny)` for an
 * oriented elliptical nib `Q = R diag(rx², ry²) Rᵀ` via `Qn / sqrt(nᵀQn)`.
 */
function nibSupportingOffset(
  ink: CanvasInk,
  sample: SampledPoint,
  nx: number,
  ny: number,
): OutlinePoint {
  const rx = Math.max(0.25, sample.width * 0.5);
  const ry = Math.max(0.25, sample.height * 0.5);

  if (ink === 'pen' || ink === 'monoline' || Math.abs(rx - ry) < 1e-3) {
    const r = (rx + ry) * 0.5;
    return { x: nx * r, y: ny * r };
  }

  const cos = Math.cos(sample.azimuth);
  const sin = Math.sin(sample.azimuth);
  // Rotate normal into nib local frame: nLocal = Rᵀ n
  const nlx = cos * nx + sin * ny;
  const nly = -sin * nx + cos * ny;
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const denom = Math.sqrt(rx2 * nlx * nlx + ry2 * nly * nly);
  if (denom <= 1e-9) {
    return { x: nx * rx, y: ny * rx };
  }
  // Supporting point in local frame: (rx² nlx, ry² nly) / denom
  const sx = (rx2 * nlx) / denom;
  const sy = (ry2 * nly) / denom;
  // Rotate back to canvas frame: R s
  return {
    x: cos * sx - sin * sy,
    y: sin * sx + cos * sy,
  };
}

function ellipsePoint(
  ink: CanvasInk,
  sample: SampledPoint,
  angle: number,
): OutlinePoint {
  const rx = Math.max(0.25, sample.width * 0.5);
  const ry = Math.max(0.25, sample.height * 0.5);
  if (ink === 'pen' || ink === 'monoline' || Math.abs(rx - ry) < 1e-3) {
    const r = (rx + ry) * 0.5;
    return {
      x: sample.x + Math.cos(angle) * r,
      y: sample.y + Math.sin(angle) * r,
    };
  }
  const cosA = Math.cos(sample.azimuth);
  const sinA = Math.sin(sample.azimuth);
  const lx = Math.cos(angle) * rx;
  const ly = Math.sin(angle) * ry;
  return {
    x: sample.x + cosA * lx - sinA * ly,
    y: sample.y + sinA * lx + cosA * ly,
  };
}

function buildDotPolygon(
  ink: CanvasInk,
  sample: SampledPoint,
  segments = 16,
): OutlinePoint[] {
  const polygon: OutlinePoint[] = [];
  for (let i = 0; i < segments; i += 1) {
    const angle = (i / segments) * Math.PI * 2;
    polygon.push(ellipsePoint(ink, sample, angle));
  }
  return polygon;
}

function buildCapArc(
  ink: CanvasInk,
  sample: SampledPoint,
  tangentX: number,
  tangentY: number,
  steps = 6,
): OutlinePoint[] {
  // Sweep normals, not contact-point angles. These differ for tilted nibs.
  const tangentAngle = Math.atan2(tangentY, tangentX);
  const startAngle = tangentAngle + Math.PI / 2;
  const delta = -Math.PI;

  const arc: OutlinePoint[] = [];
  for (let i = 1; i < steps; i += 1) {
    const angle = startAngle + (delta * i) / steps;
    const nx = Math.cos(angle);
    const ny = Math.sin(angle);
    const offset = nibSupportingOffset(ink, sample, nx, ny);
    arc.push({ x: sample.x + offset.x, y: sample.y + offset.y });
  }
  return arc;
}

/**
 * Generates a closed, transformed variable-width outline polygon for a stroke.
 * Shared between Canvas 2D rendering and SVG export.
 */
export function buildStrokeOutline(
  stroke: CanvasStroke,
  stepPx = 2.0,
): OutlinePoint[] {
  const rawSamples = sampleStrokePath(stroke, stepPx);
  if (rawSamples.length === 0) return [];

  // Deduplicate nearly-coincident consecutive samples while preserving endpoints.
  const samples: SampledPoint[] = [rawSamples[0]];
  for (let i = 1; i < rawSamples.length; i += 1) {
    const prev = samples[samples.length - 1];
    const curr = rawSamples[i];
    if (
      Math.hypot(curr.x - prev.x, curr.y - prev.y) > 0.05 ||
      i === rawSamples.length - 1
    ) {
      samples.push(curr);
    }
  }

  let polygon: OutlinePoint[];
  if (
    samples.length === 1 ||
    (samples.length === 2 &&
      Math.hypot(samples[1].x - samples[0].x, samples[1].y - samples[0].y) <
        0.05)
  ) {
    polygon = buildDotPolygon(stroke.ink, samples[0]);
  } else {
    const left: OutlinePoint[] = [];
    const right: OutlinePoint[] = [];
    let lastTx = 1;
    let lastTy = 0;

    for (let i = 0; i < samples.length; i += 1) {
      const prev = samples[Math.max(0, i - 1)];
      const next = samples[Math.min(samples.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let ty = next.y - prev.y;
      let len = Math.hypot(tx, ty);
      if (len < 1e-4) {
        tx = lastTx;
        ty = lastTy;
        len = 1;
      } else {
        tx /= len;
        ty /= len;
        lastTx = tx;
        lastTy = ty;
      }
      const nx = -ty;
      const ny = tx;
      const sample = samples[i];
      const offsetL = nibSupportingOffset(stroke.ink, sample, nx, ny);
      const offsetR = nibSupportingOffset(stroke.ink, sample, -nx, -ny);
      left.push({ x: sample.x + offsetL.x, y: sample.y + offsetL.y });
      right.push({ x: sample.x + offsetR.x, y: sample.y + offsetR.y });
    }

    const first = samples[0];
    const second = samples[1];
    const startLen = Math.hypot(second.x - first.x, second.y - first.y) || 1;
    const startOutTx = -(second.x - first.x) / startLen;
    const startOutTy = -(second.y - first.y) / startLen;

    const last = samples[samples.length - 1];
    const beforeLast = samples[samples.length - 2];
    const endLen =
      Math.hypot(last.x - beforeLast.x, last.y - beforeLast.y) || 1;
    const endOutTx = (last.x - beforeLast.x) / endLen;
    const endOutTy = (last.y - beforeLast.y) / endLen;

    const endCap = buildCapArc(stroke.ink, last, endOutTx, endOutTy);
    const startCap = buildCapArc(stroke.ink, first, startOutTx, startOutTy);

    polygon = [...left, ...endCap, ...right.reverse(), ...startCap];
  }

  return polygon.map((pt) => applyAffine(stroke.transform, pt.x, pt.y));
}

export function strokeBounds(stroke: CanvasStroke): CanvasBounds {
  const [a, b, c, d] = stroke.transform;
  const scaleX = Math.hypot(a, c);
  const scaleY = Math.hypot(b, d);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const pt of stroke.points) {
    const transformed = applyAffine(stroke.transform, pt[0], pt[1]);
    const radius = Math.max(pt[3], pt[4], 1) * 0.5;
    if (transformed.x - radius * scaleX < minX)
      minX = transformed.x - radius * scaleX;
    if (transformed.y - radius * scaleY < minY)
      minY = transformed.y - radius * scaleY;
    if (transformed.x + radius * scaleX > maxX)
      maxX = transformed.x + radius * scaleX;
    if (transformed.y + radius * scaleY > maxY)
      maxY = transformed.y + radius * scaleY;
  }

  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

export function canvasBounds(
  file: Pick<CanvasFile, 'strokes' | 'items'>,
  estimateItemHeight = ESTIMATED_CANVAS_ITEM_HEIGHT,
): CanvasBounds | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const stroke of file.strokes) {
    const b = strokeBounds(stroke);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  for (const item of file.items) {
    if (item.x < minX) minX = item.x;
    if (item.y < minY) minY = item.y;
    if (item.x + item.width > maxX) maxX = item.x + item.width;
    if (item.y + estimateItemHeight > maxY) maxY = item.y + estimateItemHeight;
  }

  if (!Number.isFinite(minX)) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

export function canvasContentHeight(
  file: Pick<CanvasFile, 'width' | 'strokes' | 'items'>,
  minHeight = DEFAULT_CANVAS_WIDTH,
): number {
  const bounds = canvasBounds(file);
  if (!bounds) return minHeight;
  return Math.max(minHeight, Math.ceil(bounds.maxY + CANVAS_BOTTOM_MARGIN));
}

export function canvasItemWidthRange(canvasWidth: number): {
  min: number;
  max: number;
} {
  const safeCanvas =
    Number.isFinite(canvasWidth) && canvasWidth > 0
      ? canvasWidth
      : DEFAULT_CANVAS_WIDTH;
  const max = Math.max(1, Math.min(MAX_CANVAS_ITEM_WIDTH, safeCanvas));
  const min = Math.min(MIN_CANVAS_ITEM_WIDTH, max);
  return { min, max };
}

/**
 * Clamps a highlight card placement so it stays inside `[0, canvasWidth]` horizontally,
 * `y >= 0` vertically, and within sensible min/max card widths.
 */
export function clampHighlightPlacement(
  placement: CanvasHighlightPlacement,
  canvasWidth: number,
): CanvasHighlightPlacement {
  const safeCanvas =
    Number.isFinite(canvasWidth) && canvasWidth > 0
      ? canvasWidth
      : DEFAULT_CANVAS_WIDTH;
  const { min, max } = canvasItemWidthRange(safeCanvas);
  const rawWidth = Number.isFinite(placement.width)
    ? placement.width
    : DEFAULT_CANVAS_ITEM_WIDTH;
  const width = Math.min(max, Math.max(min, rawWidth));
  const maxX = Math.max(0, safeCanvas - width);
  const rawX = Number.isFinite(placement.x) ? placement.x : 0;
  const rawY = Number.isFinite(placement.y) ? placement.y : 0;
  return {
    x: normalizeFinite(Math.min(maxX, Math.max(0, rawX)), 3),
    y: normalizeFinite(Math.max(0, rawY), 3),
    width: normalizeFinite(width, 3),
  };
}

/**
 * Resizes a highlight card from its left or right edge while anchoring the opposite edge
 * and respecting canvas boundaries and min/max card width constraints.
 */
export function resizeHighlightPlacement(
  current: CanvasHighlightPlacement,
  edge: CanvasResizeEdge,
  deltaX: number,
  canvasWidth: number,
): CanvasHighlightPlacement {
  const safeCanvas =
    Number.isFinite(canvasWidth) && canvasWidth > 0
      ? canvasWidth
      : DEFAULT_CANVAS_WIDTH;
  const clamped = clampHighlightPlacement(current, safeCanvas);
  const { min, max } = canvasItemWidthRange(safeCanvas);
  const dx = Number.isFinite(deltaX) ? deltaX : 0;

  if (edge === 'right') {
    const maxAllowed = Math.min(max, Math.max(min, safeCanvas - clamped.x));
    const width = Math.min(maxAllowed, Math.max(min, clamped.width + dx));
    return {
      x: clamped.x,
      y: clamped.y,
      width: normalizeFinite(width, 3),
    };
  }

  const rightEdge = Math.min(safeCanvas, clamped.x + clamped.width);
  const minX = Math.max(0, rightEdge - max);
  const maxX = Math.max(minX, rightEdge - min);
  const nextX = Math.min(maxX, Math.max(minX, clamped.x + dx));
  const width = Math.max(min, rightEdge - nextX);
  return {
    x: normalizeFinite(nextX, 3),
    y: clamped.y,
    width: normalizeFinite(width, 3),
  };
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  gap = 12,
): boolean {
  return (
    ax < bx + bw + gap &&
    ax + aw + gap > bx &&
    ay < by + bh + gap &&
    ay + ah + gap > by
  );
}

/**
 * Computes a clean, non-stacking initial placement for a newly embedded highlight.
 * When `viewport` is supplied, places the card inside the visible viewport using
 * vertical stacking -> second column -> diagonal cascade so repeated embeds never
 * stack invisibly on top of each other.
 */
export function computeNextHighlightPlacement(
  file: Pick<CanvasFile, 'width' | 'strokes' | 'items'>,
  options?: {
    viewport?: CanvasViewport;
    preferredWidth?: number;
    estimatedHeight?: number;
  },
): CanvasHighlightPlacement {
  const safeCanvas =
    Number.isFinite(file.width) && file.width > 0
      ? file.width
      : DEFAULT_CANVAS_WIDTH;
  const { min, max } = canvasItemWidthRange(safeCanvas);
  const margin = Math.min(
    DEFAULT_CANVAS_ITEM_MARGIN,
    Math.floor(safeCanvas * 0.08),
  );
  const defaultWidth = Math.min(
    options?.preferredWidth ?? DEFAULT_CANVAS_ITEM_WIDTH,
    Math.max(min, safeCanvas - margin * 2),
  );
  const width = Math.min(max, Math.max(min, defaultWidth));
  const height = Math.max(
    64,
    options?.estimatedHeight ?? ESTIMATED_CANVAS_ITEM_HEIGHT,
  );
  const gap = 20;

  const hasOverlap = (x: number, y: number) =>
    file.items.some((item) =>
      rectsOverlap(x, y, width, height, item.x, item.y, item.width, height, 8),
    );

  const hasOriginCollision = (x: number, y: number) =>
    file.items.some(
      (item) => Math.abs(item.x - x) < 20 && Math.abs(item.y - y) < 20,
    );

  const vp = options?.viewport;
  if (
    vp &&
    Number.isFinite(vp.minY) &&
    Number.isFinite(vp.maxY) &&
    vp.maxY > vp.minY + 40
  ) {
    const startY = Math.max(margin, Math.round(vp.minY + 36));
    const maxY = Math.max(startY, Math.round(vp.maxY - height - 24));
    const colXs: number[] = [margin];
    const col2X = margin + width + 24;
    if (col2X + width <= safeCanvas - margin + 12) {
      colXs.push(col2X);
    }

    // 1. Try clean non-overlapping slots across columns inside the viewport.
    for (const colX of colXs) {
      let y = startY;
      while (y <= maxY) {
        if (!hasOverlap(colX, y)) {
          return clampHighlightPlacement({ x: colX, y, width }, safeCanvas);
        }
        y += height + gap;
      }
    }

    // 2. Viewport columns are busy: cascade diagonally inside the viewport so
    //    no two cards stack invisibly at the exact same origin.
    const maxCascadeX = Math.max(margin, safeCanvas - width - margin);
    for (let step = 0; step < 32; step += 1) {
      const spanX = Math.max(1, maxCascadeX - margin);
      const cx = margin + ((step * 32) % (spanX + 1));
      const spanY = Math.max(1, maxY - startY + 1);
      const cy = startY + ((step * 36) % spanY);
      if (!hasOriginCollision(cx, cy)) {
        return clampHighlightPlacement({ x: cx, y: cy, width }, safeCanvas);
      }
    }

    return clampHighlightPlacement({ x: margin, y: startY, width }, safeCanvas);
  }

  // Without a viewport (e.g., closed canvas), place cleanly below existing content.
  const bounds = canvasBounds(file, height);
  const baseY = bounds ? Math.ceil(bounds.maxY + 32) : margin;
  let candidateY = baseY;
  for (let step = 0; step < 32; step += 1) {
    if (!hasOverlap(margin, candidateY)) {
      return clampHighlightPlacement(
        { x: margin, y: candidateY, width },
        safeCanvas,
      );
    }
    candidateY += height + gap;
  }
  return clampHighlightPlacement(
    { x: margin, y: candidateY, width },
    safeCanvas,
  );
}

/**
 * Hit-tests canvas item rectangles in front-to-back `(z, id)` order.
 * Exact interior hits always win over expanded `hitSlop` hits.
 */
export function hitTestCanvasItem(
  items: readonly CanvasItemRect[],
  point: OutlinePoint,
  hitSlop = 0,
): CanvasItemRect | null {
  if (items.length === 0) return null;
  const frontToBack = [...items].sort((a, b) => compareCanvasOrder(b, a));
  for (const item of frontToBack) {
    if (
      point.x >= item.x &&
      point.x <= item.x + item.width &&
      point.y >= item.y &&
      point.y <= item.y + item.height
    ) {
      return item;
    }
  }
  const slop = Math.max(0, hitSlop);
  if (slop > 0) {
    for (const item of frontToBack) {
      if (
        point.x >= item.x - slop &&
        point.x <= item.x + item.width + slop &&
        point.y >= item.y - slop &&
        point.y <= item.y + item.height + slop
      ) {
        return item;
      }
    }
  }
  return null;
}

/**
 * Hit-tests the left and right resize handles of a selected item rectangle.
 */
export function hitTestResizeHandle(
  rect: CanvasItemRect,
  point: OutlinePoint,
  handleHalfWidth = 16,
  verticalPadding = 6,
): CanvasResizeEdge | null {
  if (
    point.y < rect.y - verticalPadding ||
    point.y > rect.y + rect.height + verticalPadding
  ) {
    return null;
  }
  const distLeft = Math.abs(point.x - rect.x);
  const distRight = Math.abs(point.x - (rect.x + rect.width));
  if (distLeft <= handleHalfWidth && distLeft <= distRight) {
    return 'left';
  }
  if (distRight <= handleHalfWidth) {
    return 'right';
  }
  return null;
}
