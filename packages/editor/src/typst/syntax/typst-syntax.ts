import {
  StreamLanguage,
  type StreamParser,
  StringStream,
} from '@codemirror/language';
import type { Text } from '@codemirror/state';

export const referenceKey =
  /^[\p{L}\p{N}_](?:[\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_])?/u;
export const wordCharacter = /[\p{L}\p{N}_]/u;
const keywords = new Set(
  'let set show import include if else for in while return break continue as context and or not none auto true false'.split(
    ' ',
  ),
);
const statements = new Set(
  'let set show import include if else for while return break continue context'.split(
    ' ',
  ),
);
const continuationKeywords = new Set(
  'let set show import include if else for in while as context and or not'.split(
    ' ',
  ),
);

interface Mode {
  kind: 'markup' | 'code';
  close?: string;
  statement?: boolean;
  keyword?: string;
  continuation?: boolean;
  sawAssign?: boolean;
  afterColon?: boolean;
}

interface TypstParserState {
  modes: Mode[];
  commentDepth: number;
  math: boolean;
  string: boolean;
  raw: number;
  emphasis: string[];
}

const opaqueTypstTokens = new Set([
  'lineComment',
  'blockComment',
  'string',
  'string.special',
  'monospace',
  'url',
  'escape',
  'tagName',
]);

function createTypstParserState(): TypstParserState {
  return {
    modes: [{ kind: 'markup' }],
    commentDepth: 0,
    math: false,
    string: false,
    raw: 0,
    emphasis: [],
  };
}

function isPlainTypstMarkup(state: TypstParserState) {
  return (
    state.modes.at(-1)?.kind === 'markup' &&
    !state.string &&
    !state.raw &&
    !state.math &&
    !state.commentDepth
  );
}

function setCodeContinuation(
  mode: Mode | undefined,
  continuation: boolean,
  options?: { sawAssign?: boolean; afterColon?: boolean },
) {
  if (mode?.kind !== 'code' || mode.close) return;
  mode.continuation = continuation;
  if (options?.sawAssign) mode.sawAssign = true;
  mode.afterColon = Boolean(options?.afterColon);
}

