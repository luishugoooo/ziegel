import {
  assertValidCanvasFile,
  CANVAS_FILE_VERSION,
  type CanvasAffine,
  type CanvasCurve,
  type CanvasFile,
  type CanvasHighlightPlacement,
  type CanvasInk,
  type CanvasItem,
  type CanvasOp,
  type CanvasPaper,
  type CanvasSemanticColor,
  type CanvasStroke,
  compareCanvasOrder,
  DEFAULT_CANVAS_WIDTH,
  diffCanvasStrokes,
  IDENTITY_AFFINE,
  isCanvasCurve,
  isCanvasId,
  isCanvasInk,
  isCanvasPaper,
  isCanvasSemanticColor,
  isValidAffine,
  isValidCanvasItem,
  isValidCanvasStroke,
  isValidHexColor,
  isValidPlacement,
  joinPointChunks,
  MAX_CANVAS_CHUNKS_PER_STROKE,
  MAX_CANVAS_ITEMS,
  MAX_CANVAS_STROKES,
  normalizeAffine,
  normalizeFinite,
  normalizeItem,
  normalizeStroke,
  serializeCanvasFile,
  splitPointChunks,
} from '@ziegel/canvas';
import { isContainer, LoroMap } from 'loro-crdt';
import { SyncDocument } from './document.js';

interface StoredStrokeHeader {
  z: number;
  ink: CanvasInk;
  color: string;
  semanticColor?: CanvasSemanticColor;
  seed: number;
  createdMs: number;
  curve: CanvasCurve;
  mask?: string;
  chunks: number;
}

interface StoredItemHeader {
  kind: 'highlight';
  z: number;
  highlightId: string;
}

function isStoredStrokeHeader(value: unknown): value is StoredStrokeHeader {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const header = value as Record<string, unknown>;
  return (
    typeof header.z === 'number' &&
    Number.isSafeInteger(header.z) &&
    header.z >= 0 &&
    isCanvasInk(header.ink) &&
    isValidHexColor(header.color) &&
    (header.semanticColor === undefined ||
      isCanvasSemanticColor(header.semanticColor)) &&
    typeof header.seed === 'number' &&
    Number.isInteger(header.seed) &&
    header.seed >= 0 &&
    header.seed <= 0xffffffff &&
    typeof header.createdMs === 'number' &&
    Number.isSafeInteger(header.createdMs) &&
    header.createdMs >= 0 &&
    isCanvasCurve(header.curve) &&
    (header.mask === undefined || typeof header.mask === 'string') &&
    typeof header.chunks === 'number' &&
    Number.isSafeInteger(header.chunks) &&
    header.chunks >= 1 &&
    header.chunks <= MAX_CANVAS_CHUNKS_PER_STROKE
  );
}

function isStoredItemHeader(value: unknown): value is StoredItemHeader {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const header = value as Record<string, unknown>;
  return (
    header.kind === 'highlight' &&
    typeof header.z === 'number' &&
    Number.isSafeInteger(header.z) &&
    header.z >= 0 &&
    typeof header.highlightId === 'string' &&
    header.highlightId.length > 0 &&
    header.highlightId.length <= 256
  );
}

function toUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

// entries() eagerly allocates handles for every child, including ones after
// an early return. Fetch and release just the child being inspected.
function* liveEntries(map: LoroMap): Generator<[string, LoroMap]> {
  for (const id of map.keys()) {
    if (!isCanvasId(id)) continue;
    const entry = map.get(id);
    try {
      if (entry instanceof LoroMap && entry.get('deleted') !== true) {
        yield [id, entry];
      }
    } finally {
      if (isContainer(entry)) entry.free();
    }
  }
}

function ensureCapacity(map: LoroMap, limit: number) {
  if (map.size < limit) return;
  let count = 0;
  for (const _ of liveEntries(map)) {
    if (++count >= limit) throw new Error('Canvas capacity exceeded.');
  }
}

