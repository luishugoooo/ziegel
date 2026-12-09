import { syntaxTree } from '@codemirror/language';
import { EditorSelection, type EditorState } from '@codemirror/state';
import { EditorView, type KeyBinding } from '@codemirror/view';
import {
  displayMathNode,
  inlineMathNode,
} from '../../../../shared/note-math-syntax';
import { isSafeExternalUrl } from './note-links-citations';
import { matchArrowListLine } from './note-markdown';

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
const nonArrowListContext =
  /^(?:FencedCode|CodeBlock|InlineCode|CodeText|HTMLBlock|HTMLTag|Comment|CommentBlock|Table|TableDelimiter)$/;

function isArrowListPosition(state: EditorState, pos: number): boolean {
  for (
    let node = syntaxTree(state).resolveInner(pos, 1);
    node.parent;
    node = node.parent
  ) {
    if (node.name === 'Paragraph') return true;
    if (
      nonArrowListContext.test(node.name) ||
      node.name === inlineMathNode ||
      node.name === displayMathNode
    ) {
      return false;
    }
  }
  return false;
}

export function continueArrowList(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const hasArrowRange = state.selection.ranges.some((range) => {
    const line = state.doc.lineAt(range.from);
    const match = matchArrowListLine(line.text);
    return (
      match !== null &&
      range.from >= line.from + match.contentStart &&
      isArrowListPosition(state, line.from + match.markerStart)
    );
  });
  if (!hasArrowRange) return false;

  const spec = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.from);
    const match = matchArrowListLine(line.text);
    if (
      !match ||
      range.from < line.from + match.contentStart ||
      !isArrowListPosition(state, line.from + match.markerStart)
    ) {
      return {
        changes: { from: range.from, to: range.to, insert: '\n' },
        range: EditorSelection.cursor(range.from + 1),
      };
    }
    if (
      range.empty &&
      line.text.slice(match.contentStart).trim().length === 0
    ) {
      const clearFrom = line.from + match.quotePrefix.length;
      return {
        changes: { from: clearFrom, to: line.to, insert: '' },
        range: EditorSelection.cursor(clearFrom),
      };
    }
    const insert = `\n${match.quotePrefix}${match.indent}${match.marker} `;
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.cursor(range.from + insert.length),
    };
  });
  view.dispatch({ ...spec, scrollIntoView: true, userEvent: 'input' });
  return true;
}

function changeSelectedLines(
  state: EditorState,
  collect: (
    line: ReturnType<EditorState['doc']['lineAt']>,
    changes: { from: number; to?: number; insert?: string }[],
  ) => void,
) {
  let atLine = -1;
  let changed = false;
  const spec = state.changeByRange((range) => {
    const changes: { from: number; to?: number; insert?: string }[] = [];
    for (let pos = range.from; pos <= range.to; ) {
      const line = state.doc.lineAt(pos);
      if (line.number > atLine && (range.empty || range.to > line.from)) {
        collect(line, changes);
        atLine = line.number;
      }
      pos = line.to + 1;
    }
    if (changes.length) changed = true;
    const changeSet = state.changes(changes);
    return {
      changes,
      range: EditorSelection.range(
        changeSet.mapPos(range.anchor, 1),
        changeSet.mapPos(range.head, 1),
      ),
    };
  });
  return changed ? spec : null;
}

export function indentListItem(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const spec = changeSelectedLines(state, (line, changes) => {
    if (listLinePattern.test(line.text)) {
      changes.push({ from: line.from, insert: '  ' });
      return;
    }
    const arrow = matchArrowListLine(line.text);
    if (arrow && isArrowListPosition(state, line.from + arrow.markerStart)) {
      changes.push({
        from: line.from + arrow.quotePrefix.length,
        insert: '  ',
      });
    }
  });
  if (!spec) return false;
  view.dispatch({
    ...spec,
    userEvent: 'input.indent',
  });
  return true;
}

export function indentNote(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const spec = changeSelectedLines(state, (line, changes) => {
    const arrow = matchArrowListLine(line.text);
    if (
      arrow?.quotePrefix &&
      isArrowListPosition(state, line.from + arrow.markerStart)
    ) {
      changes.push({
        from: line.from + arrow.quotePrefix.length,
        insert: '  ',
      });
      return;
    }
    changes.push({ from: line.from, insert: '  ' });
  });
  if (!spec) return false;
  view.dispatch({
    ...spec,
    userEvent: 'input.indent',
  });
  return true;
}

export function outdentListItem(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const spec = changeSelectedLines(state, (line, changes) => {
    const indent = /^(?: {1,2}|\t)/.exec(line.text);
    if (indent) {
      changes.push({ from: line.from, to: line.from + indent[0].length });
      return;
    }
    const arrow = matchArrowListLine(line.text);
    if (arrow?.quotePrefix && arrow.indent) {
      const inner = /^(?: {1,2}|\t)/.exec(arrow.indent);
      if (inner) {
        const start = line.from + arrow.quotePrefix.length;
        changes.push({ from: start, to: start + inner[0].length });
      }
    }
  });
  if (!spec) return false;
  view.dispatch({ ...spec, userEvent: 'delete.dedent' });
  return true;
}

export const noteFormattingKeymap: KeyBinding[] = [
  { key: 'Mod-Shift-b', run: toggleWrap('**') },
  { key: 'Mod-i', run: toggleWrap('*') },
  { key: 'Mod-Shift-x', run: toggleWrap('~~') },
  { key: 'Mod-`', run: toggleWrap('`') },
  { key: 'Mod-Shift-k', run: insertMarkdownLink },
  { key: 'Enter', run: continueArrowList },
  { key: 'Tab', run: indentNote, preventDefault: true },
  { key: 'Shift-Tab', run: outdentListItem, preventDefault: true },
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
