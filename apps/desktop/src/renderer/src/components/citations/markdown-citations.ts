import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import {
  formatHighlightBlock,
  highlightPage,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { Marked, type TokenizerAndRendererExtension } from 'marked';
import {
  displayMathNode,
  inlineMathNode,
} from '../../../../shared/note-math-syntax';
import type { CitationForm } from './apa';

export interface ParsedMarkdownCitationItem {
  citekey: string;
  locator?: string;
  from: number;
  to: number;
  keyFrom: number;
  keyTo: number;
}

export interface ParsedMarkdownCitation {
  from: number;
  to: number;
  form: CitationForm;
  items: ParsedMarkdownCitationItem[];
}

export interface MarkdownCitationContext {
  from: number;
  to: number;
  query: string;
  bracketed: boolean;
  inGroup: boolean;
  locator?: string;
  quoteFrom: number;
  quoteTo: number;
}

const CITEKEY_BODY = String.raw`[\p{L}\p{N}_][\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_]`;
const CITEKEY_PATTERN = new RegExp(`^(${CITEKEY_BODY})`, 'u');
const BRACKET_CITEKEY_PATTERN = /^([\p{L}\p{N}_][\p{L}\p{N}_:.+/-]*)/u;
const PRECEDING_BLOCKED = /[\p{L}\p{N}_.@]/u;
const LOCATOR_HINT =
  /^(?:pp?\.?|pages?|ch(?:ap)?\.?|sec\.?|fig\.?|table|§|¶)\s+\S/i;

const NON_CITATION_NODES = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'CodeText',
  'Autolink',
  'URL',
  'Image',
  'HTMLBlock',
  'HTMLTag',
  'Comment',
  'CommentBlock',
  inlineMathNode,
  displayMathNode,
]);

export function inNonCitationMarkdown(
  state: EditorState,
  pos: number,
): boolean {
  for (
    let node = syntaxTree(state).resolveInner(pos, 1);
    node.parent;
    node = node.parent
  ) {
    if (NON_CITATION_NODES.has(node.name)) return true;
    if (
      node.name === 'Link' &&
      (node.getChild('URL') !== null || node.getChild('LinkLabel') !== null)
    ) {
      return true;
    }
  }
  return false;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 !== 0;
}

function findUnescapedBracketClose(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '\n' || ch === '[') return -1;
    if (ch === ']') return i;
  }
  return -1;
}

export function escapeMarkdownLocator(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[\\[\]]/g, '\\$&');
}

export function unescapeMarkdownLocator(text: string): string {
  return text.replace(/\\([\\[\]])/g, '$1');
}

function findLastUnescapedBracketOpen(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === ']' && !isEscaped(text, i)) return -1;
    if (ch === '[' && !isEscaped(text, i)) {
      if (text[i - 1] === '[' || text[i - 1] === '!') return -1;
      return i;
    }
  }
  return -1;
}

function skipInlineCodeSpan(text: string, start: number): number {
  if (text[start] !== '`' || isEscaped(text, start)) return -1;
  let ticks = 1;
  while (text[start + ticks] === '`') ticks++;
  const fence = '`'.repeat(ticks);
  let pos = start + ticks;
  while (pos < text.length) {
    const found = text.indexOf(fence, pos);
    if (found < 0) return -1;
    // Must match exact backtick run length.
    if (text[found - 1] !== '`' && text[found + ticks] !== '`') {
      return found + ticks;
    }
    pos = found + 1;
  }
  return -1;
}

type KnownCitekeyLookup = ReadonlyMap<string, unknown> | ReadonlySet<string>;

function resolveNarrativeCitekey(
  tail: string,
  knownCitekeys?: KnownCitekeyLookup,
): string | null {
  const full = BRACKET_CITEKEY_PATTERN.exec(tail)?.[1];
  if (!full) return null;
  if (knownCitekeys) {
    let candidate = full;
    while (candidate.length > 0) {
      if (knownCitekeys.has(candidate)) return candidate;
      const last = candidate[candidate.length - 1];
      if (/[\p{L}\p{N}_]/u.test(last)) break;
      candidate = candidate.slice(0, -1);
    }
  }
  return CITEKEY_PATTERN.exec(full)?.[1] ?? null;
}

