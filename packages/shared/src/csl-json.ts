import {
  type DefaultTreeAdapterTypes,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';
import { parseSourceAuthor } from './authors.js';
import { isValidCitekey } from './citekey.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
} from './identifiers.js';
import {
  masterThesisPattern,
  normalizeImportedReference,
  parseExtraKeyValues,
} from './import-normalize.js';
import { dateFromParts } from './metadata-fields.js';
import type {
  ImportedReferenceEntry,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';

const cslTypes = new Map<string, SourceType>([
  ['article', 'article'],
  ['article-journal', 'article'],
  ['article-magazine', 'magazine'],
  ['article-newspaper', 'newspaper'],
  ['dataset', 'dataset'],
  ['software', 'software'],
  ['patent', 'patent'],
  ['review', 'article'],
  ['review-book', 'article'],
  ['paper-conference', 'inproceedings'],
  ['book', 'book'],
  ['classic', 'book'],
  ['collection', 'book'],
  ['periodical', 'book'],
  ['chapter', 'incollection'],
  ['entry', 'incollection'],
  ['entry-dictionary', 'incollection'],
  ['entry-encyclopedia', 'incollection'],
  ['thesis', 'phdthesis'],
  ['report', 'techreport'],
  ['standard', 'standard'],
  ['legislation', 'techreport'],
  ['bill', 'techreport'],
  ['treaty', 'techreport'],
  ['manuscript', 'preprint'],
  ['preprint', 'preprint'],
  ['webpage', 'webpage'],
  ['post', 'webpage'],
  ['post-weblog', 'webpage'],
]);

type CslRecord = Record<string, unknown>;

function asRecord(value: unknown): CslRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as CslRecord)
    : undefined;
}

function extractText(node: DefaultTreeAdapterTypes.Node): string {
  if (tree.isTextNode(node)) return tree.getTextNodeContent(node);
  return 'childNodes' in node ? node.childNodes.map(extractText).join('') : '';
}

function cleanText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const decoded =
    value.includes('<') || value.includes('&')
      ? extractText(parseFragment(value))
      : value;
  const cleaned = decoded.replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

function cleanVerbatim(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseCslAuthor(value: unknown): SourceAuthor | undefined {
  if (typeof value === 'string') return parseSourceAuthor(value);
  const entry = asRecord(value);
  if (!entry) return undefined;
  const literal = cleanText(entry.literal);
  if (literal) return { kind: 'org', name: literal };
  const family = cleanText(entry.family);
  const nonDropping = cleanText(entry['non-dropping-particle']);
  const dropping = cleanText(entry['dropping-particle']);
  const given = cleanText(entry.given);
  const suffix = cleanText(entry.suffix);
  const lastParts = [nonDropping, family].filter(Boolean);
  let last = lastParts.join(' ');
  if (suffix && last) last = `${last}, ${suffix}`;
  const firstParts = [given, dropping].filter(Boolean);
  const first = firstParts.join(' ') || undefined;
  if (!last && first) return { kind: 'person', last: first };
  if (!last) return undefined;
  return first ? { kind: 'person', first, last } : { kind: 'person', last };
}

function parseSignedYear(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value !== 0) {
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d{1,4}$/.test(trimmed) && Number(trimmed) !== 0) {
      return String(Number(trimmed));
    }
  }
  return undefined;
}

function parseCslYear(value: unknown): string | undefined {
  const date = asRecord(value);
  if (!date) {
    return (
      parseSignedYear(value) ?? cleanText(value)?.match(/\b(\d{4})\b/)?.[1]
    );
  }
  const parts = date['date-parts'];
  if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0) {
    const year = parseSignedYear(parts[0][0]);
    if (year) return year;
  }
  return (
    cleanText(date.raw)?.match(/(?:^|[^0-9])(-?\d{4})\b/)?.[1] ??
    cleanText(date.literal)?.match(/(?:^|[^0-9])(-?\d{4})\b/)?.[1]
  );
}

function parseCslTags(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.map((item) => cleanText(item)).filter(Boolean)
    : typeof value === 'string'
      ? value
          .split(/[,;\n]/)
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of raw) {
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  return tags;
}

