import { isSupportedWorkspaceVersion } from '@ziegel/shared';
import {
  DEFAULT_MAX_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
  type Frame,
  FrameCompatibilityError,
  LORO_BINARY_FORMAT_VERSION,
  MAX_SNAPSHOT_BYTES,
  META_DOC_ID,
  SUPPORTED_LORO_BINARY_FORMAT_VERSIONS,
  WIRE_PROTOCOL_VERSION,
  type WorkspaceRole,
} from '@ziegel-app/sync-protocol';
import type {
  DurableDocument,
  OutboxEntry,
  SyncSocket,
  SyncStorageAdapter,
  WebSocketFactory,
} from './adapters.js';
import { CanvasCrdtDoc } from './canvas-doc.js';
import { SyncDocument } from './document.js';
import { isSupportedAppSchema, isSupportedMetaDoc } from './projection.js';
import { MetaCrdtDoc } from './schema.js';
import { TextCrdtDoc } from './text-doc.js';

export type SyncState =
  | { status: 'idle' | 'connecting' | 'backoff' | 'catching-up' }
  | { status: 'ready'; role: WorkspaceRole }
  | {
      status:
        | 'fenced-update-required'
        | 'revoked'
        | 'billing-paused'
        | 'failed';
      reason: string;
    };

export interface ReplicaCommit {
  seq: number;
  historyGeneration: string;
  role: WorkspaceRole;
  payload?: Uint8Array;
  resetHistory?: boolean;
  clearRecovery?: boolean;
}

export interface ReplicaCursor {
  schemaVersion?: unknown;
  workspaceVersion?: unknown;
  recoverySnapshot?: Uint8Array;
  serverVersion?: DurableDocument['serverVersion'];
}

export interface SyncClientOptions {
  workspaceId: string;
  clientId: string;
  appVersion: string;
  storage: SyncStorageAdapter;
  openSocket: WebSocketFactory;
  onState?: (state: SyncState) => void;
  /** Outstanding document catch-ups and local changes, including unacknowledged sends. */
  onPendingWork?: (count: number) => void;
  /** A caller-owned replica that imports frames and commits the server cursor atomically. */
  replica?: {
    loadCursor(
      docId: string,
    ): Promise<Pick<DurableDocument, 'seq' | 'historyGeneration'> | undefined>;
    commit(
      docId: string,
      frame: ReplicaCommit,
      signal: AbortSignal,
    ): Promise<ReplicaCursor>;
    onReady(docId: string): void;
  };
  /** A durable server snapshot for the local replica. Import into the local document
   * (including outbox edits) before projecting it to disk. */
  onDocument?: (
    docId: string,
    snapshot: Uint8Array,
    recoverySnapshot?: Uint8Array,
  ) => void;
  onDocumentReady?: (docId: string) => void;
  onEphemeral?: (docId: string, payload: Uint8Array) => void;
  onError?: (error: unknown) => void;
  canSend?: () => boolean;
  prepareSend?: (
    entry: OutboxEntry,
    signal: AbortSignal,
    generation: string,
  ) => Promise<void>;
  maxConcurrentCatchups?: number;
}

const MAX_CONCURRENT_CATCHUPS = 4;
const CATCHUP_CHECKPOINT_UPDATES = 64;
const QUOTA_RETRY_COOLDOWN_MS = 30_000;

function checkedUtf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new RangeError('Invalid Unicode string');
      }
      bytes += 4;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RangeError('Invalid Unicode string');
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function validateOutboxEntry(
  entry: OutboxEntry,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
): void {
  const limit = Math.min(maxFrameBytes, DEFAULT_MAX_FRAME_BYTES);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError('Invalid frame size limit');
  }
  if (typeof entry.docId !== 'string') {
    throw new TypeError('Invalid document ID');
  }
  if (typeof entry.clientOpId !== 'string') {
    throw new TypeError('Invalid client operation ID');
  }
  if (!(entry.payload instanceof Uint8Array)) {
    throw new TypeError('Invalid update payload');
  }
  // Wire layout for `update` frame: 5-byte header + u32/docId + u64/seq + u32/clientOpId + u32/payload.
  let length = 5;
  if (length > limit) throw new RangeError('Frame exceeds maximum size');
  if (entry.docId.length > limit - length)
    throw new RangeError('Frame exceeds maximum size');
  const docIdBytes = checkedUtf8ByteLength(entry.docId);
  if (docIdBytes > 0xffffffff) throw new RangeError('String exceeds u32 limit');
  length += 4 + docIdBytes + 8;
  if (length > limit) throw new RangeError('Frame exceeds maximum size');
  if (entry.clientOpId.length > limit - length)
    throw new RangeError('Frame exceeds maximum size');
  const opIdBytes = checkedUtf8ByteLength(entry.clientOpId);
  if (opIdBytes > 0xffffffff) throw new RangeError('String exceeds u32 limit');
  length += 4 + opIdBytes;
  if (length > limit) throw new RangeError('Frame exceeds maximum size');
  if (entry.payload.byteLength > 0xffffffff)
    throw new RangeError('Bytes exceed u32 limit');
  length += 4 + entry.payload.byteLength;
  if (length > limit) throw new RangeError('Frame exceeds maximum size');
}

