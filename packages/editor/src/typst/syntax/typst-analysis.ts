import type { TypstCitationForm, TypstCitationRef } from '@ziegel/shared';
import { typstLanguage } from './typst-syntax';

export type { TypstCitationForm, TypstCitationRef };

export interface TextSpan {
  from: number;
  to: number;
  text: string;
}

export interface TypstCitationSpan extends TypstCitationRef {
  from: number;
  to: number;
}

export interface TypstWordStructure {
  bodySpans: TextSpan[];
  otherSpans: TextSpan[];
  citations: TypstCitationSpan[];
  labels: string[];
}

export interface TypstFileAnalysis {
  /** Conservative body-text word count. */
  words: number;
  /** Non-body word count (headings, captions, footnotes, tables, titles, headers/footers). */
  otherWords: number;
  /** Citation/reference candidates to resolve against project sources and document labels. */
  citations: TypstCitationRef[];
  /** Markup `<label>` definitions in this file. */
  labels: string[];
  includes: string[];
  imports: string[];
  language?: string;
}

type Range = [number, number];

const TYPST_NON_PROSE = new Set([
  'lineComment',
  'blockComment',
  'monospace',
  'string',
  'string.special',
  'url',
  'escape',
  'keyword',
  'variableName',
  'variableName.function',
  'number',
  'labelName',
  'tagName',
  'tagName_atom',
  'heading',
  'punctuation_bracket',
  'punctuation_operator',
]);

/** Functions whose readable content belongs in "other" rather than body text. */
const OTHER_FUNCTIONS = new Set([
  'heading',
  'title',
  'footnote',
  'figure',
  'figure.caption',
  'table',
  'table.header',
  'table.footer',
  'table.cell',
  'outline',
]);

/** Functions whose positional string arguments represent readable "other" text. */
const POSITIONAL_STRING_OTHER_FUNCTIONS = new Set([
  'heading',
  'title',
  'footnote',
  'figure.caption',
  'table',
  'table.header',
  'table.footer',
  'table.cell',
]);

/** Functions whose arguments & trailing content blocks are non-prose (excluded completely). */
const EXCLUDED_FUNCTIONS = new Set([
  'bibliography',
  'raw',
  'math.equation',
  'metadata',
  'label',
  'counter',
  'state',
  'query',
]);

/** Named arguments inside `#show:` template calls whose content belongs in "other". */
const TEMPLATE_OTHER_NAMED_ARGS = new Set([
  'title',
  'subtitle',
  'header',
  'footer',
  'caption',
  'author',
  'authors',
  'date',
  'affiliation',
  'affiliations',
  'institution',
  'course',
  'lecturer',
  'student-id',
  'email',
]);

/** Named arguments inside `#show:` template calls whose string value belongs in "other". */
const TEMPLATE_OTHER_STRING_ARGS = new Set(['title', 'subtitle']);

const VALID_CITE_FORMS = new Set<TypstCitationForm>([
  'normal',
  'prose',
  'author',
  'year',
  'full',
]);

