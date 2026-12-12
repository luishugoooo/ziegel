import { parseSourceAuthor } from '../authors.js';
import { fetchWithRetry as request } from '../http-client.js';
import { extractArxivId, extractDoi, httpUrl } from '../identifiers.js';
import {
  clean,
  isAuthor,
  list,
  record,
  result,
  yearFrom,
} from '../metadata-fields.js';
import type { MetadataLookupResult, SourceType } from '../types.js';

type Fetch = typeof globalThis.fetch;

const dataCiteTypes: Record<string, SourceType> = {
  journalarticle: 'article',
  conferencepaper: 'inproceedings',
  book: 'book',
  bookchapter: 'incollection',
  dissertation: 'phdthesis',
  preprint: 'preprint',
  report: 'techreport',
  dataset: 'dataset',
  software: 'software',
  standard: 'standard',
};

export async function resolveDataCite(
  doi: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractDoi(doi);
  if (!id) throw new Error('Invalid DOI');
  const response = await request(
    `https://api.datacite.org/dois/${encodeURIComponent(id)}`,
    fetchImpl,
    'application/json',
  );
  const work = record(record(record(await response.json()).data).attributes);
  const title = list(work.titles)
    .map((entry) => clean(record(entry).title))
    .find(Boolean);
  if (!title) throw new Error(`DataCite returned no title for ${id}`);
  const authors = list(work.creators)
    .map((entry) => {
      const creator = record(entry);
      const last = clean(creator.familyName);
      const first = clean(creator.givenName);
      const name = clean(creator.name);
      if (last)
        return first
          ? { kind: 'person' as const, first, last }
          : { kind: 'person' as const, last };
      if (creator.nameType === 'Organizational' && name)
        return { kind: 'org' as const, name: name };
      return parseSourceAuthor(name ?? first);
    })
    .filter(isAuthor);
  const tags = list(work.subjects)
    .map((entry) => clean(record(entry).subject))
    .filter((subject) => subject !== undefined);
  const abstract = list(work.descriptions)
    .map(record)
    .find((entry) => entry.descriptionType === 'Abstract');
  const container = record(work.container);
  const doiValue = extractDoi(clean(work.doi) ?? '') ?? id;
  const arxivDoi = doiValue.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
  const arxivId =
    extractArxivId(arxivDoi ?? clean(work.url) ?? '') ?? undefined;
  const type =
    clean(record(work.types).resourceTypeGeneral)?.toLowerCase() ?? '';
  const url = httpUrl(clean(work.url))?.href ?? `https://doi.org/${doiValue}`;
  const pdf = list(work.contentUrl)
    .map((entry) => httpUrl(clean(entry), url))
    .find((entry) => entry && /\.pdf$/i.test(entry.pathname));
  return result(
    {
      title,
      doi: doiValue,
      arxivId,
      url,
      type: arxivId
        ? 'preprint'
        : Object.hasOwn(dataCiteTypes, type)
          ? dataCiteTypes[type]
          : undefined,
      authors: authors.length ? authors : undefined,
      tags: tags.length ? tags : undefined,
      year: yearFrom(work.publicationYear),
      date: clean(
        list(work.dates)
          .map(record)
          .find((entry) => entry.dateType === 'Issued')?.date,
      ),
      language: clean(work.language),
      version: clean(work.version),
      publisher: clean(work.publisher) ?? clean(record(work.publisher).name),
      abstract: clean(abstract?.description),
      venue: clean(container.title),
      volume: clean(container.volume),
      issue: clean(container.issue),
      pages:
        [clean(container.firstPage), clean(container.lastPage)]
          .filter(Boolean)
          .join('--') || undefined,
    },
    'doi',
    pdf?.href ?? (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
  );
}