export class CanvasCrdtDoc extends SyncDocument {
  readonly meta = this.loro.getMap('meta');
  readonly strokes = this.loro.getMap('strokes');
  readonly items = this.loro.getMap('items');

  markInitialized(options?: {
    id?: string;
    width?: number;
    paper?: CanvasPaper;
  }): void {
    if (this.meta.get('version') !== CANVAS_FILE_VERSION) {
      this.meta.set('version', CANVAS_FILE_VERSION);
    }
    if (
      options?.id &&
      isCanvasId(options.id) &&
      this.meta.get('id') !== options.id
    ) {
      this.meta.set('id', options.id);
    }
    if (typeof this.meta.get('width') !== 'number') {
      const width = options?.width ?? DEFAULT_CANVAS_WIDTH;
      this.meta.set('width', normalizeFinite(width, 3));
    }
    if (!isCanvasPaper(this.meta.get('paper'))) {
      this.meta.set('paper', options?.paper ?? 'dots');
    }
    if (this.meta.get('created') !== true) {
      this.meta.set('created', true);
    }
  }

  get paper(): CanvasPaper {
    const raw = this.meta.get('paper');
    return isCanvasPaper(raw) ? raw : 'dots';
  }

  get width(): number {
    const raw = this.meta.get('width');
    return typeof raw === 'number' &&
      Number.isFinite(raw) &&
      raw >= 128 &&
      raw <= 16_384
      ? raw
      : DEFAULT_CANVAS_WIDTH;
  }

  setPaper(paper: CanvasPaper): void {
    if (!isCanvasPaper(paper)) {
      throw new Error(`Invalid canvas paper: ${String(paper)}`);
    }
    this.meta.set('paper', paper);
  }

  setWidth(width: number): void {
    if (!Number.isFinite(width) || width < 128 || width > 16_384) {
      throw new Error(`Invalid canvas width: ${String(width)}`);
    }
    this.meta.set('width', normalizeFinite(width, 3));
  }

  nextStrokeZ(): number {
    let maxZ = -1;
    for (const [, raw] of liveEntries(this.strokes)) {
      const header = raw.get('header');
      if (isStoredStrokeHeader(header) && header.z > maxZ) {
        maxZ = header.z;
      }
    }
    return maxZ + 1;
  }

  nextItemZ(): number {
    let maxZ = -1;
    for (const [, raw] of liveEntries(this.items)) {
      const header = raw.get('header');
      if (isStoredItemHeader(header) && header.z > maxZ) {
        maxZ = header.z;
      }
    }
    return maxZ + 1;
  }

  addStroke(rawStroke: CanvasStroke): void {
    if (!isValidCanvasStroke(rawStroke)) {
      throw new Error('Invalid canvas stroke.');
    }
    const stroke = normalizeStroke(rawStroke);
    const existing = this.strokes.get(stroke.id);
    if (existing === undefined)
      ensureCapacity(this.strokes, MAX_CANVAS_STROKES);
    if (existing instanceof LoroMap) {
      try {
        if (existing.get('deleted') === true) {
          throw new Error(`Cannot reuse tombstoned stroke id: ${stroke.id}`);
        }
      } finally {
        existing.free();
      }
    }

    const chunks = splitPointChunks(stroke.points);
    const header: StoredStrokeHeader = {
      z: stroke.z,
      ink: stroke.ink,
      color: stroke.color,
      ...(stroke.semanticColor ? { semanticColor: stroke.semanticColor } : {}),
      seed: stroke.seed,
      createdMs: stroke.createdMs,
      curve: stroke.curve,
      ...(stroke.mask !== undefined ? { mask: stroke.mask } : {}),
      chunks: chunks.length,
    };

    const entry = this.strokes.ensureMergeableMap(stroke.id);
    try {
      entry.set('header', header);
      for (let i = 0; i < chunks.length; i += 1) {
        entry.set(`points:${i}`, chunks[i]);
      }
      entry.set('transform', stroke.transform);
    } finally {
      entry.free();
    }
  }

