import { syntaxTree } from '@codemirror/language';
import { Prec, StateEffect, StateField } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { inLiteralMarkdown } from './syntax/note-links';

interface Pair {
  start: number;
  end: number;
  marker: string;
}
const remember = StateEffect.define<Pair>();
// Only skip or erase closers inserted by this view. A paste, history replay
// or remote replacement must never turn existing punctuation into a closer.
const pending = StateField.define<Pair[]>({
  create: () => [],
  update(pairs, tr) {
    const next: Pair[] = [];
    for (const pair of pairs) {
      const start = tr.changes.mapPos(pair.start, 1);
      const end = tr.changes.mapPos(pair.end, 1);
      const { marker } = pair;
      if (
        start + marker.length <= tr.newSelection.main.from &&
        tr.newSelection.main.to < end + marker.length &&
        tr.newDoc.sliceString(start, start + marker.length) === marker &&
        tr.newDoc.sliceString(end, end + marker.length) === marker
      )
        next.push({ start, end, marker });
    }
    for (const e of tr.effects) {
      if (!e.is(remember)) continue;
      // Upgrading emphasis replaces the pending single-marker pair.
      if (next.at(-1)?.start === e.value.start) next.pop();
      next.push(e.value);
    }
    return next;
  },
});
const wrappers: Record<string, string> = {
  '*': '*',
  _: '_',
  '`': '`',
  '~': '~~',
  '=': '==',
  '(': ')',
  '[': ']',
};
const pairInput = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (
    view.composing ||
    view.compositionStarted ||
    state.readOnly ||
    text.length !== 1 ||
    state.selection.ranges.length !== 1
  )
    return false;
  const pair = state.field(pending).at(-1);
  const close = wrappers[text];
  if (from !== to) {
    if (!close || inLiteralMarkdown(syntaxTree(state), from, 1, to))
      return false;
    const open = close.length === 2 ? close : text;
    const selected = state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: open + selected + close },
      selection: { anchor: from + open.length, head: to + open.length },
      userEvent: 'input.type',
    });
    return true;
  }
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(line.from, from);
  if (pair && from >= pair.end && from < pair.end + pair.marker.length) {
    const empty = pair.start + pair.marker.length === from;
    if (
      empty &&
      ((text === ' ' && pair.marker !== '`') ||
        (text === '>' && pair.marker === '==') ||
        // A third marker can start a rule, heading underline or code fence.
        pair.marker === text.repeat(2))
    ) {
      view.dispatch({
        changes: { from, to: from + pair.marker.length, insert: text },
        selection: { anchor: from + 1 },
        userEvent: 'input.type',
      });
      return true;
    }
    // Whitespace cannot end emphasis. Allow a nested opener or literal
    // punctuation here, keeping the outer closer intact.
    if (
      pair.marker.startsWith(text) &&
      (from > pair.end || pair.marker === '`' || /\S$/.test(before))
    ) {
      if (empty && pair.marker === text && (text === '*' || text === '_')) {
        view.dispatch({
          changes: { from, insert: text + text },
          selection: { anchor: from + 1 },
          effects: remember.of({
            start: pair.start,
            end: from + 1,
            marker: text + text,
          }),
          userEvent: 'input.type',
        });
      } else {
        view.dispatch({ selection: { anchor: from + 1 } });
      }
      return true;
    }
    // Repair a split 2-char closer if a non-matching character follows a
    // single delimiter typed inside prose (e.g. `==p=.03==`, `**2*3**`).
    if (pair.marker.length === 2 && from === pair.end + 1) {
      view.dispatch({
        changes: { from, insert: text + pair.marker[0] },
        selection: { anchor: from + 1 },
        effects: remember.of({
          start: pair.start,
          end: from + 1,
          marker: pair.marker,
        }),
        userEvent: 'input.type',
      });
      return true;
    }
  }
  if (!close || text === '(' || text === '[') return false;
  const double = text === '=' || text === '~';
  if (double && !before.endsWith(text)) return false;
  const start = from - (double ? 1 : 0);
  const prefix = before.slice(0, start - line.from);
  if (
    !/(?:^|\s)$/.test(prefix) ||
    (from !== pair?.end &&
      /[^\s)\]},.!?:;]/.test(state.sliceDoc(from, from + 1))) ||
    inLiteralMarkdown(syntaxTree(state), start) ||
    // At the end of an unfinished code fence only the left side is literal.
    inLiteralMarkdown(syntaxTree(state), start, -1)
  )
    return false;
  view.dispatch({
    changes: { from, insert: text + close },
    selection: { anchor: from + 1 },
    effects: remember.of({ start, end: from + 1, marker: close }),
    userEvent: 'input.type',
  });
  return true;
});
export const markdownPairs = [
  pending,
  pairInput,
  Prec.highest(
    keymap.of([
      {
        key: 'Backspace',
        run(view) {
          const { state } = view;
          const pair = state.field(pending).at(-1);
          if (
            !pair ||
            state.readOnly ||
            view.composing ||
            !state.selection.main.empty ||
            state.selection.main.head !== pair.end ||
            pair.end !== pair.start + pair.marker.length
          )
            return false;
          view.dispatch({
            changes: { from: pair.start, to: pair.end + pair.marker.length },
            selection: { anchor: pair.start },
            userEvent: 'delete.backward',
          });
          return true;
        },
      },
    ]),
  ),
];
