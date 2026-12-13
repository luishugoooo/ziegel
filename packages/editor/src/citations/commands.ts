import type { EditorView } from '@codemirror/view';

export function beginCitation(
  view: EditorView,
  language: 'markdown' | 'typst',
) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const previous = view.state.sliceDoc(Math.max(0, from - 1), from);
  const needsSpace =
    language === 'markdown' ? /[\p{L}\p{N}_.@\\]/u : /[\p{L}\p{N}_@\\]/u;
  const insert = needsSpace.test(previous) ? ' @' : '@';
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: 'input.type',
    scrollIntoView: true,
  });
  return true;
}

export function insertCitationText(
  view: EditorView,
  from: number,
  to: number,
  insert: string,
) {
  if (view.state.readOnly || view.composing) return false;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: 'input.complete',
    scrollIntoView: true,
  });
  return true;
}
