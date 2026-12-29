import {
  CANVAS_FILE_VERSION,
  CANVAS_POINT_CHUNK_SIZE,
  CANVAS_POINT_TUPLE_LENGTH,
  type CanvasAffine,
  type CanvasCurve,
  type CanvasFile,
  type CanvasHighlightItem,
  type CanvasHighlightPlacement,
  type CanvasInk,
  type CanvasItem,
  type CanvasOp,
  type CanvasPaper,
  type CanvasPoint,
  type CanvasSemanticColor,
  type CanvasStroke,
  canvasCurves,
  canvasInks,
  canvasPapers,
  canvasSemanticColors,
  DEFAULT_CANVAS_WIDTH,
  IDENTITY_AFFINE,
  MAX_CANVAS_CHUNKS_PER_STROKE,
  MAX_CANVAS_ITEMS,
  MAX_CANVAS_POINTS_PER_STROKE,
  MAX_CANVAS_STROKES,
} from './types.js';

const POINT_CHUNK_BINARY_VERSION = 1;
const POINT_CHUNK_HEADER_BYTES = 4; // u8 version, u8 reserved, u16 pointCount (LE)
const POINT_BYTES = CANVAS_POINT_TUPLE_LENGTH * 4; // 10 * Float32 = 40 bytes

const HEX_COLOR_RE = /^#[0-9a-f]{8}$/;
const UUID_OR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

const INK_SET = new Set<string>(canvasInks);
const PAPER_SET = new Set<string>(canvasPapers);
const CURVE_SET = new Set<string>(canvasCurves);
const SEMANTIC_COLOR_SET = new Set<string>(canvasSemanticColors);

export function isCanvasInk(value: unknown): value is CanvasInk {
  return typeof value === 'string' && INK_SET.has(value);
}

export function isCanvasPaper(value: unknown): value is CanvasPaper {
  return typeof value === 'string' && PAPER_SET.has(value);
}

export function isCanvasCurve(value: unknown): value is CanvasCurve {
  return typeof value === 'string' && CURVE_SET.has(value);
}

export function isCanvasSemanticColor(
  value: unknown,
): value is CanvasSemanticColor {
  return typeof value === 'string' && SEMANTIC_COLOR_SET.has(value);
}

export function isCanvasId(value: unknown): value is string {
  return typeof value === 'string' && UUID_OR_ID_RE.test(value);
}

export function normalizeHexColor(value: string): string {
  const lower = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(lower)) return `${lower}ff`;
  if (HEX_COLOR_RE.test(lower)) return lower;
  throw new Error(`Invalid canvas color: ${value}`);
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

