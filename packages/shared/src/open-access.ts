import { parseSourceAuthor } from './authors.js';
import { fetchWithRetry as request } from './http-client.js';
import {
  extractArxivId,
  extractDoi,
  extractPmcid,
  extractPmid,
  httpUrl,
} from './identifiers.js';
import { clean, isAuthor, list, record } from './metadata-fields.js';
import { authorSurnameOverlap, meaningfulWords } from './metadata-matching.js';
import { readArxivEntries } from './providers/arxiv.js';
import { europePmc, europePmcPdfs } from './providers/europepmc.js';
import { parseOpenAlexWork } from './providers/openalex.js';
import {
  aclAnthologyPdfUrl,
  repositoryPdfUrlFromLandingPage,
} from './site-rules.js';
import {
  firstAuthorMatches,
  isCorruptedOrPlaceholderTitle,
  subtitleAwareTitleSimilarity,
} from './title-matching.js';
import type { OpenAccessPdfCandidate, SourceItem } from './types.js';

type Fetch = typeof globalThis.fetch;
export interface OpenAccessPdfOptions {
  consolidationPdfUrl?: string;
  consolidationPdfUrls?: string[];
  skipOpenAlexLookup?: boolean;
  tried?: ReadonlySet<string>;
  signal?: AbortSignal;
}

/**
 * Lazily yields deduplicated Open Access PDF candidates for a source,
 * querying each external provider at most once and stopping as soon as the
 * caller succeeds or aborts.
 */
