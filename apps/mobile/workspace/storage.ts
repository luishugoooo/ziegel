import type {
  DurableDocument,
  OutboxEntry,
  SyncStorageAdapter,
} from '@ziegel/sync-core';
import { fromByteArray, toByteArray } from 'base64-js';
import type { Device, Row } from '../src/api';

function encode(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v instanceof Uint8Array ? { bytes: fromByteArray(v) } : v,
  );
}
function decode(value: string) {
  return JSON.parse(value, (_, v) =>
    typeof v?.bytes === 'string' ? toByteArray(v.bytes) : v,
  );
}

// Confirmed snapshots and unacknowledged edits are distinct. An incoming
// checkpoint must never replace a local edit that is still waiting for an ack.
export class Storage implements SyncStorageAdapter {
  readonly pending = new Map<string, OutboxEntry>();
  constructor(
    private device: Pick<Device, 'read' | 'rows' | 'write'>,
    readonly scope: string,
    private changed: () => void,
  ) {}
  async init() {
    for (const [key, value] of await this.device.rows(`${this.scope}/queue`))
      if (value) this.pending.set(key, decode(value));
  }
  async loadDocument(
    _: string,
    id: string,
  ): Promise<DurableDocument | undefined> {
    const raw = await this.device.read(`${this.scope}/docs`, id);
    return raw ? decode(raw) : undefined;
  }
  saveDocument(_: string, id: string, record: DurableDocument) {
    return this.device.write(`${this.scope}/docs`, [[id, encode(record)]]);
  }
  // Journal keys share the snapshot's SQLite transaction. A checkpoint
  // replaces the snapshot and removes its old tail atomically.
  async loadTail(id: string): Promise<Uint8Array[]> {
    const raw = await this.device.read(`${this.scope}/docs`, `tail:${id}`);
    return raw ? decode(raw) : [];
  }
  saveTails(tails: ReadonlyMap<string, Uint8Array[]>) {
    return this.device.write(
      `${this.scope}/docs`,
      Array.from(tails, ([id, tail]) => [`tail:${id}`, encode(tail)]),
    );
  }
  saveLocal(records: DurableDocument[], ids: string[], checkpoint?: string) {
    const rows: Row[] = records.map((record, i) => [ids[i], encode(record)]);
    if (checkpoint) rows.push([`tail:${checkpoint}`, null]);
    return this.device.write(`${this.scope}/docs`, rows);
  }
  appendOutbox(workspace: string, entry: OutboxEntry) {
    return this.appendOutboxBatch(workspace, [entry]);
  }
  async appendOutboxBatch(_: string, entries: readonly OutboxEntry[]) {
    await this.device.write(
      `${this.scope}/queue`,
      entries.map((entry) => [entry.clientOpId, encode(entry)]),
    );
    for (const entry of entries) this.pending.set(entry.clientOpId, entry);
    this.changed();
  }
  async listOutbox() {
    return [...this.pending.values()];
  }
  async removeOutbox(_: string, id: string) {
    await this.device.write(`${this.scope}/queue`, [[id, null]]);
    this.pending.delete(id);
    this.changed();
  }
}