function cslItemToEntry(value: unknown): ImportedReferenceEntry | undefined {
  const item = asRecord(value);
  if (!item) return undefined;
  const title = cleanText(item.title);
  if (!title) return undefined;

  const rawType = cleanVerbatim(item.type)?.toLowerCase() ?? '';
  const genre = cleanText(item.genre);
  let type: SourceType = cslTypes.get(rawType) ?? 'misc';
  if (rawType === 'article' && genre === 'Preprint') type = 'preprint';
  if (
    rawType === 'thesis' &&
    genre &&
    masterThesisPattern.test(genre.replaceAll('’', "'"))
  )
    type = 'mastersthesis';

  const rawAuthors = Array.isArray(item.author) ? item.author : [];
  const authors = rawAuthors
    .map(parseCslAuthor)
    .filter((author): author is SourceAuthor => author !== undefined);

  const noteSource =
    typeof item.note === 'string'
      ? item.note
      : typeof item.extra === 'string'
        ? item.extra
        : undefined;
  const extra = parseExtraKeyValues(noteSource);

  const year = parseCslYear(item.issued);
  const venue =
    cleanText(item['container-title']) ??
    cleanText(item['container-title-short']) ??
    cleanText(item['event-title']) ??
    cleanText(item.event) ??
    (type === 'phdthesis' || type === 'mastersthesis' || type === 'techreport'
      ? cleanText(item.publisher)
      : undefined);
  const volume = cleanText(item.volume);
  const issue = cleanText(item.issue);
  const pages = cleanText(item.page);
  const publisher = cleanText(item.publisher);
  const url = cleanVerbatim(item.URL ?? item.url);

  const rawDoi = cleanVerbatim(item.DOI ?? item.doi);
  const doi =
    (rawDoi ? (extractDoi(rawDoi) ?? rawDoi) : undefined) ??
    extra.doi ??
    (url ? (extractDoi(url) ?? undefined) : undefined);

  const rawIsbn = cleanVerbatim(item.ISBN ?? item.isbn);
  const isbn =
    (rawIsbn ? (extractIsbn(rawIsbn) ?? rawIsbn) : undefined) ?? extra.isbn;

  const rawPmid = cleanVerbatim(item.PMID ?? item.pmid);
  const pmid =
    (rawPmid ? (extractPmid(rawPmid) ?? rawPmid) : undefined) ?? extra.pmid;

  const rawPmcid = cleanVerbatim(item.PMCID ?? item.pmcid);
  const pmcid =
    (rawPmcid ? (extractPmcid(rawPmcid) ?? rawPmcid) : undefined) ??
    extra.pmcid;

  const arxivId =
    extra.arxivId ??
    (doi ? extractArxivId(doi) : null) ??
    (url ? extractArxivId(url) : null) ??
    undefined;

  if (arxivId && (type === 'misc' || type === 'webpage')) type = 'preprint';

  const abstract =
    typeof item.abstract === 'string' && item.abstract.trim()
      ? item.abstract.trim()
      : undefined;

  const tags = parseCslTags(item.keyword ?? item.keywords);

  const rawId = cleanVerbatim(item.id);
  const rawCitationKey = cleanVerbatim(item['citation-key']);
  const citekey =
    (extra.citationKey && isValidCitekey(extra.citationKey)
      ? extra.citationKey
      : undefined) ??
    (rawCitationKey && isValidCitekey(rawCitationKey)
      ? rawCitationKey
      : undefined) ??
    (rawId && isValidCitekey(rawId) ? rawId : undefined);

  const source: Partial<SourceItem> = {
    ...(citekey ? { citekey } : {}),
    type,
    title,
    authors,
    editors: Array.isArray(item.editor)
      ? item.editor.map(parseCslAuthor).filter((a) => a !== undefined)
      : undefined,
    translators: Array.isArray(item.translator)
      ? item.translator.map(parseCslAuthor).filter((a) => a !== undefined)
      : undefined,
    date: cslDateString(item.issued, false),
    accessed: cslDateString(item.accessed, true),
    edition: cleanText(item.edition),
    place: cleanText(item['publisher-place']),
    series: cleanText(item['collection-title']),
    language: cleanText(item.language),
    issn: cleanText(item.ISSN),
    version: cleanText(item.version),
    number: cleanText(item.number),
    ...(year ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(volume ? { volume } : {}),
    ...(issue ? { issue } : {}),
    ...(pages ? { pages } : {}),
    ...(publisher ? { publisher } : {}),
    ...(doi ? { doi } : {}),
    ...(arxivId ? { arxivId } : {}),
    ...(pmid ? { pmid } : {}),
    ...(pmcid ? { pmcid } : {}),
    ...(isbn ? { isbn } : {}),
    ...(url ? { url } : {}),
    ...(abstract ? { abstract } : {}),
    tags,
  };

  return { source: normalizeImportedReference(source) };
}

export function parseCslJson(input: string): ImportedReferenceEntry[] {
  const trimmed = input.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid CSL-JSON file.');
  }
  const items = Array.isArray(parsed)
    ? parsed
    : asRecord(parsed) && Array.isArray((parsed as CslRecord).items)
      ? ((parsed as CslRecord).items as unknown[])
      : asRecord(parsed)
        ? [parsed]
        : null;
  if (!items) {
    throw new Error('CSL-JSON must be an array of items or an item object.');
  }
  return items
    .map(cslItemToEntry)
    .filter((entry): entry is ImportedReferenceEntry => entry !== undefined);
}