function mergeRanges(ranges: Range[], max: number): Range[] {
  if (!ranges.length) return [];
  const sorted = ranges
    .map(
      ([from, to]): Range => [
        Math.max(0, Math.min(max, from)),
        Math.max(0, Math.min(max, to)),
      ],
    )
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!sorted.length) return [];
  const merged: Range[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const [from, to] = sorted[i];
    const last = merged[merged.length - 1];
    if (from <= last[1]) {
      if (to > last[1]) last[1] = to;
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

export function spansOutside(doc: string, excluded: Range[]): TextSpan[] {
  const merged = mergeRanges(excluded, doc.length);
  const spans: TextSpan[] = [];
  let cursor = 0;
  for (const [from, to] of merged) {
    if (from > cursor) {
      spans.push({ from: cursor, to: from, text: doc.slice(cursor, from) });
    }
    cursor = to;
  }
  if (cursor < doc.length) {
    spans.push({ from: cursor, to: doc.length, text: doc.slice(cursor) });
  }
  return spans;
}

function isRangeCovered(ranges: readonly Range[], pos: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [from, to] = ranges[mid];
    if (pos < from) hi = mid - 1;
    else if (pos >= to) lo = mid + 1;
    else return true;
  }
  return false;
}

function splitSpansByRanges(
  doc: string,
  spans: readonly TextSpan[],
  insideRanges: readonly Range[],
): { inside: TextSpan[]; outside: TextSpan[] } {
  if (!insideRanges.length) return { inside: [], outside: [...spans] };
  const inside: TextSpan[] = [];
  const outside: TextSpan[] = [];
  let rIdx = 0;

  for (const span of spans) {
    while (rIdx < insideRanges.length && insideRanges[rIdx][1] <= span.from) {
      rIdx++;
    }
    let cursor = span.from;
    let k = rIdx;
    while (k < insideRanges.length && insideRanges[k][0] < span.to) {
      const [rFrom, rTo] = insideRanges[k];
      if (rFrom > cursor) {
        outside.push({
          from: cursor,
          to: rFrom,
          text: doc.slice(cursor, rFrom),
        });
      }
      const overlapFrom = Math.max(cursor, rFrom);
      const overlapTo = Math.min(span.to, rTo);
      if (overlapTo > overlapFrom) {
        inside.push({
          from: overlapFrom,
          to: overlapTo,
          text: doc.slice(overlapFrom, overlapTo),
        });
      }
      cursor = overlapTo;
      if (rTo <= span.to) k++;
      else break;
    }
    if (cursor < span.to) {
      outside.push({
        from: cursor,
        to: span.to,
        text: doc.slice(cursor, span.to),
      });
    }
  }
  return { inside, outside };
}

function unquoteTypstString(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

interface TypstToken {
  name: string;
  text: string;
  from: number;
  to: number;
}

export const ESCAPED_EMAIL_RE =
  /(?<![\p{L}\p{N}._%+\\/@-])[\p{L}\p{N}](?:[\p{L}\p{N}._%+-]*[\p{L}\p{N}])?\\?@[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)+(?!(?:\.[\p{L}\p{N}])|[\p{L}\p{N}_-])/gu;

function collectTypstTokens(doc: string): {
  tokens: TypstToken[];
  excluded: Range[];
} {
  const tokens: TypstToken[] = [];
  const excluded: Range[] = [];
  typstLanguage.parser.parse(doc).iterate({
    enter(node) {
      if (node.name === 'Document' || node.from === node.to) return;
      if (TYPST_NON_PROSE.has(node.name)) excluded.push([node.from, node.to]);
      if (node.name === 'lineComment' || node.name === 'blockComment') return;
      tokens.push({
        name: node.name,
        text: doc.slice(node.from, node.to),
        from: node.from,
        to: node.to,
      });
    },
  });
  for (const m of doc.matchAll(ESCAPED_EMAIL_RE)) {
    excluded.push([m.index, m.index + m[0].length]);
  }
  return { tokens, excluded };
}

export function isCodeBracketToken(tok: TypstToken): boolean {
  return (
    tok.name === 'punctuation_bracket' || tok.name === 'punctuation_operator'
  );
}

function findMatchingCodeClose(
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

const supplementBracketToken =
  /^(?:punctuation(?:_(?:bracket|operator))?|(?:strong|emphasis)(?:_(?:strong|emphasis))*)$/;

export function findTypstSupplementClose(
  tokens: readonly TypstToken[],
  openIdx: number,
): number {
  const open = tokens[openIdx];
  if (open?.text !== '[' || !supplementBracketToken.test(open.name)) return -1;
  let depth = 1;
  for (let j = openIdx + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (!supplementBracketToken.test(tok.name)) continue;
    if (tok.text === '[') depth++;
    else if (tok.text === ']') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

interface ParsedArg {
  name?: string;
  startIdx: number;
  endIdx: number; // inclusive
  valueStartIdx: number;
  from: number;
  to: number;
}

function parseCallArguments(
  tokens: readonly TypstToken[],
  openParenIdx: number,
  closeParenIdx: number,
): ParsedArg[] {
  const args: ParsedArg[] = [];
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

function citationKey(tokens: readonly TypstToken[], arg: ParsedArg) {
  if (arg.name && arg.name !== 'key' && arg.name !== 'target') return;
  const i = arg.valueStartIdx;
  const start = tokens[i];
  if (
    i === arg.endIdx &&
    (start.name === 'tagName_atom' || start.name === 'tagName') &&
    start.text.length > 2
  )
    return { key: start.text.slice(1, -1), position: start.from + 1 };
  if (
    i + 3 === arg.endIdx &&
    start.text === 'label' &&
    tokens[i + 1].text === '(' &&
    tokens[i + 2].name === 'string' &&
    tokens[i + 3].text === ')'
  ) {
    const key = unquoteTypstString(tokens[i + 2].text);
    if (key) return { key, position: tokens[i + 2].from + 1 };
  }
}

// The editor supplies the bounded token range beginning at the opening paren.
export function citationArguments(tokens: readonly TypstToken[]) {
  if (tokens[0]?.text !== '(') return;
  const close = findMatchingCodeClose(tokens, 0, '(', ')');
  if (close < 0) return;
  const args = parseCallArguments(tokens, 0, close);
  for (const arg of args) {
    const key = citationKey(tokens, arg);
    if (key)
      return {
        ...key,
        from: arg.from,
        to: arg.to,
        supplement: args.find((arg) => arg.name === 'supplement'),
      };
  }
}

function resolveFunctionCall(
  doc: string,
  tokens: readonly TypstToken[],
  fnIdx: number,
): {
  name: string;
  callFrom: number;
  callTo: number;
  openParenIdx: number;
  closeParenIdx: number;
  trailingBlocks: Array<{ openIdx: number; closeIdx: number }>;
  lastIdx: number;
} | null {
  const fnTok = tokens[fnIdx];
  if (fnTok.name !== 'variableName.function') return null;

  const baseName = fnTok.text.startsWith('#')
    ? fnTok.text.slice(1)
    : fnTok.text;
  let name = baseName;
  let callFrom = fnTok.from;

  const prev = fnIdx > 0 ? tokens[fnIdx - 1] : undefined;
  if (
    prev &&
    prev.name === 'variableName' &&
    doc.slice(prev.to, fnTok.from) === '.'
  ) {
    const owner = prev.text.startsWith('#') ? prev.text.slice(1) : prev.text;
    name = `${owner}.${baseName}`;
    callFrom = prev.from;
  }

  let cursorIdx = fnIdx;
  let callTo = fnTok.to;
  let openParenIdx = -1;
  let closeParenIdx = -1;

  const next = tokens[fnIdx + 1];
  if (next && isCodeBracketToken(next) && next.text === '(') {
    const close = findMatchingCodeClose(tokens, fnIdx + 1, '(', ')');
    if (close !== -1) {
      openParenIdx = fnIdx + 1;
      closeParenIdx = close;
      cursorIdx = close;
      callTo = tokens[close].to;
    }
  }

  const trailingBlocks: Array<{ openIdx: number; closeIdx: number }> = [];
  while (cursorIdx + 1 < tokens.length) {
    const candidate = tokens[cursorIdx + 1];
    if (
      !isCodeBracketToken(candidate) ||
      candidate.text !== '[' ||
      candidate.from !== callTo
    ) {
      break;
    }
    const close = findMatchingCodeClose(tokens, cursorIdx + 1, '[', ']');
    if (close === -1) break;
    trailingBlocks.push({ openIdx: cursorIdx + 1, closeIdx: close });
    cursorIdx = close;
    callTo = tokens[close].to;
  }

  if (openParenIdx === -1 && trailingBlocks.length === 0) return null;

  return {
    name,
    callFrom,
    callTo,
    openParenIdx,
    closeParenIdx,
    trailingBlocks,
    lastIdx: cursorIdx,
  };
}

function countWordsInSubrange(
  doc: string,
  from: number,
  to: number,
  excluded: readonly Range[],
): number {
  if (to <= from) return 0;
  let words = 0;
  let cursor = from;
  for (const [exFrom, exTo] of excluded) {
    if (exTo <= cursor) continue;
    if (exFrom >= to) break;
    if (exFrom > cursor) {
      words += countWordsInText(doc.slice(cursor, exFrom));
    }
    cursor = Math.min(to, exTo);
  }
  if (cursor < to) {
    words += countWordsInText(doc.slice(cursor, to));
  }
  return words;
}

function pushStringSpan(target: TextSpan[], tok: TypstToken) {
  const unquoted = unquoteTypstString(tok.text);
  if (unquoted?.trim()) {
    target.push({
      from: tok.from + 1,
      to: tok.to - 1,
      text: unquoted,
    });
  }
}

function findShowRuleStatementEnd(
  doc: string,
  tokens: readonly TypstToken[],
  colonIdx: number,
): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let sawBodyToken = false;
  let end = tokens[colonIdx].to;

  for (let j = colonIdx + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    const gap = doc.slice(end, tok.from);
    if (
      sawBodyToken &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      gap.includes('\n')
    ) {
      break;
    }
    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.text === ';'
    ) {
      end = tok.to;
      break;
    }
    sawBodyToken = true;
    if (isCodeBracketToken(tok)) {
      if (tok.text === '(') parenDepth++;
      else if (tok.text === ')' && parenDepth > 0) parenDepth--;
      else if (tok.text === '[') bracketDepth++;
      else if (tok.text === ']' && bracketDepth > 0) bracketDepth--;
      else if (tok.text === '{') braceDepth++;
      else if (tok.text === '}' && braceDepth > 0) braceDepth--;
    }
    end = tok.to;
  }
  return end;
}

function extractStructureFromTokens(
  doc: string,
  tokens: readonly TypstToken[],
  baseExcluded: readonly Range[],
): TypstWordStructure {
  const mergedBaseExcluded = mergeRanges([...baseExcluded], doc.length);
  const hardExcluded: Range[] = [];
  const otherRanges: Range[] = [];
  const otherStringSpans: TextSpan[] = [];
  const citations: TypstCitationSpan[] = [];
  const labels: string[] = [];
  const seenLabels = new Set<string>();

  // Pass 1: identify structural ranges (excluded rules/calls, other-classified calls/headings, labels).
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Markup <label> definitions.
    if (tok.name === 'tagName' && tok.text.length > 2) {
      const key = tok.text.slice(1, -1);
      if (key && !seenLabels.has(key)) {
        seenLabels.add(key);
        labels.push(key);
      }
      continue;
    }

    // Line headings: `= Heading` through end of line (or enclosing `]` on same line).
    if (tok.name === 'heading') {
      const nl = doc.indexOf('\n', tok.to);
      let lineEnd = nl === -1 ? doc.length : nl;
      let depth = 0;
      for (let j = i + 1; j < tokens.length && tokens[j].from < lineEnd; j++) {
        if (!isCodeBracketToken(tokens[j])) continue;
        if (tokens[j].text === '[') depth++;
        if (tokens[j].text === ']' && depth-- === 0) {
          lineEnd = tokens[j].from;
          break;
        }
      }
      otherRanges.push([tok.from, lineEnd]);
      continue;
    }

    // `#set <fn>(...)` rules.
    if (tok.name === 'keyword' && (tok.text === '#set' || tok.text === 'set')) {
      const call = resolveFunctionCall(doc, tokens, i + 1);
      if (call && call.openParenIdx !== -1) {
        const args = parseCallArguments(
          tokens,
          call.openParenIdx,
          call.closeParenIdx,
        );
        if (call.name === 'page') {
          for (const arg of args) {
            if (arg.name === 'header' || arg.name === 'footer') {
              if (
                arg.valueStartIdx === arg.endIdx &&
                tokens[arg.valueStartIdx].name === 'string'
              ) {
                pushStringSpan(otherStringSpans, tokens[arg.valueStartIdx]);
              } else {
                otherRanges.push([arg.from, arg.to]);
              }
            } else {
              hardExcluded.push([arg.from, arg.to]);
            }
          }
        } else if (call.name === 'document') {
          for (const arg of args) {
            if (arg.name === 'title') {
              if (
                arg.valueStartIdx === arg.endIdx &&
                tokens[arg.valueStartIdx].name === 'string'
              ) {
                pushStringSpan(otherStringSpans, tokens[arg.valueStartIdx]);
              } else {
                otherRanges.push([arg.from, arg.to]);
              }
            } else {
              hardExcluded.push([arg.from, arg.to]);
            }
          }
        } else {
          hardExcluded.push([call.callFrom, call.callTo]);
        }
      }
      continue;
    }

    // `#show` rules:
    // - `#show <selector>: <replacement>` is a styling rule -> exclude replacement.
    // - `#show: template.with(title: [...], ...)` is a whole-document template -> keep body, classify metadata args.
    if (
      tok.name === 'keyword' &&
      (tok.text === '#show' || tok.text === 'show')
    ) {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.text === ':') {
        // Whole-document show rule: inspect immediate function call's named metadata args.
        // e.g. `#show: project.with(title: [My Paper], abstract: [...])`
        let parenDepth = 0;
        let bracketDepth = 0;
        let braceDepth = 0;
        for (let j = i + 2; j < tokens.length; j++) {
          const t = tokens[j];
          if (
            parenDepth === 0 &&
            bracketDepth === 0 &&
            braceDepth === 0 &&
            (t.text === ';' ||
              (j > i + 2 && doc.slice(tokens[j - 1].to, t.from).includes('\n')))
          ) {
            break;
          }
          if (
            parenDepth === 0 &&
            bracketDepth === 0 &&
            braceDepth === 0 &&
            t.name === 'variableName.function'
          ) {
            const call = resolveFunctionCall(doc, tokens, j);
            if (call) {
              if (call.openParenIdx !== -1) {
                for (const arg of parseCallArguments(
                  tokens,
                  call.openParenIdx,
                  call.closeParenIdx,
                )) {
                  if (!arg.name || !TEMPLATE_OTHER_NAMED_ARGS.has(arg.name)) {
                    continue;
                  }
                  if (
                    arg.valueStartIdx === arg.endIdx &&
                    tokens[arg.valueStartIdx].name === 'string'
                  ) {
                    if (TEMPLATE_OTHER_STRING_ARGS.has(arg.name)) {
                      pushStringSpan(
                        otherStringSpans,
                        tokens[arg.valueStartIdx],
                      );
                    }
                  } else {
                    otherRanges.push([arg.from, arg.to]);
                  }
                }
              }
              j = call.lastIdx;
              continue;
            }
          }
          if (isCodeBracketToken(t)) {
            if (t.text === '(') parenDepth++;
            else if (t.text === ')' && parenDepth > 0) parenDepth--;
            else if (t.text === '[') bracketDepth++;
            else if (t.text === ']' && bracketDepth > 0) bracketDepth--;
            else if (t.text === '{') braceDepth++;
            else if (t.text === '}' && braceDepth > 0) braceDepth--;
          }
        }
        continue;
      }

      // Selector show rule: find top-level `:` before newline at depth 0.
      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      let colonIdx = -1;
      for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j];
        if (
          parenDepth === 0 &&
          bracketDepth === 0 &&
          braceDepth === 0 &&
          doc.slice(tokens[j - 1].to, t.from).includes('\n')
        ) {
          break;
        }
        if (
          parenDepth === 0 &&
          bracketDepth === 0 &&
          braceDepth === 0 &&
          t.text === ':'
        ) {
          colonIdx = j;
          break;
        }
        if (isCodeBracketToken(t)) {
          if (t.text === '(') parenDepth++;
          else if (t.text === ')' && parenDepth > 0) parenDepth--;
          else if (t.text === '[') bracketDepth++;
          else if (t.text === ']' && bracketDepth > 0) bracketDepth--;
          else if (t.text === '{') braceDepth++;
          else if (t.text === '}' && braceDepth > 0) braceDepth--;
        }
      }
      if (colonIdx !== -1) {
        const stmtEnd = findShowRuleStatementEnd(doc, tokens, colonIdx);
        hardExcluded.push([tok.from, stmtEnd]);
      }
      continue;
    }

    // Function calls.
    if (tok.name === 'variableName.function') {
      const call = resolveFunctionCall(doc, tokens, i);
      if (!call) continue;

      if (EXCLUDED_FUNCTIONS.has(call.name)) {
        hardExcluded.push([call.callFrom, call.callTo]);
        continue;
      }

      if (OTHER_FUNCTIONS.has(call.name)) {
        otherRanges.push([call.callFrom, call.callTo]);
        if (call.openParenIdx !== -1) {
          const args = parseCallArguments(
            tokens,
            call.openParenIdx,
            call.closeParenIdx,
          );
          for (const arg of args) {
            const singleTok =
              arg.valueStartIdx === arg.endIdx
                ? tokens[arg.valueStartIdx]
                : undefined;
            if (singleTok?.name !== 'string') continue;
            if (!arg.name && POSITIONAL_STRING_OTHER_FUNCTIONS.has(call.name)) {
              pushStringSpan(otherStringSpans, singleTok);
            } else if (call.name === 'figure' && arg.name === 'caption') {
              pushStringSpan(otherStringSpans, singleTok);
            } else if (call.name === 'outline' && arg.name === 'title') {
              pushStringSpan(otherStringSpans, singleTok);
            }
          }
        }
        continue;
      }

      // `#quote(attribution: ...)[...]`: attribution is citation/other, quote body stays body text.
      if (call.name === 'quote' && call.openParenIdx !== -1) {
        const args = parseCallArguments(
          tokens,
          call.openParenIdx,
          call.closeParenIdx,
        );
        for (const arg of args) {
          if (arg.name !== 'attribution') continue;
          const singleTok =
            arg.valueStartIdx === arg.endIdx
              ? tokens[arg.valueStartIdx]
              : undefined;
          if (singleTok?.name === 'string') {
            pushStringSpan(otherStringSpans, singleTok);
          } else if (
            singleTok &&
            (singleTok.name === 'tagName_atom' || singleTok.name === 'tagName')
          ) {
            // Handled in Pass 2 as a citation.
          } else {
            otherRanges.push([arg.from, arg.to]);
          }
        }
      }
    }
  }

  const mergedHardExcluded = mergeRanges(hardExcluded, doc.length);
  const wordExcluded: Range[] = [...mergedBaseExcluded, ...mergedHardExcluded];

  // Pass 2: extract citations (`@key`, `@key[supplement]`, `#cite(...)`, `#quote(attribution: <key>)`)
  // outside hard-excluded regions, and exclude their ranges from body/other word spans.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isRangeCovered(mergedHardExcluded, tok.from)) continue;

    // `@key` or `@key[supplement]`
    if (tok.name === 'labelName' && tok.text.length > 1) {
      const key = tok.text.slice(1);
      let end = tok.to;
      let supplementWords = 0;
      const next = tokens[i + 1];
      if (next && next.text === '[' && next.from === tok.to) {
        const closeIdx = findTypstSupplementClose(tokens, i + 1);
        if (closeIdx !== -1) {
          const closeTok = tokens[closeIdx];
          end = closeTok.to;
          supplementWords = countWordsInSubrange(
            doc,
            next.to,
            closeTok.from,
            mergedBaseExcluded,
          );
          wordExcluded.push([tok.from, end]);
        }
      }
      citations.push({
        from: tok.from,
        to: end,
        key,
        kind: 'at',
        supplementWords,
      });
      continue;
    }

    // Explicit citations and references, including rewritten shorthand.
    if (tok.name === 'variableName.function') {
      const call = resolveFunctionCall(doc, tokens, i);
      if (!call || call.openParenIdx === -1) continue;

      if (call.name === 'cite' || call.name === 'ref') {
        wordExcluded.push([call.callFrom, call.callTo]);
        const args = parseCallArguments(
          tokens,
          call.openParenIdx,
          call.closeParenIdx,
        );
        let key: string | undefined;
        let form: TypstCitationForm | undefined;
        let supplementWords = 0;

        for (const arg of args) {
          const singleTok =
            arg.valueStartIdx === arg.endIdx
              ? tokens[arg.valueStartIdx]
              : undefined;
          const label = citationKey(tokens, arg);
          if (!key && label) {
            key = label.key;
          } else if (arg.name === 'form' && singleTok?.name === 'string') {
            const raw = unquoteTypstString(singleTok.text)?.trim();
            if (raw && VALID_CITE_FORMS.has(raw as TypstCitationForm)) {
              form = raw as TypstCitationForm;
            }
          } else if (arg.name === 'supplement') {
            if (singleTok?.name === 'string') {
              const raw = unquoteTypstString(singleTok.text);
              if (raw) supplementWords = countWordsInText(raw);
            } else {
              supplementWords = countWordsInSubrange(
                doc,
                arg.from,
                arg.to,
                mergedBaseExcluded,
              );
            }
          }
        }

        if (key) {
          citations.push({
            from: call.callFrom,
            to: call.callTo,
            key,
            kind: call.name,
            ...(form ? { form } : {}),
            supplementWords,
          });
        }
        continue;
      }

      // `#quote(attribution: <key>)`
      if (call.name === 'quote') {
        const args = parseCallArguments(
          tokens,
          call.openParenIdx,
          call.closeParenIdx,
        );
        for (const arg of args) {
          if (arg.name !== 'attribution') continue;
          const singleTok =
            arg.valueStartIdx === arg.endIdx
              ? tokens[arg.valueStartIdx]
              : undefined;
          if (
            singleTok &&
            (singleTok.name === 'tagName_atom' ||
              singleTok.name === 'tagName') &&
            singleTok.text.length > 2
          ) {
            citations.push({
              from: singleTok.from,
              to: singleTok.to,
              key: singleTok.text.slice(1, -1),
              kind: 'at',
              supplementWords: 0,
            });
          }
        }
      }
    }
  }

  const mergedOtherRanges = mergeRanges(otherRanges, doc.length);
  const readableSpans = spansOutside(doc, wordExcluded);
  const { inside: otherReadable, outside: bodySpans } = splitSpansByRanges(
    doc,
    readableSpans,
    mergedOtherRanges,
  );

  const filteredOtherStrings = otherStringSpans.filter(
    (span) => !isRangeCovered(mergedHardExcluded, span.from),
  );
  const otherSpans = filteredOtherStrings.length
    ? [...otherReadable, ...filteredOtherStrings].sort(
        (a, b) => a.from - b.from,
      )
    : otherReadable;

  return { bodySpans, otherSpans, citations, labels };
}

