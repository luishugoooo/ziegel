import { LoroDoc, type VersionVector } from 'loro-crdt';

export class SyncDocument {
  readonly loro = new LoroDoc();

  constructor(readonly docId: string) {
    this.loro.setRecordTimestamp(true);
    this.loro.setChangeMergeInterval(60);
  }

  import(bytes: Uint8Array): void {
    if (this.loro.import(bytes).pending?.size) {
      throw new Error('Missing Loro dependencies');
    }
  }

  exportSnapshot(): Uint8Array {
    return this.loro.export({ mode: 'snapshot' });
  }

  exportUpdates(from?: VersionVector): Uint8Array {
    return this.loro.export({ mode: 'update', from });
  }

  versionVector(): VersionVector {
    return this.loro.oplogVersion();
  }

  free(): void {
    try {
      this.loro.free();
    } catch {
      // Ignore double-free.
    }
  }
}
