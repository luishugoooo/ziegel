import { parseSourceAuthor } from '../authors.js';
import { fetchWithRetry as request } from '../http-client.js';
import {
  extractArxivId,
  extractDoi,
  extractPmcid,
  extractPmid,
  httpUrl,
  normalizeOpenAlexId,
} from '../identifiers.js';
import { clean, type Data, list, record, result } from '../metadata-fields.js';
import {
  aclAnthologyPdfUrl,
  repositoryPdfUrlFromLandingPage,
} from '../site-rules.js';
import {
  firstAuthorMatches,
  subtitleAwareTitleSimilarity,
} from '../title-matching.js';
import type {
  BibliographicFields,
  MetadataLookupResult,
  SourceAuthor,
  SourceType,
} from '../types.js';

type Fetch = typeof globalThis.fetch;

export interface OpenAlexWork extends Omit<BibliographicFields, 'title'> {
  title?: string;
  authors: SourceAuthor[];
  oaPdfUrl?: string;
  pdfUrls: string[];
  locations: Array<{ pdfUrl?: string; landingUrl?: string; version?: string }>;
  citedByCount?: number;
  referencedWorkIds: string[];
  relatedWorkIds?: string[];
}

export interface OpenAlexRequestOptions {
  fetchImpl?: Fetch;
  signal?: AbortSignal;
  apiKey?: string;
}

const openAlexTypes: Record<string, SourceType> = {
  article: 'article',
  'journal-article': 'article',
  'conference-paper': 'inproceedings',
  'proceedings-article': 'inproceedings',
  preprint: 'preprint',
  'posted-content': 'preprint',
  book: 'book',
  'book-chapter': 'incollection',
  dissertation: 'phdthesis',
  report: 'techreport',
  dataset: 'dataset',
  software: 'software',
  standard: 'standard',
  patent: 'patent',
};

function openAlexAbstract(value: unknown): string | undefined {
  const words: Array<{ index: number; word: string }> = [];
  for (const [word, indices] of Object.entries(record(value))) {
    for (const index of list(indices)) {
      if (typeof index === 'number') words.push({ index, word });
    }
  }
  return clean(
    words
      .sort((a, b) => a.index - b.index)
      .map(({ word }) => word)
      .join(' '),
  );
}

export function parseOpenAlexWork(raw: unknown): OpenAlexWork | undefined {
  const work = record(raw);
  const openAlexId = normalizeOpenAlexId(clean(work.id));
  const title = clean(work.title) ?? clean(work.display_name);
  if (!Object.keys(work).length) return;

  const ids = record(work.ids);
  const doi = extractDoi(clean(work.doi) ?? clean(ids.doi) ?? '') ?? undefined;
  const pmid = extractPmid(clean(ids.pmid) ?? '') ?? undefined;
  const pmcid = extractPmcid(clean(ids.pmcid) ?? '') ?? undefined;

  const location = record(work.primary_location);
  const bestOa = record(work.best_oa_location);
  const venue = record(location.source);
  const biblio = record(work.biblio);
  const landingUrl = httpUrl(clean(location.landing_page_url))?.href;
  const bestLandingUrl = httpUrl(clean(bestOa.landing_page_url))?.href;
  const arxivId =
    extractArxivId(clean(ids.arxiv) ?? '') ??
    extractArxivId(doi ?? '') ??
    extractArxivId(bestLandingUrl ?? '') ??
    extractArxivId(landingUrl ?? '') ??
    undefined;

  const authors = list(work.authorships)
    .map((entry) =>
      parseSourceAuthor(record(record(entry).author).display_name),
    )
    .filter((author): author is SourceAuthor => author !== undefined);

  const rawType = clean(work.type) ?? '';
  const citedBy = Number(work.cited_by_count);
  const referencedWorkIds = [
    ...new Set(
      list(work.referenced_works)
        .map((item) => normalizeOpenAlexId(clean(item)))
        .filter((id): id is string => id !== undefined),
    ),
  ];
  const relatedWorkIds = [
    ...new Set(
      list(work.related_works)
        .map((item) => normalizeOpenAlexId(clean(item)))
        .filter((id): id is string => id !== undefined),
    ),
  ];

  const yearNum = Number(work.publication_year);
  const year =
    Number.isSafeInteger(yearNum) && yearNum >= 1000 && yearNum <= 2999
      ? String(yearNum)
      : undefined;

  const pages =
    [clean(biblio.first_page), clean(biblio.last_page)]
      .filter(Boolean)
      .join('--') || undefined;

  const locations = [
    bestOa,
    location,
    ...list(work.locations)
      .map(record)
      .filter((entry) => entry.is_oa !== false),
  ].map((entry) => ({
    pdfUrl: httpUrl(clean(entry.pdf_url))?.href,
    landingUrl: httpUrl(clean(entry.landing_page_url))?.href,
    version: clean(entry.version),
  }));
  const pdfUrls = [
    ...new Set(
      [
        ...locations.flatMap((entry) => [
          entry.pdfUrl,
          repositoryPdfUrlFromLandingPage(entry.landingUrl),
        ]),
        aclAnthologyPdfUrl(doi, bestLandingUrl ?? landingUrl),
      ].filter((url): url is string => url !== undefined),
    ),
  ];

  return {
    openAlexId,
    title,
    authors,
    ...(year ? { year } : {}),
    date: clean(work.publication_date),
    language: clean(work.language),
    issn: clean(venue.issn_l) ?? clean(list(venue.issn)[0]),
    ...(clean(venue.display_name) ? { venue: clean(venue.display_name) } : {}),
    ...(Object.hasOwn(openAlexTypes, rawType)
      ? { type: openAlexTypes[rawType] }
      : {}),
    ...(doi ? { doi } : {}),
    ...(arxivId ? { arxivId } : {}),
    ...(pmid ? { pmid } : {}),
    ...(pmcid ? { pmcid } : {}),
    ...(clean(biblio.volume) ? { volume: clean(biblio.volume) } : {}),
    ...(clean(biblio.issue) ? { issue: clean(biblio.issue) } : {}),
    ...(pages ? { pages } : {}),
    ...(clean(venue.host_organization_name)
      ? { publisher: clean(venue.host_organization_name) }
      : {}),
    url: landingUrl ?? (doi ? `https://doi.org/${doi}` : undefined),
    oaPdfUrl: pdfUrls[0],
    abstract: openAlexAbstract(work.abstract_inverted_index),
    locations,
    pdfUrls,
    ...(Number.isFinite(citedBy) && citedBy >= 0
      ? { citedByCount: Math.trunc(citedBy) }
      : {}),
    referencedWorkIds,
    ...(relatedWorkIds.length ? { relatedWorkIds } : {}),
  };
}

