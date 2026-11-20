import type { PdfHighlight, SourceItem } from '@maple/shared';
import { Marked } from 'marked';

export function escapeTypst(text: string) {
  return text
    .replace(/[\\[\]#@$*_<>~`]/g, '\\$&')
    .replace(/\n(?=[=+\-/])/g, '\n\\');
}

export function formatQuote(
  source: SourceItem,
  highlight: PdfHighlight,
  block: boolean,
) {
  const passage = escapeTypst(highlight.text.trim().replace(/\s+/g, ' '));
  const reference = `@${source.citekey}[p. ${highlight.page}]`;
  return block
    ? `#quote(block: true, attribution: [${reference}])[${passage}]`
    : `#quote[${passage}] ${reference}`;
}

const converter = new Marked({
  renderer: {
    html: () => '',
    paragraph({ tokens }) {
      return this.parser.parseInline(tokens);
    },
    text(token) {
      return 'tokens' in token && token.tokens
        ? this.parser.parseInline(token.tokens)
        : escapeTypst(token.text);
    },
    strong({ tokens }) {
      return `*${this.parser.parseInline(tokens)}*`;
    },
    em({ tokens }) {
      return `_${this.parser.parseInline(tokens)}_`;
    },
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
    image({ text }) {
      return escapeTypst(text);
    },
    del({ tokens }) {
      return this.parser.parseInline(tokens);
    },
    blockquote({ tokens }) {
      return `#quote[${this.parser.parse(tokens)}]`;
    },
    codespan({ text }) {
      return `#raw(${JSON.stringify(text)})`;
    },
    code({ text }) {
      return `#raw(${JSON.stringify(text)}, block: true)`;
    },
    list({ items, ordered }) {
      return items
        .map(
          (item) =>
            `${ordered ? '+' : '-'} ${this.parser.parse(item.tokens).trim().replace(/\n/g, '\n  ')}`,
        )
        .join('\n');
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

export function noteExcerpts(markdown: string) {
  return converter.lexer(markdown).flatMap((token) => {
    if (['space', 'heading', 'html', 'def', 'hr'].includes(token.type))
      return [];
    if (/^\[p\. \d+\]\(maple:\/\/source\//.test(token.raw)) return [];
    const insertion = converter.parser([token]).trim();
    return insertion
      ? [{ insertion, text: token.raw.trim().replace(/^> ?/gm, '') }]
      : [];
  });
}