export function formatPageLocator(
  page?: string,
  endPage?: string,
): string | undefined {
  const start = page?.trim();
  if (!start) return undefined;
  const end = endPage?.trim();
  if (end && end !== start) {
    return `pp. ${escapeMarkdownLocator(start)}–${escapeMarkdownLocator(end)}`;
  }
  return `p. ${escapeMarkdownLocator(start)}`;
}

export function formatMarkdownCitation(
  citekey: string,
  form: CitationForm,
  page?: string,
  endPage?: string,
): string {
  const locator = formatPageLocator(page, endPage);
  if (form === 'parenthetical') {
    return locator ? `[@${citekey}, ${locator}]` : `[@${citekey}]`;
  }
  return locator ? `@${citekey} [${locator}]` : `@${citekey}`;
}

export function formatMarkdownGroupItem(
  citekey: string,
  page?: string,
  endPage?: string,
): string {
  const locator = formatPageLocator(page, endPage);
  return locator ? `@${citekey}, ${locator}` : `@${citekey}`;
}

export function formatMarkdownHighlightCitation(
  source: Pick<SourceItem, 'citekey'>,
  highlight: Pick<SourceHighlight, 'anchor'>,
  form: CitationForm = 'parenthetical',
  pageLabel?: string,
  endPageLabel?: string,
): string {
  const page = highlightPage(highlight);
  const start = page === undefined ? undefined : (pageLabel ?? String(page));
  return formatMarkdownCitation(source.citekey, form, start, endPageLabel);
}

