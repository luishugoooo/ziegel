import {
  type HighlightMarkdownEdit,
  type HighlightUpsertOptions,
  highlightRemovalEdit,
  highlightUpsertEdit,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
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

function applyEdit(text: LoroText, edit: HighlightMarkdownEdit): void {
  const { start, end } = edit;
  const replacement = normalizeSyncText(edit.text);
  if (text.slice(start, end) === replacement) return;
  if (end > start) text.delete(start, end - start);
  if (replacement) text.insert(start, replacement);
}

export function spliceHighlightInTextDoc(
  doc: TextCrdtDoc,
  source: SourceItem,
  highlight: SourceHighlight,
  options?: HighlightUpsertOptions,
): void {
  if (options?.onlyIfPresent) return;
  const edit = highlightUpsertEdit(
    doc.text.toString(),
    source,
    highlight,
    options,
  );
  if (edit) applyEdit(doc.text, edit);
}

export function removeHighlightInTextDoc(
  doc: TextCrdtDoc,
  highlightId: string,
): void {
  const edit = highlightRemovalEdit(doc.text.toString(), highlightId);
  if (edit) applyEdit(doc.text, edit);
}

export function normalizeSyncText(content: string): string {
  return content.replace(/\r\n?/g, '\n');
}

export function applyTextDiffToLoroText(text: LoroText, next: string): void {
  // Loro's WASM implementation applies a Myers character diff to the container.
  text.update(normalizeSyncText(next));
}
