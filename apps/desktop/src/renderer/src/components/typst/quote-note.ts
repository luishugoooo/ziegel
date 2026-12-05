import {
  formatHighlightBlock,
  highlightPage,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { Marked } from 'marked';
import { tex2typst } from 'tex2typst';
import { noteMathExtensions } from '../notes/note-math';
import { escapeTypst, formatPageCitation } from './typst-markup';

export { escapeTypst } from './typst-markup';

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
) {
  const page = highlightPage(highlight);
  return formatPageCitation(
    source.citekey,
    page === undefined ? undefined : (pageLabel ?? String(page)),
  );
}

export function formatQuote(
  source: Pick<SourceItem, 'citekey'>,
  highlight: SourceHighlight,
  block: boolean,
  pageLabel?: string,
) {
  const passage = escapeTypst(highlight.text.trim().replace(/\s+/g, ' '));
  const reference = formatHighlightCitation(source, highlight, pageLabel);
  return block
    ? `#quote(block: true, attribution: [${reference}])[${passage}]`
    : `#quote[${passage}] ${reference}`;
}

const converter = new Marked({
  extensions: noteMathExtensions((tex, raw, display) => {
    try {
      const equation = tex2typst(tex, { nonStrict: false }).trim();
      if (equation) return display ? `$ ${equation} $\n\n` : `$${equation}$`;
    } catch {
      // Preserve formulas the converter does not recognize.
    }
    const source = `#raw(${JSON.stringify(raw)}${display ? ', block: true' : ''})`;
    return display ? `${source}\n\n` : source;
  }),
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

const highlightMetaPattern =
  /^\[(?:\\.|[^\]\r\n])+\]\(ziegel:\/\/source\/[^\s)]+[?&]hl=[^\s)]+\)(?: · [^\r\n]+)?\s*$/;

function expandNoteEmbeds(
  markdown: string,
  highlightsById?: ReadonlyMap<string, SourceHighlight>,
) {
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

export function noteExcerpts(
  markdown: string,
  highlightsById?: ReadonlyMap<string, SourceHighlight>,
) {
  return converter
    .lexer(expandNoteEmbeds(markdown, highlightsById))
    .flatMap((token) => {
      if (['space', 'heading', 'html', 'def', 'hr'].includes(token.type))
        return [];
      if (
        /^\[p\. \d+\]\(ziegel:\/\/source\//.test(token.raw) ||
        highlightMetaPattern.test(token.raw)
      )
        return [];
      const insertion = converter.parser([token]).trim();
      return insertion
        ? [{ insertion, text: token.raw.trim().replace(/^> ?/gm, '') }]
        : [];
    });
}