  updateStrokeTransform(id: string, transform: CanvasAffine): boolean {
    if (!isCanvasId(id)) throw new Error('Invalid stroke id.');
    const normalized = normalizeAffine(transform);
    const entry = this.strokes.get(id);
    if (!(entry instanceof LoroMap)) return false;
    try {
      if (entry.get('deleted') === true) return false;
      entry.set('transform', normalized);
      return true;
    } finally {
      entry.free();
    }
  }

  deleteStroke(id: string): boolean {
    if (!isCanvasId(id)) throw new Error('Invalid stroke id.');
    const entry = this.strokes.get(id);
    if (!(entry instanceof LoroMap)) return false;
    try {
      if (entry.get('deleted') === true) return false;
      entry.set('deleted', true);
      return true;
    } finally {
      entry.free();
    }
  }

  upsertItem(rawItem: CanvasItem): void {
    if (!isValidCanvasItem(rawItem)) {
      throw new Error('Invalid canvas item.');
    }
    const item = normalizeItem(rawItem);
    const existing = this.items.get(item.id);
    if (existing === undefined) ensureCapacity(this.items, MAX_CANVAS_ITEMS);
    if (existing instanceof LoroMap) {
      try {
        if (existing.get('deleted') === true) {
          throw new Error(`Cannot reuse tombstoned item id: ${item.id}`);
        }
      } finally {
        existing.free();
      }
    }
    const entry = this.items.ensureMergeableMap(item.id);
    try {
      const header: StoredItemHeader = {
        kind: item.kind,
        z: item.z,
        highlightId: item.highlightId,
      };
      entry.set('header', header);
      entry.set('placement', {
        x: item.x,
        y: item.y,
        width: item.width,
      });
    } finally {
      entry.free();
    }
  }

  moveItem(id: string, placement: CanvasHighlightPlacement): boolean {
    if (!isCanvasId(id)) throw new Error('Invalid item id.');
    if (!isValidPlacement(placement)) {
      throw new Error('Invalid item placement.');
    }
    const entry = this.items.get(id);
    if (!(entry instanceof LoroMap)) return false;
    try {
      if (entry.get('deleted') === true) return false;
      entry.set('placement', {
        x: normalizeFinite(placement.x, 3),
        y: normalizeFinite(placement.y, 3),
        width: normalizeFinite(placement.width, 3),
      });
      return true;
    } finally {
      entry.free();
    }
  }

  deleteItem(id: string): boolean {
    if (!isCanvasId(id)) throw new Error('Invalid item id.');
    const entry = this.items.get(id);
    if (!(entry instanceof LoroMap)) return false;
    try {
      if (entry.get('deleted') === true) return false;
      entry.set('deleted', true);
      return true;
    } finally {
      entry.free();
    }
  }

  applyOp(op: CanvasOp): void {
    switch (op.kind) {
      case 'add-stroke':
        this.addStroke(op.stroke);
        break;
      case 'transform-stroke':
        this.updateStrokeTransform(op.id, op.transform);
        break;
      case 'delete-stroke':
        this.deleteStroke(op.id);
        break;
      case 'upsert-item':
        this.upsertItem(op.item);
        break;
      case 'move-item':
        this.moveItem(op.id, op.placement);
        break;
      case 'delete-item':
        this.deleteItem(op.id);
        break;
      case 'set-paper':
        this.setPaper(op.paper);
        break;
    }
  }

  applyOps(ops: readonly CanvasOp[]): void {
    for (const op of ops) this.applyOp(op);
  }

