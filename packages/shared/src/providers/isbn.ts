import { XMLParser } from 'fast-xml-parser';
import { parseSourceAuthor } from '../authors.js';
import { fetchWithRetry as request } from '../http-client.js';
import { extractIsbn, httpUrl } from '../identifiers.js';
import {
  clean,
  isAuthor,
  list,
  record,
  result,
  withSubtitle,
  yearFrom,
} from '../metadata-fields.js';
import type { MetadataLookupResult } from '../types.js';
import { searchCrossrefByIsbn } from './crossref.js';

type Fetch = typeof globalThis.fetch;
export async function resolveIsbn(
  isbn: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractIsbn(isbn);
  if (!id) throw new Error('Invalid ISBN');
  const match = await lookupIsbn(id, fetchImpl);
  if (!match) throw new Error(`No catalog record for ISBN ${id}`);
  match.metadata.source.isbn ??= id;
  return match.metadata;
}

export async function lookupIsbn(
  id: string,
  fetchImpl: Fetch,
  accept = (_: MetadataLookupResult) => true,
) {
  const responses = await Promise.allSettled([
    searchCrossrefByIsbn(id, fetchImpl),
    searchLobid(id, fetchImpl),
    openLibraryIsbn(id, fetchImpl).then((entry) => [entry]),
  ]);
  const providers = ['crossref', 'lobid', 'openlibrary'] as const;
  const matches = responses.flatMap((response, index) =>
    response.status === 'fulfilled'
      ? response.value
          .filter(accept)
          .map((metadata) => ({ metadata, provider: providers[index] }))
      : [],
  );
  const book = matches.find(({ metadata }) => metadata.source.type === 'book');
  if (book) return book;
  try {
    const metadata = (await searchK10plus(id, fetchImpl)).find(accept);
    if (metadata) return { metadata, provider: 'k10plus' as const };
  } catch {
    // Keep any compatible catalog record already available.
  }
  return matches[0];
}

async function searchLobid(id: string, fetchImpl: Fetch) {
  const response = await request(
    `https://lobid.org/resources/search?q=isbn:${id}&format=json&size=3`,
    fetchImpl,
    'application/json',
  );
  return list(record(await response.json()).member).flatMap((value) => {
    const entry = record(value);
    const title = clean(entry.title);
    if (!title) return [];
    const authors = list(entry.contribution)
      .map((value) => parseSourceAuthor(record(record(value).agent).label))
      .filter(isAuthor);
    const publication = record(list(entry.publication)[0]);
    return [
      result(
        {
          title: withSubtitle(
            title,
            clean(list(entry.otherTitleInformation)[0]),
          ),
          type: 'book',
          authors: authors.length ? authors : undefined,
          isbn: extractIsbn(list(entry.isbn).join(' ')) ?? id,
          year: yearFrom(publication.startDate),
          publisher: clean(list(publication.publishedBy)[0]),
          url: httpUrl(clean(entry.id))?.href,
        },
        'isbn',
      ),
    ];
  });
}

async function searchK10plus(id: string, fetchImpl: Fetch) {
  const response = await request(
    `https://sru.k10plus.de/opac-de-627?version=1.1&operation=searchRetrieve&query=pica.isb%3D${id}&recordSchema=mods36&maximumRecords=2`,
    fetchImpl,
    'application/xml',
  );
  const xml = await response.text();
  if (/<!DOCTYPE/i.test(xml)) return [];
  const parser = new XMLParser({
    removeNSPrefix: true,
    parseTagValue: false,
    ignoreAttributes: false,
  });
  const root = record(record(parser.parse(xml)).searchRetrieveResponse);
  return list(record(root.records).record).flatMap((value) => {
    const entry = record(record(record(value).recordData).mods);
    const heading = record(list(entry.titleInfo)[0]);
    const title = clean(heading.title);
    if (!title) return [];
    const authors = list(entry.name)
      .map((value) => {
        const parts = list(record(value).namePart);
        const last = clean(
          record(parts.find((part) => record(part)['@_type'] === 'family'))[
            '#text'
          ],
        );
        const first = clean(
          record(parts.find((part) => record(part)['@_type'] === 'given'))[
            '#text'
          ],
        );
        return last
          ? { kind: 'person' as const, last, first }
          : parseSourceAuthor(parts[0]);
      })
      .filter(isAuthor);
    const publication = record(list(entry.originInfo)[0]);
    const date = list(publication.dateIssued)[0];
    return [
      result(
        {
          title: withSubtitle(title, clean(heading.subTitle)),
          type: 'book',
          authors: authors.length ? authors : undefined,
          isbn: id,
          year: yearFrom(record(date)['#text'] ?? date),
          publisher: clean(list(publication.publisher)[0]),
        },
        'isbn',
      ),
    ];
  });
}

async function openLibraryIsbn(
  id: string,
  fetchImpl: Fetch,
): Promise<MetadataLookupResult> {
  const key = `ISBN:${id}`;
  const response = await request(
    'https://openlibrary.org/api/books?bibkeys=' +
      key +
      '&jscmd=data&format=json',
    fetchImpl,
    'application/json',
  );
  const entry = record(record(await response.json())[key]);
  const title = clean(entry.title);
  if (!title) throw new Error(`Open Library returned no record for ${id}`);
  const authors = list(entry.authors)
    .map((value) => parseSourceAuthor(record(value).name))
    .filter(isAuthor);
  const publishers = list(entry.publishers)
    .map((value) => clean(record(value).name))
    .filter(Boolean);
  const subtitle = clean(entry.subtitle);
  return result(
    {
      title: subtitle ? `${title}: ${subtitle}` : title,
      type: 'book',
      isbn: id,
      authors: authors.length ? authors : undefined,
      year: yearFrom(entry.publish_date),
      publisher: publishers.join(', ') || undefined,
      url:
        httpUrl(clean(entry.url), 'https://openlibrary.org')?.href ??
        `https://openlibrary.org/isbn/${id}`,
    },
    'isbn',
  );
}
