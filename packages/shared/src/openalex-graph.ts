import {
  type EnrichedWorkFact,
  normalizeOpenAlexId,
} from './citation-graph.js';
import {
  extractArxivId,
  extractDoi,
  extractPmcid,
  extractPmid,
  parseSourceAuthor,
} from './metadata.js';
import {
  firstAuthorMatches,
  subtitleAwareTitleSimilarity,
} from './title-matching.js';
import type { SourceAuthor, SourceItem, SourceType } from './types.js';

type Fetch = typeof globalThis.fetch;
type Data = Record<string, unknown>;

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
].join(',');
const OPENALEX_BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_WAIT_MS = 10_000;

export class OpenAlexRateLimitError extends Error {
  readonly kind: 'throttled' | 'daily_budget';
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    kind: 'throttled' | 'daily_budget',
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'OpenAlexRateLimitError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface OpenAlexRequestOptions {
  fetchImpl?: Fetch;
  signal?: AbortSignal;
  apiKey?: string;
}

function record(value: unknown): Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : {};
}

function list(value: unknown): unknown[] {
  return value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value
      : [value];
}

function clean(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim() || undefined
    : undefined;
}

function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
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
};

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

async function fetchOpenAlexJson(
  url: string,
  options: OpenAlexRequestOptions = {},
): Promise<Data> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { signal, apiKey } = options;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent':
      'Ziegel/0.1 (+https://github.com/luishugoooo/ziegel; mailto:support@ziegel.app)',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(url, { headers, signal: combined });
    if (response.ok) {
      return record(await response.json());
    }
    const status = response.status;
    const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
    const bodyText = await response.text().catch(() => '');

    if (status === 429) {
      const budgetExhausted =
        (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_WAIT_MS) ||
        /\b(daily|budget|quota|limit exceeded)\b/i.test(bodyText);
      if (budgetExhausted) {
        throw new OpenAlexRateLimitError(
          'OpenAlex daily request limit reached. Try again later.',
          'daily_budget',
          retryAfterMs,
        );
      }
      if (attempt < 2) {
        const wait = Math.min(
          MAX_RETRY_WAIT_MS,
          retryAfterMs ?? 300 * (attempt + 1),
        );
        await abortableSleep(wait, signal);
        continue;
      }
      throw new OpenAlexRateLimitError(
        'OpenAlex is temporarily rate-limiting requests. Try again shortly.',
        'throttled',
        retryAfterMs,
      );
    }
    if (status === 503 && attempt < 1) {
      await abortableSleep(400, signal);
      continue;
    }
    let detail = '';
    if (bodyText) {
      try {
        const parsed = record(JSON.parse(bodyText));
        const msg = clean(parsed.message) ?? clean(parsed.error);
        if (msg) detail = ` ${msg.slice(0, 200)}`;
      } catch {
        const trimmed = clean(bodyText);
        if (trimmed) detail = ` ${trimmed.slice(0, 200)}`;
      }
    }
    const error = Object.assign(
      new Error(`OpenAlex request failed (HTTP ${status}).${detail}`),
      { status, url, body: bodyText.slice(0, 500) },
    );
    throw error;
  }
  throw new Error('OpenAlex request failed after retries.');
}

export function parseOpenAlexWorkFact(
  raw: unknown,
  fetchedAt = new Date().toISOString(),
): EnrichedWorkFact | undefined {
  const work = record(raw);
  const openAlexId = normalizeOpenAlexId(clean(work.id));
  const title = clean(work.title) ?? clean(work.display_name);
  if (!openAlexId || !title) return undefined;

  const ids = record(work.ids);
  const doi = extractDoi(clean(work.doi) ?? clean(ids.doi) ?? '') ?? undefined;
  const pmid = extractPmid(clean(ids.pmid) ?? '') ?? undefined;
  const pmcid = extractPmcid(clean(ids.pmcid) ?? '') ?? undefined;

  const location = record(work.primary_location);
  const bestOa = record(work.best_oa_location);
  const venue = record(location.source);
  const biblio = record(work.biblio);
  const landingUrl = httpUrl(clean(location.landing_page_url));
  const bestLandingUrl = httpUrl(clean(bestOa.landing_page_url));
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

  const yearNum = Number(work.publication_year);
  const year =
    Number.isSafeInteger(yearNum) && yearNum >= 1000 && yearNum <= 2999
      ? String(yearNum)
      : undefined;

  const pages =
    [clean(biblio.first_page), clean(biblio.last_page)]
      .filter(Boolean)
      .join('--') || undefined;

  return {
    openAlexId,
    title,
    authors,
    ...(year ? { year } : {}),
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
    oaPdfUrl:
      httpUrl(clean(bestOa.pdf_url)) ?? httpUrl(clean(location.pdf_url)),
    ...(Number.isFinite(citedBy) && citedBy >= 0
      ? { citedByCount: Math.trunc(citedBy) }
      : {}),
    referencedWorkIds,
    fetchedAt,
  };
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