interface SnapshotAssembly {
  cutoffSeq: number;
  chunkCount: number;
  nextIndex: number;
  writtenBytes: number;
  bytes: Uint8Array;
}

interface Subscription {
  document?: SyncDocument;
  cursor?: ReplicaCursor;
  seq: number;
  caughtUp: boolean;
  needsProjection?: boolean;
  snapshot?: SnapshotAssembly;
  recoverySnapshot?: Uint8Array;
  recoveryEntry?: OutboxEntry;
  dirty?: boolean;
  unsavedUpdates?: number;
}

interface Connection {
  abort: AbortController;
  socket?: SyncSocket;
  welcome?: Frame<'welcome'>;
  subscriptions: Map<string, Subscription>;
  inFlight: Map<string, string>;
  receipts: Map<string, { docId: string; seq: number }>;
  preparing: Map<string, string>;
  prepared: Set<string>;
  blockedDocs: Set<string>;
  operationTimers: Map<string, ReturnType<typeof setTimeout>>;
  quotaRetryTimer?: ReturnType<typeof setTimeout>;
  quotaPaused?: boolean;
  forbiddenPaused?: boolean;
  deadline?: ReturnType<typeof setTimeout>;
}

function makeDocument(
  docId: string,
  localKind?: 'text' | 'canvas',
): SyncDocument {
  if (docId === META_DOC_ID) return new MetaCrdtDoc();
  if (localKind === 'canvas') return new CanvasCrdtDoc(docId);
  return localKind === 'text'
    ? new TextCrdtDoc(docId)
    : new SyncDocument(docId);
}

export class SyncClient {
  private currentState: SyncState = { status: 'idle' };
  private connection?: Connection;
  private desired = new Set<string>([META_DOC_ID]);
  private priority = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private flushPromise?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;

  constructor(private readonly options: SyncClientOptions) {}

  get state(): SyncState {
    return this.currentState;
  }

  start(): void {
    if (this.state.status === 'idle') this.connect();
  }

  stop(): void {
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    this.disconnect();
    this.publish({ status: 'idle' });
  }

  /** Flush entries added by a caller using the same durable outbox. */
  outboxChanged(): Promise<void> {
    return this.scheduleFlush();
  }

  /** Wait for any in-progress durable writes after stop(). */
  drain(): Promise<void> {
    return this.serialize(async () => {});
  }

  subscribe(docId: string, options?: { priority?: boolean }): Promise<void> {
    if (options?.priority === true) this.priority.add(docId);
    else if (options?.priority === false) this.priority.delete(docId);
    // An outbox entry may already own a caught-up subscription. No new
    // catchup_done will arrive when a reader starts watching that document.
    const existing = this.connection?.subscriptions.get(docId);
    if (!this.desired.has(docId) && existing?.caughtUp)
      existing.needsProjection = true;
    this.desired.add(docId);
    return this.scheduleFlush();
  }

  setPriority(docId: string, priority: boolean): Promise<void> {
    if (priority) this.priority.add(docId);
    else this.priority.delete(docId);
    return this.scheduleFlush();
  }

  unsubscribe(docId: string): Promise<void> {
    if (docId === META_DOC_ID) return Promise.resolve();
    this.desired.delete(docId);
    this.priority.delete(docId);
    return this.scheduleFlush();
  }

  private scheduleFlush(): Promise<void> {
    if (!this.connection || this.state.status !== 'ready')
      return Promise.resolve();
    if (this.flushPromise) return this.flushPromise;
    const run = this.serialize(async () => {
      if (this.flushPromise === run) this.flushPromise = undefined;
      const connection = this.connection;
      if (connection && this.state.status === 'ready') {
        try {
          await this.flush(connection);
        } catch (error) {
          this.reconnect(connection, error);
        }
      }
    });
    this.flushPromise = run;
    return run;
  }

  /** The caller can acknowledge a local edit once its delta has been queued durably. */
  enqueue(
    docId: string,
    payload: Uint8Array,
    clientOpId: string = crypto.randomUUID(),
  ): Promise<string> {
    const entry = { docId, clientOpId, payload: payload.slice() };
    return this.serialize(async () => {
      if (
        this.state.status === 'fenced-update-required' ||
        this.state.status === 'revoked'
      ) {
        throw new Error('Sync workspace is fenced or revoked');
      }
      const limit = Math.min(
        this.connection?.welcome?.limits.maxFrameBytes ??
          DEFAULT_MAX_FRAME_BYTES,
        DEFAULT_MAX_FRAME_BYTES,
      );
      validateOutboxEntry(entry, limit);
      await this.options.storage.appendOutbox(this.options.workspaceId, entry);
      const connection = this.connection;
      if (connection && this.state.status === 'ready') {
        try {
          await this.flush(connection);
        } catch (error) {
          this.reconnect(connection, error);
        }
      }
      return clientOpId;
    });
  }