export function openAlexMetadata(
  work: unknown,
): MetadataLookupResult | undefined {
  const parsed = parseOpenAlexWork(work);
  if (!parsed?.title) return;
  const {
    title,
    authors,
    oaPdfUrl,
    pdfUrls,
    locations: _,
    referencedWorkIds: _refs,
    relatedWorkIds: _related,
    citedByCount: _count,
    ...fields
  } = parsed;
  return {
    ...result(
      { title, authors: authors.length ? authors : undefined, ...fields },
      'citation',
      oaPdfUrl,
    ),
    ...(pdfUrls.length > 1 ? { pdfUrls } : {}),
  };
}

export async function fetchOpenAlexJson(
  url: string,
  options: OpenAlexRequestOptions = {},
): Promise<Data> {
  const response = await request(
    url,
    options.fetchImpl,
    'application/json',
    options.signal,
    options.apiKey,
  );
  return record(await response.json());
}

export async function searchOpenAlexByTitle(
  title: string,
  firstAuthorLast?: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult[]> {
  const sanitized = title
    .replace(/[*:,?"|()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized) return [];
  const query = async (search: string) => {
    const response = await request(
      `https://api.openalex.org/works?${search}&per-page=5`,
      fetchImpl,
      'application/json',
    );
    return list(record(await response.json()).results).map(record);
  };
  const encoded = encodeURIComponent(sanitized);
  const results = await query(`filter=title.search:${encoded}`).catch(
    (error) => {
      if (
        !(error instanceof Error) ||
        !('status' in error) ||
        error.status !== 400
      )
        throw error;
      return [];
    },
  );
  const works = results.length ? results : await query(`search=${encoded}`);
  const author = firstAuthorLast
    ? [{ kind: 'person' as const, last: firstAuthorLast }]
    : undefined;
  return works
    .flatMap((work) => {
      const metadata = openAlexMetadata(work);
      return metadata
        ? [{ metadata, citations: Number(work.cited_by_count) || 0 }]
        : [];
    })
    .sort((left, right) => {
      const a = left.metadata.source;
      const b = right.metadata.source;
      return (
        Number(firstAuthorMatches(author, b.authors)) -
          Number(firstAuthorMatches(author, a.authors)) ||
        subtitleAwareTitleSimilarity(title, b.title) -
          subtitleAwareTitleSimilarity(title, a.title) ||
        right.citations - left.citations
      );
    })
    .map(({ metadata }) => metadata);
}
