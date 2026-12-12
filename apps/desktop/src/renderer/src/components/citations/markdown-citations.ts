import {
  formatHighlightBlock,
  highlightPage,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import type { TokenizerAndRendererExtension } from 'marked';
import {
  escapeMarkdownLocator,
  findMarkdownCitations,
  type KnownCitekeyLookup,
  type MarkdownCitationContext,
  type ParsedMarkdownCitation,
  PRECEDING_BLOCKED,
} from '../../../../shared/markdown-citation-syntax';
import { type CitationForm, pageLocator } from './apa';

export {
  escapeMarkdownLocator,
  findMarkdownCitations,
  inNonCitationMarkdown,
  inNonCitationTree,
  type MarkdownCitationContext,
  markdownCitationContext,
  type ParsedMarkdownCitation,
  type ParsedMarkdownCitationItem,
  unescapeMarkdownLocator,
} from '../../../../shared/markdown-citation-syntax';

export function formatPageLocator(
  page?: string,
  endPage?: string,
): string | undefined {
  const locator = pageLocator(page, endPage);
  return locator && escapeMarkdownLocator(locator);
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