export function escapeMarkdownInline(text: string): string {
  return text.replace(/[\\`*_~[\]<>$@]/g, '\\$&').replace(/==/g, '\\==');
}

export function formatMarkdownInlineQuote(
  source: Pick<SourceItem, 'citekey'>,
  highlight: Pick<SourceHighlight, 'anchor' | 'text'>,
  pageLabel?: string,
  endPageLabel?: string,
): string {
  const passage = escapeMarkdownInline(
    highlight.text.trim().replace(/\s+/g, ' '),
  );
  const reference = formatMarkdownHighlightCitation(
    source,
    highlight,
    'parenthetical',
    pageLabel,
    endPageLabel,
  );
  return `"${passage}" ${reference}`;
}

function parseBracketedCitation(
  text: string,
  openIndex: number,
  offset: number,
): ParsedMarkdownCitation | null {
  if (isEscaped(text, openIndex)) return null;
  if (
    openIndex > 0 &&
    (text[openIndex - 1] === '[' || text[openIndex - 1] === '!')
  ) {
    return null;
  }
  const closeIndex = findUnescapedBracketClose(text, openIndex + 1);
  if (closeIndex < 0) return null;
  const after = text[closeIndex + 1];
  if (after === '(' || after === '[' || after === ']') return null;
  const inner = text.slice(openIndex + 1, closeIndex);
  if (!inner.includes('@')) {
    return null;
  }

  const items: ParsedMarkdownCitationItem[] = [];
  let cursor = 0;
  while (cursor < inner.length) {
    while (cursor < inner.length && /[ \t]/.test(inner[cursor])) cursor++;
    if (cursor >= inner.length) break;
    if (inner[cursor] !== '@') return null;
    const atPos = cursor;
    const keyMatch = BRACKET_CITEKEY_PATTERN.exec(inner.slice(atPos + 1));
    if (!keyMatch) return null;
    const citekey = keyMatch[1];
    const keyEnd = atPos + 1 + citekey.length;
    const semi = inner.indexOf(';', keyEnd);
    const segmentEnd = semi < 0 ? inner.length : semi;
    const rawRest = inner.slice(keyEnd, segmentEnd);
    const rest = rawRest.trim();
    let locator: string | undefined;
    if (rest) {
      if (!rest.startsWith(',')) return null;
      const rawLocator = rest.slice(1).trim();
      if (!rawLocator) return null;
      locator = unescapeMarkdownLocator(rawLocator);
    }
    const itemEndLocal =
      segmentEnd - (rawRest.length - rawRest.trimEnd().length);
    items.push({
      citekey,
      ...(locator ? { locator } : {}),
      from: offset + openIndex + 1 + atPos,
      to: offset + openIndex + 1 + Math.max(keyEnd, itemEndLocal),
      keyFrom: offset + openIndex + 1 + atPos,
      keyTo: offset + openIndex + 1 + keyEnd,
    });
    cursor = semi < 0 ? inner.length : semi + 1;
  }
  if (!items.length) return null;
  return {
    from: offset + openIndex,
    to: offset + closeIndex + 1,
    form: 'parenthetical',
    items,
  };
}

function matchTrailingNarrativeLocator(
  text: string,
  start: number,
): { raw: string; unescaped: string; end: number } | null {
  const nextChar = text[start];
  const directBracket = nextChar === '[' ? start : -1;
  const spacedBracket =
    nextChar === ' ' && text[start + 1] === '[' ? start + 1 : -1;
  const bracketStart = directBracket >= 0 ? directBracket : spacedBracket;
  if (bracketStart < 0 || text[bracketStart + 1] === '[') return null;
  const closeIndex = findUnescapedBracketClose(text, bracketStart + 1);
  if (closeIndex <= bracketStart + 1) return null;
  const after = text[closeIndex + 1];
  if (after === '(' || after === '[') return null;
  const raw = text.slice(bracketStart + 1, closeIndex).trim();
  const unescaped = unescapeMarkdownLocator(raw);
  if (!unescaped || unescaped.includes('@')) return null;
  if (directBracket < 0 && !LOCATOR_HINT.test(unescaped)) return null;
  return { raw, unescaped, end: closeIndex + 1 };
}

function parseNarrativeCitation(
  text: string,
  atIndex: number,
  offset: number,
  knownCitekeys?: KnownCitekeyLookup,
): ParsedMarkdownCitation | null {
  if (isEscaped(text, atIndex)) return null;
  const prev = atIndex > 0 ? text[atIndex - 1] : '';
  if (prev && PRECEDING_BLOCKED.test(prev)) return null;
  if (prev === '[' && isEscaped(text, atIndex - 1)) return null;
  const citekey = resolveNarrativeCitekey(
    text.slice(atIndex + 1),
    knownCitekeys,
  );
  if (!citekey) return null;
  const keyEnd = atIndex + 1 + citekey.length;
  const trailing = matchTrailingNarrativeLocator(text, keyEnd);
  const end = trailing?.end ?? keyEnd;
  const locator = trailing?.unescaped;

  return {
    from: offset + atIndex,
    to: offset + end,
    form: 'intext',
    items: [
      {
        citekey,
        ...(locator ? { locator } : {}),
        from: offset + atIndex,
        to: offset + end,
        keyFrom: offset + atIndex,
        keyTo: offset + keyEnd,
      },
    ],
  };
}

/**
 * Find all Markdown citation expressions in `text`, covering both parenthetical
 * (`[@key]`, `[@key, p. 12]`, `[@a; @b]`) and narrative (`@key`, `@key [p. 12]`,
 * `@key[p. 12]`) forms.
 */
export function findMarkdownCitations(
  text: string,
  offset = 0,
  knownCitekeys?: KnownCitekeyLookup,
): ParsedMarkdownCitation[] {
  const results: ParsedMarkdownCitation[] = [];
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '`') {
      const codeEnd = skipInlineCodeSpan(text, index);
      if (codeEnd > index) {
        index = codeEnd;
        continue;
      }
    } else if (ch === '[') {
      // Skip wikilinks `[[...]]` and embeds `![[...]]` without spanning across `[` or newlines.
      if (text[index + 1] === '[' && !isEscaped(text, index)) {
        const closeWiki = text.indexOf(']]', index + 2);
        const body =
          closeWiki >= 0 ? text.slice(index + 2, closeWiki) : undefined;
        if (
          closeWiki >= 0 &&
          body !== undefined &&
          !body.includes('[') &&
          !body.includes('\n')
        ) {
          index = closeWiki + 2;
          continue;
        }
      }
      const parsed = parseBracketedCitation(text, index, offset);
      if (parsed) {
        results.push(parsed);
        index = parsed.to - offset;
        continue;
      }
      // Skip Markdown inline links `[...](...)` so `@key` inside link labels/URLs is ignored.
      if (!isEscaped(text, index)) {
        const closeBracket = findUnescapedBracketClose(text, index + 1);
        if (closeBracket > index && text[closeBracket + 1] === '(') {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket) {
            index = closeParen + 1;
            continue;
          }
        }
      }
    } else if (ch === '@') {
      const parsed = parseNarrativeCitation(text, index, offset, knownCitekeys);
      if (parsed) {
        results.push(parsed);
        index = parsed.to - offset;
        continue;
      }
    }
    index++;
  }
  return results;
}

