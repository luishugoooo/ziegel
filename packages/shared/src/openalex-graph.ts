import type { EnrichedWorkFact } from './citation-graph.js';
import { extractDoi, normalizeOpenAlexId } from './identifiers.js';
import { clean, type Data, list, record } from './metadata-fields.js';
import {
  fetchOpenAlexJson,
  type OpenAlexRequestOptions,
  parseOpenAlexWork,
} from './providers/openalex.js';

export { OpenAlexRateLimitError } from './http-client.js';
export type { OpenAlexRequestOptions } from './providers/openalex.js';

import {
  firstAuthorMatches,
  subtitleAwareTitleSimilarity,
} from './title-matching.js';
import type { SourceItem } from './types.js';

const OPENALEX_BASE = 'https://api.openalex.org/works';
const OPENALEX_SELECT = [
  'id',
  'doi',
  'ids',
  'title',
  'display_name',
  'publication_year',
  'type',
  'cited_by_count',
  'authorships',
  'primary_location',
  'best_oa_location',
  'biblio',
  'referenced_works',
  'related_works',
].join(',');
const OPENALEX_BATCH_SIZE = 50;
function parseOpenAlexWorkFact(
  raw: unknown,
  fetchedAt = new Date().toISOString(),
): EnrichedWorkFact | undefined {
  const parsed = parseOpenAlexWork(raw);
  if (!parsed?.openAlexId || !parsed.title) return;
  const { locations: _, pdfUrls: _pdfs, openAlexId, title, ...fields } = parsed;
  return { ...fields, openAlexId, title, fetchedAt };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

const OPENALEX_DOI_BATCH_SIZE = 25;
const OPENALEX_DOI_FILTER_MAX_CHARS = 1500;

function isOpenAlexFilterSafeDoi(doi: string): boolean {
  // Commas split filter clauses in OpenAlex, pipes split OR branches, and
  // whitespace or control characters are rejected by the API edge proxy.
  return !/[,|\s<>"{}\\^`[\]]/.test(doi);
}

function chunkDoisForFilter(dois: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;
  for (const doi of dois) {
    const entryLen = `https://doi.org/${doi}`.length + 1;
    if (
      current.length > 0 &&
      (current.length >= OPENALEX_DOI_BATCH_SIZE ||
        currentLen + entryLen > OPENALEX_DOI_FILTER_MAX_CHARS)
    ) {
      batches.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(doi);
    currentLen += entryLen;
  }
  if (current.length) batches.push(current);
  return batches;
}

function isHttp400(error: unknown): boolean {
  return (
    error instanceof Error &&
    'status' in error &&
    (error as { status?: number }).status === 400
  );
}

export async function fetchOpenAlexWorksByDois(
  dois: readonly string[],
  options: OpenAlexRequestOptions = {},
): Promise<Map<string, EnrichedWorkFact>> {
  const normalized = [
    ...new Set(
      dois
        .map((d) => extractDoi(d)?.toLowerCase())
        .filter((d): d is string => Boolean(d && isOpenAlexFilterSafeDoi(d))),
    ),
  ];
  const byDoi = new Map<string, EnrichedWorkFact>();
  const fetchedAt = new Date().toISOString();

  const runBatch = async (batch: string[]): Promise<void> => {
    const filter = batch.map((doi) => `https://doi.org/${doi}`).join('|');
    const params = new URLSearchParams({
      filter: `doi:${filter}`,
      per_page: String(batch.length),
      select: OPENALEX_SELECT,
    });
    let payload: Data;
    try {
      payload = await fetchOpenAlexJson(
        `${OPENALEX_BASE}?${params.toString()}`,
        options,
      );
    } catch (error) {
      // If a single malformed DOI slipped through and caused HTTP 400, bisect
      // the batch so valid DOIs still resolve instead of failing enrichment.
      if (isHttp400(error)) {
        if (batch.length <= 1) return;
        const mid = Math.ceil(batch.length / 2);
        await runBatch(batch.slice(0, mid));
        await runBatch(batch.slice(mid));
        return;
      }
      throw error;
    }
    for (const entry of list(payload.results)) {
      const fact = parseOpenAlexWorkFact(entry, fetchedAt);
      if (!fact) continue;
      const keys = new Set<string>();
      if (fact.doi) keys.add(fact.doi.toLowerCase());
      if (fact.arxivId) {
        keys.add(
          `10.48550/arxiv.${fact.arxivId.toLowerCase().replace(/v\d+$/i, '')}`,
        );
      }
      const bestOaDoi = extractDoi(
        clean(record(record(entry).best_oa_location).doi) ?? '',
      )?.toLowerCase();
      if (bestOaDoi) keys.add(bestOaDoi);
      for (const key of keys) {
        if (!byDoi.has(key)) byDoi.set(key, fact);
      }
    }
  };

  for (const batch of chunkDoisForFilter(normalized)) {
    await runBatch(batch);
  }
  return byDoi;
}

export async function fetchOpenAlexWorksByIds(
  openAlexIds: readonly string[],
  options: OpenAlexRequestOptions = {},
): Promise<Map<string, EnrichedWorkFact>> {
  const normalized = [
    ...new Set(
      openAlexIds
        .map((id) => normalizeOpenAlexId(id))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const byId = new Map<string, EnrichedWorkFact>();
  const fetchedAt = new Date().toISOString();
  for (const batch of chunk(normalized, OPENALEX_BATCH_SIZE)) {
    const params = new URLSearchParams({
      filter: `ids.openalex:${batch.join('|')}`,
      per_page: String(batch.length),
      select: OPENALEX_SELECT,
    });
    const payload = await fetchOpenAlexJson(
      `${OPENALEX_BASE}?${params.toString()}`,
      options,
    );
    for (const entry of list(payload.results)) {
      const fact = parseOpenAlexWorkFact(entry, fetchedAt);
      if (fact && !byId.has(fact.openAlexId)) {
        byId.set(fact.openAlexId, fact);
      }
    }
  }
  return byId;
}

export async function resolveOpenAlexWorkByMetadata(
  candidate: Pick<Partial<SourceItem>, 'title' | 'authors' | 'year'>,
  options: OpenAlexRequestOptions = {},
): Promise<EnrichedWorkFact | null> {
  const title = candidate.title
    ?.replace(/[*:,?"|()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title || title.length < 6) return null;

  const params = new URLSearchParams({
    filter: `title.search:${title}`,
    per_page: '5',
    select: OPENALEX_SELECT,
  });
  let payload: Data;
  try {
    payload = await fetchOpenAlexJson(
      `${OPENALEX_BASE}?${params.toString()}`,
      options,
    );
  } catch (error) {
    // Only treat HTTP 400 (unsupported search characters) as no-match;
    // propagate network errors, aborts, rate limits, and 5xx so callers
    // never cache transient failures as negative matches.
    if (
      error instanceof Error &&
      'status' in error &&
      (error as { status?: number }).status === 400
    ) {
      return null;
    }
    throw error;
  }

  const fetchedAt = new Date().toISOString();
  const matches: Array<{ fact: EnrichedWorkFact; sim: number }> = [];
  for (const entry of list(payload.results)) {
    const fact = parseOpenAlexWorkFact(entry, fetchedAt);
    if (!fact) continue;
    const sim = subtitleAwareTitleSimilarity(title, fact.title);
    if (sim < 0.9) continue;
    if (
      candidate.authors?.length &&
      !firstAuthorMatches(candidate.authors, fact.authors)
    ) {
      continue;
    }
    if (
      candidate.year &&
      fact.year &&
      Math.abs(Number(candidate.year) - Number(fact.year)) > 1
    ) {
      continue;
    }
    matches.push({ fact, sim });
  }
  if (!matches.length) return null;
  matches.sort(
    (a, b) =>
      b.sim - a.sim || (b.fact.citedByCount ?? 0) - (a.fact.citedByCount ?? 0),
  );
  // Reject ambiguous near-ties with different OpenAlex IDs unless the top hit
  // is overwhelmingly the canonical record (e.g. duplicate preprint entries).
  if (
    matches.length > 1 &&
    matches[0].sim - matches[1].sim < 0.03 &&
    matches[0].fact.year === matches[1].fact.year
  ) {
    const topCites = matches[0].fact.citedByCount ?? 0;
    const nextCites = matches[1].fact.citedByCount ?? 0;
    if (topCites < Math.max(10, nextCites * 3)) {
      return null;
    }
  }
  return matches[0].fact;
}

export interface ForwardCitationsResult {
  works: EnrichedWorkFact[];
  truncated: boolean;
}

/**
 * Bounded single-page forward discovery (compatible with keyless OpenAlex access).
 * Queries `cites:W1|W2|...` in batches, deduplicates returned works, and flags
 * truncation whenever OpenAlex reports more hits than returned.
 */
export async function fetchOpenAlexForwardCitations(
  seedOpenAlexIds: readonly string[],
  options: OpenAlexRequestOptions & {
    perBatchLimit?: number;
    batchSize?: number;
  } = {},
): Promise<ForwardCitationsResult> {
  const seeds = [
    ...new Set(
      seedOpenAlexIds
        .map((id) => normalizeOpenAlexId(id))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (!seeds.length) return { works: [], truncated: false };

  const batchSize = Math.max(1, Math.min(25, options.batchSize ?? 15));
  const perPage = Math.max(1, Math.min(100, options.perBatchLimit ?? 50));
  const byId = new Map<string, EnrichedWorkFact>();
  let truncated = false;
  const fetchedAt = new Date().toISOString();

  for (const batch of chunk(seeds, batchSize)) {
    const params = new URLSearchParams({
      filter: `cites:${batch.join('|')}`,
      sort: 'cited_by_count:desc',
      per_page: String(perPage),
      select: OPENALEX_SELECT,
    });
    const payload = await fetchOpenAlexJson(
      `${OPENALEX_BASE}?${params.toString()}`,
      options,
    );
    const results = list(payload.results);
    const totalCount = Number(record(payload.meta).count);
    if (Number.isFinite(totalCount) && totalCount > results.length) {
      truncated = true;
    }
    for (const entry of results) {
      const fact = parseOpenAlexWorkFact(entry, fetchedAt);
      if (fact && !byId.has(fact.openAlexId)) {
        byId.set(fact.openAlexId, fact);
      }
    }
  }
  return { works: [...byId.values()], truncated };
}
