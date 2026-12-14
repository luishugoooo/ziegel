import { syntaxTree } from '@codemirror/language';
import { EditorSelection, type EditorState } from '@codemirror/state';
import { EditorView, type KeyBinding } from '@codemirror/view';
import { isSafeExternalUrl } from '../core/url';
import { matchArrowListLine } from './note-markdown';
import { displayMathNode, inlineMathNode } from './syntax/note-math-syntax';

export function isWrappedByMarkdownMarker(
  length: number,
  slice: (from: number, to: number) => string,
  from: number,
  to: number,
  marker: string,
): boolean {
  const len = marker.length;
  if (from < len || to + len > length) return false;
  if (slice(from - len, from) !== marker || slice(to, to + len) !== marker) {
    return false;
  }
  if (marker !== '*') return true;
  let before = 0;
  while (from - before > 0 && slice(from - before - 1, from - before) === '*')
    before++;
  let after = 0;
  while (to + after < length && slice(to + after, to + after + 1) === '*')
    after++;
  return Math.min(before, after) % 2 === 1;
}

export function isInnerWrappedByMarkdownMarker(
  selected: string,
  marker: string,
): boolean {
  const len = marker.length;
  if (
    selected.length < len * 2 ||
    !selected.startsWith(marker) ||
    !selected.endsWith(marker)
  ) {
    return false;
  }
  if (marker !== '*') return true;
  const lead = /^\*+/.exec(selected)?.[0].length ?? 0;
  const trail = /\*+$/.exec(selected)?.[0].length ?? 0;
  return lead + trail < selected.length && Math.min(lead, trail) % 2 === 1;
}

function isWrappedByMarker(
  state: EditorState,
  from: number,
  to: number,
  marker: string,
): boolean {
  return isWrappedByMarkdownMarker(
    state.doc.length,
    (a, b) => state.sliceDoc(a, b),
    from,
    to,
    marker,
  );
}

function selectPreservingDirection(
  anchor: number,
  head: number,
  from: number,
  to: number,
) {
  return anchor <= head
    ? EditorSelection.range(from, to)
    : EditorSelection.range(to, from);
}

export function toggleWrap(marker: string) {
  return (view: EditorView): boolean => {
    const { state } = view;
    if (state.readOnly || view.composing) return false;
    const len = marker.length;
    const nonEmptyRanges = state.selection.ranges.filter((r) => !r.empty);

    type TargetGroup = {
      from: number;
      to: number;
      expandedWord: boolean;
      members: {
        index: number;
        range: (typeof state.selection.ranges)[number];
      }[];
    };

    const groups: TargetGroup[] = [];
    for (let index = 0; index < state.selection.ranges.length; index++) {
      const range = state.selection.ranges[index];
      let from = range.from;
      let to = range.to;
      let expandedWord = false;
      if (range.empty && !isWrappedByMarker(state, from, to, marker)) {
        const word = state.wordAt(from);
        if (
          word &&
          !nonEmptyRanges.some(
            (other) => word.from < other.to && word.to > other.from,
          )
        ) {
          from = word.from;
          to = word.to;
          expandedWord = true;
        }
      }
      const previous = groups.at(-1);
      if (
        previous?.expandedWord &&
        expandedWord &&
        previous.from === from &&
        previous.to === to
      ) {
        previous.members.push({ index, range });
      } else {
        groups.push({
          from,
          to,
          expandedWord,
          members: [{ index, range }],
        });
      }
    }

    const changes: { from: number; to?: number; insert: string }[] = [];
    let delta = 0;
    let lastEditEnd = 0;
    const nextRanges = new Array<ReturnType<typeof EditorSelection.range>>(
      state.selection.ranges.length,
    );

    for (const group of groups) {
      const { from, to, expandedWord, members } = group;
      const selected = state.sliceDoc(from, to);

      if (
        from - len >= lastEditEnd &&
        isWrappedByMarker(state, from, to, marker)
      ) {
        changes.push({ from: from - len, to: from, insert: '' });
        changes.push({ from: to, to: to + len, insert: '' });
        const nextFrom = from - len + delta;
        const nextTo = to - len + delta;
        for (const { index, range } of members) {
          nextRanges[index] =
            expandedWord || range.empty
              ? EditorSelection.cursor(
                  Math.max(
                    nextFrom,
                    Math.min(nextTo, range.head - len + delta),
                  ),
                )
              : selectPreservingDirection(
                  range.anchor,
                  range.head,
                  nextFrom,
                  nextTo,
                );
        }
        delta -= len * 2;
        lastEditEnd = to + len;
      } else if (
        !expandedWord &&
        from >= lastEditEnd &&
        isInnerWrappedByMarkdownMarker(selected, marker)
      ) {
        changes.push(
          { from, to: from + len, insert: '' },
          { from: to - len, to, insert: '' },
        );
        const nextFrom = from + delta;
        const nextTo = to - len * 2 + delta;
        for (const { index, range } of members) {
          nextRanges[index] = selectPreservingDirection(
            range.anchor,
            range.head,
            nextFrom,
            nextTo,
          );
        }
        delta -= len * 2;
        lastEditEnd = to;
      } else if (from === to) {
        changes.push({ from, to, insert: marker + marker });
        const cursor = from + len + delta;
        for (const { index } of members) {
          nextRanges[index] = EditorSelection.cursor(cursor);
        }
        delta += len * 2;
        lastEditEnd = to;
      } else {
        changes.push({ from, insert: marker }, { from: to, insert: marker });
        const nextFrom = from + len + delta;
        const nextTo = to + len + delta;
        for (const { index, range } of members) {
          nextRanges[index] = expandedWord
            ? EditorSelection.cursor(range.head + len + delta)
            : selectPreservingDirection(
                range.anchor,
                range.head,
                nextFrom,
                nextTo,
              );
        }
        delta += len * 2;
        lastEditEnd = to;
      }
    }

    view.dispatch({
      changes,
      selection: EditorSelection.create(nextRanges, state.selection.mainIndex),
      userEvent: 'input',
    });
    return true;
  };
}