  importCanvasFile(file: CanvasFile): void {
    assertValidCanvasFile(file);
    const previous = this.toCanvasFile();
    this.markInitialized(file);
    if (file.id === undefined && previous.id) this.meta.delete('id');
    if (file.width !== previous.width) this.setWidth(file.width);
    if (file.paper !== previous.paper) this.setPaper(file.paper);

    // Disk points have canonical decimal precision, while stored points are
    // Float32. Compare at disk precision so unchanged ink stays untouched.
    const ops = diffCanvasStrokes(
      previous.strokes.map(normalizeStroke),
      file.strokes,
    );
    for (const op of ops) if (op.kind === 'delete-stroke') this.applyOp(op);
    for (const op of ops) {
      if (op.kind === 'delete-stroke') continue;
      if (
        op.kind === 'add-stroke' &&
        this.isDeleted(this.strokes, op.stroke.id)
      ) {
        // Restoring an older Git revision must not clear a permanent tombstone.
        this.addStroke({ ...op.stroke, id: crypto.randomUUID() });
      } else this.applyOp(op);
    }
    const items = new Map(file.items.map((item) => [item.id, item]));
    for (const old of previous.items) {
      const item = items.get(old.id);
      if (!item) this.deleteItem(old.id);
      else if (item.z === old.z && item.highlightId === old.highlightId) {
        if (item.x !== old.x || item.y !== old.y || item.width !== old.width) {
          this.moveItem(item.id, item);
        }
        items.delete(old.id);
      }
    }
    for (const item of items.values()) {
      this.upsertItem(
        this.isDeleted(this.items, item.id)
          ? { ...item, id: crypto.randomUUID() }
          : item,
      );
    }
  }

  private isDeleted(map: LoroMap, id: string): boolean {
    const raw = map.get(id);
    try {
      return raw instanceof LoroMap && raw.get('deleted') === true;
    } finally {
      if (isContainer(raw)) raw.free();
    }
  }

  toCanvasFile(): CanvasFile {
    const rawId = this.meta.get('id');
    const id = isCanvasId(rawId) ? rawId : undefined;
    const strokes: CanvasStroke[] = [];
    for (const [strokeId, raw] of liveEntries(this.strokes)) {
      const header = raw.get('header');
      if (!isStoredStrokeHeader(header)) continue;
      const chunks: Uint8Array[] = [];
      let complete = true;
      for (let i = 0; i < header.chunks; i += 1) {
        const bytes = toUint8Array(raw.get(`points:${i}`));
        if (!bytes) {
          complete = false;
          break;
        }
        chunks.push(bytes);
      }
      if (!complete) continue;
      let points: CanvasStroke['points'];
      try {
        points = joinPointChunks(chunks);
      } catch {
        continue;
      }
      const rawTransform = raw.get('transform');
      const transform = isValidAffine(rawTransform)
        ? rawTransform
        : ([...IDENTITY_AFFINE] as CanvasAffine);
      strokes.push({
        id: strokeId,
        z: header.z,
        ink: header.ink,
        color: header.color,
        ...(header.semanticColor
          ? { semanticColor: header.semanticColor }
          : {}),
        seed: header.seed,
        createdMs: header.createdMs,
        curve: header.curve,
        ...(header.mask !== undefined ? { mask: header.mask } : {}),
        transform,
        points,
      });
      if (strokes.length > MAX_CANVAS_STROKES)
        throw new Error('Canvas strokes exceed file limit.');
    }

    const items: CanvasItem[] = [];
    for (const [itemId, raw] of liveEntries(this.items)) {
      const header = raw.get('header');
      const placement = raw.get('placement');
      if (!isStoredItemHeader(header) || !isValidPlacement(placement)) {
        continue;
      }
      items.push({
        id: itemId,
        z: header.z,
        kind: header.kind,
        highlightId: header.highlightId,
        x: placement.x,
        y: placement.y,
        width: placement.width,
      });
      if (items.length > MAX_CANVAS_ITEMS)
        throw new Error('Canvas items exceed file limit.');
    }

    strokes.sort(compareCanvasOrder);
    items.sort(compareCanvasOrder);

    return {
      version: CANVAS_FILE_VERSION,
      ...(id ? { id } : {}),
      width: this.width,
      paper: this.paper,
      strokes,
      items,
    };
  }

  toCanonicalJson(): string {
    return serializeCanvasFile(this.toCanvasFile());
  }

  override free(): void {
    for (const container of [this.meta, this.strokes, this.items]) {
      try {
        container.free();
      } catch {
        // Ignore double-free.
      }
    }
    super.free();
  }
}
