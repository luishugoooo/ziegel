import type { CitationForm } from '@ziegel/editor/citations';
import {
  expandNoteHighlightEmbeds,
  isSkippableExcerptToken,
  markdownCitationMarkedExtension,
} from '@ziegel/editor/citations';
import { noteMathExtensions } from '@ziegel/editor/markdown';
import { escapeTypst, formatTypstCitation } from '@ziegel/editor/typst';
import {
  highlightPage,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import { Marked } from 'marked';
import { tex2typst } from 'tex2typst';

export { escapeTypst } from '@ziegel/editor/typst';

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

function decodeEntities(text: string) {
  return text.replace(
    /&(#x[\da-f]+|#\d+|[a-z]+);/gi,
    (entity, name: string) => {
      if (!name.startsWith('#')) {
        const key = name.toLowerCase();
        return Object.hasOwn(entities, key) ? entities[key] : entity;
      }
      const hex = name[1].toLowerCase() === 'x';
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point === 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
        ? '\ufffd'
        : String.fromCodePoint(point);
    },
  );
}

export function formatHighlightCitation(
  source: Pick<SourceItem, 'citekey'>,
  highlight: Pick<SourceHighlight, 'anchor'>,
  pageLabel?: string,
  form: CitationForm = 'parenthetical',
  endPageLabel?: string,
) {
  const page = highlightPage(highlight);
  return formatTypstCitation(
    source.citekey,
    form,
    page === undefined ? undefined : (pageLabel ?? String(page)),
    endPageLabel,
  );
}

export function formatQuote(
  source: Pick<SourceItem, 'citekey'>,
  highlight: SourceHighlight,
  pageLabel?: string,
  endPageLabel?: string,
) {
  const passage = escapeTypst(highlight.text.trim().replace(/\s+/g, ' '));
  const reference = formatHighlightCitation(
    source,
    highlight,
    pageLabel,
    'parenthetical',
    endPageLabel,
  );
  return `#quote[${passage}] ${reference}`;
}

let activeKnownCitekeys: ReadonlySet<string> | undefined;

const converter = new Marked({
  extensions: [
    ...noteMathExtensions((tex, raw, display) => {
      try {
        const equation = tex2typst(tex, { nonStrict: false }).trim();
        if (equation) return display ? `$ ${equation} $\n\n` : `$${equation}$`;
      } catch {
        // Preserve formulas the converter does not recognize.
      }
      const source = `#raw(${JSON.stringify(raw)}${display ? ', block: true' : ''})`;
      return display ? `${source}\n\n` : source;
    }),
    markdownCitationMarkedExtension({
      name: 'ziegel-typst-citation',
      getKnownCitekeys: () => activeKnownCitekeys,
      render(citation) {
        return citation.items
          .map((item) => {
            const locator = item.locator?.trim();
            if (citation.form === 'intext') {
              return locator
                ? `#cite(<${item.citekey}>, form: "prose", supplement: [${escapeTypst(locator)}])`
                : `#cite(<${item.citekey}>, form: "prose")`;
            }
            return locator
              ? `@${item.citekey}[${escapeTypst(locator)}]`
              : `@${item.citekey}`;
          })
          .join(' ');
      },
    }),
  ],
  renderer: {
    html: () => '',
    paragraph({ tokens }) {
      return `${this.parser.parseInline(tokens)}\n\n`;
    },
    text(token) {
      return 'tokens' in token && token.tokens
        ? this.parser.parseInline(token.tokens)
        : escapeTypst(decodeEntities(token.text));
    },
    strong({ tokens }) {
      return `*${this.parser.parseInline(tokens)}*`;
    },
    em({ tokens }) {
      return `_${this.parser.parseInline(tokens)}_`;
    },
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      const url = decodeEntities(href);
      return /^(?:https?:\/\/|mailto:)/i.test(url) && URL.canParse(url)
        ? `#link(${JSON.stringify(url)})[${text}]`
        : text;
    },
    image({ text }) {
      return escapeTypst(decodeEntities(text));
    },
    del({ tokens }) {
      return `#strike[${this.parser.parseInline(tokens)}]`;
    },
    blockquote({ tokens }) {
      const body = tokens
        .map((token) => this.parser.parse([token]).trim())
        .filter(Boolean)
        .join('\n\n');
      return `#quote[${body}]`;
    },
    codespan({ text }) {
      return `#raw(${JSON.stringify(text)})`;
    },
    code({ text, lang }) {
      const language = lang?.trim().split(/\s+/)[0];
      return `#raw(${JSON.stringify(text)}${language ? `, lang: ${JSON.stringify(language)}` : ''}, block: true)`;
    },
    list({ items, ordered }) {
      const body = items
        .map(
          (item) =>
            `${ordered ? '+' : '-'} ${this.parser.parse(item.tokens).trim().replace(/\n/g, '\n  ')}`,
        )
        .join('\n');
      return `\n${body}`;
    },
    checkbox({ checked }) {
      return checked ? '☑ ' : '☐ ';
    },
    br: () => '\n',
    hr: () => '#line(length: 100%)',
    table({ raw }) {
      return escapeTypst(raw);
    },
  },
});

export function noteExcerpts(
  markdown: string,
  highlightsById?: ReadonlyMap<string, SourceHighlight>,
  knownCitekeys?: ReadonlySet<string>,
) {
  const previous = activeKnownCitekeys;
  activeKnownCitekeys = knownCitekeys;
  try {
    return converter
      .lexer(expandNoteHighlightEmbeds(markdown, highlightsById))
      .flatMap((token) => {
        if (isSkippableExcerptToken(token)) return [];
        const insertion = converter.parser([token]).trim();
        return insertion
          ? [{ insertion, text: token.raw.trim().replace(/^> ?/gm, '') }]
          : [];
      });
  } finally {
    activeKnownCitekeys = previous;
  }
}