function cslDateString(value: unknown, includeYear: boolean) {
  const record = asRecord(value);
  const raw = cleanText(record?.raw ?? record?.literal ?? value);
  if (
    raw &&
    /^\d{4}(-\d{2}){0,2}$/.test(raw) &&
    (includeYear || raw.length > 4)
  )
    return raw;
  const parts = record?.['date-parts'];
  if (Array.isArray(parts) && Array.isArray(parts[0]))
    return dateFromParts(parts[0], includeYear);
}

function cslDate(value?: string) {
  if (!value) return;
  return /^\d{4}(-\d{1,2}){0,2}$/.test(value)
    ? { 'date-parts': [value.split('-').map(Number)] }
    : { literal: value };
}
function cslPeople(people?: SourceAuthor[]) {
  return people?.length
    ? people.map((person) =>
        person.kind === 'org'
          ? { literal: person.name }
          : { family: person.last, given: person.first },
      )
    : undefined;
}
const exportTypes: Record<SourceType, string> = {
  article: 'article-journal',
  magazine: 'article-magazine',
  newspaper: 'article-newspaper',
  book: 'book',
  incollection: 'chapter',
  inproceedings: 'paper-conference',
  phdthesis: 'thesis',
  mastersthesis: 'thesis',
  techreport: 'report',
  preprint: 'article',
  webpage: 'webpage',
  dataset: 'dataset',
  software: 'software',
  patent: 'patent',
  standard: 'standard',
  misc: 'document',
};

export function toCslItem(source: SourceItem) {
  const thesis =
    source.type === 'mastersthesis'
      ? 'Master’s thesis'
      : source.type === 'phdthesis'
        ? 'Doctoral dissertation'
        : undefined;
  return {
    id: source.citekey,
    type: exportTypes[source.type],
    title: source.title,
    author: cslPeople(source.authors),
    editor: cslPeople(source.editors),
    translator: cslPeople(source.translators),
    issued: cslDate(source.date || source.year),
    accessed: cslDate(source.accessed),
    genre: thesis ?? (source.type === 'preprint' ? 'Preprint' : undefined),
    'container-title':
      (thesis || source.type === 'techreport') &&
      (!source.publisher || source.publisher === source.venue)
        ? undefined
        : source.venue,
    'collection-title': source.series,
    'publisher-place': source.place,
    publisher:
      source.publisher ??
      (thesis || source.type === 'techreport' ? source.venue : undefined),
    volume: source.volume,
    issue: source.issue,
    page: source.pages?.replaceAll('--', '-'),
    number: source.number,
    edition: source.edition,
    version: source.version,
    language: source.language,
    DOI: source.doi,
    URL: source.url,
    ISBN: source.isbn,
    ISSN: source.issn,
    PMID: source.pmid,
    PMCID: source.pmcid,
    abstract: source.abstract,
    keyword: source.tags.join(', ') || undefined,
    note: source.arxivId ? `arXiv: ${source.arxivId}` : undefined,
  };
}
