import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  type EditorState,
  type Extension,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { SourceItem, TypstDiagnostic } from '@ziegel/shared';
import { authorSortKey } from '@ziegel/shared';

import {
  referenceKey,
  typstLanguage,
  wordCharacter,
} from '../../../../shared/typst-syntax';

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

export const typstExtensions: Extension = [
  typstLanguage,
  typstContext,
  decorations,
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
