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

  /** Marks an empty newly created document so it produces a durable Loro op/snapshot. */
  markInitialized(): void {
    if (this.meta.get('created') !== true) this.meta.set('created', true);
  }
}

function applyEdit(text: LoroText, edit: HighlightMarkdownEdit): void {
  const { start, end } = edit;
  if (text.slice(start, end) === edit.text) return;
  if (end > start) text.delete(start, end - start);
  if (edit.text) text.insert(start, edit.text);
}

export function spliceHighlightInTextDoc(
  doc: TextCrdtDoc,
  source: SourceItem,
  highlight: SourceHighlight,
  options?: HighlightUpsertOptions,
): void {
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

export function applyTextDiffToLoroText(text: LoroText, next: string): void {
  // Loro's WASM implementation applies a Myers character diff to the container.
  text.update(next);
}
