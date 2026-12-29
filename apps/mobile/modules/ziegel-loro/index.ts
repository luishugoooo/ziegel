import { fromByteArray } from 'base64-js';
import { requireNativeModule } from 'expo';

export type PeerID = `${number}`;
export type TreeID = `${number}@${PeerID}`;

export interface Change {
  peer: PeerID;
  counter: number;
  length: number;
  lamport: number;
  timestamp: number;
  deps: Array<{ peer: PeerID; counter: number }>;
  message?: string;
}

export type ContainerTreeNode =
  | { type: 'Map'; value: Record<string, ContainerTreeNode> }
  | { type: 'Value'; value: unknown };

interface EncodedValue {
  k: 'u' | 'j' | 'b' | 'm' | 't' | 'tr' | 'array' | 'object' | 'number';
  v?: unknown;
}

interface NativeVersionVectorHandle {
  setEnd(peer: string, counter: number): void;
  toEntries(): Array<[string, number]>;
  compare(other: NativeVersionVectorHandle): number | null;
  encode(): Uint8Array;
  merge(other: NativeVersionVectorHandle): void;
  free(): void;
}

interface NativeLoroMapHandle {
  get(key: string): EncodedValue;
  setJson(key: string, json: string): void;
  setBytes(key: string, bytes: Uint8Array): void;
  delete(key: string): void;
  clear(): void;
  keys(): string[];
  size(): number;
  entries(): Array<[string, EncodedValue]>;
  values(): EncodedValue[];
  deepValue(): EncodedValue;
  ensureMergeableMap(key: string): NativeLoroMapHandle;
  free(): void;
}

interface NativeLoroTextHandle {
  insert(pos: number, value: string): void;
  delete(pos: number, len: number): void;
  update(value: string): void;
  toStringValue(): string;
  length(): number;
  free(): void;
}

interface NativeLoroTreeHandle {
  createNode(parent: string | null): string;
  move(target: string, parent: string | null): void;
  delete(target: string): void;
  roots(): string[];
  children(parent: string): string[];
  getMeta(id: string): NativeLoroMapHandle;
  isNodeDeleted(id: string): boolean;
  contains(id: string): boolean;
  parent(id: string): string | null;
  free(): void;
}

interface NativeLoroDocHandle {
  setRecordTimestamp(record: boolean): void;
  setChangeMergeInterval(interval: number): void;
  peerId(): string;
  importBytes(bytes: Uint8Array): boolean;
  exportSnapshot(): Uint8Array;
  exportUpdates(from: NativeVersionVectorHandle | null): Uint8Array;
  exportUpdatesInRange(spansJson: string): Uint8Array;
  oplogVersion(): NativeVersionVectorHandle;
  getMap(name: string): NativeLoroMapHandle;
  getText(name: string): NativeLoroTextHandle;
  getTree(name: string): NativeLoroTreeHandle;
  commit(message: string | null): void;
  fork(): NativeLoroDocHandle;
  forkAt(frontiersJson: string): NativeLoroDocHandle;
  vvToFrontiers(vv: NativeVersionVectorHandle): string;
  getAllChangesJson(): string;
  toContainerTreeJson(roots: string[]): string;
  free(): void;
}

interface ZiegelLoroNativeModule {
  NativeVersionVector: new () => NativeVersionVectorHandle;
  NativeLoroDoc: new () => NativeLoroDocHandle;
}

const native = requireNativeModule<ZiegelLoroNativeModule>('ZiegelLoro');

function decodeValue(encoded: EncodedValue): unknown {
  switch (encoded.k) {
    case 'u':
      return undefined;
    case 'j':
      return JSON.parse(encoded.v as string);
    case 'b':
      return encoded.v instanceof Uint8Array
        ? encoded.v
        : new Uint8Array(encoded.v as ArrayBufferLike);
    case 'number':
      return encoded.v;
    case 'array':
      return (encoded.v as EncodedValue[]).map(decodeValue);
    case 'object':
      return Object.fromEntries(
        (encoded.v as [string, EncodedValue][]).map(([key, value]) => [
          key,
          decodeValue(value),
        ]),
      );
    case 'm':
      return new LoroMap(encoded.v as NativeLoroMapHandle);
    case 't':
      return new LoroText(encoded.v as NativeLoroTextHandle);
    case 'tr':
      return new LoroTree(encoded.v as NativeLoroTreeHandle);
    default:
      return undefined;
  }
}

