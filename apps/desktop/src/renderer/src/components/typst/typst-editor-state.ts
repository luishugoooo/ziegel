import type { EditorState } from '@codemirror/state';
import { isPlainTabEvent } from '@ziegel/editor/core';
import type { TypstFileAnalysis } from '@ziegel/editor/writing';

// A range is only meaningful in the immutable document that produced it.
export function typstSelection(state: EditorState) {
  const { empty, from, to } = state.selection.main;
  return empty ? null : { doc: state.doc, from, to };
}

export class LiveTypstAnalyses {
  private readonly files = new Map<string, Map<string, TypstFileAnalysis>>();

  set(key: string, instance: string, analysis: TypstFileAnalysis) {
    const editors = this.files.get(key) ?? new Map<string, TypstFileAnalysis>();
    editors.delete(instance);
    editors.set(instance, analysis);
    this.files.set(key, editors);
  }

  get(key: string, instance?: string) {
    const editors = this.files.get(key);
    if (!editors) return;
    if (instance !== undefined) return editors.get(instance);
    // Other files in the document graph follow the most recently edited pane.
    return [...editors.values()].at(-1);
  }

  delete(key: string, instance: string) {
    const editors = this.files.get(key);
    editors?.delete(instance);
    if (!editors?.size) this.files.delete(key);
  }
}

// Let native focus traversal handle an empty menu before CodeMirror's
// indentation keymap can consume the event.
export function dismissEmptyCitationOnTab(
  event: KeyboardEvent,
  empty: boolean,
) {
  if (!empty || !isPlainTabEvent(event)) return false;
  event.stopPropagation();
  return true;
}