/**
 * Detect whether the caret is inside an active `@query` citation trigger in
 * Markdown, supporting standalone `@query`, bracketed `[@query]`, and
 * multi-citation `[@first; @query]`.
 */
export function markdownCitationContext(
  state: EditorState,
): MarkdownCitationContext | null {
  if (state.readOnly) return null;
  const { head, empty } = state.selection.main;
  if (!empty) return null;
  const line = state.doc.lineAt(head);
  const prefix = state.sliceDoc(line.from, head);
  const match = /@([\p{L}\p{N}_:.+/-]*)$/u.exec(prefix);
  if (!match) return null;
  const query = match[1];
  const marker = head - query.length - 1;
  const localMarker = marker - line.from;
  if (isEscaped(line.text, localMarker)) return null;
  const prev = localMarker > 0 ? line.text[localMarker - 1] : '';
  if (prev && PRECEDING_BLOCKED.test(prev)) return null;
  if (inNonCitationMarkdown(state, marker)) return null;

  // Do not trigger inside wikilinks `[[...]]` or highlight embeds `![[...]]`.
  const beforeText = line.text.slice(0, localMarker);
  const lastDoubleOpen = beforeText.lastIndexOf('[[');
  if (
    lastDoubleOpen >= 0 &&
    !isEscaped(line.text, lastDoubleOpen) &&
    !inNonCitationMarkdown(state, line.from + lastDoubleOpen) &&
    !/[[\]]/.test(beforeText.slice(lastDoubleOpen + 2))
  ) {
    return null;
  }

  // Check if the caret sits inside a single- or multi-citation bracket `[...]`,
  // skipping any escaped `\[` / `\]` inside earlier locators such as `p. S-\[1\]`.
  const lastOpenLocal = findLastUnescapedBracketOpen(beforeText);
  const openInsideLine =
    lastOpenLocal >= 0 &&
    !inNonCitationMarkdown(state, line.from + lastOpenLocal);

  const tail = state.sliceDoc(marker + 1, line.to);
  const fullKey =
    (openInsideLine ? BRACKET_CITEKEY_PATTERN : CITEKEY_PATTERN).exec(
      tail,
    )?.[1] ?? '';
  if (query.length > fullKey.length && !/^[\p{L}\p{N}_:.+/-]+$/u.test(query)) {
    return null;
  }
  const end = marker + 1 + Math.max(query.length, fullKey.length);
  const afterKey = state.sliceDoc(end, line.to);

  if (openInsideLine) {
    const beforeInBracket = beforeText.slice(lastOpenLocal + 1);
    const closeOffset = findUnescapedBracketClose(afterKey, 0);
    const hasValidClose = closeOffset >= 0;
    const afterInBracket = hasValidClose
      ? afterKey.slice(0, closeOffset)
      : afterKey;
    const isFirstItem = beforeInBracket.trim().length === 0;
    const isLaterGroupItem =
      /^@[\p{L}\p{N}_]/u.test(beforeInBracket.trimStart()) &&
      beforeInBracket.includes(';');

    if (isFirstItem || isLaterGroupItem) {
      const hasSemicolonAfter = afterInBracket.includes(';');
      const inGroup = isLaterGroupItem || hasSemicolonAfter;
      const openDocPos = line.from + lastOpenLocal;
      const closeDocPos = hasValidClose ? end + closeOffset + 1 : end;

      if (
        inGroup ||
        (!hasValidClose && afterInBracket.trim().startsWith(','))
      ) {
        const semiOffset = afterInBracket.indexOf(';');
        const segmentEnd =
          semiOffset >= 0 ? semiOffset : hasValidClose ? closeOffset : 0;
        const segment = afterInBracket.slice(0, segmentEnd);
        const itemQuoteTo = segment.trim().startsWith(',')
          ? end + segment.trimEnd().length
          : end;
        return {
          from: marker,
          to: end,
          query,
          bracketed: true,
          inGroup: true,
          quoteFrom: marker,
          quoteTo: itemQuoteTo,
        };
      }

      let locator: string | undefined;
      if (hasValidClose) {
        const rest = afterInBracket.trim();
        if (rest.startsWith(',')) {
          const candidate = rest.slice(1).trim();
          if (candidate) locator = candidate;
        } else if (rest.length > 0) {
          // Unexpected trailing text before `]`: only replace the key itself.
          return {
            from: marker,
            to: end,
            query,
            bracketed: true,
            inGroup: true,
            quoteFrom: marker,
            quoteTo: end,
          };
        }
      }

      return {
        from: marker,
        to: end,
        query,
        bracketed: true,
        inGroup: false,
        ...(locator ? { locator } : {}),
        quoteFrom: openDocPos,
        quoteTo: closeDocPos,
      };
    }
  }

  // Standalone narrative trigger, optionally followed by a `[locator]` (e.g. `@abc [p. 12]`).
  const trailing = matchTrailingNarrativeLocator(afterKey, 0);
  const locator = trailing?.raw;
  const quoteTo = trailing ? end + trailing.end : end;

  return {
    from: marker,
    to: end,
    query,
    bracketed: false,
    inGroup: false,
    ...(locator ? { locator } : {}),
    quoteFrom: marker,
    quoteTo,
  };
}

