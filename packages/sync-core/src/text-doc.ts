import type { LoroText } from 'loro-crdt';
import { SyncDocument } from './document.js';

export class TextCrdtDoc extends SyncDocument {
  readonly text = this.loro.getText('text');
  readonly meta = this.loro.getMap('meta');

  override import(bytes: Uint8Array): void {
    this.importWithNormalization(bytes);
  }

  importWithNormalization(bytes: Uint8Array): Uint8Array | undefined {
    super.import(bytes);
    const content = this.text.toString();
    const normalized = normalizeSyncText(content);
    if (content === normalized) return;
    const before = this.versionVector();
    try {
      this.text.update(normalized);
      return this.exportUpdates(before);
    } finally {
      before.free();
    }
  }

  /** Marks an empty newly created document so it produces a durable Loro op/snapshot. */
  markInitialized(): void {
    if (this.meta.get('created') !== true) this.meta.set('created', true);
  }

  override free(): void {
    try {
      this.text.free();
    } catch {}
    try {
      this.meta.free();
    } catch {}
    super.free();
  }
}

export function normalizeSyncText(content: string): string {
  return content.replace(/\r\n?/g, '\n');
}

export function applyTextDiffToLoroText(text: LoroText, next: string): void {
  // Loro's WASM implementation applies a Myers character diff to the container.
  text.update(normalizeSyncText(next));
}