function normalizeTypstLanguageTag(
  lang: string | undefined,
  region?: string,
): string | undefined {
  if (!lang || !/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,4})?$/.test(lang)) {
    return undefined;
  }
  return region &&
    /^[a-zA-Z]{2}$/.test(region) &&
    !lang.includes('-') &&
    !lang.includes('_')
    ? `${lang.toLowerCase()}-${region.toUpperCase()}`
    : lang.replace(/_/g, '-');
}

function languageFromNamedArgs(
  tokens: readonly TypstToken[],
  openParenIdx: number,
  closeParenIdx: number,
  langKey = 'lang',
  fallbackRegion?: string,
): string | undefined {
  let lang: string | undefined;
  let region: string | undefined;
  for (const arg of parseCallArguments(tokens, openParenIdx, closeParenIdx)) {
    if (arg.valueStartIdx !== arg.endIdx) continue;
    const tok = tokens[arg.valueStartIdx];
    if (tok.name !== 'string') continue;
    const value = unquoteTypstString(tok.text);
    if (!value) continue;
    if (arg.name === langKey) lang = value;
    else if (arg.name === 'region') region = value;
  }
  return normalizeTypstLanguageTag(lang, region ?? fallbackRegion);
}

function detectTypstLanguageFromTokens(
  doc: string,
  tokens: readonly TypstToken[],
): string | undefined {
  const langVars = new Map<string, string | undefined>();
  let showLang: string | undefined;
  let nestedSetLang: string | undefined;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const kw = tokens[i];
    const atTopLevel =
      parenDepth === 0 && bracketDepth === 0 && braceDepth === 0;

    if (kw.name === 'keyword' && i < tokens.length - 2) {
      if (kw.text === '#set' || kw.text === 'set') {
        const fn = tokens[i + 1];
        const open = tokens[i + 2];
        if (
          fn.name === 'variableName.function' &&
          fn.text === 'text' &&
          open.text === '('
        ) {
          const close = findMatchingCodeClose(tokens, i + 2, '(', ')');
          if (close !== -1) {
            const explicit = languageFromNamedArgs(tokens, i + 2, close);
            if (explicit) {
              if (atTopLevel) return explicit;
              if (!nestedSetLang) nestedSetLang = explicit;
            } else {
              const args = parseCallArguments(tokens, i + 2, close);
              let literalRegion: string | undefined;
              let langVar: string | undefined;
              for (const arg of args) {
                if (arg.valueStartIdx !== arg.endIdx) continue;
                const tok = tokens[arg.valueStartIdx];
                if (arg.name === 'lang' && tok.name === 'variableName') {
                  langVar = tok.text;
                } else if (arg.name === 'region' && tok.name === 'string') {
                  literalRegion = unquoteTypstString(tok.text) ?? undefined;
                }
              }
              if (langVar && !langVars.has(langVar)) {
                langVars.set(langVar, literalRegion);
              }
            }
          }
        }
      } else if (
        atTopLevel &&
        !showLang &&
        (kw.text === '#show' || kw.text === 'show') &&
        tokens[i + 1]?.text === ':'
      ) {
        let pDepth = 0;
        let bDepth = 0;
        let cDepth = 0;
        for (let j = i + 2; j < tokens.length; j++) {
          const t = tokens[j];
          if (
            pDepth === 0 &&
            bDepth === 0 &&
            cDepth === 0 &&
            (t.text === ';' ||
              (j > i + 2 && doc.slice(tokens[j - 1].to, t.from).includes('\n')))
          ) {
            break;
          }
          if (
            pDepth === 0 &&
            bDepth === 0 &&
            cDepth === 0 &&
            t.name === 'variableName.function'
          ) {
            const call = resolveFunctionCall(doc, tokens, j);
            if (call) {
              if (call.openParenIdx !== -1) {
                showLang = languageFromNamedArgs(
                  tokens,
                  call.openParenIdx,
                  call.closeParenIdx,
                );
                if (showLang) break;
              }
              j = call.lastIdx;
              continue;
            }
          }
          if (isCodeBracketToken(t)) {
            if (t.text === '(') pDepth++;
            else if (t.text === ')' && pDepth > 0) pDepth--;
            else if (t.text === '[') bDepth++;
            else if (t.text === ']' && bDepth > 0) bDepth--;
            else if (t.text === '{') cDepth++;
            else if (t.text === '}' && cDepth > 0) cDepth--;
          }
        }
      }
    }

    if (isCodeBracketToken(kw)) {
      if (kw.text === '(') parenDepth++;
      else if (kw.text === ')' && parenDepth > 0) parenDepth--;
      else if (kw.text === '[') bracketDepth++;
      else if (kw.text === ']' && bracketDepth > 0) bracketDepth--;
      else if (kw.text === '{') braceDepth++;
      else if (kw.text === '}' && braceDepth > 0) braceDepth--;
    }
  }

  if (showLang) return showLang;
  if (nestedSetLang) return nestedSetLang;

  if (langVars.size > 0) {
    for (let i = 0; i < tokens.length - 2; i++) {
      const kw = tokens[i];
      if (kw.name !== 'keyword' || (kw.text !== '#let' && kw.text !== 'let')) {
        continue;
      }
      const fn = tokens[i + 1];
      const open = tokens[i + 2];
      if (fn.name !== 'variableName.function' || open.text !== '(') continue;
      const close = findMatchingCodeClose(tokens, i + 2, '(', ')');
      if (close === -1) continue;
      for (const [name, region] of langVars) {
        const fallback = languageFromNamedArgs(
          tokens,
          i + 2,
          close,
          name,
          region,
        );
        if (fallback) return fallback;
      }
    }
  }

  return undefined;
}