/**
 * Compute the exact document replacement when accepting a Markdown citation
 * from the autocomplete menu, preserving any existing locator or citation group.
 */
export function applyMarkdownCitationChoice(
  ctx: MarkdownCitationContext,
  citekey: string,
  form: CitationForm,
): { from: number; to: number; insert: string } | null {
  if (ctx.inGroup) {
    if (form === 'intext') return null;
    return { from: ctx.from, to: ctx.to, insert: `@${citekey}` };
  }
  if (ctx.locator) {
    if (form === 'parenthetical') {
      return ctx.bracketed
        ? { from: ctx.from, to: ctx.to, insert: `@${citekey}` }
        : {
            from: ctx.quoteFrom,
            to: ctx.quoteTo,
            insert: `[@${citekey}, ${ctx.locator}]`,
          };
    }
    return ctx.bracketed
      ? {
          from: ctx.quoteFrom,
          to: ctx.quoteTo,
          insert: `@${citekey} [${ctx.locator}]`,
        }
      : { from: ctx.from, to: ctx.to, insert: `@${citekey}` };
  }
  return {
    from: ctx.bracketed ? ctx.quoteFrom : ctx.from,
    to: ctx.bracketed ? ctx.quoteTo : ctx.to,
    insert: formatMarkdownCitation(citekey, form),
  };
}