  /** Reconstructs the local replica, including edits queued before a restart. */
  loadLocalDocument(
    docId: string,
    kind: 'text' | 'canvas' = 'text',
  ): Promise<SyncDocument> {
    return this.serialize(async () => {
      const document = makeDocument(docId, kind);
      try {
        const record = await this.options.storage.loadDocument(
          this.options.workspaceId,
          docId,
        );
        if (record) {
          document.import(record.snapshot);
          if (record.recoverySnapshot) document.import(record.recoverySnapshot);
        }
        for (const entry of await this.options.storage.listOutbox(
          this.options.workspaceId,
        )) {
          if (entry.docId === docId) document.import(entry.payload);
        }
        return document;
      } catch (error) {
        document.free();
        throw error;
      }
    });
  }

  sendEphemeral(docId: string, payload: Uint8Array): void {
    const connection = this.connection;
    if (
      connection &&
      this.state.status === 'ready' &&
      connection.subscriptions.get(docId)?.caughtUp
    ) {
      this.send(connection, { type: 'ephemeral', docId, payload });
    }
  }

  private publish(state: SyncState): void {
    this.currentState = state;
    this.options.onState?.(state);
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => {});
    return result;
  }

  private connect(): void {
    const connection: Connection = {
      abort: new AbortController(),
      subscriptions: new Map(),
      inFlight: new Map(),
      receipts: new Map(),
      preparing: new Map(),
      prepared: new Set(),
      blockedDocs: new Set(),
      operationTimers: new Map(),
    };
    this.connection = connection;
    this.publish({ status: 'connecting' });
    connection.deadline = setTimeout(
      () => this.reconnect(connection, new Error('Sync handshake timed out')),
      30_000,
    );
    void this.open(connection).catch((error) =>
      this.reconnect(connection, error),
    );
  }

  private async open(connection: Connection): Promise<void> {
    const socket = await this.options.openSocket(
      this.options.workspaceId,
      connection.abort.signal,
    );
    if (this.connection !== connection) {
      socket.close();
      return;
    }
    connection.socket = socket;
    socket.binaryType = 'arraybuffer';
    const hello = () => {
      if (this.connection !== connection) return;
      try {
        this.send(connection, {
          type: 'hello',
          wireVersion: WIRE_PROTOCOL_VERSION,
          loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
          clientId: this.options.clientId,
          appVersion: this.options.appVersion,
        });
      } catch (error) {
        this.reconnect(connection, error);
      }
    };
    socket.addEventListener('message', (event) => {
      void this.serialize(async () => {
        if (this.connection !== connection) return;
        try {
          const data: unknown = event.data;
          if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array))
            throw new Error('Expected binary frame');
          const frame = decodeFrame(
            data instanceof Uint8Array ? data : new Uint8Array(data),
            Math.min(
              connection.welcome?.limits.maxFrameBytes ??
                DEFAULT_MAX_FRAME_BYTES,
              DEFAULT_MAX_FRAME_BYTES,
            ),
          );
          await this.receive(connection, frame);
        } catch (error) {
          if (error instanceof FrameCompatibilityError)
            this.fence(error.message);
          else this.reconnect(connection, error);
        }
      });
    });
    socket.addEventListener('close', () => this.reconnect(connection));
    socket.addEventListener('error', () =>
      this.reconnect(connection, new Error('WebSocket error')),
    );
    if (socket.readyState === 1) hello();
    else if (socket.readyState === 0)
      socket.addEventListener('open', hello, { once: true });
    else
      this.reconnect(
        connection,
        new Error('Socket closed during connection setup'),
      );
  }

  private disconnect(): void {
    const connection = this.connection;
    this.connection = undefined;
    if (!connection) return;
    clearTimeout(connection.deadline);
    clearTimeout(connection.quotaRetryTimer);
    for (const timer of connection.operationTimers.values())
      clearTimeout(timer);
    connection.abort.abort();
    connection.socket?.close();
    // A receive callback may still be checkpointing the old subscription.
    // Release owned WASM handles once the current serialized operation ends.
    void this.serialize(async () => {
      for (const subscription of connection.subscriptions.values())
        subscription.document?.free();
      connection.subscriptions.clear();
    });
  }

  private reconnect(connection: Connection, error?: unknown): void {
    if (this.connection !== connection) return;
    this.disconnect();
    if (error !== undefined) this.options.onError?.(error);
    const delay = Math.min(30_000, 250 * 2 ** Math.min(this.failures++, 8));
    this.retry = setTimeout(
      () => {
        this.retry = undefined;
        this.connect();
      },
      delay * (0.5 + Math.random() * 0.5),
    );
    this.publish({ status: 'backoff' });
  }

  private fence(reason: string): void {
    this.disconnect();
    this.publish({ status: 'fenced-update-required', reason });
  }

  private send(connection: Connection, frame: Frame): void {
    if (this.connection !== connection) return;
    connection.socket?.send(
      encodeFrame(
        frame,
        Math.min(
          connection.welcome?.limits.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
          DEFAULT_MAX_FRAME_BYTES,
        ),
      ),
    );
  }

  private async openDocument(
    connection: Connection,
    docId: string,
  ): Promise<void> {
    if (connection.subscriptions.has(docId) || this.connection !== connection)
      return;
    const welcome = connection.welcome;
    const historyGeneration = welcome?.historyGeneration;
    if (this.options.replica && welcome) {
      const record = await this.options.replica.loadCursor(docId);
      if (this.connection !== connection) return;
      const sameHistory = record?.historyGeneration === historyGeneration;
      const afterSeq = sameHistory ? (record?.seq ?? 0) : 0;
      const cursor = await this.options.replica.commit(
        docId,
        {
          seq: afterSeq,
          historyGeneration: welcome.historyGeneration,
          role: welcome.role,
          resetHistory: !sameHistory,
        },
        connection.abort.signal,
      );
      if (this.connection !== connection) return;
      connection.subscriptions.set(docId, {
        seq: afterSeq,
        caughtUp: false,
        cursor,
        recoverySnapshot: cursor.recoverySnapshot,
      });
      this.send(connection, {
        type: 'subscribe',
        docId,
        afterSeq,
        historyGeneration,
      });
      return;
    }
    const record = await this.options.storage.loadDocument(
      this.options.workspaceId,
      docId,
    );
    if (this.connection !== connection) return;
    const document = makeDocument(docId);
    const sameHistory = record?.historyGeneration === historyGeneration;
    let recoverySnapshot = record?.recoverySnapshot;
    try {
      if (record && sameHistory) document.import(record.snapshot);
      else if (record) {
        // Preserve the last confirmed history even if another restore interrupts recovery.
        const recovery = makeDocument(docId);
        try {
          recovery.import(record.snapshot);
          if (recoverySnapshot) recovery.import(recoverySnapshot);
          recoverySnapshot = recovery.exportSnapshot();
        } finally {
          recovery.free();
        }
      }
    } catch (error) {
      document.free();
      throw error;
    }
    const afterSeq = sameHistory ? (record?.seq ?? 0) : 0;
    connection.subscriptions.set(docId, {
      document,
      seq: afterSeq,
      caughtUp: false,
      dirty: !!record && !sameHistory,
      recoverySnapshot,
    });
    this.send(connection, {
      type: 'subscribe',
      docId,
      afterSeq,
      historyGeneration,
    });
  }

  private async receive(connection: Connection, frame: Frame): Promise<void> {
    if (frame.type === 'revoked') {
      this.disconnect();
      this.publish({ status: 'revoked', reason: frame.reason });
      return;
    }
    if (frame.type === 'ping') {
      this.send(connection, { type: 'pong', ts: frame.ts });
      return;
    }
    if (frame.type === 'error') {
      if (frame.code === 'incompatible_version') this.fence(frame.message);
      else if (frame.code === 'history_generation_mismatch')
        this.reconnect(connection, new Error(frame.message));
      else if (frame.code === 'subscription_required') {
        this.disconnect();
        this.publish({ status: 'billing-paused', reason: frame.message });
      } else if (frame.fatal && frame.code === 'rate_limited') {
        this.reconnect(connection, new Error(frame.message));
      } else if (frame.fatal) {
        this.disconnect();
        this.publish({ status: 'failed', reason: frame.message });
      } else {
        this.options.onError?.(new Error(frame.message));
        if (
          frame.docId &&
          frame.clientOpId &&
          frame.clientOpId === connection.inFlight.get(frame.docId)
        ) {
          clearTimeout(connection.operationTimers.get(frame.clientOpId));
          connection.operationTimers.delete(frame.clientOpId);
          connection.inFlight.delete(frame.docId);
          if (frame.code === 'quota_exceeded') {
            connection.quotaPaused = true;
            clearTimeout(connection.quotaRetryTimer);
            connection.quotaRetryTimer = setTimeout(() => {
              if (this.connection !== connection) return;
              connection.quotaPaused = false;
              connection.quotaRetryTimer = undefined;
              void this.outboxChanged();
            }, QUOTA_RETRY_COOLDOWN_MS);
          } else if (frame.code === 'forbidden') {
            connection.forbiddenPaused = true;
          } else {
            this.reconnect(connection);
          }
        }
      }
      return;
    }
    if (!connection.welcome) {
      if (frame.type !== 'welcome') throw new Error('Expected welcome');
      if (!frame.historyGeneration)
        throw new Error('Missing history generation');
      if (frame.workspaceId !== this.options.workspaceId)
        throw new Error('Unexpected workspace');
      if (
        frame.wireVersion !== WIRE_PROTOCOL_VERSION ||
        !SUPPORTED_LORO_BINARY_FORMAT_VERSIONS.some(
          (version) => version === frame.loroFormatVersion,
        )
      ) {
        this.fence('Incompatible wire or Loro format version');
        return;
      }
      connection.welcome = frame;
      this.publish({ status: 'catching-up' });
      await this.openDocument(connection, META_DOC_ID);
      return;
    }
    switch (frame.type) {
      case 'snapshot_chunk':
        await this.receiveSnapshotChunk(connection, frame);
        break;
      case 'update': {
        const subscription = connection.subscriptions.get(frame.docId);
        if (!subscription) return;
        if (subscription.snapshot || frame.seq > subscription.seq + 1)
          throw new Error('Document sequence gap');
        if (frame.seq > subscription.seq)
          await this.apply(
            connection,
            frame.docId,
            subscription,
            frame.seq,
            frame.payload,
          );
        break;
      }
      case 'catchup_done': {
        const subscription = connection.subscriptions.get(frame.docId);
        if (!subscription) return;
        if (subscription.snapshot || subscription.seq !== frame.highWaterSeq)
          throw new Error('Catch-up sequence gap');
        let snapshot: Uint8Array | undefined;
        if (subscription.dirty && subscription.document) {
          snapshot = subscription.document.exportSnapshot();
          await this.saveDocument(
            connection,
            frame.docId,
            subscription,
            snapshot,
          );
          if (this.connection !== connection) return;
          subscription.dirty = false;
          subscription.unsavedUpdates = 0;
        }
        subscription.caughtUp = true;
        if (frame.docId === META_DOC_ID) {
          if (!this.checkSchema(subscription)) return;
          clearTimeout(connection.deadline);
          this.failures = 0;
          this.publish({ status: 'ready', role: connection.welcome.role });
        }
        this.project(connection, frame.docId, subscription, snapshot);
        await this.flush(connection);
        break;
      }
      case 'ack': {
        if (connection.inFlight.get(frame.docId) !== frame.clientOpId) return;
        connection.receipts.set(frame.clientOpId, {
          docId: frame.docId,
          seq: frame.seq,
        });
        await this.flush(connection);
        break;
      }
      case 'role_changed':
        connection.welcome.role = frame.role;
        connection.forbiddenPaused = false;
        if (this.state.status === 'ready') {
          this.publish({ status: 'ready', role: frame.role });
          await this.flush(connection);
        }
        break;
      case 'ephemeral':
        if (this.state.status === 'ready' && this.desired.has(frame.docId))
          this.options.onEphemeral?.(frame.docId, frame.payload);
        break;
      case 'pong':
        break;
      default:
        throw new Error(`Unexpected server frame: ${frame.type}`);
    }
  }

  private checkSchema(subscription: Subscription): boolean {
    const schema = subscription.cursor
      ? subscription.cursor.schemaVersion
      : (subscription.document as MetaCrdtDoc).appSchemaVersion;
    const workspaceVersion = subscription.cursor
      ? subscription.cursor.workspaceVersion
      : (subscription.document as MetaCrdtDoc).meta.get('version');
    if (subscription.seq === 0 && schema === undefined) return true;
    if (
      isSupportedAppSchema(schema) &&
      isSupportedWorkspaceVersion(workspaceVersion)
    ) {
      return true;
    }
    this.fence('Unsupported app schema');
    return false;
  }

  private async receiveSnapshotChunk(
    connection: Connection,
    frame: Frame<'snapshot_chunk'>,
  ): Promise<void> {
    const subscription = connection.subscriptions.get(frame.docId);
    if (!subscription) return;
    if (subscription.caughtUp || frame.cutoffSeq <= subscription.seq)
      throw new Error('Unexpected snapshot');
    let assembly = subscription.snapshot;
    if (!assembly) {
      if (
        frame.chunkIndex !== 0 ||
        frame.chunkCount < 1 ||
        frame.chunkCount > frame.totalBytes ||
        frame.totalBytes > MAX_SNAPSHOT_BYTES
      )
        throw new Error('Invalid snapshot metadata');
      assembly = {
        cutoffSeq: frame.cutoffSeq,
        chunkCount: frame.chunkCount,
        nextIndex: 0,
        writtenBytes: 0,
        bytes: new Uint8Array(frame.totalBytes),
      };
      subscription.snapshot = assembly;
    }
    const end = assembly.writtenBytes + frame.payload.length;
    const last = frame.chunkIndex + 1 === assembly.chunkCount;
    if (
      frame.cutoffSeq !== assembly.cutoffSeq ||
      frame.chunkCount !== assembly.chunkCount ||
      frame.totalBytes !== assembly.bytes.length ||
      frame.chunkIndex !== assembly.nextIndex ||
      !frame.payload.length ||
      end > frame.totalBytes ||
      last !== (end === frame.totalBytes)
    )
      throw new Error('Invalid snapshot chunk');
    assembly.bytes.set(frame.payload, assembly.writtenBytes);
    assembly.writtenBytes = end;
    assembly.nextIndex++;
    if (last) {
      subscription.snapshot = undefined;
      await this.apply(
        connection,
        frame.docId,
        subscription,
        frame.cutoffSeq,
        assembly.bytes,
        true,
      );
    }
  }

  private saveDocument(
    connection: Connection,
    docId: string,
    subscription: Subscription,
    snapshot: Uint8Array,
    seq = subscription.seq,
  ): Promise<void> {
    const record: DurableDocument = {
      seq,
      historyGeneration: connection.welcome?.historyGeneration,
      snapshot,
      recoverySnapshot: subscription.recoverySnapshot,
    };
    const version = subscription.document?.versionVector();
    if (version) {
      try {
        record.serverVersion = [...version.toJSON()];
      } finally {
        version.free();
      }
    }
    return this.options.storage.saveDocument(
      this.options.workspaceId,
      docId,
      record,
    );
  }

  private async apply(
    connection: Connection,
    docId: string,
    subscription: Subscription,
    seq: number,
    payload: Uint8Array,
    isSnapshot = false,
  ): Promise<void> {
    if (this.options.replica && connection.welcome) {
      subscription.cursor = await this.options.replica.commit(
        docId,
        {
          seq,
          historyGeneration: connection.welcome.historyGeneration,
          role: connection.welcome.role,
          payload,
        },
        connection.abort.signal,
      );
      if (this.connection !== connection) return;
      subscription.recoverySnapshot = subscription.cursor.recoverySnapshot;
      subscription.seq = seq;
      if (
        docId === META_DOC_ID &&
        subscription.caughtUp &&
        !this.checkSchema(subscription)
      )
        return;
      this.project(connection, docId, subscription);
      if (subscription.caughtUp) await this.flush(connection);
      return;
    }
    const { document } = subscription;
    if (!document) throw new Error('Missing sync replica');
    document.import(payload);
    // Fence before awaiting disk I/O so callbacks and sends stop immediately.
    if (docId === META_DOC_ID && subscription.caughtUp) {
      const meta = document as MetaCrdtDoc;
      if (!isSupportedMetaDoc(meta)) this.fence('Unsupported app schema');
    }
    const shouldPersist =
      isSnapshot ||
      subscription.caughtUp ||
      (subscription.unsavedUpdates ?? 0) + 1 >= CATCHUP_CHECKPOINT_UPDATES;
    let snapshot: Uint8Array | undefined;
    if (shouldPersist) {
      snapshot = document.exportSnapshot();
      await this.saveDocument(connection, docId, subscription, snapshot, seq);
      if (this.connection !== connection) return;
      subscription.dirty = false;
      subscription.unsavedUpdates = 0;
    } else {
      subscription.dirty = true;
      subscription.unsavedUpdates = (subscription.unsavedUpdates ?? 0) + 1;
    }
    subscription.seq = seq;
    this.project(connection, docId, subscription, snapshot);
    if (subscription.caughtUp) await this.flush(connection);
  }

  private project(
    connection: Connection,
    docId: string,
    subscription: Subscription,
    snapshot?: Uint8Array,
  ): void {
    if (
      this.connection === connection &&
      this.state.status === 'ready' &&
      subscription.caughtUp &&
      this.desired.has(docId) &&
      (docId !== META_DOC_ID || subscription.seq > 0)
    ) {
      subscription.needsProjection = false;
      if (this.options.replica) this.options.replica.onReady(docId);
      else {
        this.options.onDocumentReady?.(docId);
        if (subscription.document)
          this.options.onDocument?.(
            docId,
            snapshot ?? subscription.document.exportSnapshot(),
            subscription.recoverySnapshot,
          );
      }
    }
  }

  private async flush(connection: Connection): Promise<void> {
    if (this.connection !== connection || this.state.status !== 'ready') return;
    for (const [id, { docId, seq }] of connection.receipts) {
      const subscription = connection.subscriptions.get(docId);
      if (!subscription || subscription.seq < seq) continue;
      if (subscription.recoveryEntry?.clientOpId === id)
        subscription.recoveryEntry = undefined;
      else
        await this.options.storage.removeOutbox(this.options.workspaceId, id);
      connection.receipts.delete(id);
      clearTimeout(connection.operationTimers.get(id));
      connection.operationTimers.delete(id);
      connection.inFlight.delete(docId);
    }
    const entries = await this.options.storage.listOutbox(
      this.options.workspaceId,
    );
    if (this.connection !== connection || this.state.status !== 'ready') return;
    for (const [id, subscription] of connection.subscriptions)
      if (subscription.needsProjection)
        this.project(connection, id, subscription);
    const writable =
      this.state.role !== 'viewer' &&
      !connection.quotaPaused &&
      !connection.forbiddenPaused &&
      (this.options.canSend?.() ?? true);
    const maxCatchups = Math.max(
      1,
      this.options.maxConcurrentCatchups ?? MAX_CONCURRENT_CATCHUPS,
    );
    const seen = new Set<string>([META_DOC_ID]);
    const priorityNeeded: string[] = [];
    const backgroundNeeded: string[] = [];
    for (const docId of this.priority) {
      if (this.desired.has(docId) && !seen.has(docId)) {
        seen.add(docId);
        priorityNeeded.push(docId);
      }
    }
    for (const docId of this.desired) {
      if (!seen.has(docId)) {
        seen.add(docId);
        backgroundNeeded.push(docId);
      }
    }
    if (writable) {
      for (const entry of entries) {
        if (!seen.has(entry.docId)) {
          seen.add(entry.docId);
          backgroundNeeded.push(entry.docId);
        }
      }
    }
    // Include documents still waiting for a catch-up slot. Outbox entries
    // remain pending until both the receipt and its update are durable.
    let pending = seen.size + entries.length;
    for (const [docId, subscription] of connection.subscriptions) {
      if (seen.has(docId)) {
        if (subscription.caughtUp) pending--;
        continue;
      }
      if (connection.inFlight.has(docId)) continue;
      // A catalog read can unsubscribe inside onDocument. Finish publishing
      // any recovered history even when there are no ordinary outbox edits.
      if (
        writable &&
        subscription.caughtUp &&
        subscription.recoverySnapshot &&
        !connection.blockedDocs.has(docId) &&
        connection.subscriptions.get(META_DOC_ID)?.seq
      )
        continue;
      this.send(connection, { type: 'unsubscribe', docId });
      subscription.document?.free();
      connection.subscriptions.delete(docId);
    }
    let catchingUp = 0;
    for (const sub of connection.subscriptions.values()) {
      if (!sub.caughtUp) catchingUp += 1;
    }
    let priorityPending = false;
    for (const docId of priorityNeeded) {
      const sub = connection.subscriptions.get(docId);
      if (sub) {
        if (!sub.caughtUp) priorityPending = true;
        continue;
      }
      if (catchingUp >= maxCatchups) {
        priorityPending = true;
        break;
      }
      await this.openDocument(connection, docId);
      if (this.connection !== connection || this.state.status !== 'ready')
        return;
      catchingUp += 1;
      priorityPending = true;
    }
    if (!priorityPending) {
      for (const docId of backgroundNeeded) {
        if (connection.subscriptions.has(docId)) continue;
        if (catchingUp >= maxCatchups) break;
        await this.openDocument(connection, docId);
        if (this.connection !== connection || this.state.status !== 'ready')
          return;
        catchingUp += 1;
      }
    }
    if (!writable) {
      this.options.onPendingWork?.(pending);
      return;
    }
    // The first publication for a new workspace must establish its metadata.
    const meta = connection.subscriptions.get(META_DOC_ID);
    for (const [docId, subscription] of connection.subscriptions) {
      if (!subscription.caughtUp || !subscription.recoverySnapshot) continue;
      if (docId === META_DOC_ID || meta?.seq)
        await this.sendRecovery(connection, docId, subscription);
      if (this.connection !== connection || this.state.status !== 'ready')
        return;
      if (subscription.recoverySnapshot) pending++;
    }
    this.options.onPendingWork?.(pending);
    for (const entry of entries) {
      if (connection.subscriptions.get(entry.docId)?.recoverySnapshot) continue;
      if ((meta?.seq ?? 0) === 0) {
        if (
          entry.docId !== META_DOC_ID ||
          connection.inFlight.has(META_DOC_ID) ||
          connection.preparing.has(META_DOC_ID) ||
          connection.blockedDocs.has(META_DOC_ID)
        )
          continue;
        const bootstrap = new MetaCrdtDoc();
        try {
          bootstrap.import(entry.payload);
          if (!isSupportedMetaDoc(bootstrap)) {
            this.fence('Unsupported bootstrap app schema');
            return;
          }
        } finally {
          bootstrap.free();
        }
      }
      await this.sendEntry(connection, entry);
    }
  }

  private async sendRecovery(
    connection: Connection,
    docId: string,
    subscription: Subscription,
  ): Promise<void> {
    if (connection.inFlight.has(docId) || connection.blockedDocs.has(docId))
      return;
    if (!subscription.recoveryEntry) {
      const source = subscription.recoverySnapshot;
      if (!source) return;
      const recovery = makeDocument(docId);
      const version = subscription.document?.versionVector();
      const known = subscription.cursor
        ? new Map(subscription.cursor.serverVersion)
        : (version?.toJSON() ?? new Map<string, number>());
      const entry = {
        docId,
        clientOpId: crypto.randomUUID(),
        payload: new Uint8Array(),
      };
      const frameBytes = encodeFrame({
        type: 'update',
        seq: 0,
        ...entry,
      }).length;
      const limit =
        Math.min(
          connection.welcome?.limits.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
          DEFAULT_MAX_FRAME_BYTES,
        ) - frameBytes;
      try {
        recovery.import(source);
        if (
          docId === META_DOC_ID &&
          recovery instanceof MetaCrdtDoc &&
          !isSupportedMetaDoc(recovery)
        ) {
          this.fence('Unsupported recovery app schema');
          return;
        }
        const payload = recoveryUpdate(recovery, known, limit);
        if (payload) subscription.recoveryEntry = { ...entry, payload };
      } catch (error) {
        connection.blockedDocs.add(docId);
        this.options.onError?.(error);
        return;
      } finally {
        version?.free();
        recovery.free();
      }
      if (!subscription.recoveryEntry) {
        subscription.recoverySnapshot = undefined;
        if (this.options.replica && connection.welcome) {
          subscription.cursor = await this.options.replica.commit(
            docId,
            {
              seq: subscription.seq,
              historyGeneration: connection.welcome.historyGeneration,
              role: connection.welcome.role,
              clearRecovery: true,
            },
            connection.abort.signal,
          );
        } else if (subscription.document) {
          await this.saveDocument(
            connection,
            docId,
            subscription,
            subscription.document.exportSnapshot(),
          );
        }
        if (!this.desired.has(docId)) void this.scheduleFlush();
        return;
      }
    }
    await this.sendEntry(connection, subscription.recoveryEntry);
  }

  private async sendEntry(
    connection: Connection,
    entry: OutboxEntry,
  ): Promise<void> {
    const subscription = connection.subscriptions.get(entry.docId);
    if (
      !subscription?.caughtUp ||
      connection.inFlight.has(entry.docId) ||
      connection.blockedDocs.has(entry.docId) ||
      !connection.welcome ||
      this.options.canSend?.() === false
    )
      return;
    const frame: Frame<'update'> = {
      type: 'update',
      seq: 0,
      ...entry,
    };
    const limit = Math.min(
      connection.welcome.limits.maxFrameBytes,
      DEFAULT_MAX_FRAME_BYTES,
    );
    let encoded: Uint8Array<ArrayBuffer>;
    try {
      encoded = encodeFrame(frame, limit);
    } catch (error) {
      if (error instanceof RangeError) {
        // Block this document's outgoing queue rather than dropping the entry
        // and sending causally dependent later updates.
        connection.blockedDocs.add(entry.docId);
        this.options.onError?.(error);
        return;
      }
      throw error;
    }
    const prepare = this.options.prepareSend;
    if (
      prepare &&
      entry.docId === META_DOC_ID &&
      !connection.prepared.has(entry.clientOpId)
    ) {
      if (!connection.preparing.has(entry.docId)) {
        connection.preparing.set(entry.docId, entry.clientOpId);
        // Keep receiving role changes and revocation while a blob is uploading.
        void prepare(
          entry,
          connection.abort.signal,
          connection.welcome.historyGeneration,
        )
          .then(() =>
            this.serialize(async () => {
              if (this.connection !== connection) return;
              connection.preparing.delete(entry.docId);
              connection.prepared.add(entry.clientOpId);
              await this.flush(connection);
            }),
          )
          .catch((error) => this.reconnect(connection, error));
      }
      return;
    }
    if (this.connection !== connection) return;
    connection.prepared.delete(entry.clientOpId);
    connection.socket?.send(encoded);
    if (this.connection !== connection) return;
    connection.inFlight.set(entry.docId, entry.clientOpId);
    connection.operationTimers.set(
      entry.clientOpId,
      setTimeout(
        () => this.reconnect(connection, new Error('Sync operation timed out')),
        30_000,
      ),
    );
  }
}

