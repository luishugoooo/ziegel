import { generateCitekey } from './citekey.js';
import type { SourceAuthor, SourceItem, SourceType } from './types.js';

const exportTypes: Record<SourceType, string> = {
  article: 'article',
  inproceedings: 'inproceedings',
  book: 'book',
  incollection: 'incollection',
  phdthesis: 'phdthesis',
  mastersthesis: 'mastersthesis',
  techreport: 'techreport',
  preprint: 'unpublished',
  webpage: 'online',
  misc: 'misc',
};

const importAliases = new Map<string, SourceType>([
  ['conference', 'inproceedings'],
  ['proceedings', 'book'],
  ['inbook', 'incollection'],
  ['report', 'techreport'],
  ['thesis', 'phdthesis'],
  ['electronic', 'webpage'],
  ['www', 'webpage'],
  ['preprint', 'preprint'],
  ['webpage', 'webpage'],
  ...Object.entries(exportTypes).map(([type, entry]): [string, SourceType] => [
    entry,
    type as SourceType,
  ]),
]);

const escapes: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '&': '\\&',
  '%': '\\%',
  $: '\\$',
  '#': '\\#',
  _: '\\_',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
};

function escapeField(value: string): string {
  return value
    .replace(/[\\{}&%$#_~^]/g, (char) => escapes[char])
    .replace(/\s+/g, ' ')
    .trim();
}

function formatAuthor(author: SourceAuthor): string {
  if (author.literal) return `{${escapeField(author.literal)}}`;
  const last = escapeField(author.last);
  // Protect separators that are part of a personal name.
  const surname = /,|\band\b/i.test(last) ? `{${last}}` : last;
  const first = escapeField(author.first ?? '');
  return first
    ? `${surname}, ${/,|\band\b/i.test(first) ? `{${first}}` : first}`
    : surname;
}

export function generateBibtex(sources: SourceItem[]): string {
  const keys = new Set(
    sources.map(({ citekey }) => citekey).filter(isBibtexKey),
  );
  const entries = sources.map((source) => {
    const key = isBibtexKey(source.citekey)
      ? source.citekey
      : generateCitekey(source, keys);
    keys.add(key);
    const venueField = {
      inproceedings: 'booktitle',
      incollection: 'booktitle',
      article: 'journal',
      techreport: 'institution',
      phdthesis: 'school',
      mastersthesis: 'school',
    } as Partial<Record<SourceType, string>>;
    const venue = venueField[source.type];
    const fields: Array<[string, string | undefined]> = [
      ['title', `{${escapeField(source.title)}}`],
      ['author', source.authors.map(formatAuthor).join(' and ')],
      ['year', source.year],
      [venue ?? 'howpublished', source.venue],
      ['volume', source.volume],
      ['number', source.issue],
      ['pages', source.pages],
      ['publisher', source.publisher],
      // BibLaTeX identifier/URL fields are verbatim, including underscores and percent escapes.
      ['doi', source.doi],
      ['url', source.url],
      ['isbn', source.isbn],
      ['eprint', source.arxivId],
      ['eprinttype', source.arxivId ? 'arXiv' : undefined],
      ['abstract', source.abstract],
      ['keywords', source.tags.join(', ')],
    ];
    const body = fields.flatMap(([name, value]) => {
      if (!value?.trim()) return [];
      const formatted = ['title', 'author'].includes(name)
        ? value
        : ['doi', 'url', 'isbn', 'eprint'].includes(name)
          ? escapeVerbatim(value)
          : escapeField(value);
      return [`  ${name} = {${formatted}},`];
    });
    return [`@${exportTypes[source.type]}{${key},`, ...body, '}'].join('\n');
  });
  return entries.length ? `${entries.join('\n\n')}\n` : '';
}

function isBibtexKey(key: string): boolean {
  return /^[^\s,{}()"=#%\\]+$/.test(key);
}

function escapeVerbatim(value: string): string {
  return value.trim().replace(/[{}\\\s]/g, (char) => encodeURIComponent(char));
}

const commands: Record<string, string> = {
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  aa: 'å',
  AA: 'Å',
  o: 'ø',
  O: 'Ø',
  l: 'ł',
  L: 'Ł',
  ss: 'ß',
  i: 'ı',
  j: 'ȷ',
  textbackslash: '\\',
  textasciitilde: '~',
  textasciicircum: '^',
  LaTeX: 'LaTeX',
  TeX: 'TeX',
};
const accents: Record<string, string> = {
  "'": '\u0301',
  '`': '\u0300',
  '"': '\u0308',
  '^': '\u0302',
  '~': '\u0303',
  '=': '\u0304',
  '.': '\u0307',
  c: '\u0327',
  v: '\u030c',
  u: '\u0306',
  H: '\u030b',
  k: '\u0328',
  r: '\u030a',
  b: '\u0331',
  d: '\u0323',
};

function decodeField(value: string): string {
  return value
    .replace(
      /\\([a-zA-Z]+|[^a-zA-Z])(?:\s*\{(\\[ij]|[^{}])?\})?|(\\)|[{}~]/g,
      (
        match,
        command: string | undefined,
        grouped: string | undefined,
        _slash,
        offset: number,
      ) => {
        if (!command) return match === '~' ? ' ' : '';
        if (grouped && Object.hasOwn(accents, command)) {
          const letter =
            grouped === '\\i' ? 'i' : grouped === '\\j' ? 'j' : grouped;
          return (letter + accents[command]).normalize('NFC');
        }
        if (Object.hasOwn(commands, command))
          return commands[command] + (grouped ?? '');
        if (command.length === 1 && !/[a-z]/i.test(command))
          return command + (grouped ?? '');
        if (
          match.length === command.length + 1 &&
          value[offset + match.length] === ' '
        )
          return '';
        return grouped ?? '';
      },
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeText(value: string): string {
  // Normalize unbraced accents before removing ordinary TeX grouping.
  return decodeField(
    value.replace(
      /\\(['`"^~=.])([a-z])|\\([cvukrHbd])\s+([a-z])/gi,
      (_match, symbol, letter, word, spaced) =>
        `\\${symbol ?? word}{${letter ?? spaced}}`,
    ),
  );
}

function splitAtTopLevel(value: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === '\\') index++;
    else if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (!depth) {
      const match = separator.exec(value.slice(index));
      if (!match) continue;
      parts.push(value.slice(start, index).trim());
      start = index + match[0].length;
      index = start - 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function parseAuthors(value: string): SourceAuthor[] {
  return splitAtTopLevel(value, /^\s+and\s+/i)
    .filter(Boolean)
    .map((name) => {
      if (name.startsWith('{') && readGrouped(name, 0)?.end === name.length) {
        const literal = decodeText(name);
        return { last: literal, literal };
      }
      const parts = splitAtTopLevel(name, /^,/);
      if (parts.length > 1) {
        const last = decodeText(
          parts.length === 3 ? parts.slice(0, 2).join(', ') : parts[0],
        );
        const first = decodeText(parts.at(-1) ?? '');
        return first ? { last, first } : { last };
      }
      const words = splitAtTopLevel(name, /^\s+/);
      const particle = words.findIndex(
        (word, index) =>
          index < words.length - 1 && /^\p{Ll}/u.test(decodeText(word)),
      );
      const split = particle < 0 ? words.length - 1 : particle;
      const first = decodeText(words.slice(0, split).join(' '));
      const last = decodeText(words.slice(split).join(' '));
      return first ? { last, first } : { last };
    })
    .filter(({ last }) => Boolean(last));
}

type Token = { value: string; end: number };

function readGrouped(input: string, start: number): Token | undefined {
  const opening = input[start];
  const closing = opening === '{' ? '}' : '"';
  let depth = 0;
  for (let pos = start + 1; pos < input.length; pos++) {
    const char = input[pos];
    if (char === '\\') pos++;
    else if (char === closing && depth === 0)
      return { value: input.slice(start + 1, pos), end: pos + 1 };
    else if (char === '{') depth++;
    else if (char === '}') depth--;
  }
}

class BibtexReader {
  private pos = 0;
  private readonly macros = new Map(
    [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ].map((month) => [month.slice(0, 3).toLowerCase(), month]),
  );

  constructor(private readonly input: string) {}

  read(): Array<Partial<SourceItem>> {
    const entries: Array<Partial<SourceItem>> = [];
    const header = /%[^\r\n]*|@([a-z]+)\s*([{(])/gi;
    while (this.pos < this.input.length) {
      header.lastIndex = this.pos;
      const match = header.exec(this.input);
      if (!match) break;
      this.pos = header.lastIndex;
      if (!match[1]) continue;
      const type = match[1].toLowerCase();
      const close = match[2] === '{' ? '}' : ')';
      if (type === 'comment') {
        this.skipComment(match[2], close);
        continue;
      }
      if (type === 'preamble') {
        this.readValue();
        continue;
      }
      if (type === 'string') {
        const macro = this.readField();
        if (macro) this.macros.set(...macro);
        continue;
      }
      const key = this.consume(/[^\s,{}()]+/y);
      this.skipSpace();
      if (!key || ![',', close].includes(this.input[this.pos])) continue;
      const fields = new Map<string, string>();
      while (this.input[this.pos] === ',') {
        this.pos++;
        const field = this.readField();
        if (!field) break;
        fields.set(...field);
        this.skipSpace();
      }
      if (this.input[this.pos] === close) {
        entries.push(toSource(type, key, fields));
        this.pos++;
      }
    }
    return entries;
  }

  private skipComment(open: string, close: string): void {
    let depth = 1;
    while (depth && this.pos < this.input.length) {
      const char = this.input[this.pos++];
      if (char === open) depth++;
      else if (char === close) depth--;
    }
  }

  private consume(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.pos;
    const match = pattern.exec(this.input);
    if (match) this.pos = pattern.lastIndex;
    return match?.[0];
  }

  private skipSpace(): void {
    this.consume(/(?:\s|%[^\r\n]*)*/y);
  }

  private readField(): [string, string] | undefined {
    this.skipSpace();
    const name = this.consume(/[\w-]+/y)?.toLowerCase();
    this.skipSpace();
    if (!name || this.input[this.pos] !== '=') return;
    this.pos++;
    const value = this.readValue();
    if (value !== undefined) return [name, value];
  }

  private readValue(): string | undefined {
    let value = '';
    do {
      this.skipSpace();
      const char = this.input[this.pos];
      if (char === '{' || char === '"') {
        const token = readGrouped(this.input, this.pos);
        if (!token) return;
        this.pos = token.end;
        value += token.value;
      } else {
        const token = this.consume(/[^\s,#{}()="%@]+/y);
        if (!token) return;
        value += this.macros.get(token.toLowerCase()) ?? token;
      }
      this.skipSpace();
      if (this.input[this.pos] !== '#') return value;
      this.pos++;
    } while (this.pos < this.input.length);
  }
}

function toSource(
  type: string,
  citekey: string,
  fields: Map<string, string>,
): Partial<SourceItem> {
  const text = (...keys: string[]) => {
    for (const key of keys) {
      const raw = fields.get(key);
      if (raw) {
        const value = decodeText(raw);
        if (value) return value;
      }
    }
  };
  const verbatim = (key: string) =>
    fields
      .get(key)
      ?.trim()
      .replace(/\\([%&_#{}])/g, '$1');
  const arxivId =
    verbatim('arxivid') ??
    (text('eprinttype', 'archiveprefix')?.toLowerCase() === 'arxiv'
      ? verbatim('eprint')
      : undefined);
  const thesisType = text('type')?.toLowerCase();
  const source: Partial<SourceItem> = {
    citekey,
    type:
      arxivId && ['misc', 'unpublished', 'online'].includes(type)
        ? 'preprint'
        : type === 'thesis' && thesisType === 'mathesis'
          ? 'mastersthesis'
          : (importAliases.get(type) ?? 'misc'),
    title: text('title'),
    authors: parseAuthors(fields.get('author') ?? ''),
    year: text('year') ?? text('date')?.match(/^\d{4}/)?.[0],
    venue: text(
      'journal',
      'journaltitle',
      'booktitle',
      'institution',
      'school',
      'howpublished',
    ),
    volume: text('volume'),
    issue: text('number', 'issue'),
    pages: text('pages'),
    publisher: text('publisher'),
    doi: verbatim('doi'),
    arxivId,
    isbn: verbatim('isbn'),
    url: verbatim('url'),
    abstract: text('abstract'),
    tags: splitAtTopLevel(fields.get('keywords') ?? '', /^,/)
      .map(decodeText)
      .filter(Boolean),
  };
  for (const key of Object.keys(source) as Array<keyof SourceItem>) {
    if (source[key] === undefined) delete source[key];
  }
  return source;
}

export function parseBibtex(input: string): Array<Partial<SourceItem>> {
  return new BibtexReader(input).read();
}
