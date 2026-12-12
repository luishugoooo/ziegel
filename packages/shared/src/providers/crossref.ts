import { markupText } from '../html-metadata.js';
import { fetchWithRetry as request } from '../http-client.js';
import { extractDoi, extractIsbn, httpUrl } from '../identifiers.js';
import {
  clean,
  type Data,
  isAuthor,
  list,
  record,
  result,
  withSubtitle,
  yearFrom,
} from '../metadata-fields.js';
import type {
  MetadataLookupResult,
  SourceAuthor,
  SourceType,
} from '../types.js';
import { resolveDataCite } from './datacite.js';

type Fetch = typeof globalThis.fetch;

const crossrefTypes: Record<string, SourceType> = {
  'journal-article': 'article',
  'proceedings-article': 'inproceedings',
  'book-chapter': 'incollection',
  'book-section': 'incollection',
  'reference-entry': 'incollection',
  'reference-book': 'book',
  'report-component': 'techreport',
  'report-series': 'techreport',
  standard: 'standard',
  proceedings: 'book',
  dataset: 'dataset',
  'book-part': 'incollection',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  dissertation: 'phdthesis',
  'posted-content': 'preprint',
  report: 'techreport',
  'web-content': 'webpage',
};

export async function resolveDoi(
  doi: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const { metadata, provider } = await lookupDoi(doi, fetchImpl);
  if (provider === 'crossref') metadata.source.type ??= 'misc';
  return metadata;
}

export async function lookupDoi(doi: string, fetchImpl: Fetch) {
  const id = extractDoi(doi);
  if (!id) throw new Error('Invalid DOI');
  const url =
    'https://api.crossref.org/works/' +
    id.split('/').map(encodeURIComponent).join('/');
  try {
    const response = await request(url, fetchImpl, 'application/json');
    const metadata = crossrefMetadata(
      record(record(await response.json()).message),
      id,
    );
    if (metadata) return { metadata, provider: 'crossref' as const };
  } catch {
    // DataCite also registers DOIs and can respond when Crossref is unavailable.
  }
  return {
    metadata: await resolveDataCite(id, fetchImpl),
    provider: 'datacite' as const,
  };
}

function crossrefMetadata(
  message: Data,
  id?: string,
): MetadataLookupResult | undefined {
  const title = markupText(list(message.title)[0]);
  if (!title) return;
  const doiValue = clean(message.DOI) ?? id;
  const url =
    httpUrl(clean(message.URL))?.href ??
    (doiValue ? `https://doi.org/${doiValue}` : undefined);
  const publishedParts = [
    'published-print',
    'published',
    'issued',
    'published-online',
    'created',
  ]
    .map((field) => list(list(record(message[field])['date-parts'])[0]))
    .find((parts) => yearFrom(parts[0]));
  const people = (values: unknown) =>
    list(values)
      .map((value): SourceAuthor | undefined => {
        const author = record(value);
        const last = clean(author.family);
        const first = clean(author.given);
        const literal = clean(author.name);
        if (last)
          return first
            ? { kind: 'person' as const, last, first }
            : { kind: 'person' as const, last };
        if (literal) return { kind: 'org' as const, name: literal };
        return first ? { kind: 'person' as const, last: first } : undefined;
      })
      .filter(isAuthor);
  const editors = people(message.editor);
  const authors = people(message.author);
  const translators = people(message.translator);
  const pdf = list(message.link)
    .map(record)
    .find(
      (link) =>
        clean(link['content-type'])?.toLowerCase() === 'application/pdf',
    );
  const type = clean(message.type) ?? '';
  return result(
    {
      title: withSubtitle(title, markupText(list(message.subtitle)[0])),
      type: Object.hasOwn(crossrefTypes, type)
        ? crossrefTypes[type]
        : undefined,
      doi: doiValue,
      url,
      authors: authors.length ? authors : undefined,
      editors: editors.length ? editors : undefined,
      translators: translators.length ? translators : undefined,
      issn: clean(list(message.ISSN)[0]),
      language: clean(message.language),
      edition: clean(message['edition-number']),
      place: clean(message['publisher-location']),
      year: yearFrom(publishedParts?.[0]),
      date:
        publishedParts && publishedParts.length > 1
          ? publishedParts
              .slice(0, 3)
              .map((v) => String(v).padStart(2, '0'))
              .join('-')
          : undefined,
      venue: markupText(list(message['container-title'])[0]),
      volume: clean(message.volume),
      issue: clean(message.issue),
      pages: clean(message.page),
      publisher: clean(message.publisher),
      isbn: extractIsbn(list(message.ISBN).join(' ')) ?? undefined,
      abstract: markupText(message.abstract),
    },
    'doi',
    httpUrl(clean(pdf?.URL), url)?.href,
  );
}

export async function searchCrossrefByIsbn(
  isbn: string,
  fetchImpl: Fetch = globalThis.fetch,
) {
  const id = extractIsbn(isbn);
  if (!id) throw new Error('Invalid ISBN');
  const response = await request(
    `https://api.crossref.org/works?filter=isbn:${id}&rows=5`,
    fetchImpl,
    'application/json',
  );
  return list(record(record(await response.json()).message).items)
    .map((entry) => crossrefMetadata(record(entry)))
    .filter((entry) => entry !== undefined)
    .sort(
      (a, b) =>
        Number(b.source.type === 'book') - Number(a.source.type === 'book'),
    );
}

export async function searchCrossrefByTitle(
  title: string,
  firstAuthorLast?: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult[]> {
  const query = new URLSearchParams({ 'query.title': title, rows: '5' });
  if (firstAuthorLast) query.set('query.author', firstAuthorLast);
  const response = await request(
    `https://api.crossref.org/works?${query}`,
    fetchImpl,
    'application/json',
  );
  return list(record(record(await response.json()).message).items)
    .map((entry) => crossrefMetadata(record(entry)))
    .filter((entry) => entry !== undefined);
}
