import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  syntaxTree,
} from '@codemirror/language';
import { type EditorState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  hoverTooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { SourceItem, TypstDiagnostic } from '@maple/shared';

export const referencePattern = /[\p{L}\p{N}_:.+/-]/u;

export const typstLanguage = StreamLanguage.define({
  startState: () => ({ commentDepth: 0, math: false }),
  token(stream, state) {
    if (state.commentDepth || stream.match('/*')) {
      if (!state.commentDepth) state.commentDepth = 1;
      while (!stream.eol() && state.commentDepth) {
        if (stream.match('/*')) state.commentDepth++;
        else if (stream.match('*/')) state.commentDepth--;
        else stream.next();
      }
      return 'blockComment';
    }
    if (state.math || stream.eat('$')) {
      state.math = true;
      while (!stream.eol()) {
        if (stream.eat('\\')) stream.next();
        else if (stream.eat('$')) {
          state.math = false;
          break;
        } else stream.next();
      }
      return 'string.special';
    }
    if (stream.eatSpace()) return null;
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'lineComment';
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string';
    if (
      stream.match(
        /^#?(?:let|set|show|import|include|if|else|for|in|while|return|as)\b/,
      )
    )
      return 'keyword';
    if (stream.match(/^#?[\w-]+(?=\s*[([])/)) return 'variableName.function';
    if (
      stream.match(/^(?:\d+(?:\.\d+)?|\.\d+)(?:pt|mm|cm|in|em|deg|rad|fr|%)?/)
    )
      return 'number';
    if (stream.match(/^@[\p{L}\p{N}_](?:[\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_])?/u))
      return 'labelName';
    if (stream.match(/^<[\p{L}\p{N}_:.+/-]+>/u)) return 'label';
    if (
      /^\s*$/.test(stream.string.slice(0, stream.pos)) &&
      stream.match(/^=+(?=\s)\s.*$/)
    )
      return 'heading';
    if (stream.match(/^\*[^*\n]+\*/)) return 'strong';
    if (stream.match(/^_[^_\n]+_/)) return 'emphasis';
    if (stream.match(/^[#{}()[\],:;=<>+*/-]+/)) return 'punctuation';
    if (stream.match(/^\\./) || stream.match(/^[\p{L}\p{N}_]+/u)) return null;
    stream.next();
    return null;
  },
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
  },
});

interface TypstContext {
  file: string;
  diagnostics: TypstDiagnostic[];
  keys: Set<string>;
  addSource?: () => void;
}

export const setTypstContext = StateEffect.define<TypstContext>();
const metadata = StateField.define<TypstContext>({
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
  const offset = Array.from(current.text)
    .slice(0, Math.max(0, column - 1))
    .join('').length;
  return current.from + offset;
}

const classes: Record<string, string> = {
  keyword: 'keyword',
  'variableName.function': 'function',
  string: 'string',
  number: 'number',
  'string.special': 'math',
  labelName: 'ref',
  label: 'ref',
  heading: 'heading',
  strong: 'strong',
  emphasis: 'emphasis',
  blockComment: 'comment',
  lineComment: 'comment',
  punctuation: 'punct',
};

function knownReferences(state: EditorState, keys: Set<string>) {
  const result = new Set(keys);
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'label') return;
      const line = state.doc.lineAt(node.from);
      if (!/\bcite\(\s*$/.test(state.sliceDoc(line.from, node.from))) {
        result.add(state.sliceDoc(node.from + 1, node.to - 1));
      }
    },
  });
  return result;
}

function decorate(view: EditorView): DecorationSet {
  const context = view.state.field(metadata);
  const known = knownReferences(view.state, context.keys);
  const result = [];
  const ranges = view.visibleRanges;
  for (const { from, to } of ranges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        const name = classes[node.name];
        if (!name) return;
        const key =
          node.name === 'labelName'
            ? view.state.sliceDoc(node.from + 1, node.to)
            : '';
        const unresolved = key && !known.has(key);
        result.push(
          Decoration.mark({
            class: `typst-syn-${name}${unresolved ? ' typst-diagnostic-error' : ''}`,
          }).range(node.from, node.to),
        );
      },
    });
  }
  for (const diagnostic of context.diagnostics) {
    if (
      !diagnostic.line ||
      !inCurrentFile(diagnostic, context.file) ||
      diagnostic.line > view.state.doc.lines
    )
      continue;
    const from = linePosition(view.state, diagnostic.line, diagnostic.column);
    const line = view.state.doc.lineAt(from);
    const to =
      from +
      (view.state.sliceDoc(from, line.to).match(/^\S+/)?.[0].length ?? 1);
    if (from < line.to)
      result.push(
        Decoration.mark({
          class: `typst-diagnostic-${diagnostic.severity}`,
          attributes: { title: diagnostic.message },
        }).range(from, Math.min(to, line.to)),
      );
    else
      result.push(
        Decoration.line({
          class: `typst-diagnostic-${diagnostic.severity}`,
          attributes: { title: diagnostic.message },
        }).range(line.from),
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
        update.startState.field(metadata) !== update.state.field(metadata)
      ) {
        this.decorations = decorate(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export const typstExtensions = [
  typstLanguage,
  // Maple's decorations style Typst tokens, including headings.
  syntaxHighlighting(HighlightStyle.define([], { scope: typstLanguage })),
  metadata,
  decorations,
  hoverTooltip(
    (view, pos) => {
      const node = syntaxTree(view.state).resolveInner(pos, -1);
      const { keys, addSource } = view.state.field(metadata);
      if (node.name !== 'labelName') return null;
      const key = view.state.sliceDoc(node.from + 1, node.to);
      if (knownReferences(view.state, keys).has(key)) return null;
      return {
        pos: node.from,
        end: node.to,
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'typst-reference-tooltip';
          const label = document.createElement('span');
          label.textContent = `Unresolved reference @${key}`;
          dom.append(label);
          if (addSource) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Add source…';
            button.addEventListener('click', addSource);
            dom.append(button);
          }
          return { dom };
        },
      };
    },
    { hoverTime: 400 },
  ),
];

export function citationContext(state: EditorState) {
  const { head, empty } = state.selection.main;
  if (!empty) return null;
  const line = state.doc.lineAt(head);
  const prefix = state.sliceDoc(Math.max(line.from, head - 180), head);
  const label = /(^|[^\p{L}\p{N}_])(#?cite\(\s*<)([\p{L}\p{N}_:.+/-]*)$/u.exec(
    prefix,
  );
  const cite = /(^|[\s\p{P}\p{S}])@([\p{L}\p{N}_:.+/-]*)$/u.exec(prefix);
  if (!label && (!cite || cite[1] === '@' || cite[1] === '\\')) return null;
  const query = label?.[3] ?? cite?.[2] ?? '';
  const marker = head - query.length - 1;
  const node = syntaxTree(state).resolveInner(marker + 1, -1);
  if (
    ['lineComment', 'blockComment', 'string', 'string.special'].includes(
      node.name,
    )
  )
    return null;
  let end = head;
  while (end < line.to && referencePattern.test(state.sliceDoc(end, end + 1)))
    end++;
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
  return source.authors.map(({ last, literal }) => literal || last).join(', ');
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