/**
 * Build a Marked inline extension that tokenizes known Markdown citations while
 * guarding against Markdown links, escapes, emails, and wikilinks.
 */
export function markdownCitationMarkedExtension(options: {
  name: string;
  getKnownCitekeys: () => KnownCitekeyLookup | undefined;
  render: (citation: ParsedMarkdownCitation, raw: string) => string;
}): TokenizerAndRendererExtension {
  return {
    name: options.name,
    level: 'inline',
    start(src) {
      const known = options.getKnownCitekeys();
      if (!known?.size) return undefined;
      for (const match of findMarkdownCitations(src, 0, known)) {
        if (match.items.every((item) => known.has(item.citekey))) {
          return match.from;
        }
      }
      return undefined;
    },
    tokenizer(src, tokens) {
      if (this.lexer.state.inLink) return;
      const known = options.getKnownCitekeys();
      if (!known?.size) return;
      const match = findMarkdownCitations(src, 0, known).find(
        (candidate) =>
          candidate.from === 0 &&
          candidate.items.every((item) => known.has(item.citekey)),
      );
      if (!match) return;
      const prevRaw = tokens.at(-1)?.raw ?? '';
      const prev = prevRaw ? prevRaw.slice(-1) : '';
      if (prev === '\\') return;
      if (match.form === 'intext' && prev && PRECEDING_BLOCKED.test(prev)) {
        return;
      }
      if (match.form === 'parenthetical' && (prev === '[' || prev === '!')) {
        return;
      }
      return {
        type: options.name,
        raw: src.slice(match.from, match.to),
        citation: match,
      };
    },
    renderer(token) {
      const citation = token.citation as ParsedMarkdownCitation | undefined;
      return citation ? options.render(citation, token.raw) : token.raw;
    },
  };
}

const highlightMetaPattern =
  /^\[(?:\\.|[^\]\r\n])+\]\(ziegel:\/\/source\/[^\s)]+[?&]hl=[^\s)]+\)(?: · [^\r\n]+)?\s*$/;
const ignoredExcerptTokenTypes = new Set([
  'space',
  'heading',
  'html',
  'def',
  'hr',
]);

export function isSkippableExcerptToken(token: {
  type: string;
  raw: string;
}): boolean {
  if (ignoredExcerptTokenTypes.has(token.type)) return true;
  const raw = token.raw.trim();
  return (
    !raw ||
    /^\[p\. \d+\]\(ziegel:\/\/source\//.test(raw) ||
    highlightMetaPattern.test(raw)
  );
}

const markdownLexer = new Marked({ gfm: true });

export function expandNoteHighlightEmbeds(
  markdown: string,
  highlightsById?: ReadonlyMap<string, SourceHighlight>,
): string {
  const embeds = scanHighlightEmbeds(markdown);
  if (!embeds.length) return markdown;
  const parts: string[] = [];
  let start = 0;
  for (const embed of embeds) {
    const highlight = highlightsById?.get(embed.id);
    parts.push(
      markdown.slice(start, embed.start),
      highlight ? `\n\n${formatHighlightBlock(highlight)}\n\n` : '\n\n',
    );
    start = embed.end;
  }
  return parts.join('') + markdown.slice(start);
}

/**
 * Extract Markdown excerpts from a note for insertion into another Markdown
 * note via Cite from note.
 */
export function markdownNoteExcerpts(
  markdown: string,
  highlightsById?: ReadonlyMap<string, SourceHighlight>,
): { text: string; insertion: string }[] {
  return markdownLexer
    .lexer(expandNoteHighlightEmbeds(markdown, highlightsById))
    .flatMap((token) => {
      if (isSkippableExcerptToken(token)) return [];
      const raw = token.raw.trim();
      return [
        {
          insertion: raw,
          text: raw.replace(/^> ?/gm, ''),
        },
      ];
    });
}