export function insertMarkdownLink(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || view.composing) return false;
  const spec = state.changeByRange((range) => {
    const { from, to } = range;
    const selected = state.sliceDoc(from, to);
    if (selected && isSafeExternalUrl(selected)) {
      const insert = `[](${selected})`;
      return {
        changes: { from, to, insert },
        range: EditorSelection.cursor(from + 1),
      };
    }
    if (selected) {
      const insert = `[${selected}](https://)`;
      const urlStart = from + selected.length + 3;
      return {
        changes: { from, to, insert },
        range: EditorSelection.range(urlStart, urlStart + 8),
      };
    }
    const insert = '[](https://)';
    return {
      changes: { from, to, insert },
      range: EditorSelection.cursor(from + 1),
    };
  });
  view.dispatch({ ...spec, scrollIntoView: true, userEvent: 'input' });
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
  if (state.readOnly || view.composing) return false;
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
  if (state.readOnly || view.composing) return false;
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
  if (state.readOnly || view.composing) return false;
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
    if (
      state.selection.main.empty &&
      !arrow &&
      !listLinePattern.test(line.text)
    ) {
      const node = syntaxTree(state).resolveInner(line.from, 1);

      let code = false;
      for (let n: typeof node | null = node; n; n = n.parent)
        if (n.name === 'FencedCode' || n.name === 'CodeBlock') code = true;
      if (!code) return;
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
  if (state.readOnly || view.composing) return false;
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

export const markdownFormatting = {
  bold: toggleWrap('**'),
  italic: toggleWrap('*'),
  strike: toggleWrap('~~'),
  code: toggleWrap('`'),
  link: insertMarkdownLink,
  indent: indentNote,
  outdent: outdentListItem,
};

const styleNodes = {
  StrongEmphasis: 'bold',
  Emphasis: 'italic',
  Strikethrough: 'strike',
  InlineCode: 'code',
  Link: 'link',
} as const;

/** Active marks containing the entire primary selection (including nested marks). */
export function markdownFormattingState(state: EditorState) {
  const { from, to } = state.selection.main;
  const result = {
    bold: false,
    italic: false,
    code: false,
    strike: false,
    link: false,
  };
  const tree = syntaxTree(state);
  for (
    let node: typeof tree.topNode | null = tree.resolveInner(from, 1);
    node;
    node = node.parent
  ) {
    if (node.to < to || !Object.hasOwn(styleNodes, node.name)) continue;
    if (from === to && (node.from === from || node.to === from)) continue;
    result[styleNodes[node.name as keyof typeof styleNodes]] = true;
  }
  return result;
}

export const noteFormattingKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: markdownFormatting.bold },
  { key: 'Mod-i', run: markdownFormatting.italic },
  { key: 'Mod-Shift-x', run: markdownFormatting.strike },
  { key: 'Mod-e', run: markdownFormatting.code },
  { key: 'Mod-`', run: markdownFormatting.code },
  { key: 'Mod-k', run: markdownFormatting.link },
  { key: 'Tab', run: markdownFormatting.indent },
  { key: 'Shift-Tab', run: markdownFormatting.outdent },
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
    if (
      view.composing ||
      view.compositionStarted ||
      view.state.readOnly ||
      from >= to ||
      text.length !== 1
    )
      return false;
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
