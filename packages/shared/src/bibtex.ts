import { generateCitekey } from './citekey.js';
import { extractArxivId, extractPmcid, extractPmid } from './identifiers.js';
import {
  masterThesisPattern,
  normalizeImportedReference,
  parseExtraKeyValues,
} from './import-normalize.js';
import { publicationDate } from './metadata-fields.js';
import { normalizeImportFilePath } from './paths.js';
import type {
  ImportedReferenceEntry,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';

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
  dataset: 'dataset',
  software: 'software',
  standard: 'standard',
  patent: 'patent',
  newspaper: 'article',
  magazine: 'article',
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
  ...Object.entries(exportTypes)
    .filter(([type]) => type !== 'newspaper' && type !== 'magazine')
    .map(([type, entry]): [string, SourceType] => [entry, type as SourceType]),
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
  if (author.kind === 'org') return `{${escapeField(author.name)}}`;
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
      magazine: 'journal',
      newspaper: 'journal',
      techreport: 'institution',
      phdthesis: 'school',
      mastersthesis: 'school',
    } as Partial<Record<SourceType, string>>;
    const venue = venueField[source.type];
    const fields: Array<[string, string | undefined]> = [
      ['title', `{${escapeField(source.title)}}`],
      ['author', source.authors.map(formatAuthor).join(' and ')],
      ['editor', source.editors?.map(formatAuthor).join(' and ')],
      ['translator', source.translators?.map(formatAuthor).join(' and ')],
      [
        'entrysubtype',
        ['newspaper', 'magazine'].includes(source.type)
          ? source.type
          : undefined,
      ],
      ['date', publicationDate(source.date)],
      ['urldate', source.accessed],
      ['edition', source.edition],
      ['address', source.place],
      ['series', source.series],
      ['language', source.language],
      ['issn', source.issn],
      ['version', source.version],
      ['year', publicationDate(source.year)],
      [venue ?? 'howpublished', source.venue],
      ['volume', source.volume],
      [
        'number',
        source.number ??
          (exportTypes[source.type] === 'article' ? source.issue : undefined),
      ],
      [
        'issue',
        source.number || exportTypes[source.type] !== 'article'
          ? source.issue
          : undefined,
      ],
      ['pages', source.pages],
      ['publisher', source.publisher],
      // BibLaTeX identifier/URL fields are verbatim, including underscores and percent escapes.
      ['doi', source.doi],
      ['url', source.url],
      ['isbn', source.isbn],
      ['pmid', source.pmid],
      ['pmcid', source.pmcid],
      ['eprint', source.arxivId],
      ['eprinttype', source.arxivId ? 'arXiv' : undefined],
      ['abstract', source.abstract],
      ['keywords', source.tags.join(', ')],
    ];
    const body = fields.flatMap(([name, value]) => {
      if (!value?.trim()) return [];
      const formatted = ['title', 'author', 'editor', 'translator'].includes(
        name,
      )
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
    .map((name): SourceAuthor => {
      if (name.startsWith('{') && readGrouped(name, 0)?.end === name.length) {
        const literal = decodeText(name);
        return { kind: 'org', name: literal };
      }
      const parts = splitAtTopLevel(name, /^,/);
      if (parts.length > 1) {
        const last = decodeText(
          parts.length === 3 ? parts.slice(0, 2).join(', ') : parts[0],
        );
        const first = decodeText(parts.at(-1) ?? '');
        return first
          ? { kind: 'person', last, first }
          : { kind: 'person', last };
      }
      const words = splitAtTopLevel(name, /^\s+/);
      const particle = words.findIndex(
        (word, index) =>
          index < words.length - 1 && /^\p{Ll}/u.test(decodeText(word)),
      );
      const split = particle < 0 ? words.length - 1 : particle;
      const first = decodeText(words.slice(0, split).join(' '));
      const last = decodeText(words.slice(split).join(' '));
      return first ? { kind: 'person', last, first } : { kind: 'person', last };
    })
    .filter((author) =>
      Boolean(author.kind === 'org' ? author.name : author.last),
    );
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

  readEntries(): ImportedReferenceEntry[] {
    const entries: ImportedReferenceEntry[] = [];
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
        entries.push(toImportEntry(type, key, fields));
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

function splitUnescaped(raw: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      current += ch + raw[i + 1];
      i++;
      continue;
    }
    if (ch === delimiter) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

const bibtexAttachmentTypePattern =
  /^(?:(?:application|text|image|audio|video)\/[\w.+-]+|pdf|epub|html?|djvu|ps|txt|docx?|odt|rtf|zip|md)$/i;

function unescapeBibtexPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  // Preserve bare Windows UNC prefixes (`\\server\share`), while decoding
  // BibTeX-escaped UNC prefixes (`\\\\server\\share`) and Zotero/BBT escapes.
  let prefix = '';
  let body = trimmed;
  if (body.startsWith('\\\\\\\\')) {
    prefix = '\\\\';
    body = body.slice(4);
  } else if (/^\\\\[^\\;:{}$%&_#]/.test(body)) {
    prefix = '\\\\';
    body = body.slice(2);
  }
  const unescaped = body.replace(/\\([;:\\{}$%&_#])/g, '$1');
  return prefix + unescaped;
}

function looksLikePathStart(raw: string): boolean {
  const value = unescapeBibtexPath(raw);
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^file:\/\//i.test(value)
  );
}

function splitFileRecordParts(record: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < record.length; i++) {
    const ch = record[i];
    if (ch === '\\' && i + 1 < record.length) {
      current += ch + record[i + 1];
      i++;
      continue;
    }
    if (ch === ':') {
      // Preserve URL schemes (http://, https://, file://) and Windows drive letters (C:/, C:\).
      const isUrlScheme =
        record[i + 1] === '/' &&
        record[i + 2] === '/' &&
        /^[a-z][a-z0-9+.-]*$/i.test(current.trim());
      const isDriveLetter =
        current.trim().length === 1 &&
        /[a-zA-Z]/.test(current.trim()) &&
        (record[i + 1] === '/' || record[i + 1] === '\\');
      if (isUrlScheme || isDriveLetter) {
        current += ch;
        continue;
      }
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function normalizeAttachmentPath(raw: string): string | undefined {
  return normalizeImportFilePath(unescapeBibtexPath(raw));
}

/**
 * Parse BibTeX / Better BibTeX / JabRef `file = {...}` values into local file paths.
 */
export function parseBibtexFileField(raw: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const segment of splitUnescaped(raw, ';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    // Recognize bare URLs and file:// URIs before interpreting `:` field delimiters.
    const direct = unescapeBibtexPath(trimmed);
    if (/^https?:\/\//i.test(direct)) continue;
    let candidate: string;
    if (/^file:\/\//i.test(direct)) {
      const lastColon = trimmed.lastIndexOf(':');
      const tail =
        lastColon > 6 ? unescapeBibtexPath(trimmed.slice(lastColon + 1)) : '';
      candidate = bibtexAttachmentTypePattern.test(tail)
        ? trimmed.slice(0, lastColon)
        : trimmed;
    } else {
      const parts = splitFileRecordParts(trimmed);
      if (parts.length >= 3) {
        const lastIsType = bibtexAttachmentTypePattern.test(
          unescapeBibtexPath(parts[parts.length - 1]),
        );
        if (lastIsType && parts[0].trim() && looksLikePathStart(parts[0])) {
          // Format `path/with:colons.pdf:PDF` (no leading description)
          candidate = parts.slice(0, -1).join(':');
        } else if (lastIsType) {
          // Standard `Description:path/to/file.pdf:application/pdf` (or `:path:PDF`)
          candidate = parts.slice(1, -1).join(':');
        } else {
          // Colons inside a bare path without trailing MIME/type tag
          candidate = parts.join(':');
        }
      } else if (parts.length === 2) {
        const first = unescapeBibtexPath(parts[0]);
        const second = unescapeBibtexPath(parts[1]);
        if (bibtexAttachmentTypePattern.test(second) && first) {
          candidate = parts[0];
        } else if (
          /[\\/]|\.[a-z0-9]{2,5}$/i.test(second) &&
          !looksLikePathStart(parts[0])
        ) {
          candidate = parts[1];
        } else {
          candidate = first ? parts[0] : parts[1];
        }
      } else {
        candidate = parts[0];
      }
    }

    const cleaned = normalizeAttachmentPath(candidate);
    if (!cleaned) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      paths.push(cleaned);
    }
  }
  return paths;
}

function parseBibtexCollections(fields: Map<string, string>): string[] {
  const raw =
    fields.get('groups') ??
    fields.get('collections') ??
    fields.get('mendeley-groups');
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of splitAtTopLevel(raw, /^[,;]/)) {
    const name = decodeText(part);
    if (name && !seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

function toImportEntry(
  type: string,
  citekey: string,
  fields: Map<string, string>,
): ImportedReferenceEntry {
  const source = toSource(type, citekey, fields);
  const fileRaw = fields.get('file');
  const filePaths = fileRaw ? parseBibtexFileField(fileRaw) : [];
  const collections = parseBibtexCollections(fields);
  return {
    source,
    ...(filePaths.length ? { filePaths } : {}),
    ...(collections.length ? { collections } : {}),
  };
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
  const noteText = text('note', 'annote');
  const noteExtra = parseExtraKeyValues(noteText);
  const arxivId =
    verbatim('arxivid') ??
    (text('eprinttype', 'archiveprefix')?.toLowerCase() === 'arxiv'
      ? verbatim('eprint')
      : undefined) ??
    noteExtra.arxivId ??
    (noteText ? (extractArxivId(noteText) ?? undefined) : undefined);
  const pmid =
    verbatim('pmid') ??
    noteExtra.pmid ??
    (noteText ? (extractPmid(noteText) ?? undefined) : undefined);
  const pmcid =
    verbatim('pmcid') ??
    noteExtra.pmcid ??
    (noteText ? (extractPmcid(noteText) ?? undefined) : undefined);
  const thesisType = text('type')?.toLowerCase();
  const subtype = text('entrysubtype');
  // A journal's lone BibTeX number is its issue. Keep both when explicit.
  const journalIssue =
    ['article', 'conference', 'inproceedings'].includes(type) && !text('issue');
  const source: Partial<SourceItem> = {
    citekey,
    type:
      arxivId && ['misc', 'unpublished', 'online'].includes(type)
        ? 'preprint'
        : type === 'thesis' && masterThesisPattern.test(thesisType ?? '')
          ? 'mastersthesis'
          : type === 'article' &&
              (subtype === 'magazine' || subtype === 'newspaper')
            ? subtype
            : (importAliases.get(type) ?? 'misc'),
    title: text('title'),
    authors: parseAuthors(fields.get('author') ?? ''),
    editors: fields.has('editor')
      ? parseAuthors(fields.get('editor') ?? '')
      : undefined,
    translators: fields.has('translator')
      ? parseAuthors(fields.get('translator') ?? '')
      : undefined,
    date: text('date'),
    accessed: text('urldate'),
    edition: text('edition'),
    place: text('address', 'location'),
    series: text('series'),
    language: text('language', 'langid'),
    issn: text('issn'),
    version: text('version'),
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
    issue: journalIssue ? text('number') : text('issue'),
    number: journalIssue ? undefined : text('number'),
    pages: text('pages'),
    publisher: text('publisher'),
    doi: verbatim('doi') ?? noteExtra.doi,
    arxivId,
    pmid,
    pmcid,
    isbn: verbatim('isbn') ?? noteExtra.isbn,
    url: verbatim('url'),
    abstract: text('abstract'),
    tags: splitAtTopLevel(fields.get('keywords') ?? '', /^,/)
      .map(decodeText)
      .filter(Boolean),
  };
  return normalizeImportedReference(source);
}

export function parseBibtex(input: string): ImportedReferenceEntry[] {
  return new BibtexReader(input).readEntries();
}
