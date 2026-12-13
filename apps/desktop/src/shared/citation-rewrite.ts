import {
  displayMathNode,
  inlineMathNode,
  noteMarkdown,
} from '@ziegel/editor/markdown/syntax';
import { typstLanguage } from '@ziegel/editor/typst/syntax';

interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

const markdownPrecedingBlocked = /[\p{L}\p{N}_.@]/u;
const markdownFollowingKey = /^(?:[\p{L}\p{N}_]|[:.+/-]+[\p{L}\p{N}_])/u;
const markdownCitationSkipped =
  /^(?:FencedCode|CodeBlock|InlineCode|CodeText|HTMLBlock|CommentBlock|Comment|HTMLTag|Autolink|URL)$/;
const exactTypstReferenceKey =
  /^[\p{L}\p{N}_](?:[\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_])?$/u;

function inSkippedMarkdownContext(
  tree: ReturnType<typeof noteMarkdown.language.parser.parse>,
  position: number,
): boolean {
  for (
    let node = tree.resolveInner(position, 1);
    node.parent;
    node = node.parent
  ) {
    if (
      markdownCitationSkipped.test(node.name) ||
      node.name === inlineMathNode ||
      node.name === displayMathNode
    ) {
      return true;
    }
  }
  return false;
}

function isEscaped(text: string, position: number): boolean {
  let start = position;
  while (start > 0 && text[start - 1] === '\\') start--;
  return (position - start) % 2 !== 0;
}

function charBefore(text: string, position: number): string {
  if (position <= 0) return '';
  return (
    Array.from(text.slice(Math.max(0, position - 2), position)).at(-1) ?? ''
  );
}

function applyEdits(text: string, edits: readonly TextEdit[]): string {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  let cursor = 0;
  let result = '';
  for (const edit of sorted) {
    if (edit.from < cursor) continue;
    result += text.slice(cursor, edit.from) + edit.insert;
    cursor = edit.to;
  }
  return result + text.slice(cursor);
}

function unquoteTypstString(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) return null;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'u' && raw[i + 1] === '{') {
      const close = raw.indexOf('}', i + 2);
      if (close < 0) return null;
      const codePoint = Number.parseInt(raw.slice(i + 2, close), 16);
      if (!Number.isFinite(codePoint)) return null;
      out += String.fromCodePoint(codePoint);
      i = close;
    } else {
      out += next;
    }
  }
  return out;
}

function quoteTypstString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Rewrite Markdown `@citekey` citations from `fromKey` to `toKey`, skipping
 * escaped `@` tokens, email-like tokens, longer citekeys with `fromKey` as a
 * prefix, and literal Markdown contexts (code, HTML, links, and math).
 */
export function rewriteMarkdownCitations(
  markdown: string,
  fromKey: string,
  toKey: string,
): string {
  if (!fromKey || !toKey || fromKey === toKey) return markdown;
  const needle = `@${fromKey}`;
  if (!markdown.includes(needle)) return markdown;

  const syntax = noteMarkdown.language.parser.parse(markdown);
  const edits: TextEdit[] = [];
  let index = markdown.indexOf(needle);
  while (index !== -1) {
    const end = index + needle.length;
    const prev = charBefore(markdown, index);
    if (
      !isEscaped(markdown, index) &&
      (!prev || !markdownPrecedingBlocked.test(prev)) &&
      !markdownFollowingKey.test(markdown.slice(end)) &&
      !inSkippedMarkdownContext(syntax, index)
    ) {
      edits.push({ from: index, to: end, insert: `@${toKey}` });
    }
    index = markdown.indexOf(needle, index + 1);
  }
  return applyEdits(markdown, edits);
}

interface TypstToken {
  name: string;
  from: number;
  to: number;
  text: string;
}

function firstTypstPositionalArgument(
  tokens: readonly TypstToken[],
  start: number,
): readonly TypstToken[] {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      depth === 0 &&
      ((token.name === 'punctuation' && token.text === ',') ||
        (token.name === 'punctuation_bracket' && token.text === ')'))
    ) {
      if (
        tokens[start]?.name !== 'variableName' ||
        tokens[start + 1]?.text !== ':'
      )
        return tokens.slice(start, i);
      if (token.text === ')') break;
      start = i + 1;
    } else if (
      token.name === 'punctuation_bracket' ||
      token.name === 'punctuation_operator'
    ) {
      // Only structural brackets count. Markup can contain literal braces
      // and parentheses, including unbalanced ones.
      if ('([{'.includes(token.text)) depth++;
      else if (')]}'.includes(token.text)) depth--;
    }
  }
  return [];
}

/**
 * Rewrite Typst bibliography citations (`@key`, `#cite(<key>)`,
 * `#cite(label("key"))`, and non-shadowed `#ref(<key>)` / `#ref(label("key"))`)
 * from `fromKey` to `toKey`, skipping comments, raw blocks, code strings, math,
 * and local Typst label definitions.
 */
export function rewriteTypstCitations(
  typst: string,
  fromKey: string,
  toKey: string,
): string {
  if (!fromKey || !toKey || fromKey === toKey || !typst.includes(fromKey))
    return typst;

  const tokens: TypstToken[] = [];
  const localLabels = new Set<string>();
  typstLanguage.parser.parse(typst).iterate({
    enter(node) {
      if (node.name === 'Document' || node.from === node.to) return;
      if (node.name === 'lineComment' || node.name === 'blockComment') return;
      const text = typst.slice(node.from, node.to);
      if (node.name === 'tagName') localLabels.add(text.slice(1, -1));
      tokens.push({ name: node.name, from: node.from, to: node.to, text });
    },
  });

  const shadowedByLocalLabel = localLabels.has(fromKey);
  const refReplacement = exactTypstReferenceKey.test(toKey)
    ? `@${toKey}`
    : `#ref(<${toKey}>)`;
  const edits: TextEdit[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok.name === 'labelName' &&
      tok.text === `@${fromKey}` &&
      !shadowedByLocalLabel
    ) {
      edits.push({ from: tok.from, to: tok.to, insert: refReplacement });
      continue;
    }

    if (tok.name !== 'variableName.function') continue;
    const isCite = tok.text === 'cite' || tok.text === '#cite';
    const isRef = tok.text === 'ref' || tok.text === '#ref';
    if (!isCite && (!isRef || shadowedByLocalLabel)) continue;
    if (tokens[i + 1]?.text !== '(') continue;

    const args = firstTypstPositionalArgument(tokens, i + 2);
    const [arg, open, key, close] = args;
    if (
      args.length === 1 &&
      arg.name === 'tagName_atom' &&
      arg.text === `<${fromKey}>`
    ) {
      edits.push({ from: arg.from, to: arg.to, insert: `<${toKey}>` });
      continue;
    }
    if (
      args.length === 4 &&
      arg.name === 'variableName.function' &&
      arg.text === 'label' &&
      open.text === '(' &&
      key.name === 'string' &&
      close.text === ')' &&
      unquoteTypstString(key.text) === fromKey
    ) {
      edits.push({
        from: key.from,
        to: key.to,
        insert: quoteTypstString(toKey),
      });
    }
  }

  return applyEdits(typst, edits);
}