// A Lamport-ordered prefix keeps dependencies ahead of their dependents.
// Split the first change if it alone exceeds the negotiated update budget.
function recoveryUpdate(
  source: SyncDocument,
  known: ReadonlyMap<string, number>,
  maxBytes: number,
): Uint8Array | undefined {
  const changes = [...source.loro.getAllChanges().values()]
    .flat()
    .map(({ peer, counter, length, lamport }) => {
      const start = Math.max(counter, known.get(peer) ?? 0);
      return {
        id: { peer, counter: start },
        len: counter + length - start,
        lamport: lamport + start - counter,
      };
    })
    .filter(({ len }) => len > 0)
    .sort((a, b) => a.lamport - b.lamport);
  if (!changes.length) return;
  const exportSpans = (spans: typeof changes) =>
    source.loro.export({ mode: 'updates-in-range', spans });
  const first = changes[0];
  let payload = exportSpans([first]);
  if (payload.length > maxBytes) {
    for (
      let len = Math.floor(first.len / 2);
      len >= 1;
      len = Math.floor(len / 2)
    ) {
      payload = exportSpans([{ ...first, len }]);
      if (payload.length <= maxBytes) return payload;
    }
    throw new Error(
      'A recovered Loro operation exceeds the server update limit',
    );
  }
  for (let count = 2; ; count *= 2) {
    const result = exportSpans(changes.slice(0, count));
    if (result.length > maxBytes) return payload;
    if (count >= changes.length) return result;
    payload = result;
  }
}