export function normalizeFinite(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Non-finite numeric value: ${String(value)}`);
  }
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  if (!Number.isFinite(rounded)) throw new Error('Canvas value out of range.');
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function isValidAffine(value: unknown): value is CanvasAffine {
  if (!Array.isArray(value) || value.length !== 6) return false;
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) return false;
  }
  const [a, b, c, d] = value;
  const det = a * d - b * c;
  return Number.isFinite(det) && Math.abs(det) > 1e-9;
}

export function isValidPoint(value: unknown): value is CanvasPoint {
  if (!Array.isArray(value) || value.length !== CANVAS_POINT_TUPLE_LENGTH) {
    return false;
  }
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) return false;
  }
  if (!value.every((n) => Number.isFinite(Math.fround(n)))) return false;
  const [, , timeMs, width, height, opacity, force, , , secondaryScale] = value;
  return (
    timeMs >= 0 &&
    width >= 0 &&
    height >= 0 &&
    opacity >= 0 &&
    opacity <= 1.0001 &&
    force >= 0 &&
    secondaryScale >= 0
  );
}

export function isValidPlacement(
  value: unknown,
): value is CanvasHighlightPlacement {
  if (!value || typeof value !== 'object') return false;
  const { x, y, width } = value as Record<string, unknown>;
  return (
    typeof x === 'number' &&
    Number.isFinite(x) &&
    typeof y === 'number' &&
    Number.isFinite(y) &&
    typeof width === 'number' &&
    Number.isFinite(width) &&
    width >= 0.001 &&
    width <= 16_384
  );
}

export function isValidCanvasStroke(value: unknown): value is CanvasStroke {
  if (!value || typeof value !== 'object') return false;
  const stroke = value as Record<string, unknown>;
  if (!isCanvasId(stroke.id)) return false;
  if (
    typeof stroke.z !== 'number' ||
    !Number.isSafeInteger(stroke.z) ||
    stroke.z < 0
  ) {
    return false;
  }
  if (!isCanvasInk(stroke.ink)) return false;
  if (!isValidHexColor(stroke.color)) return false;
  if (
    stroke.semanticColor !== undefined &&
    !isCanvasSemanticColor(stroke.semanticColor)
  ) {
    return false;
  }
  if (
    typeof stroke.seed !== 'number' ||
    !Number.isInteger(stroke.seed) ||
    stroke.seed < 0 ||
    stroke.seed > 0xffffffff
  ) {
    return false;
  }
  if (
    typeof stroke.createdMs !== 'number' ||
    !Number.isSafeInteger(Math.round(stroke.createdMs)) ||
    stroke.createdMs < 0
  ) {
    return false;
  }
  if (!isValidAffine(stroke.transform)) return false;
  if (!isCanvasCurve(stroke.curve)) return false;
  if (stroke.mask !== undefined && typeof stroke.mask !== 'string') {
    return false;
  }
  if (
    !Array.isArray(stroke.points) ||
    stroke.points.length === 0 ||
    stroke.points.length > MAX_CANVAS_POINTS_PER_STROKE
  ) {
    return false;
  }
  return stroke.points.every(isValidPoint);
}

export function isValidCanvasItem(value: unknown): value is CanvasItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (!isCanvasId(item.id)) return false;
  if (
    typeof item.z !== 'number' ||
    !Number.isSafeInteger(item.z) ||
    item.z < 0
  ) {
    return false;
  }
  if (item.kind !== 'highlight') return false;
  if (
    typeof item.highlightId !== 'string' ||
    item.highlightId.length === 0 ||
    item.highlightId.length > 256
  ) {
    return false;
  }
  return isValidPlacement(item);
}

export function compareCanvasOrder(
  left: { z: number; id: string },
  right: { z: number; id: string },
): number {
  if (left.z !== right.z) return left.z - right.z;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function assertValidCanvasFile(
  value: unknown,
): asserts value is CanvasFile {
  if (!value || typeof value !== 'object') {
    throw new Error('Canvas file must be an object.');
  }
  const file = value as Record<string, unknown>;
  if (file.version !== CANVAS_FILE_VERSION) {
    throw new Error(`Unsupported canvas file version: ${String(file.version)}`);
  }
  if (file.id !== undefined && !isCanvasId(file.id)) {
    throw new Error('Invalid canvas id.');
  }
  if (
    typeof file.width !== 'number' ||
    !Number.isFinite(file.width) ||
    file.width < 128 ||
    file.width > 16_384
  ) {
    throw new Error(`Invalid canvas width: ${String(file.width)}`);
  }
  if (!isCanvasPaper(file.paper)) {
    throw new Error(`Invalid canvas paper style: ${String(file.paper)}`);
  }
  if (!Array.isArray(file.strokes)) {
    throw new Error('Canvas strokes must be an array.');
  }
  if (file.strokes.length > MAX_CANVAS_STROKES) {
    throw new Error(
      `Canvas stroke count exceeds limit (${MAX_CANVAS_STROKES}).`,
    );
  }
  const strokeIds = new Set<string>();
  for (const stroke of file.strokes) {
    if (!isValidCanvasStroke(stroke)) {
      throw new Error('Invalid canvas stroke entry.');
    }
    if (strokeIds.has(stroke.id)) {
      throw new Error(`Duplicate canvas stroke id: ${stroke.id}`);
    }
    strokeIds.add(stroke.id);
  }
  if (!Array.isArray(file.items)) {
    throw new Error('Canvas items must be an array.');
  }
  if (file.items.length > MAX_CANVAS_ITEMS) {
    throw new Error(`Canvas item count exceeds limit (${MAX_CANVAS_ITEMS}).`);
  }
  const itemIds = new Set<string>();
  for (const item of file.items) {
    if (!isValidCanvasItem(item)) {
      throw new Error('Invalid canvas item entry.');
    }
    if (itemIds.has(item.id)) {
      throw new Error(`Duplicate canvas item id: ${item.id}`);
    }
    itemIds.add(item.id);
  }
}

export function isValidCanvasFile(value: unknown): value is CanvasFile {
  try {
    assertValidCanvasFile(value);
    return true;
  } catch {
    return false;
  }
}

export function createEmptyCanvasFile(options?: {
  id?: string;
  width?: number;
  paper?: CanvasPaper;
}): CanvasFile {
  return {
    version: CANVAS_FILE_VERSION,
    ...(options?.id ? { id: options.id } : {}),
    width: options?.width ?? DEFAULT_CANVAS_WIDTH,
    paper: options?.paper ?? 'dots',
    strokes: [],
    items: [],
  };
}

export function normalizePoint(point: CanvasPoint): CanvasPoint {
  return [
    normalizeFinite(point[0], 3),
    normalizeFinite(point[1], 3),
    normalizeFinite(point[2], 2),
    normalizeFinite(point[3], 3),
    normalizeFinite(point[4], 3),
    normalizeFinite(Math.min(1, Math.max(0, point[5])), 4),
    normalizeFinite(Math.max(0, point[6]), 4),
    normalizeFinite(point[7], 4),
    normalizeFinite(point[8], 4),
    normalizeFinite(Math.max(0, point[9]), 4),
  ];
}

export function normalizeAffine(transform: CanvasAffine): CanvasAffine {
  const normalized: CanvasAffine = [
    normalizeFinite(transform[0], 6),
    normalizeFinite(transform[1], 6),
    normalizeFinite(transform[2], 6),
    normalizeFinite(transform[3], 6),
    normalizeFinite(transform[4], 3),
    normalizeFinite(transform[5], 3),
  ];
  if (!isValidAffine(normalized)) {
    throw new Error('Malformed affine transform matrix.');
  }
  return normalized;
}

export function normalizeStroke(stroke: CanvasStroke): CanvasStroke {
  return {
    id: stroke.id,
    z: stroke.z,
    ink: stroke.ink,
    color: normalizeHexColor(stroke.color),
    ...(stroke.semanticColor ? { semanticColor: stroke.semanticColor } : {}),
    seed: stroke.seed >>> 0,
    createdMs: Math.round(stroke.createdMs),
    transform: normalizeAffine(stroke.transform ?? IDENTITY_AFFINE),
    curve: stroke.curve,
    ...(stroke.mask !== undefined ? { mask: stroke.mask } : {}),
    points: stroke.points.map(normalizePoint),
  };
}

export function normalizeItem(item: CanvasItem): CanvasHighlightItem {
  return {
    id: item.id,
    z: item.z,
    kind: 'highlight',
    highlightId: item.highlightId,
    x: normalizeFinite(item.x, 3),
    y: normalizeFinite(item.y, 3),
    width: normalizeFinite(item.width, 3),
  };
}

/**
 * Deterministic, Git-friendly canonical JSON serializer:
 * - Fixed property ordering
 * - Strokes and items sorted by `(z, id)`
 * - Compact single-line point tuples
 * - LF line endings with trailing newline
 */
export function serializeCanvasFile(file: CanvasFile): string {
  assertValidCanvasFile(file);
  const strokes = [...file.strokes]
    .map(normalizeStroke)
    .sort(compareCanvasOrder);
  const items = [...file.items].map(normalizeItem).sort(compareCanvasOrder);

  const lines: string[] = ['{'];
  lines.push(`  "version": ${file.version},`);
  if (file.id !== undefined) {
    lines.push(`  "id": ${JSON.stringify(file.id)},`);
  }
  lines.push(`  "width": ${normalizeFinite(file.width, 3)},`);
  lines.push(`  "paper": ${JSON.stringify(file.paper)},`);

  if (strokes.length === 0) {
    lines.push('  "strokes": [],');
  } else {
    lines.push('  "strokes": [');
    for (let i = 0; i < strokes.length; i += 1) {
      const s = strokes[i];
      const comma = i + 1 < strokes.length ? ',' : '';
      lines.push('    {');
      lines.push(`      "id": ${JSON.stringify(s.id)},`);
      lines.push(`      "z": ${s.z},`);
      lines.push(`      "ink": ${JSON.stringify(s.ink)},`);
      lines.push(`      "color": ${JSON.stringify(s.color)},`);
      if (s.semanticColor !== undefined) {
        lines.push(
          `      "semanticColor": ${JSON.stringify(s.semanticColor)},`,
        );
      }
      lines.push(`      "seed": ${s.seed},`);
      lines.push(`      "createdMs": ${s.createdMs},`);
      lines.push(`      "transform": ${JSON.stringify(s.transform)},`);
      lines.push(`      "curve": ${JSON.stringify(s.curve)},`);
      if (s.mask !== undefined) {
        lines.push(`      "mask": ${JSON.stringify(s.mask)},`);
      }
      lines.push('      "points": [');
      for (let p = 0; p < s.points.length; p += 1) {
        const ptComma = p + 1 < s.points.length ? ',' : '';
        lines.push(`        ${JSON.stringify(s.points[p])}${ptComma}`);
      }
      lines.push('      ]');
      lines.push(`    }${comma}`);
    }
    lines.push('  ],');
  }

  if (items.length === 0) {
    lines.push('  "items": []');
  } else {
    lines.push('  "items": [');
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const comma = i + 1 < items.length ? ',' : '';
      lines.push(`    ${JSON.stringify(item)}${comma}`);
    }
    lines.push('  ]');
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

export function parseCanvasFile(raw: string): CanvasFile {
  const parsed: unknown = JSON.parse(raw);
  assertValidCanvasFile(parsed);
  return {
    version: CANVAS_FILE_VERSION,
    ...(parsed.id !== undefined ? { id: parsed.id } : {}),
    width: normalizeFinite(parsed.width, 3),
    paper: parsed.paper,
    strokes: [...parsed.strokes].map(normalizeStroke).sort(compareCanvasOrder),
    items: [...parsed.items].map(normalizeItem).sort(compareCanvasOrder),
  };
}

/**
 * Encodes a bounded slice of `CanvasPoint` tuples into a versioned little-endian
 * Float32 binary chunk for compact Loro CRDT storage.
 */
export function encodePointChunk(points: readonly CanvasPoint[]): Uint8Array {
  if (points.length === 0 || points.length > CANVAS_POINT_CHUNK_SIZE) {
    throw new Error(
      `Point chunk must contain 1..${CANVAS_POINT_CHUNK_SIZE} points (got ${points.length}).`,
    );
  }
  const bytes = new Uint8Array(
    POINT_CHUNK_HEADER_BYTES + points.length * POINT_BYTES,
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint8(0, POINT_CHUNK_BINARY_VERSION);
  view.setUint8(1, 0);
  view.setUint16(2, points.length, true);
  let offset = POINT_CHUNK_HEADER_BYTES;
  for (const pt of points) {
    if (!isValidPoint(pt)) {
      throw new Error('Cannot encode invalid canvas point.');
    }
    for (let f = 0; f < CANVAS_POINT_TUPLE_LENGTH; f += 1) {
      view.setFloat32(offset, pt[f], true);
      offset += 4;
    }
  }
  return bytes;
}

export function decodePointChunk(bytes: Uint8Array): CanvasPoint[] {
  if (bytes.byteLength < POINT_CHUNK_HEADER_BYTES) {
    throw new Error('Truncated canvas point chunk.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== POINT_CHUNK_BINARY_VERSION) {
    throw new Error(`Unsupported point chunk binary version: ${version}`);
  }
  const count = view.getUint16(2, true);
  if (count === 0 || count > CANVAS_POINT_CHUNK_SIZE) {
    throw new Error(`Invalid point chunk count: ${count}`);
  }
  const expectedLength = POINT_CHUNK_HEADER_BYTES + count * POINT_BYTES;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `Corrupt point chunk length: expected ${expectedLength}, got ${bytes.byteLength}.`,
    );
  }
  const points: CanvasPoint[] = new Array(count);
  let offset = POINT_CHUNK_HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    const pt: CanvasPoint = [
      view.getFloat32(offset, true),
      view.getFloat32(offset + 4, true),
      view.getFloat32(offset + 8, true),
      view.getFloat32(offset + 12, true),
      view.getFloat32(offset + 16, true),
      view.getFloat32(offset + 20, true),
      view.getFloat32(offset + 24, true),
      view.getFloat32(offset + 28, true),
      view.getFloat32(offset + 32, true),
      view.getFloat32(offset + 36, true),
    ];
    if (!isValidPoint(pt)) {
      throw new Error(`Decoded invalid point at index ${i}.`);
    }
    points[i] = pt;
    offset += POINT_BYTES;
  }
  return points;
}

export function splitPointChunks(points: readonly CanvasPoint[]): Uint8Array[] {
  if (points.length === 0 || points.length > MAX_CANVAS_POINTS_PER_STROKE) {
    throw new Error(`Stroke point count out of range: ${points.length}`);
  }
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < points.length; i += CANVAS_POINT_CHUNK_SIZE) {
    chunks.push(encodePointChunk(points.slice(i, i + CANVAS_POINT_CHUNK_SIZE)));
  }
  if (chunks.length > MAX_CANVAS_CHUNKS_PER_STROKE) {
    throw new Error('Stroke chunk count exceeds limit.');
  }
  return chunks;
}

export function joinPointChunks(chunks: readonly Uint8Array[]): CanvasPoint[] {
  if (chunks.length === 0 || chunks.length > MAX_CANVAS_CHUNKS_PER_STROKE) {
    throw new Error(`Invalid stroke chunk count: ${chunks.length}`);
  }
  const points: CanvasPoint[] = [];
  for (const chunk of chunks) {
    const decoded = decodePointChunk(chunk);
    for (const pt of decoded) points.push(pt);
    if (points.length > MAX_CANVAS_POINTS_PER_STROKE) {
      throw new Error('Stroke total point count exceeds limit.');
    }
  }
  return points;
}

/** Only send actual changes to PencilKit. Replaying a full snapshot on a
 * local echo would discard newer strokes still crossing the native bridge. */
export function diffCanvasStrokes(
  previous: readonly CanvasStroke[],
  next: readonly CanvasStroke[],
): CanvasOp[] {
  const before = new Map(previous.map((stroke) => [stroke.id, stroke]));
  const ops: CanvasOp[] = [];
  for (const stroke of next) {
    const old = before.get(stroke.id);
    before.delete(stroke.id);
    if (
      !old ||
      old.z !== stroke.z ||
      old.ink !== stroke.ink ||
      old.color !== stroke.color ||
      old.semanticColor !== stroke.semanticColor ||
      old.seed !== stroke.seed ||
      old.createdMs !== stroke.createdMs ||
      old.curve !== stroke.curve ||
      old.mask !== stroke.mask ||
      old.points.length !== stroke.points.length ||
      old.points.some((pt, i) => pt.some((n, j) => n !== stroke.points[i][j]))
    ) {
      ops.push({ kind: 'add-stroke', stroke });
    } else if (old.transform.some((n, i) => n !== stroke.transform[i])) {
      ops.push({
        kind: 'transform-stroke',
        id: stroke.id,
        transform: stroke.transform,
      });
    }
  }
  for (const id of before.keys()) ops.push({ kind: 'delete-stroke', id });
  return ops;
}

/** Diffs embedded canvas items into minimal CRDT operations. */
export function diffCanvasItems(
  previous: readonly CanvasItem[],
  next: readonly CanvasItem[],
): CanvasOp[] {
  const before = new Map(previous.map((item) => [item.id, item]));
  const ops: CanvasOp[] = [];
  for (const item of next) {
    const old = before.get(item.id);
    before.delete(item.id);
    if (
      !old ||
      old.z !== item.z ||
      old.kind !== item.kind ||
      old.highlightId !== item.highlightId
    ) {
      ops.push({ kind: 'upsert-item', item });
    } else if (
      old.x !== item.x ||
      old.y !== item.y ||
      old.width !== item.width
    ) {
      ops.push({
        kind: 'move-item',
        id: item.id,
        placement: { x: item.x, y: item.y, width: item.width },
      });
    }
  }
  for (const id of before.keys()) ops.push({ kind: 'delete-item', id });
  return ops;
}
