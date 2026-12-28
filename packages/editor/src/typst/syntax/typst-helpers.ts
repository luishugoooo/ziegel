import { typstLanguage } from './typst-syntax';

export interface TypstToken {
  name: string;
  from: number;
  to: number;
  text: string;
}

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

export interface ParsedTypstCallArg {
  name?: string;
  startIdx: number;
  endIdx: number; // inclusive
  valueStartIdx: number;
  from: number;
  to: number;
}

export function applyEdits(text: string, edits: readonly TextEdit[]): string {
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

export function unquoteTypstString(raw: string): string | null {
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

export function quoteTypstString(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

export function isCodeBracketToken(tok: TypstToken): boolean {
  return (
    tok.name === 'punctuation_bracket' || tok.name === 'punctuation_operator'
  );
}

export function findMatchingCodeClose(
  tokens: readonly TypstToken[],
  openIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 1;
  for (let j = openIdx + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (!isCodeBracketToken(tok)) continue;
    if (tok.text === openChar) depth++;
    else if (tok.text === closeChar) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

export function parseTypstCallArguments(
  tokens: readonly TypstToken[],
  openParenIdx: number,
  closeParenIdx = findMatchingCodeClose(tokens, openParenIdx, '(', ')'),
): ParsedTypstCallArg[] {
  if (closeParenIdx < 0) return [];
  const args: ParsedTypstCallArg[] = [];
  let argStart = openParenIdx + 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  const flush = (endIdx: number) => {
    if (endIdx < argStart) return;
    const first = tokens[argStart];
    const second = argStart + 1 <= endIdx ? tokens[argStart + 1] : undefined;
    if (first.name === 'variableName' && second?.text === ':') {
      const valueStartIdx = argStart + 2;
      if (valueStartIdx <= endIdx) {
        args.push({
          name: first.text,
          startIdx: argStart,
          endIdx,
          valueStartIdx,
          from: tokens[valueStartIdx].from,
          to: tokens[endIdx].to,
        });
      }
    } else {
      args.push({
        startIdx: argStart,
        endIdx,
        valueStartIdx: argStart,
        from: first.from,
        to: tokens[endIdx].to,
      });
    }
  };

  for (let j = openParenIdx + 1; j < closeParenIdx; j++) {
    const tok = tokens[j];
    if (isCodeBracketToken(tok)) {
      if (tok.text === '(') parenDepth++;
      else if (tok.text === ')' && parenDepth > 0) parenDepth--;
      else if (tok.text === '[') bracketDepth++;
      else if (tok.text === ']' && bracketDepth > 0) bracketDepth--;
      else if (tok.text === '{') braceDepth++;
      else if (tok.text === '}' && braceDepth > 0) braceDepth--;
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.text === ','
    ) {
      flush(j - 1);
      argStart = j + 1;
    }
  }
  flush(closeParenIdx - 1);
  return args;
}

export function collectTypstSyntaxTokens(source: string): TypstToken[] {
  const tokens: TypstToken[] = [];
  typstLanguage.parser.parse(source).iterate({
    enter(node) {
      if (node.name === 'Document' || node.from === node.to) return;
      if (node.name === 'lineComment' || node.name === 'blockComment') return;
      tokens.push({
        name: node.name,
        from: node.from,
        to: node.to,
        text: source.slice(node.from, node.to),
      });
    },
  });
  return tokens;
}

/**
 * Returns true when `source.slice(from, to)` consists solely of a single `.`
 * member-access operator surrounded by optional whitespace and Typst comments.
 */
export function isTypstMemberAccessGap(
  source: string,
  from: number,
  to: number,
): boolean {
  let sawDot = false;
  let i = from;
  while (i < to) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '/' && i + 1 < to && source[i + 1] === '/') {
      i += 2;
      while (i < to && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < to && source[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < to && depth > 0) {
        if (source[i] === '/' && i + 1 < to && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && i + 1 < to && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) return false;
      continue;
    }
    if (ch === '.' && !sawDot) {
      sawDot = true;
      i++;
      continue;
    }
    return false;
  }
  return sawDot;
}