const typstParser: StreamParser<TypstParserState> = {
  startState: createTypstParserState,
  copyState: (state) => ({
    ...state,
    modes: state.modes.map((mode) => ({ ...mode })),
    emphasis: state.emphasis.slice(),
  }),
  mergeTokens: false,
  token(stream, state) {
    const plainState =
      !state.string && !state.raw && !state.math && !state.commentDepth;
    if (stream.sol()) startTypstLine(state, stream.string);
    const next = stream.peek() ?? '';
    const current = state.modes.at(-1);
    if (
      plainState &&
      current?.kind === 'code' &&
      !current.close &&
      state.modes.at(-2)?.close === next
    )
      state.modes.pop();
    const mode = state.modes.at(-1);
    const markup = mode?.kind === 'markup';
    const preceding = () =>
      Array.from(
        stream.string.slice(Math.max(0, stream.pos - 2), stream.pos),
      ).at(-1) ?? '';
    function backticks() {
      const run = stream.match(/^`+/);
      return Array.isArray(run) ? run[0].length : 0;
    }
    if (state.raw || (!state.string && !state.commentDepth && next === '`')) {
      if (!state.raw) state.raw = backticks();
      while (!stream.eol()) {
        if (stream.peek() === '`') {
          if (backticks() === state.raw) {
            state.raw = 0;
            if (!markup) setCodeContinuation(mode, false);
            break;
          }
        } else stream.next();
      }
      return 'monospace';
    }
    if (
      state.string ||
      ((!markup || state.math) && !state.commentDepth && stream.eat('"'))
    ) {
      state.string = true;
      while (!stream.eol()) {
        if (stream.eat('\\')) stream.next();
        else if (stream.eat('"')) {
          state.string = false;
          if (!markup) setCodeContinuation(mode, false);
          break;
        } else stream.next();
      }
      return 'string';
    }
    if (state.commentDepth || stream.match('/*')) {
      if (!state.commentDepth) state.commentDepth = 1;
      while (!stream.eol() && state.commentDepth) {
        if (stream.match('/*')) state.commentDepth++;
        else if (stream.match('*/')) state.commentDepth--;
        else stream.next();
      }
      return 'blockComment';
    }
    if (stream.match(/^\\./u)) return 'escape';
    if (stream.match(/^(?:https?|ftp):\/\/[^\s[\]<>"]*/i)) return 'url';
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'lineComment';
    }
    if (stream.eat('$')) {
      state.math = !state.math;
      if (!state.math && !markup) setCodeContinuation(mode, false);
      return 'string.special';
    }
    if (state.math) {
      if (!stream.match(/^[^\\$`"/]+/)) stream.next();
      return 'string.special';
    }

    if (stream.eatSpace()) {
      if (
        !markup &&
        !mode?.close &&
        !mode?.statement &&
        !/^\s*(?:[([]|\.(?=[\p{L}_])|\/\*[\s\S]*?\*\/\s*(?:[([]|\.(?=[\p{L}_]))|\/\/)/u.test(
          stream.string.slice(stream.pos),
        )
      )
        state.modes.pop();
      return null;
    }
    if (mode?.close === next) {
      stream.next();
      state.modes.pop();
      const parent = state.modes.at(-1);
      if (parent?.kind === 'code' && !parent.close) {
        if (
          !parent.statement &&
          !stream.match(/^(?:[([]|[\t ]*\.(?=[\p{L}_]))/u, false)
        ) {
          state.modes.pop();
        } else {
          setCodeContinuation(parent, false);
        }
      }
      return 'punctuation bracket';
    }
    if (next === '#' && stream.eat('#')) {
      const identifier = stream.match(/^[\p{L}_][\p{L}\p{N}_-]*/u);
      const name = Array.isArray(identifier) ? identifier[0] : '';
      if (
        markup &&
        (name || /^(?:[([{<"\d]|\.\d)/.test(stream.string.slice(stream.pos)))
      ) {
        state.modes.push({
          kind: 'code',
          statement: statements.has(name),
          keyword: statements.has(name) ? name : undefined,
          continuation: continuationKeywords.has(name),
        });
      }
      if (keywords.has(name)) return 'keyword';
      if (name && stream.match(/^\s*[([]/, false))
        return 'variableName.function';
      return name ? 'variableName' : 'punctuation';
    }
    if (stream.match(/^<[\p{L}\p{N}_:.+/-]+>/u)) {
      if (!markup) setCodeContinuation(mode, false);
      return markup ? 'tagName' : 'tagName atom';
    }
    if (
      markup &&
      next === '@' &&
      !wordCharacter.test(preceding()) &&
      preceding() !== '@'
    ) {
      stream.next();
      return stream.match(referenceKey) ? 'labelName' : null;
    }

    if (!markup) {
      if (next === '(' || next === '{' || next === '[') {
        stream.next();
        state.modes.push({
          kind: next === '[' ? 'markup' : 'code',
          close: next === '(' ? ')' : next === '{' ? '}' : ']',
        });
        return next === '(' &&
          /[\p{L}\p{N}_-]\s*$/u.test(stream.string.slice(0, stream.start))
          ? 'punctuation operator'
          : 'punctuation bracket';
      }
      if (
        stream.match(
          /^(?:0x[\da-fA-F]+|0o[0-7]+|0b[01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:pt|mm|cm|in|em|deg|rad|fr|%)?)/,
        )
      ) {
        setCodeContinuation(mode, false);
        return 'number';
      }
      const identifier = stream.match(/^[\p{L}_][\p{L}\p{N}_-]*/u);
      if (Array.isArray(identifier)) {
        const word = identifier[0];
        if (keywords.has(word)) {
          setCodeContinuation(mode, continuationKeywords.has(word));
          return 'keyword';
        }
        setCodeContinuation(mode, false);
        if (stream.match(/^\s*[([]/, false)) return 'variableName.function';
        return 'variableName';
      }
      if (next === ';' && !mode?.close) state.modes.pop();
    } else {
      if (next === '[' && mode?.close === ']') {
        stream.next();
        state.modes.push({ kind: 'markup', close: ']' });
        return 'punctuation bracket';
      }
      if (
        next === '=' &&
        /^\s*$/.test(stream.string.slice(0, stream.pos)) &&
        stream.match(/^=+(?=\s)/)
      )
        return 'heading';
      if (next === '*' || next === '_') {
        const before = preceding();
        const after = stream.string.charAt(stream.pos + 1);
        const closing =
          state.emphasis.at(-1) === next &&
          /\S/.test(before) &&
          (next === '*' || !wordCharacter.test(after));
        if (closing) {
          stream.next();
          return state.emphasis.pop() === '*' ? 'strong' : 'emphasis';
        }
        const end = next === '*' ? /\S\*/u : /\S_(?![\p{L}\p{N}_])/u;
        if (
          /\S/.test(after) &&
          after !== next &&
          (next === '*' || !wordCharacter.test(before)) &&
          end.test(stream.string.slice(stream.pos + 1))
        ) {
          state.emphasis.push(next);
          stream.next();
          return next === '*' ? 'strong' : 'emphasis';
        }
      }
    }
    if (
      !stream.match(/^[{}()[\],:;=<>+*/-]/) &&
      !stream.match(/^[\p{L}\p{N}]+/u)
    )
      stream.next();
    if (!markup && mode && !mode.close) {
      const ch = stream.current();
      if (ch === ':') {
        setCodeContinuation(mode, true, { afterColon: true });
      } else if (ch === '=') {
        const peek = stream.peek();
        setCodeContinuation(mode, true, {
          sawAssign: peek !== '=' && peek !== '>',
        });
      } else if (ch === '*') {
        setCodeContinuation(
          mode,
          !(mode?.keyword === 'import' && mode.afterColon),
        );
      } else if (ch === '.') {
        if (
          !mode.statement &&
          !/^(?:\/\*[\s\S]*?\*\/)*[\p{L}_]/u.test(
            stream.string.slice(stream.pos),
          )
        ) {
          state.modes.pop();
        } else {
          setCodeContinuation(mode, true);
        }
      } else if (
        ch === ',' ||
        ch === '+' ||
        ch === '-' ||
        ch === '/' ||
        ch === '<' ||
        ch === '>' ||
        ch === '!'
      ) {
        setCodeContinuation(mode, true);
      } else {
        setCodeContinuation(mode, false);
      }
    }
    return (
      state.emphasis
        .map((marker) => (marker === '*' ? 'strong' : 'emphasis'))
        .join(' ') ||
      (/^[{}()[\],:;=<>+*/-]$/.test(stream.current()) ? 'punctuation' : null)
    );
  },
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
  },
};

export const typstLanguage = StreamLanguage.define(typstParser);

function isLineCodeContinuation(mode: Mode, lineText: string): boolean {
  if (mode.continuation) return true;
  if (/^[\t ]*\/\//.test(lineText)) return true;
  if (/^[\t ]*\.(?=[\p{L}_])/u.test(lineText)) return true;
  if (
    (mode.keyword === 'import' || mode.keyword === 'show') &&
    /^[\t ]*:(?!=)/.test(lineText)
  ) {
    return true;
  }
  if (
    mode.keyword === 'let' &&
    !mode.sawAssign &&
    /^[\t ]*=(?![=>])/.test(lineText)
  ) {
    return true;
  }
  return false;
}

function startTypstLine(state: TypstParserState, lineText = '') {
  const plainState =
    !state.string && !state.raw && !state.math && !state.commentDepth;
  state.emphasis = [];
  const top = state.modes.at(-1);
  if (
    plainState &&
    top?.kind === 'code' &&
    !top.close &&
    !isLineCodeContinuation(top, lineText)
  ) {
    state.modes.pop();
  }
}

function scanTypstLine(lineText: string, state: TypstParserState) {
  const stream = new StringStream(lineText, 2, 2);
  while (!stream.eol()) {
    stream.start = stream.pos;
    typstParser.token(stream, state);
    if (stream.pos === stream.start) stream.next();
  }
}

// Scan once even when a selection covers many lines of a document.
export function* typstMarkupLines(doc: Text, through: number) {
  const state = createTypstParserState();
  for (let number = 1; number <= through; number++) {
    const line = doc.line(number);
    startTypstLine(state, line.text);
    if (isPlainTypstMarkup(state)) yield line;
    scanTypstLine(line.text, state);
  }
}

/**
 * Returns true when both `from` and `to` lie at plain Typst markup boundaries
 * (not in code mode and not inside comments, strings, raw spans, math, URLs, or escapes).
 */
export function isTypstMarkupRange(doc: Text, from: number, to: number) {
  const startLine = doc.lineAt(from).number;
  const endLine = doc.lineAt(to).number;
  const state = createTypstParserState();
  let fromOk: boolean | undefined;
  let toOk: boolean | undefined;

  for (let lineNumber = 1; lineNumber <= endLine; lineNumber++) {
    const line = doc.line(lineNumber);
    startTypstLine(state, line.text);

    const fromCol = lineNumber === startLine ? from - line.from : -1;
    const toCol = lineNumber === endLine ? to - line.from : -1;

    if (fromCol === 0) fromOk = isPlainTypstMarkup(state);
    if (toCol === 0) toOk = isPlainTypstMarkup(state);

    const stream = new StringStream(line.text, 2, 2);
    while (!stream.eol()) {
      stream.start = stream.pos;
      const token = typstParser.token(stream, state);
      if (stream.pos === stream.start) stream.next();

      if (fromCol > stream.start && fromCol < stream.pos) {
        fromOk =
          !opaqueTypstTokens.has(token ?? '') && isPlainTypstMarkup(state);
      } else if (fromCol === stream.pos) {
        fromOk = token !== 'lineComment' && isPlainTypstMarkup(state);
      }

      if (toCol > stream.start && toCol < stream.pos) {
        toOk = !opaqueTypstTokens.has(token ?? '') && isPlainTypstMarkup(state);
      } else if (toCol === stream.pos) {
        toOk = token !== 'lineComment' && isPlainTypstMarkup(state);
      }
    }
  }

  return Boolean(fromOk && toOk);
}

/**
 * Returns true when `from` lies in plain Typst markup and scanning `from..to`
 * from plain markup ends inside an unclosed raw span opened by an unmatched
 * backtick inside the selection (rather than inside code, comments, math, or strings).
 */
export function isTypstUnclosedRawSelection(
  doc: Text,
  from: number,
  to: number,
) {
  if (from >= to || !isTypstMarkupRange(doc, from, from)) return false;
  const selected = doc.sliceString(from, to);
  if (!selected.includes('`')) return false;
  const state = createTypstParserState();
  for (const lineText of selected.split('\n')) {
    startTypstLine(state, lineText);
    scanTypstLine(lineText, state);
  }
  return (
    state.raw > 0 &&
    !state.string &&
    !state.math &&
    !state.commentDepth &&
    state.modes.at(-1)?.kind === 'markup'
  );
}

export interface TypstMathSpan {
  from: number;
  to: number;
  body: string;
  display: boolean;
}

function dedentMathBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('\n')) return trimmed;
  const lines = raw
    .replace(/^\r?\n/, '')
    .replace(/\r?\n[ \t]*$/, '')
    .split('\n');
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) {
    return lines.join('\n').trim();
  }
  return lines
    .map((line) => (line.trim() ? line.slice(minIndent) : ''))
    .join('\n')
    .trim();
}

/**
 * Finds the closed Typst math equation (`$...$` or `$ ... $`) enclosing the
 * given selection range, ignoring comments, strings, raw blocks, and escapes.
 */
export function findTypstMathAt(
  doc: Text,
  from: number,
  to = from,
): TypstMathSpan | null {
  const state = createTypstParserState();
  let mathStart: number | null = null;

  for (let lineNumber = 1; lineNumber <= doc.lines; lineNumber++) {
    const line = doc.line(lineNumber);
    startTypstLine(state, line.text);

    const stream = new StringStream(line.text, 2, 2);
    while (!stream.eol()) {
      stream.start = stream.pos;
      const wasMath = state.math;
      typstParser.token(stream, state);
      if (stream.pos === stream.start) stream.next();

      if (!wasMath && state.math) {
        mathStart = line.from + stream.start;
      } else if (wasMath && !state.math && mathStart !== null) {
        const spanFrom = mathStart;
        const spanTo = line.from + stream.pos;
        mathStart = null;

        const inside =
          from === to
            ? from > spanFrom && from < spanTo
            : from >= spanFrom && to <= spanTo;
        if (inside) {
          const rawInner = doc.sliceString(spanFrom + 1, spanTo - 1);
          const display =
            rawInner.length > 0 && /^\s/.test(rawInner) && /\s$/.test(rawInner);
          return {
            from: spanFrom,
            to: spanTo,
            body: dedentMathBody(rawInner),
            display,
          };
        }
        if (spanFrom > to) return null;
      }
    }

    if (mathStart === null && line.to > to) return null;
  }

  return null;
}

/**
 * Formats a Typst math body as an inline (`$...$`) or block (`$ ... $`) equation.
 */
export function formatTypstMath(body: string, display: boolean): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (!display) return `$${trimmed}$`;
  if (trimmed.includes('\n')) return `$\n${trimmed}\n$`;
  return `$ ${trimmed} $`;
}
