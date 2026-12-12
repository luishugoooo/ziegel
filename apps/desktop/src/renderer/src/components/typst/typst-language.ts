import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  type EditorState,
  type Extension,
  StateEffect,
  StateField,
  type TransactionSpec,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  type KeyBinding,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { SourceItem, TypstDiagnostic } from '@ziegel/shared';
import { authorSortKey } from '@ziegel/shared';

import {
  isTypstMarkupRange,
  isTypstUnclosedRawSelection,
  referenceKey,
  typstLanguage,
  typstMarkupLines,
  wordCharacter,
} from '../../../../shared/typst-syntax';
import { fuzzy } from '../../lib/fuzzy-search';
import type { CitationForm } from '../citations/apa';
import { isSafeExternalUrl } from '../notes/note-links-citations';
import { formatTypstCitation } from './typst-markup';
import { escapeTypstString } from './typst-template';

export { typstLanguage };

const blockedTokens = new Set([
  'lineComment',
  'blockComment',
  'string',
  'string.special',
  'monospace',
  'url',
  'escape',
]);
interface TypstContext {
  file: string;
  diagnostics: TypstDiagnostic[];
  keys: Set<string>;
  addSource?: () => void;
}

export const setTypstContext = StateEffect.define<TypstContext>();
export const typstContext = StateField.define<TypstContext>({
  create: () => ({ file: '', diagnostics: [], keys: new Set() }),
  update: (context, transaction) =>
    transaction.effects.find((effect) => effect.is(setTypstContext))?.value ??
    context,
});

export function inCurrentFile(diagnostic: TypstDiagnostic, file: string) {
  if (!diagnostic.file) return true;
  const path = diagnostic.file.replace(/\\/g, '/').replace(/^\.\//, '');
  return path === file || path.endsWith(`/${file}`);
}

export function linePosition(state: EditorState, line: number, column = 1) {
  const current = state.doc.line(Math.max(1, Math.min(state.doc.lines, line)));
  return current.from + Math.max(0, Math.min(column - 1, current.length));
}

const classes: Record<string, string> = {
  keyword: 'keyword',
  'variableName.function': 'function',
  string: 'string',
  number: 'number',
  'string.special': 'math',
  labelName: 'ref',
  tagName: 'ref',
  monospace: 'raw',
  heading: 'heading',
  strong: 'strong',
  emphasis: 'emphasis',
  blockComment: 'comment',
  lineComment: 'comment',
  punctuation: 'punct',
};

function tokenClass(name: string) {
  const names = (
    classes[name]
      ? [classes[name]]
      : name.split('_').map((part) => classes[part])
  ).filter(Boolean);
  return names.map((part) => `typst-syn-${part}`).join(' ');
}

export function tokenizeTypst(code: string) {
  const spans: { text: string; className?: string }[] = [];
  let cursor = 0;
  typstLanguage.parser.parse(code).iterate({
    enter(node) {
      if (node.from < cursor || node.from === node.to) return;
      if (node.name === 'heading') {
        const lineEnd = code.indexOf('\n', node.from);
        const to = lineEnd < 0 ? code.length : lineEnd;
        if (node.from > cursor)
          spans.push({ text: code.slice(cursor, node.from) });
        spans.push({
          text: code.slice(node.from, to),
          className: 'typst-syn-heading',
        });
        cursor = to;
        return;
      }
      const className = tokenClass(node.name);
      if (!className) return;
      if (node.from > cursor)
        spans.push({ text: code.slice(cursor, node.from) });
      spans.push({ text: code.slice(node.from, node.to), className });
      cursor = node.to;
    },
  });
  if (cursor < code.length) spans.push({ text: code.slice(cursor) });
  return spans;
}

export function knownReferences(state: EditorState, keys: Set<string>) {
  const result = new Set(keys);
  (ensureSyntaxTree(state, state.doc.length) ?? syntaxTree(state)).iterate({
    enter(node) {
      if (node.name !== 'tagName') return;
      const line = state.doc.lineAt(node.from);
      if (!/\bcite\(\s*$/.test(state.sliceDoc(line.from, node.from))) {
        result.add(state.sliceDoc(node.from + 1, node.to - 1));
      }
    },
  });
  return result;
}

function decorate(view: EditorView): DecorationSet {
  const context = view.state.field(typstContext);
  const result = [];
  const ranges = view.visibleRanges;
  for (const { from, to } of ranges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        if (node.name === 'heading') {
          result.push(
            Decoration.line({ class: 'typst-syn-heading' }).range(
              view.state.doc.lineAt(node.from).from,
            ),
          );
          return;
        }
        const className = tokenClass(node.name);
        if (className)
          result.push(
            Decoration.mark({ class: className }).range(node.from, node.to),
          );
      },
    });
  }
  for (const diagnostic of context.diagnostics) {
    const range = diagnosticRange(view.state, diagnostic, context.file);
    if (!range) continue;
    const { from, to } = range;
    if (from < to)
      result.push(
        Decoration.mark({
          class: `typst-diagnostic-${diagnostic.severity}`,
          attributes: { title: diagnostic.message },
        }).range(from, to),
      );
    else
      result.push(
        Decoration.line({
          class: `typst-diagnostic-${diagnostic.severity}`,
          attributes: { title: diagnostic.message },
        }).range(view.state.doc.lineAt(from).from),
      );
  }
  return Decoration.set(result, true);
}

const decorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        update.startState.field(typstContext) !==
          update.state.field(typstContext)
      ) {
        this.decorations = decorate(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export type TypstFormatKind =
  | 'bold'
  | 'italic'
  | 'code'
  | 'strike'
  | 'underline'
  | 'math'
  | 'footnote';

type TypstWrapSymbol = '*' | '_' | '`' | '$';

const wrapSymbolToKind: Record<TypstWrapSymbol, TypstFormatKind> = {
  '*': 'bold',
  _: 'italic',
  '`': 'code',
  $: 'math',
};

function isTypstWrapSymbol(text: string): text is TypstWrapSymbol {
  return text in wrapSymbolToKind;
}

const bareUrlEnd = /(?:^|[\s([{"'<>])(?:https?|ftp):\/\/[^\s[\]<>"]+$/i;
const RAW_PREFIX = '#raw("';
const RAW_SUFFIX = '")';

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

function isBalancedBrackets(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function hasUnescapedDelimiter(text: string, delimiter: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch !== delimiter) continue;
    if (
      delimiter === '_' &&
      wordCharacter.test(text[i - 1] ?? '') &&
      wordCharacter.test(text[i + 1] ?? '')
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function isValidWrappedInner(
  inner: string,
  open: string,
  close: string,
): boolean {
  if (close === ']') return isBalancedBrackets(inner);
  if (open === '`') return !inner.includes('`');
  return !hasUnescapedDelimiter(inner, open);
}

function unescapeTypstString(value: string): string | null {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') return null;
    if (ch === '\\') {
      if (i + 1 >= value.length) return null;
      const next = value[++i];
      if (next === '\\') result += '\\';
      else if (next === '"') result += '"';
      else if (next === 'n') result += '\n';
      else if (next === 'r') result += '\r';
      else if (next === 't') result += '\t';
      else return null;
    } else {
      result += ch;
    }
  }
  return result;
}

function unwrapSurrounding(
  state: EditorState,
  from: number,
  to: number,
  open: string,
  close: string,
) {
  if (from < open.length || to + close.length > state.doc.length) return false;
  if (
    state.sliceDoc(from - open.length, from) !== open ||
    state.sliceDoc(to, to + close.length) !== close
  ) {
    return false;
  }
  const inner = state.sliceDoc(from, to);
  if (!isValidWrappedInner(inner, open, close)) return false;
  return isTypstMarkupRange(state.doc, from - open.length, to + close.length);
}

function matchSurroundingRawCall(
  state: EditorState,
  from: number,
  to: number,
): { rawFrom: number; rawTo: number; unescaped: string } | null {
  if (from < RAW_PREFIX.length || to + RAW_SUFFIX.length > state.doc.length) {
    return null;
  }
  const rawFrom = from - RAW_PREFIX.length;
  const rawTo = to + RAW_SUFFIX.length;
  if (
    state.sliceDoc(rawFrom, from) !== RAW_PREFIX ||
    state.sliceDoc(to, rawTo) !== RAW_SUFFIX ||
    !isTypstMarkupRange(state.doc, rawFrom, rawTo)
  ) {
    return null;
  }
  const unescaped = unescapeTypstString(state.sliceDoc(from, to));
  return unescaped === null ? null : { rawFrom, rawTo, unescaped };
}

function matchSelectedRawCall(selected: string): string | null {
  if (
    selected.length <= RAW_PREFIX.length + RAW_SUFFIX.length ||
    !selected.startsWith(RAW_PREFIX) ||
    !selected.endsWith(RAW_SUFFIX)
  ) {
    return null;
  }
  return unescapeTypstString(
    selected.slice(RAW_PREFIX.length, -RAW_SUFFIX.length),
  );
}

function typstTokenAt(state: EditorState, pos: number) {
  const tree =
    ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 10) ??
    syntaxTree(state);
  for (const side of [1, -1] as const) {
    const node = tree.resolveInner(pos, side);
    if (node.name === 'labelName' || node.name === 'tagName') return node;
  }
  return null;
}

function typstWordAt(
  state: EditorState,
  pos: number,
  stripOuterUnderscores: boolean,
) {
  const token = typstTokenAt(state, pos);
  if (token) {
    return token.name === 'labelName'
      ? { from: token.from, to: token.to }
      : null;
  }
  const word = state.wordAt(pos);
  if (!word) return null;
  if (
    stripOuterUnderscores &&
    word.to - word.from > 2 &&
    state.sliceDoc(word.from, word.from + 1) === '_' &&
    state.sliceDoc(word.to - 1, word.to) === '_'
  ) {
    return { from: word.from + 1, to: word.to - 1 };
  }
  return word;
}

function typstWrapperPairs(kind: TypstFormatKind): readonly [string, string][] {
  switch (kind) {
    case 'bold':
      return [
        ['*', '*'],
        ['#strong[', ']'],
      ];
    case 'italic':
      return [
        ['_', '_'],
        ['#emph[', ']'],
      ];
    case 'code':
      return [['`', '`']];
    case 'math':
      return [['$', '$']];
    case 'footnote':
      return [['#footnote[', ']']];
    case 'strike':
      return [['#strike[', ']']];
    case 'underline':
      return [['#underline[', ']']];
  }
}

function hasDoubledBacktick(state: EditorState, from: number, to: number) {
  return (
    state.sliceDoc(Math.max(0, from - 2), from) === '``' ||
    state.sliceDoc(to, Math.min(state.doc.length, to + 2)) === '``'
  );
}

function matchEmptyTypstSurrounding(
  state: EditorState,
  pos: number,
  kind: TypstFormatKind,
  wrapperPairs: readonly [string, string][],
): readonly [string, string] | null {
  for (const pair of wrapperPairs) {
    const [open, close] = pair;
    const isSurrounding =
      kind === 'code'
        ? !hasDoubledBacktick(state, pos, pos) &&
          pos >= 1 &&
          pos + 1 <= state.doc.length &&
          state.sliceDoc(pos - 1, pos) === '`' &&
          state.sliceDoc(pos, pos + 1) === '`' &&
          isTypstMarkupRange(state.doc, pos - 1, pos - 1)
        : unwrapSurrounding(state, pos, pos, open, close);
    if (isSurrounding) return pair;
  }
  return null;
}

function applyTypstFormat(
  state: EditorState,
  kind: TypstFormatKind,
  typedSymbol?: TypstWrapSymbol,
): TransactionSpec | null {
  if (state.readOnly) return null;
  if (typedSymbol && state.selection.ranges.every((range) => range.empty)) {
    return null;
  }

  const wrapperPairs = typstWrapperPairs(kind);
  const defaultPair = wrapperPairs[0];
  const nonEmptyRanges = state.selection.ranges.filter((r) => !r.empty);

  type TargetGroup = {
    from: number;
    to: number;
    expandedWord: boolean;
    emptyPair: readonly [string, string] | null;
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
    let emptyPair: readonly [string, string] | null = null;

    if (range.empty && !typedSymbol) {
      emptyPair = matchEmptyTypstSurrounding(state, from, kind, wrapperPairs);
      if (!emptyPair && kind !== 'footnote') {
        const word = typstWordAt(state, from, kind === 'italic');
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
        emptyPair,
        members: [{ index, range }],
      });
    }
  }

  let handled = false;
  let delta = 0;
  let lastEditEnd = 0;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const nextRanges = new Array<ReturnType<typeof EditorSelection.range>>(
    state.selection.ranges.length,
  );

  const mapMembers = (
    group: TargetGroup,
    nextFrom: number,
    nextTo: number,
    headShift: number,
    cursorOnly = false,
  ) => {
    for (const { index, range } of group.members) {
      nextRanges[index] =
        cursorOnly || group.expandedWord || range.empty
          ? EditorSelection.cursor(
              Math.max(nextFrom, Math.min(nextTo, range.head + headShift)),
            )
          : selectPreservingDirection(
              range.anchor,
              range.head,
              nextFrom,
              nextTo,
            );
    }
  };

  for (const group of groups) {
    const { from, to, expandedWord, emptyPair, members } = group;

    // Typed auto-wrap leaves empty secondary carets inserting the literal character.
    if (typedSymbol && from === to) {
      changes.push({ from, to, insert: typedSymbol });
      const pos = from + typedSymbol.length + delta;
      mapMembers(group, pos, pos, 0, true);
      delta += typedSymbol.length;
      lastEditEnd = to;
      continue;
    }

    // 0. Unwrap an empty delimiter pair directly around a collapsed caret.
    if (emptyPair) {
      const [open, close] = emptyPair;
      const editFrom = from - open.length;
      const editTo = to + close.length;
      if (editFrom < lastEditEnd) {
        for (const { index, range } of members) {
          nextRanges[index] = EditorSelection.range(
            range.anchor + delta,
            range.head + delta,
          );
        }
        continue;
      }
      handled = true;
      changes.push(
        { from: editFrom, to: from, insert: '' },
        { from: to, to: editTo, insert: '' },
      );
      const nextPos = editFrom + delta;
      mapMembers(group, nextPos, nextPos, 0, true);
      delta -= open.length + close.length;
      lastEditEnd = editTo;
      continue;
    }

    const selected = state.sliceDoc(from, to);

    // 1. Toggle off when immediately surrounded by the same formatting delimiter.
    let unwrapped = false;
    for (const [open, close] of wrapperPairs) {
      const editFrom = from - open.length;
      const editTo = to + close.length;
      if (
        (kind !== 'code' || !hasDoubledBacktick(state, from, to)) &&
        editFrom >= lastEditEnd &&
        unwrapSurrounding(state, from, to, open, close)
      ) {
        handled = true;
        unwrapped = true;
        changes.push(
          { from: editFrom, to: from, insert: '' },
          { from: to, to: editTo, insert: '' },
        );
        mapMembers(
          group,
          editFrom + delta,
          to - open.length + delta,
          delta - open.length,
        );
        delta -= open.length + close.length;
        lastEditEnd = editTo;
        break;
      }
    }
    if (unwrapped) continue;

    if (kind === 'code') {
      const surroundingRaw = matchSurroundingRawCall(state, from, to);
      if (surroundingRaw && surroundingRaw.rawFrom >= lastEditEnd) {
        handled = true;
        changes.push({
          from: surroundingRaw.rawFrom,
          to: surroundingRaw.rawTo,
          insert: surroundingRaw.unescaped,
        });
        const nextFrom = surroundingRaw.rawFrom + delta;
        const nextTo = nextFrom + surroundingRaw.unescaped.length;
        mapMembers(group, nextFrom, nextTo, nextTo);
        delta +=
          surroundingRaw.unescaped.length -
          (surroundingRaw.rawTo - surroundingRaw.rawFrom);
        lastEditEnd = surroundingRaw.rawTo;
        continue;
      }
    }

    // 2. Only format when endpoints lie in plain Typst markup (not code or opaque spans).
    const canWrap =
      from >= lastEditEnd &&
      (isTypstMarkupRange(state.doc, from, to) ||
        (kind === 'code' && isTypstUnclosedRawSelection(state.doc, from, to)));
    if (!canWrap) {
      for (const { index, range } of members) {
        nextRanges[index] = EditorSelection.range(
          range.anchor + delta,
          range.head + delta,
        );
      }
      continue;
    }

    // 3. Toggle off when the selection itself is a complete wrapped span of the same format.
    if (!expandedWord && from < to) {
      if (kind === 'code') {
        const selectedRaw = matchSelectedRawCall(selected);
        if (selectedRaw !== null) {
          handled = true;
          changes.push({ from, to, insert: selectedRaw });
          const nextFrom = from + delta;
          mapMembers(group, nextFrom, nextFrom + selectedRaw.length, delta);
          delta += selectedRaw.length - (to - from);
          lastEditEnd = to;
          continue;
        }
      }

      let unwrappedInner = false;
      for (const [open, close] of wrapperPairs) {
        if (
          selected.length > open.length + close.length &&
          selected.startsWith(open) &&
          selected.endsWith(close) &&
          isValidWrappedInner(
            selected.slice(open.length, -close.length),
            open,
            close,
          )
        ) {
          handled = true;
          unwrappedInner = true;
          changes.push(
            { from, to: from + open.length, insert: '' },
            { from: to - close.length, to, insert: '' },
          );
          mapMembers(
            group,
            from + delta,
            to - open.length - close.length + delta,
            delta,
          );
          delta -= open.length + close.length;
          lastEditEnd = to;
          break;
        }
      }
      if (unwrappedInner) continue;
    }

    // 4. Insert empty wrapper pair at a collapsed cursor not on a word.
    if (from === to) {
      const [open, close] = defaultPair;
      handled = true;
      changes.push({ from, to, insert: open + close });
      const nextPos = from + open.length + delta;
      mapMembers(group, nextPos, nextPos, 0, true);
      delta += open.length + close.length;
      lastEditEnd = to;
      continue;
    }

    // 5. Apply kind-specific Typst wrapping.
    if (kind === 'code' && selected.includes('`')) {
      handled = true;
      const escaped = escapeTypstString(selected);
      const insert = `${RAW_PREFIX}${escaped}${RAW_SUFFIX}`;
      changes.push({ from, to, insert });
      const contentStart = from + delta + RAW_PREFIX.length;
      for (const { index, range } of members) {
        nextRanges[index] = expandedWord
          ? EditorSelection.cursor(
              contentStart +
                escapeTypstString(state.sliceDoc(from, range.head)).length,
            )
          : selectPreservingDirection(
              range.anchor,
              range.head,
              contentStart,
              contentStart + escaped.length,
            );
      }
      delta += insert.length - (to - from);
      lastEditEnd = to;
      continue;
    }

    const useFunctionForm =
      (kind === 'bold' || kind === 'italic') &&
      (wordCharacter.test(state.sliceDoc(Math.max(0, from - 1), from)) ||
        wordCharacter.test(
          state.sliceDoc(to, Math.min(state.doc.length, to + 1)),
        ) ||
        /\n[ \t]*\n/.test(selected) ||
        bareUrlEnd.test(selected));
    const [open, close] = useFunctionForm ? wrapperPairs[1] : defaultPair;

    handled = true;
    changes.push({ from, insert: open }, { from: to, insert: close });
    mapMembers(
      group,
      from + open.length + delta,
      to + open.length + delta,
      open.length + delta,
    );
    delta += open.length + close.length;
    lastEditEnd = to;
  }

  if (!handled) return null;
  return {
    changes,
    selection: EditorSelection.create(nextRanges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: typedSymbol ? 'input.type' : 'input',
  };
}

export function wrapTypstSelection(
  state: EditorState,
  text: string,
): TransactionSpec | null {
  if (text.length !== 1 || !isTypstWrapSymbol(text)) return null;
  return applyTypstFormat(state, wrapSymbolToKind[text], text);
}

export function formatTypstSelection(
  state: EditorState,
  kind: TypstFormatKind,
): TransactionSpec | null {
  return applyTypstFormat(state, kind);
}

export function insertTypstLinkSpec(
  state: EditorState,
): TransactionSpec | null {
  if (state.readOnly) return null;
  let handled = false;
  const spec = state.changeByRange((range) => {
    const { from, to } = range;
    if (!isTypstMarkupRange(state.doc, from, to)) {
      return { range };
    }
    handled = true;
    const selected = state.sliceDoc(from, to);
    if (selected && isSafeExternalUrl(selected)) {
      const prefix = `#link("${escapeTypstString(selected)}")[`;
      return {
        changes: { from, to, insert: `${prefix}]` },
        range: EditorSelection.cursor(from + prefix.length),
      };
    }
    const prefix = '#link("';
    const placeholder = 'https://';
    const insert = `${prefix}${placeholder}")[${selected}]`;
    return {
      changes: { from, to, insert },
      range: EditorSelection.range(
        from + prefix.length,
        from + prefix.length + placeholder.length,
      ),
    };
  });
  if (!handled) return null;
  return {
    ...spec,
    scrollIntoView: true,
    userEvent: 'input',
  };
}

export function toggleTypstLines(marker: '=' | '==' | '===' | '-' | '+') {
  return (view: EditorView): boolean => {
    const { state } = view;
    if (state.readOnly) return false;

    let through = 0;
    const selected = new Set<number>();
    const cursors = new Set<number>();
    for (const range of state.selection.ranges) {
      const first = state.doc.lineAt(range.from).number;
      const last = state.doc.lineAt(
        range.empty ? range.to : range.to - 1,
      ).number;
      through = last;
      if (range.empty) cursors.add(first);
      for (let number = first; number <= last; number++) selected.add(number);
    }

    const lines = [];
    for (const line of typstMarkupLines(state.doc, through)) {
      if (!selected.has(line.number)) continue;
      const text = line.text.trimStart();
      if (
        (!text && !cursors.has(line.number)) ||
        /^(?:\/\/|\/\*|```|\$(?:\s|$)|#(?:let|set|show|import|include)\b)/.test(
          text,
        )
      )
        continue;
      const prefix = /^(=+|[-+])[ \t]+/.exec(text);
      const from = line.to - text.length;
      lines.push({
        from,
        to: from + (prefix?.[0].length ?? 0),
        current: prefix?.[1],
      });
    }
    if (!lines.length) return false;

    const remove = lines.every(({ current }) => current === marker);
    const changes = state.changes(
      lines
        .filter(({ current }) => remove || current !== marker)
        .map(({ from, to }) => ({
          from,
          to,
          insert: remove ? '' : `${marker} `,
        })),
    );
    view.dispatch({
      changes,
      selection: state.selection.map(changes, 1),
      userEvent: 'input',
      scrollIntoView: true,
    });
    return true;
  };
}

export function toggleTypstFormat(kind: TypstFormatKind) {
  return (view: EditorView): boolean => {
    const spec = formatTypstSelection(view.state, kind);
    if (!spec) return false;
    view.dispatch(spec);
    return true;
  };
}

export function insertTypstLink(view: EditorView): boolean {
  const spec = insertTypstLinkSpec(view.state);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
}

function consumeInTypst(command: (view: EditorView) => boolean) {
  return (view: EditorView): boolean => command(view) || !view.state.readOnly;
}

export const typstFormattingKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: consumeInTypst(toggleTypstFormat('bold')) },
  { key: 'Mod-i', run: consumeInTypst(toggleTypstFormat('italic')) },
  { key: 'Mod-Shift-x', run: consumeInTypst(toggleTypstFormat('strike')) },
  { key: 'Mod-u', run: consumeInTypst(toggleTypstFormat('underline')) },
  { key: 'Mod-e', run: consumeInTypst(toggleTypstFormat('code')) },
  { key: 'Mod-`', run: consumeInTypst(toggleTypstFormat('code')) },
  { key: 'Mod-k', run: consumeInTypst(insertTypstLink) },
];

export const typstAutoWrapSelection = EditorView.inputHandler.of(
  (view, from, to, text) => {
    if (view.composing || view.compositionStarted) return false;
    const sel = view.state.selection.main;
    if (from !== sel.from || to !== sel.to) return false;
    const spec = wrapTypstSelection(view.state, text);
    if (!spec) return false;
    view.dispatch(spec);
    return true;
  },
);

export const typstExtensions: Extension = [
  typstLanguage,
  typstContext,
  decorations,
  typstAutoWrapSelection,
];

export function unresolvedReference(
  state: EditorState,
  pos: number,
  side: -1 | 1,
) {
  const node = syntaxTree(state).resolveInner(pos, side);
  if (node.name !== 'labelName') return null;
  const key = state.sliceDoc(node.from + 1, node.to);
  const { keys, addSource } = state.field(typstContext);
  return knownReferences(state, keys).has(key)
    ? null
    : { key, from: node.from, to: node.to, addSource };
}

export function citationLocatorAt(state: EditorState, pos: number) {
  const end = Math.min(state.doc.length, pos + MAX_TYPST_CALL_SCAN);
  const tree = ensureSyntaxTree(state, end, 10) ?? syntaxTree(state);
  // StreamLanguage exposes flat tokens. Start at a real reference or call,
  // then use the completion scanner for balanced, possibly multiline arguments.
  for (
    let token = tree.topNode.childBefore(pos + 1);
    token && token.from >= pos - MAX_TYPST_CALL_SCAN;
    token = token.prevSibling
  ) {
    if (token.name === 'labelName') {
      const tail = state.sliceDoc(
        token.to,
        Math.min(end, token.to + MAX_TYPST_SUPPLEMENT_SCAN),
      );
      const close = findTypstBracketClose(tail);
      if (close < 0 || pos > token.to + close + 1) continue;
      const citekey = state.sliceDoc(token.from + 1, token.to);
      if (knownReferences(state, new Set()).has(citekey)) return null;
      return {
        position: token.from + 1,
        citekey,
        locator: unescapeLocator(tail.slice(1, close)),
      };
    }
    if (
      token.name !== 'variableName.function' ||
      !/^#?cite$/.test(state.sliceDoc(token.from, token.to))
    )
      continue;
    const tail = state.sliceDoc(
      token.to,
      Math.min(end, token.to + MAX_TYPST_CALL_SCAN),
    );
    if (tail[0] !== '(') continue;
    const start = skipTypstSpaceAndComments(tail, 1);
    const key = /^<([\p{L}\p{N}_:.+/-]+)>/u.exec(tail.slice(start));
    if (!key) continue;
    const afterKey = start + key[0].length;
    const close = findTypstCallClose(tail, afterKey);
    if (close < 0 || pos > token.to + close + 1) continue;
    const args = tail.slice(afterKey, close);
    const arg = findTopLevelArg(args, 'supplement');
    if (!arg) continue;
    const value = args.slice(arg.valueStart, arg.to).trim();
    if (
      !(value.startsWith('[') && value.endsWith(']')) &&
      !(value.startsWith('"') && value.endsWith('"'))
    )
      continue;
    return {
      position: token.to + start + 1,
      citekey: key[1],
      locator: unescapeLocator(value.slice(1, -1)),
    };
  }
  return null;
}

function unescapeLocator(value: string) {
  return value.replace(/\\(.)/g, '$1').trim();
}

export function diagnosticRange(
  state: EditorState,
  diagnostic: TypstDiagnostic,
  file: string,
) {
  if (
    !diagnostic.line ||
    diagnostic.line > state.doc.lines ||
    !inCurrentFile(diagnostic, file)
  )
    return null;
  const from = linePosition(state, diagnostic.line, diagnostic.column);
  const line = state.doc.lineAt(from);
  const next =
    Array.from(state.sliceDoc(from, Math.min(from + 2, line.to)))[0]?.length ??
    0;
  const to =
    diagnostic.endLine != null && diagnostic.endColumn != null
      ? linePosition(state, diagnostic.endLine, diagnostic.endColumn)
      : from + next;
  return { from, to: Math.max(from, to) };
}

const MAX_TYPST_CALL_SCAN = 4000;
const MAX_TYPST_SUPPLEMENT_SCAN = 512;

function skipTypstComment(text: string, i: number): number {
  if (text[i] === '/' && text[i + 1] === '/') {
    const nl = text.indexOf('\n', i + 2);
    return nl < 0 ? text.length - 1 : nl;
  }
  if (text[i] === '/' && text[i + 1] === '*') {
    let depth = 1;
    let cursor = i + 2;
    while (cursor < text.length && depth > 0) {
      if (text[cursor] === '/' && text[cursor + 1] === '*') {
        depth++;
        cursor += 2;
      } else if (text[cursor] === '*' && text[cursor + 1] === '/') {
        depth--;
        cursor += 2;
      } else {
        cursor++;
      }
    }
    return cursor - 1;
  }
  return -1;
}

function skipTypstSpaceAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    const commentEnd = skipTypstComment(text, i);
    if (commentEnd >= 0) {
      i = commentEnd + 1;
      continue;
    }
    break;
  }
  return i;
}

function startsBlankLine(text: string, i: number): boolean {
  if (text[i] !== '\n') return false;
  let j = i + 1;
  while (
    j < text.length &&
    (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')
  ) {
    j++;
  }
  return text[j] === '\n';
}

/**
 * Walk Typst code-mode text from `start`, tracking nested `()`, `{}`, `[]`,
 * `"..."` strings, and comments while treating delimiters inside `[...]`
 * content blocks as literal markup. Calls `onTopLevel` at each character at
 * depth 0; returning a non-undefined value stops the scan and returns it.
 */
function scanTypstCode<T>(
  text: string,
  start: number,
  onTopLevel: (ch: string, index: number) => T | undefined,
): T | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    const commentEnd = skipTypstComment(text, i);
    if (commentEnd >= 0) {
      i = commentEnd;
      continue;
    }
    if (bracketDepth > 0) {
      if (ch === '\\') i++;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      const result = onTopLevel(ch, i);
      if (result !== undefined) return result;
    }
    if (ch === '"') inString = true;
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
  }
  return undefined;
}

function findTypstCallClose(text: string, start = 0): number {
  const first = skipTypstSpaceAndComments(text, start);
  if (text[first] !== ')' && text[first] !== ',') return -1;
  return (
    scanTypstCode(text, first, (ch, i) => {
      if (startsBlankLine(text, i)) return -1;
      if (ch === ')') return i;
      return undefined;
    }) ?? -1
  );
}

function findTypstBracketClose(text: string, start = 0): number {
  if (text[start] !== '[') return -1;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    const commentEnd = skipTypstComment(text, i);
    if (commentEnd >= 0) {
      i = commentEnd;
      continue;
    }
    if (startsBlankLine(text, i)) return -1;
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function citationContext(state: EditorState) {
  const { head, empty } = state.selection.main;
  if (!empty) return null;
  const line = state.doc.lineAt(head);
  const prefix = state.sliceDoc(line.from, head);
  const lookbackStart = Math.max(0, head - 256);
  const lookback = state.sliceDoc(lookbackStart, head);
  const label = /(^|[^\p{L}\p{N}_])(#?cite\(\s*<)([\p{L}\p{N}_:.+/-]*)$/u.exec(
    lookback,
  );
  const cite = /@([\p{L}\p{N}_:.+/-]*)$/u.exec(prefix);
  if (!label && !cite) return null;
  const query = label?.[3] ?? cite?.[1] ?? '';
  const marker = head - query.length - 1;
  const before = label
    ? lookback.slice(0, marker - lookbackStart - label[2].length + 1)
    : prefix.slice(0, marker - line.from);
  const escapes = /\\+$/.exec(before)?.[0].length ?? 0;
  const previous =
    Array.from(before.slice(0, before.length - escapes)).at(-1) ?? '';
  if (
    escapes % 2 ||
    (!label && (previous === '@' || (!escapes && wordCharacter.test(previous))))
  )
    return null;
  if (isTypstOpaque(state, marker, 1)) return null;
  const key = referenceKey.exec(state.sliceDoc(marker + 1, line.to))?.[0] ?? '';
  if (query.length > key.length) return null;
  const end = marker + 1 + key.length;
  let quoteTo = end;
  if (label) {
    const tail = state.sliceDoc(
      end,
      Math.min(state.doc.length, end + MAX_TYPST_CALL_SCAN),
    );
    const labelCloseOffset = tail.startsWith('>') ? 1 : 0;
    const callClose = findTypstCallClose(tail, labelCloseOffset);
    quoteTo = callClose >= 0 ? end + callClose + 1 : end + labelCloseOffset;
  } else {
    const tail = state.sliceDoc(
      end,
      Math.min(state.doc.length, end + MAX_TYPST_SUPPLEMENT_SCAN),
    );
    const supplementClose = findTypstBracketClose(tail, 0);
    if (supplementClose > 0) quoteTo = end + supplementClose + 1;
  }
  return {
    from: marker,
    to: end,
    query,
    label: Boolean(label),
    codeMode: Boolean(label && !label[2].startsWith('#')),
    quoteFrom: label ? marker - label[2].length + 1 : marker,
    quoteTo,
  };
}

function findTopLevelArg(args: string, name: 'form' | 'supplement') {
  return (
    scanTypstCode(args, 0, (ch, i) => {
      if (ch !== ',') return undefined;
      const nameStart = skipTypstSpaceAndComments(args, i + 1);
      if (!args.startsWith(name, nameStart)) return undefined;
      const colon = skipTypstSpaceAndComments(args, nameStart + name.length);
      if (args[colon] !== ':') return undefined;
      const valueStart = skipTypstSpaceAndComments(args, colon + 1);
      const end =
        scanTypstCode(args, valueStart, (v, pos) =>
          v === ',' ? pos : undefined,
        ) ?? args.length;
      return { from: i, valueStart, to: end };
    }) ?? null
  );
}

/**
 * Compute the exact document replacement when accepting a Typst citation from
 * the autocomplete menu, preserving surrounding `cite(...)` calls, code mode
 * (`cite(...)` without `#`), shorthand supplements (`@key[p. 7]`), and
 * existing named arguments such as `supplement:`.
 */
export function applyTypstCitationChoice(
  state: EditorState,
  ctx: NonNullable<ReturnType<typeof citationContext>>,
  citekey: string,
  form: CitationForm,
): { from: number; to: number; insert: string } {
  if (!ctx.label) {
    if (form === 'intext') {
      const tail = state.sliceDoc(
        ctx.to,
        Math.min(state.doc.length, ctx.to + MAX_TYPST_SUPPLEMENT_SCAN),
      );
      const supplementClose = findTypstBracketClose(tail, 0);
      if (supplementClose > 0) {
        const supplement = tail.slice(0, supplementClose + 1);
        return {
          from: ctx.from,
          to: ctx.to + supplementClose + 1,
          insert: `#cite(<${citekey}>, form: "prose", supplement: ${supplement})`,
        };
      }
    }
    return {
      from: ctx.from,
      to: ctx.to,
      insert: formatTypstCitation(citekey, form),
    };
  }
  const scanEnd = Math.min(state.doc.length, ctx.to + MAX_TYPST_CALL_SCAN);
  const tail = state.sliceDoc(ctx.to, scanEnd);
  const hasLabelEnd = tail.startsWith('>');
  const labelTo = ctx.to + (hasLabelEnd ? 1 : 0);
  const afterLabel = tail.slice(hasLabelEnd ? 1 : 0);
  const callClose = findTypstCallClose(afterLabel, 0);

  if (form === 'parenthetical') {
    if (callClose >= 0) {
      const restArgs = afterLabel.slice(0, callClose);
      const existingForm = findTopLevelArg(restArgs, 'form');
      if (existingForm) {
        const updated =
          restArgs.slice(0, existingForm.from) +
          restArgs.slice(existingForm.to);
        return {
          from: ctx.from,
          to: labelTo + callClose,
          insert: `<${citekey}>${updated}`,
        };
      }
    }
    return {
      from: ctx.from,
      to: labelTo,
      insert: `<${citekey}>${callClose >= 0 ? '' : ')'}`,
    };
  }

  if (callClose >= 0) {
    const restArgs = afterLabel.slice(0, callClose);
    const existingForm = findTopLevelArg(restArgs, 'form');
    if (existingForm) {
      const updated =
        restArgs.slice(0, existingForm.from) +
        ', form: "prose"' +
        restArgs.slice(existingForm.to);
      return {
        from: ctx.from,
        to: labelTo + callClose,
        insert: `<${citekey}>${updated}`,
      };
    }
    return {
      from: ctx.from,
      to: labelTo,
      insert: `<${citekey}>, form: "prose"`,
    };
  }

  return {
    from: ctx.from,
    to: labelTo,
    insert: `<${citekey}>, form: "prose")`,
  };
}

export function isTypstOpaque(state: EditorState, pos: number, side: -1 | 1) {
  const tree =
    ensureSyntaxTree(state, pos + (side === 1 ? 1 : 0), 10) ??
    syntaxTree(state);
  return blockedTokens.has(tree.resolveInner(pos, side).name);
}

export function matchRanges(term: string, text: string) {
  const query = term.toLowerCase().trim();
  if (!query) return [];
  const field = text.toLowerCase();
  const start = field.indexOf(query);
  if (start >= 0) return [{ from: start, to: start + query.length }];
  const matches: { from: number; to: number }[] = [];
  let offset = 0;
  for (const character of query) {
    const at = field.indexOf(character, offset);
    if (at < 0) return [];
    offset = at + character.length;
    const previous = matches.at(-1);
    if (previous?.to === at) previous.to = offset;
    else matches.push({ from: at, to: offset });
  }
  return matches;
}

export function referenceAuthors(source: SourceItem) {
  return source.authors.map(authorSortKey).join(', ');
}

export function rankSources(sources: SourceItem[], term: string) {
  const query = term.toLowerCase().trim();
  if (!query) return sources;
  return sources
    .map((source) => ({
      source,
      score: Math.max(
        fuzzy(query, source.citekey.toLowerCase()) * 1.2,
        ...[source.title, referenceAuthors(source), source.year ?? ''].map(
          (field) => fuzzy(query, field.toLowerCase()),
        ),
      ),
    }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score)
    .map(({ source }) => source);
}