export class VersionVector {
  readonly _native: NativeVersionVectorHandle;

  constructor(source?: Map<PeerID, number> | NativeVersionVectorHandle | null) {
    if (
      source &&
      typeof (source as NativeVersionVectorHandle).toEntries === 'function'
    ) {
      this._native = source as NativeVersionVectorHandle;
      return;
    }
    this._native = new native.NativeVersionVector();
    if (source instanceof Map) {
      for (const [peer, counter] of source.entries()) {
        this._native.setEnd(String(peer), counter);
      }
    }
  }

  toJSON(): Map<PeerID, number> {
    const out = new Map<PeerID, number>();
    for (const [peer, counter] of this._native.toEntries()) {
      out.set(peer as PeerID, counter);
    }
    return out;
  }

  compare(other: VersionVector): -1 | 0 | 1 | undefined {
    const result = this._native.compare(other._native);
    return result === -1 || result === 0 || result === 1 ? result : undefined;
  }

  encode(): Uint8Array {
    return this._native.encode();
  }

  merge(other: VersionVector): void {
    this._native.merge(other._native);
  }

  free(): void {
    this._native.free();
  }
}

export class LoroMap {
  constructor(private readonly _native: NativeLoroMapHandle) {}

  get(key: string): unknown {
    return decodeValue(this._native.get(key));
  }

  set(key: string, value: unknown): void {
    if (value instanceof Uint8Array) {
      this._native.setBytes(key, value);
      return;
    }
    // Keep nested binary and non-finite numbers distinct from literal strings
    // on the JSON bridge. JsonInput in Swift removes the leading NUL escape.
    const json = JSON.stringify(value, (_key, item) => {
      if (item instanceof Uint8Array) return `\0b${fromByteArray(item)}`;
      if (typeof item === 'number' && !Number.isFinite(item))
        return `\0${String(item)}`;
      if (typeof item === 'string' && item.startsWith('\0')) return `\0${item}`;
      return item === undefined ? null : item;
    });
    this._native.setJson(key, json);
  }

  delete(key: string): void {
    this._native.delete(key);
  }

  clear(): void {
    this._native.clear();
  }

  keys(): string[] {
    return this._native.keys();
  }

  get size(): number {
    return this._native.size();
  }

  entries(): Array<[string, unknown]> {
    return this._native
      .entries()
      .map(([key, value]) => [key, decodeValue(value)]);
  }

  values(): unknown[] {
    return this._native.values().map(decodeValue);
  }

  toJSON(): Record<string, unknown> {
    return decodeValue(this._native.deepValue()) as Record<string, unknown>;
  }

  ensureMergeableMap(key: string): LoroMap {
    return new LoroMap(this._native.ensureMergeableMap(key));
  }

  free(): void {
    this._native.free();
  }
}

export class LoroText {
  constructor(private readonly _native: NativeLoroTextHandle) {}

  insert(pos: number, value: string): void {
    this._native.insert(pos, value);
  }

  delete(pos: number, len: number): void {
    this._native.delete(pos, len);
  }

  update(value: string): void {
    this._native.update(value);
  }

  toString(): string {
    return this._native.toStringValue();
  }

  get length(): number {
    return this._native.length();
  }

  free(): void {
    this._native.free();
  }
}

export class LoroTreeNode {
  private _data?: LoroMap;

  constructor(
    private readonly _tree: NativeLoroTreeHandle,
    readonly id: TreeID,
  ) {}

  get data(): LoroMap {
    if (!this._data) {
      this._data = new LoroMap(this._tree.getMeta(this.id));
    }
    return this._data;
  }

  children(): LoroTreeNode[] | undefined {
    return this._tree
      .children(this.id)
      .map((childId) => new LoroTreeNode(this._tree, childId as TreeID));
  }

  isDeleted(): boolean {
    return this._tree.isNodeDeleted(this.id);
  }

  parent(): LoroTreeNode | undefined {
    const pid = this._tree.parent(this.id);
    return pid ? new LoroTreeNode(this._tree, pid as TreeID) : undefined;
  }
}

