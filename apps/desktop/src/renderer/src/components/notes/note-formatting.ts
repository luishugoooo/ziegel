import { EditorSelection } from '@codemirror/state';
import { EditorView, type KeyBinding } from '@codemirror/view';
import { isSafeExternalUrl } from './note-links-citations';

export function toggleWrap(marker: string) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const len = marker.length;
    const changes: { from: number; to: number; insert: string }[] = [];
    let delta = 0;
    const nextRanges: { anchor: number; head: number }[] = [];

    for (const range of state.selection.ranges) {
      let from = range.from;
      let to = range.to;
      let expandedWord = false;
      if (from === to) {
        const word = state.wordAt(from);
        if (word) {
          from = word.from;
          to = word.to;
          expandedWord = true;
        }
      }

      const before = state.sliceDoc(Math.max(0, from - len), from);
      const after = state.sliceDoc(to, Math.min(state.doc.length, to + len));
      const selected = state.sliceDoc(from, to);

      if (
        before === marker &&
        after === marker &&
        (from < to || expandedWord)
      ) {
        changes.push({ from: from - len, to: from, insert: '' });
        changes.push({ from: to, to: to + len, insert: '' });
        if (expandedWord) {
          const cursor = range.head - len + delta;
          nextRanges.push({ anchor: cursor, head: cursor });
        } else {
          nextRanges.push({
            anchor: from - len + delta,
            head: to - len + delta,
          });
        }
        delta -= len * 2;
      } else if (
        !expandedWord &&
        selected.length >= len * 2 &&
        selected.startsWith(marker) &&
        selected.endsWith(marker)
      ) {
        const inner = selected.slice(len, -len);
        changes.push({ from, to, insert: inner });
        nextRanges.push({
          anchor: from + delta,
          head: from + inner.length + delta,
        });
        delta -= len * 2;
      } else if (from === to) {
        changes.push({ from, to, insert: marker + marker });
        const cursor = from + len + delta;
        nextRanges.push({ anchor: cursor, head: cursor });
        delta += len * 2;
      } else {
        changes.push({ from, to, insert: `${marker}${selected}${marker}` });
        if (expandedWord) {
          const cursor = range.head + len + delta;
          nextRanges.push({ anchor: cursor, head: cursor });
        } else {
          nextRanges.push({
            anchor: from + len + delta,
            head: to + len + delta,
          });
        }
        delta += len * 2;
      }
    }

    view.dispatch({
      changes,
      selection: EditorSelection.create(
        nextRanges.map((r) => EditorSelection.range(r.anchor, r.head)),
        state.selection.mainIndex,
      ),
      userEvent: 'input',
    });
    return true;
  };
}

export function insertMarkdownLink(view: EditorView): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  if (selected && isSafeExternalUrl(selected)) {
    const insert = `[](${selected})`;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + 1 },
      userEvent: 'input',
    });
    return true;
  }
  if (selected) {
    const insert = `[${selected}](https://)`;
    const urlStart = from + selected.length + 3;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: urlStart, head: urlStart + 8 },
      userEvent: 'input',
    });
    return true;
  }
  const insert = '[](https://)';
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + 1 },
    userEvent: 'input',
  });
  return true;
}

const listLinePattern = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

export function indentListItem(view: EditorView): boolean {
  const { state } = view;
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number;
    const end = state.doc.lineAt(range.to).number;
    for (let ln = start; ln <= end; ln++) lines.add(ln);
  }
  const listLines = [...lines]
    .map((ln) => state.doc.line(ln))
    .filter((line) => listLinePattern.test(line.text));
  if (!listLines.length) return false;
  view.dispatch({
    changes: listLines.map((line) => ({ from: line.from, insert: '  ' })),
    userEvent: 'input.indent',
  });
  return true;
}

export function outdentListItem(view: EditorView): boolean {
  const { state } = view;
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number;
    const end = state.doc.lineAt(range.to).number;
    for (let ln = start; ln <= end; ln++) lines.add(ln);
  }
  const changes: { from: number; to: number }[] = [];
  for (const ln of lines) {
    const line = state.doc.line(ln);
    const indent = /^(?: {1,2}|\t)/.exec(line.text);
    if (indent) {
      changes.push({ from: line.from, to: line.from + indent[0].length });
    }
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: 'delete.dedent' });
  return true;
}

export const noteFormattingKeymap: KeyBinding[] = [
  { key: 'Mod-Shift-b', run: toggleWrap('**') },
  { key: 'Mod-i', run: toggleWrap('*') },
  { key: 'Mod-Shift-x', run: toggleWrap('~~') },
  { key: 'Mod-`', run: toggleWrap('`') },
  { key: 'Mod-Shift-k', run: insertMarkdownLink },
  { key: 'Tab', run: indentListItem },
  { key: 'Shift-Tab', run: outdentListItem },
];

const wrapPairs: Record<string, [string, string]> = {
  '*': ['*', '*'],
  _: ['_', '_'],
  '`': ['`', '`'],
  '~': ['~', '~'],
  '(': ['(', ')'],
  '[': ['[', ']'],
};

export const autoWrapSelection = EditorView.inputHandler.of(
  (view, from, to, text) => {
    if (from >= to || text.length !== 1) return false;
    const pair = wrapPairs[text];
    if (!pair) return false;
    const [open, close] = pair;
    const selected = view.state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: open + selected + close },
      selection: { anchor: from + open.length, head: to + open.length },
      userEvent: 'input.type',
    });
    return true;
  },
);