export async function* listOpenAccessPdfCandidates(
  source: Partial<SourceItem>,
  fetchImpl: Fetch = globalThis.fetch,
  options: OpenAccessPdfOptions = {},
): AsyncGenerator<OpenAccessPdfCandidate> {
  const seen = new Set<string>(options.tried);
  const { signal } = options;
  if (signal?.aborted) return;
  const accept = (url: string | undefined): string | undefined => {
    if (signal?.aborted) return;
    const normalized = httpUrl(url)?.href;
    if (!normalized || seen.has(normalized)) return undefined;
    seen.add(normalized);
    return normalized;
  };

  const arxivId = [source.arxivId, source.doi, source.url]
    .map((id) => extractArxivId(id ?? ''))
    .find(Boolean);
  if (arxivId) {
    const arxivPdf = accept(`https://arxiv.org/pdf/${arxivId}.pdf`);
    if (arxivPdf) {
      yield {
        url: arxivPdf,
        provider: 'arxiv',
        version: arxivId.match(/v\d+$/i)?.[0],
        identifier: arxivId,
      };
    }
  }

  const doi = extractDoi(source.doi ?? '');
  const aclPdf = accept(aclAnthologyPdfUrl(doi ?? undefined, source.url));
  if (aclPdf) {
    yield {
      url: aclPdf,
      provider: 'aclanthology',
      identifier: doi ?? source.url ?? undefined,
    };
  }

  const consolidationUrls = [
    ...(options.consolidationPdfUrl ? [options.consolidationPdfUrl] : []),
    ...(options.consolidationPdfUrls ?? []),
  ];
  for (const rawUrl of consolidationUrls) {
    const direct = accept(rawUrl);
    if (direct) {
      yield {
        url: direct,
        provider: 'consolidation',
        identifier: doi ?? arxivId ?? undefined,
      };
    }
  }

  const directSourcePdf = accept(repositoryPdfUrlFromLandingPage(source.url));
  if (directSourcePdf) {
    yield {
      url: directSourcePdf,
      provider: 'source-url',
      identifier: source.url,
    };
  }

  const pmid = extractPmid(source.pmid ?? source.url ?? '');
  const pmcid = extractPmcid(source.pmcid ?? source.url ?? '');
  let queriedEuropePmc = false;

  const queryEuropePmc = async (query: string) => {
    queriedEuropePmc = true;
    const entries = await europePmc(query, fetchImpl, signal).catch(() => []);
    const urls: string[] = [];
    for (const entry of entries) {
      for (const pdf of europePmcPdfs(entry)) {
        const next = accept(pdf);
        if (next) urls.push(next);
      }
    }
    return urls;
  };

  if (!signal?.aborted && (pmcid || pmid)) {
    const query = pmcid ? `PMCID:${pmcid}` : `EXT_ID:${pmid}`;
    for (const url of await queryEuropePmc(query)) {
      yield {
        url,
        provider: 'europepmc',
        identifier: pmcid ?? pmid ?? undefined,
      };
    }
  }

  if (!signal?.aborted && doi && !options.skipOpenAlexLookup) {
    try {
      const response = await request(
        `https://api.openalex.org/works/https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`,
        fetchImpl,
        'application/json',
        signal,
      );
      const work = parseOpenAlexWork(await response.json());
      for (const location of work?.locations ?? []) {
        const arxiv = extractArxivId(location.landingUrl ?? '');
        const acl = aclAnthologyPdfUrl(undefined, location.landingUrl);
        const candidates = [
          {
            url: location.pdfUrl,
            provider: 'openalex' as const,
            version: location.version,
            identifier: doi,
          },
          {
            url: arxiv ? `https://arxiv.org/pdf/${arxiv}.pdf` : undefined,
            provider: 'arxiv' as const,
            version: arxiv?.match(/v\d+$/i)?.[0],
            identifier: arxiv ?? undefined,
          },
          { url: acl, provider: 'aclanthology' as const, identifier: doi },
          {
            url: repositoryPdfUrlFromLandingPage(location.landingUrl),
            provider: 'openalex' as const,
            version: location.version,
            identifier: doi,
          },
        ];
        for (const candidate of candidates) {
          const url = accept(candidate.url);
          if (url) yield { ...candidate, url };
        }
      }
    } catch {
      // Europe PMC or Unpaywall can still have a full-text URL.
    }
  }

  if (!signal?.aborted && !queriedEuropePmc && doi) {
    for (const url of await queryEuropePmc(`DOI:${encodeURIComponent(doi)}`)) {
      yield {
        url,
        provider: 'europepmc',
        identifier: doi,
      };
    }
  }

  if (!signal?.aborted && doi) {
    try {
      const response = await request(
        `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=ziegel-app@users.noreply.github.com`,
        fetchImpl,
        'application/json',
        signal,
      );
      const data = record(await response.json());
      const locations = [
        record(data.best_oa_location),
        ...list(data.oa_locations).map(record),
      ];
      for (const loc of locations) {
        const pdfUrl = accept(clean(loc.url_for_pdf));
        if (pdfUrl) {
          yield {
            url: pdfUrl,
            provider: 'unpaywall',
            version: clean(loc.version),
            identifier: doi,
          };
        }
      }
    } catch {
      // Unpaywall is optional.
    }
  }

  const parsedYear = source.year ? Number(source.year) : undefined;
  const plausibleArxiv =
    !arxivId &&
    source.type !== 'book' &&
    !source.isbn &&
    (!parsedYear || !Number.isFinite(parsedYear) || parsedYear >= 1991);
  if (!signal?.aborted && plausibleArxiv && source.title) {
    const titleWords = meaningfulWords(source.title);
    if (
      titleWords.length >= 3 &&
      !isCorruptedOrPlaceholderTitle(source.title)
    ) {
      try {
        const cleanQuery = source.title
          .replace(/[^a-zA-Z0-9\s-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleanQuery) {
          const response = await request(
            `https://export.arxiv.org/api/query?search_query=ti:${encodeURIComponent(`"${cleanQuery}"`)}&max_results=3`,
            fetchImpl,
            'application/atom+xml',
            signal,
          );
          for (const rawEntry of await readArxivEntries(response)) {
            const entry = record(rawEntry);
            const entryTitle = clean(entry.title);
            const entryId = extractArxivId(clean(entry.id) ?? '');
            if (!entryTitle || !entryId) continue;
            const score = subtitleAwareTitleSimilarity(
              source.title,
              entryTitle,
            );
            if (score < 0.92) continue;
            const entryAuthors = list(entry.author)
              .map((a) => parseSourceAuthor(clean(record(a).name)))
              .filter(isAuthor);
            const authorOk =
              !source.authors?.length ||
              !entryAuthors.length ||
              firstAuthorMatches(source.authors, entryAuthors) ||
              authorSurnameOverlap(source.authors, entryAuthors) >= 2;
            if (!authorOk) continue;
            const pdf = accept(`https://arxiv.org/pdf/${entryId}.pdf`);
            if (pdf) {
              yield {
                url: pdf,
                provider: 'arxiv',
                version: entryId.match(/v\d+$/i)?.[0],
                identifier: entryId,
              };
            }
          }
        }
      } catch {
        // arXiv title lookup is best-effort.
      }
    }
  }
}