export class LoroTree {
  constructor(private readonly _native: NativeLoroTreeHandle) {}

  createNode(parent?: TreeID): LoroTreeNode {
    const id = this._native.createNode(parent ?? null) as TreeID;
    return new LoroTreeNode(this._native, id);
  }

  getNodeByID(id: TreeID): LoroTreeNode | undefined {
    if (!this._native.contains(id)) return undefined;
    return new LoroTreeNode(this._native, id);
  }

  move(target: TreeID, parent?: TreeID): void {
    this._native.move(target, parent ?? null);
  }

  delete(target: TreeID): void {
    this._native.delete(target);
  }

  roots(): LoroTreeNode[] {
    return this._native
      .roots()
      .map((id) => new LoroTreeNode(this._native, id as TreeID));
  }

  free(): void {
    this._native.free();
  }
}

export function isContainer(
  value: unknown,
): value is LoroMap | LoroText | LoroTree {
  return (
    value instanceof LoroMap ||
    value instanceof LoroText ||
    value instanceof LoroTree
  );
}

export type ExportOptions =
  | { mode: 'snapshot' }
  | { mode: 'update'; from?: VersionVector }
  | {
      mode: 'updates-in-range';
      spans: Array<{ id: { peer: PeerID; counter: number }; len: number }>;
    };

export class LoroDoc {
  private readonly _native: NativeLoroDocHandle;

  constructor(handle?: NativeLoroDocHandle) {
    this._native = handle ?? new native.NativeLoroDoc();
  }

  get peerIdStr(): PeerID {
    return this._native.peerId() as PeerID;
  }

  setRecordTimestamp(record: boolean): void {
    this._native.setRecordTimestamp(record);
  }

  setChangeMergeInterval(interval: number): void {
    this._native.setChangeMergeInterval(interval);
  }

  import(bytes: Uint8Array): { pending?: Map<string, unknown> } {
    const hasPending = this._native.importBytes(bytes);
    return hasPending ? { pending: new Map([['pending', true]]) } : {};
  }

  export(options: ExportOptions): Uint8Array {
    if (options.mode === 'snapshot') {
      return this._native.exportSnapshot();
    }
    if (options.mode === 'update') {
      return this._native.exportUpdates(options.from?._native ?? null);
    }
    const payload = options.spans.map((span) => ({
      peer: String(span.id.peer),
      counter: span.id.counter,
      len: span.len,
    }));
    return this._native.exportUpdatesInRange(JSON.stringify(payload));
  }

  oplogVersion(): VersionVector {
    return new VersionVector(this._native.oplogVersion());
  }

  getMap(name: string): LoroMap {
    return new LoroMap(this._native.getMap(name));
  }

  getText(name: string): LoroText {
    return new LoroText(this._native.getText(name));
  }

  getTree(name: string): LoroTree {
    return new LoroTree(this._native.getTree(name));
  }

  commit(options?: { message?: string }): void {
    this._native.commit(options?.message ?? null);
  }

  fork(): LoroDoc {
    return new LoroDoc(this._native.fork());
  }

  forkAt(frontiers: ReadonlyArray<{ peer: PeerID; counter: number }>): LoroDoc {
    return new LoroDoc(
      this._native.forkAt(
        JSON.stringify(
          frontiers.map((f) => ({ peer: String(f.peer), counter: f.counter })),
        ),
      ),
    );
  }

  vvToFrontiers(vv: VersionVector): Array<{ peer: PeerID; counter: number }> {
    return JSON.parse(this._native.vvToFrontiers(vv._native)) as Array<{
      peer: PeerID;
      counter: number;
    }>;
  }

  getAllChanges(): Map<PeerID, Change[]> {
    const raw = JSON.parse(this._native.getAllChangesJson()) as Record<
      string,
      Change[]
    >;
    const map = new Map<PeerID, Change[]>();
    for (const [peer, changes] of Object.entries(raw)) {
      map.set(peer as PeerID, changes);
    }
    return map;
  }

  toContainerTreeJson(options?: { roots?: string[] }): string {
    return this._native.toContainerTreeJson(options?.roots ?? []);
  }

  free(): void {
    this._native.free();
  }
}