function resolvePosixPath(baseFile: string, target: string): string {
  // Leading `/` resolves against the project root (matching Tinymist `--root`).
  const parts = target.startsWith('/') ? [] : baseFile.split('/').slice(0, -1);
  for (const segment of target.replace(/^\//, '').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function extractTypstDependencies(
  filePath: string,
  tokens: readonly TypstToken[],
  knownFiles?: ReadonlySet<string>,
) {
  const includes = new Set<string>();
  const imports = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const kw = tokens[i];
    if (
      kw.name !== 'keyword' ||
      (kw.text !== '#include' &&
        kw.text !== 'include' &&
        kw.text !== '#import' &&
        kw.text !== 'import')
    ) {
      continue;
    }
    const next = tokens[i + 1];
    if (next.name !== 'string') continue;
    const raw = unquoteTypstString(next.text)?.trim();
    if (!raw || raw.startsWith('@')) continue;
    const resolved = resolvePosixPath(filePath, raw);
    if (knownFiles && !knownFiles.has(resolved)) continue;
    if (!resolved.endsWith('.typ')) continue;
    const paths = kw.text.endsWith('include') ? includes : imports;
    paths.add(resolved);
  }
  return { includes: [...includes], imports: [...imports] };
}

export function extractTypstProseSpans(doc: string): TextSpan[] {
  return spansOutside(doc, collectTypstTokens(doc).excluded);
}

export function extractTypstWordStructure(doc: string): TypstWordStructure {
  const { tokens, excluded } = collectTypstTokens(doc);
  return extractStructureFromTokens(doc, tokens, excluded);
}

const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_TOKEN_RE =
  /[\p{L}\p{N}]\p{M}*(?:['’-][\p{L}\p{N}]\p{M}*|[\p{L}\p{N}]\p{M}*)*/gu;
const segmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

export function countWordsInText(text: string): number {
  if (!text) return 0;
  if (segmenter && CJK_RE.test(text)) {
    let count = 0;
    for (const part of segmenter.segment(text)) {
      if (part.isWordLike) count++;
    }
    return count;
  }
  let count = 0;
  WORD_TOKEN_RE.lastIndex = 0;
  while (WORD_TOKEN_RE.exec(text) !== null) count++;
  return count;
}

export function extractTypstIncludes(
  filePath: string,
  doc: string,
  knownFiles?: ReadonlySet<string>,
): string[] {
  return extractTypstDependencies(
    filePath,
    collectTypstTokens(doc).tokens,
    knownFiles,
  ).includes;
}

/**
 * Single-pass Typst file analysis (body/other word counts, citation refs, labels,
 * local includes and imports, and `#set text(lang: ...)`).
 */
export function analyzeTypstFile(
  filePath: string,
  doc: string,
): TypstFileAnalysis {
  const { tokens, excluded } = collectTypstTokens(doc);
  const structure = extractStructureFromTokens(doc, tokens, excluded);
  let words = 0;
  for (const span of structure.bodySpans) {
    words += countWordsInText(span.text);
  }
  let otherWords = 0;
  for (const span of structure.otherSpans) {
    otherWords += countWordsInText(span.text);
  }
  const citations: TypstCitationRef[] = structure.citations.map(
    ({ key, kind, form, supplementWords }) => ({
      key,
      kind,
      ...(form ? { form } : {}),
      supplementWords,
    }),
  );
  return {
    words,
    otherWords,
    citations,
    labels: structure.labels,
    ...extractTypstDependencies(filePath, tokens),
    language: detectTypstLanguageFromTokens(doc, tokens),
  };
}

// Prefer explicit settings in the active file and document root. Then
// follow local imports breadth-first, including layouts shared by chapters.
export function resolveTypstDocumentLanguage(
  current: string,
  root: string,
  analyses: ReadonlyMap<string, TypstFileAnalysis>,
) {
  const paths = new Set([current, root]);
  for (const path of paths) {
    const analysis = analyses.get(path);
    if (!analysis) continue;
    if (analysis.language) return analysis.language;
    for (const module of analysis.imports) paths.add(module);
  }
}
