import type { BlobMeta } from '@ziegel-app/sync-protocol';

export interface DurableDocument {
  epoch: number;
  seq: number;
  snapshot: Uint8Array;
}

export interface OutboxEntry {
  docId: string;
  clientOpId: string;
  payload: Uint8Array;
  blobIds?: string[];
}

/** Writes resolve only after durability. Document bytes and cursor are one atomic record. */
export interface SyncStorageAdapter {
  loadDocument(
    projectId: string,
    docId: string,
  ): Promise<DurableDocument | undefined>;
  saveDocument(
    projectId: string,
    docId: string,
    document: DurableDocument,
  ): Promise<void>;
  /** Appends an immutable operation. Reads return operations in enqueue order. */
  appendOutbox(projectId: string, entry: OutboxEntry): Promise<void>;
  listOutbox(projectId: string): Promise<OutboxEntry[]>;
  removeOutbox(projectId: string, clientOpId: string): Promise<void>;
  /** Optional hook to archive an unsendable (e.g. oversized) outbox entry before removing it. */
  quarantineOutbox?(
    projectId: string,
    entry: OutboxEntry,
    reason: string,
  ): Promise<void>;
}

export interface BlobTransferAdapter {
  head(
    projectId: string,
    blobId: string,
    signal?: AbortSignal,
  ): Promise<BlobMeta | undefined>;
  upload(
    projectId: string,
    blob: BlobMeta,
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<BlobMeta>;
  download(
    projectId: string,
    blobId: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>>;
}

export type SyncSocket = Pick<
  WebSocket,
  'send' | 'close' | 'binaryType' | 'readyState' | 'addEventListener'
>;
export type WebSocketFactory = (
  projectId: string,
  signal: AbortSignal,
) => SyncSocket | Promise<SyncSocket>;
