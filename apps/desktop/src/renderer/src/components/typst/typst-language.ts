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
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { SourceItem, TypstDiagnostic } from '@ziegel/shared';
import { authorSortKey } from '@ziegel/shared';

import {
  isTypstMarkupRange,
  referenceKey,
  typstLanguage,
  wordCharacter,
} from '../../../../shared/typst-syntax';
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

type TypstWrapSymbol = '*' | '_' | '`' | '$';

function isTypstWrapSymbol(text: string): text is TypstWrapSymbol {
  return text === '*' || text === '_' || text === '`' || text === '$';
}

const bareUrlEnd = /(?:^|[\s([{"'<>])(?:https?|ftp):\/\/[^\s[\]<>"]+$/i;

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
  return isTypstMarkupRange(state.doc, from - open.length, to + close.length);
}

export function wrapTypstSelection(
  state: EditorState,
  text: string,
): TransactionSpec | null {
  if (state.readOnly || text.length !== 1 || !isTypstWrapSymbol(text)) {
    return null;
  }
  if (state.selection.ranges.every((range) => range.empty)) return null;

  let handled = false;
  const changes = state.changeByRange((range) => {
    if (range.empty) {
      return {
        changes: { from: range.from, to: range.to, insert: text },
        range: EditorSelection.cursor(range.from + text.length),
      };
    }

    const { from, to, anchor, head } = range;
    const selected = state.sliceDoc(from, to);

    // 1. Toggle off when immediately surrounded by the same formatting delimiter.
    const wrapperPairs: readonly [string, string][] =
      text === '*'
        ? [
            ['*', '*'],
            ['#strong[', ']'],
          ]
        : text === '_'
          ? [
              ['_', '_'],
              ['#emph[', ']'],
            ]
          : [[text, text]];

    for (const [open, close] of wrapperPairs) {
      const doubledBacktick =
        text === '`' &&
        (state.sliceDoc(Math.max(0, from - 2), from) === '``' ||
          state.sliceDoc(to, Math.min(state.doc.length, to + 2)) === '``');
      if (
        !doubledBacktick &&
        (text !== '`' || !selected.includes('`')) &&
        (text !== '$' || !selected.includes('$')) &&
        unwrapSurrounding(state, from, to, open, close)
      ) {
        handled = true;
        return {
          changes: [
            { from: from - open.length, to: from, insert: '' },
            { from: to, to: to + close.length, insert: '' },
          ],
          range: selectPreservingDirection(
            anchor,
            head,
            from - open.length,
            to - open.length,
          ),
        };
      }
    }

    // 2. Only wrap when both endpoints lie in plain Typst markup (not code or opaque spans).
    // Allow raw-wrapping a selection starting in plain markup when it contains an unclosed backtick.
    const canWrap =
      isTypstMarkupRange(state.doc, from, to) ||
      (text === '`' &&
        selected.includes('`') &&
        isTypstMarkupRange(state.doc, from, from));
    if (!canWrap) {
      return { range };
    }

    // 3. Toggle off when the selection itself is a complete wrapped span of the same symbol.
    if (
      selected.length > 2 &&
      selected.startsWith(text) &&
      selected.endsWith(text) &&
      !selected.slice(1, -1).includes(text)
    ) {
      handled = true;
      return {
        changes: [
          { from, to: from + 1, insert: '' },
          { from: to - 1, to, insert: '' },
        ],
        range: selectPreservingDirection(anchor, head, from, to - 2),
      };
    }

    // 4. Apply symbol-specific Typst wrapping.
    if (text === '`') {
      handled = true;
      if (selected.includes('`')) {
        const escaped = escapeTypstString(selected);
        const prefix = '#raw("';
        const insert = `${prefix}${escaped}")`;
        return {
          changes: { from, to, insert },
          range: selectPreservingDirection(
            anchor,
            head,
            from + prefix.length,
            from + prefix.length + escaped.length,
          ),
        };
      }
      return {
        changes: [
          { from, insert: '`' },
          { from: to, insert: '`' },
        ],
        range: selectPreservingDirection(anchor, head, from + 1, to + 1),
      };
    }

    if (text === '$') {
      handled = true;
      return {
        changes: [
          { from, insert: '$' },
          { from: to, insert: '$' },
        ],
        range: selectPreservingDirection(anchor, head, from + 1, to + 1),
      };
    }

    // Bold (*) and emphasis (_): fall back to #strong[...] / #emph[...] where shorthand would fail.
    const beforeChar = state.sliceDoc(Math.max(0, from - 1), from);
    const afterChar = state.sliceDoc(to, Math.min(state.doc.length, to + 1));
    const needsFunctionForm =
      wordCharacter.test(beforeChar) ||
      wordCharacter.test(afterChar) ||
      /\n[ \t]*\n/.test(selected) ||
      bareUrlEnd.test(selected);
    const open = needsFunctionForm
      ? text === '*'
        ? '#strong['
        : '#emph['
      : text;
    const close = needsFunctionForm ? ']' : text;

    handled = true;
    return {
      changes: [
        { from, insert: open },
        { from: to, insert: close },
      ],
      range: selectPreservingDirection(
        anchor,
        head,
        from + open.length,
        to + open.length,
      ),
    };
  });

  if (!handled) return null;
  return {
    ...changes,
    scrollIntoView: true,
    userEvent: 'input.type',
  };
}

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

export function citationPageAt(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos);
  const pattern =
    /(@[\p{L}\p{N}_:.+/-]+)\[([^[\]]*)\]|\bcite\(\s*(<[\p{L}\p{N}_:.+/-]+>)\s*,\s*supplement:\s*(?:\[([^[\]]*)\]|"([^"]*)")/gu;
  for (const match of line.text.matchAll(pattern)) {
    const from = line.from + match.index;
    if (pos < from || pos > from + match[0].length) continue;
    const key = match[1] ?? match[3];
    const keyFrom = from + match[0].indexOf(key);
    const node = (
      ensureSyntaxTree(state, keyFrom + key.length, 10) ?? syntaxTree(state)
    ).resolveInner(keyFrom, 1);
    if (
      node.from !== keyFrom ||
      node.to !== keyFrom + key.length ||
      node.name !== (match[1] ? 'labelName' : 'tagName_atom')
    )
      continue;
    const locator = match[2] ?? match[4] ?? match[5];
    const page = Number(
      /^\s*(?:(?:pp?\.?|pages?)\s*)?(\d+)(?:\s*[-–—]\s*\d+)?\s*$/i.exec(
        locator,
      )?.[1],
    );
    if (Number.isSafeInteger(page) && page > 0)
      return { position: keyFrom + 1, page };
  }
  return null;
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

export function citationContext(state: EditorState) {
  const { head, empty } = state.selection.main;
  if (!empty) return null;
  const line = state.doc.lineAt(head);
  const prefix = state.sliceDoc(line.from, head);
  const label = /(^|[^\p{L}\p{N}_])(#?cite\(\s*<)([\p{L}\p{N}_:.+/-]*)$/u.exec(
    prefix,
  );
  const cite = /@([\p{L}\p{N}_:.+/-]*)$/u.exec(prefix);
  if (!label && !cite) return null;
  const query = label?.[3] ?? cite?.[1] ?? '';
  const marker = head - query.length - 1;
  const before = prefix.slice(
    0,
    label ? marker - line.from - label[2].length + 1 : marker - line.from,
  );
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
  const tail = state.sliceDoc(end, line.to);
  return {
    from: marker,
    to: end,
    query,
    label: Boolean(label),
    quoteFrom: label ? marker - label[2].length + 1 : marker,
    quoteTo: label
      ? end +
        (tail.match(/^>?\s*\)/)?.[0].length ?? (tail.startsWith('>') ? 1 : 0))
      : end,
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

function fuzzy(query: string, field: string) {
  if (field === query) return 100;
  const start = field.indexOf(query);
  if (start >= 0) return 75 - Math.min(start, 40);
  let at = -1;
  let first = -1;
  for (const char of query) {
    at = field.indexOf(char, at + 1);
    if (at < 0) return -1;
    if (first < 0) first = at;
  }
  return 25 - Math.min(25, at - first - query.length + 1);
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
