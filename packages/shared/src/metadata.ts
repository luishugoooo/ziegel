import { parseBibtex } from './bibtex.js';
import { extractMetadataFromHtml } from './html-metadata.js';
import { fetchWithRetry as request } from './http-client.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmid,
  httpUrl,
} from './identifiers.js';
import { result } from './metadata-fields.js';
import { resolveArxiv } from './providers/arxiv.js';
import { resolveDoi } from './providers/crossref.js';
import { resolvePubmed } from './providers/europepmc.js';
import { resolveIsbn } from './providers/isbn.js';
import type { MetadataLookupResult } from './types.js';

type Fetch = typeof globalThis.fetch;

export {
  consolidateMetadata,
  type MetadataConsolidationOptions,
} from './consolidate.js';
export {
  listOpenAccessPdfCandidates,
  type OpenAccessPdfOptions,
} from './open-access.js';
export { resolveArxiv } from './providers/arxiv.js';
export {
  resolveDoi,
  searchCrossrefByIsbn,
  searchCrossrefByTitle,
} from './providers/crossref.js';
export { resolveDataCite } from './providers/datacite.js';
export { resolvePubmed } from './providers/europepmc.js';
export { resolveIsbn } from './providers/isbn.js';
export { searchOpenAlexByTitle } from './providers/openalex.js';

export async function resolveUrl(
  url: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const target = httpUrl(url.trim());
  if (!target) throw new Error('Expected an HTTP or HTTPS URL');
  const response = await request(
    target.href,
    fetchImpl,
    'text/html, application/xhtml+xml',
  );
  const base = httpUrl(response.url)?.href ?? target.href;
  const extracted = extractMetadataFromHtml(await response.text(), base);
  const arxivId = extracted.source.arxivId ?? extractArxivId(target.href);
  const doi = extracted.source.doi ?? extractDoi(target.href);
  // Keep usable page metadata if one provider is unavailable.
  const resolvers: Array<() => Promise<MetadataLookupResult>> = [];
  if (arxivId) resolvers.push(() => resolveArxiv(arxivId, fetchImpl));
  if (doi) resolvers.push(() => resolveDoi(doi, fetchImpl));
  for (const resolve of resolvers) {
    try {
      const enriched = await resolve();
      return result(
        { ...extracted.source, ...enriched.source },
        enriched.resolvedFrom,
        enriched.pdfUrl ?? extracted.pdfUrl,
      );
    } catch {
      // Try the next identifier or return the extracted page.
    }
  }
  return extracted;
}

export async function resolveIdentifierOrUrl(
  input: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const text = input.trim();
  if (/@[a-z]+\s*[{(]/i.test(text) && !httpUrl(text)) {
    const entry = parseBibtex(text).find(({ source }) => source.title)?.source;
    if (entry?.title) return result({ ...entry, title: entry.title }, 'bibtex');
    throw new Error('No BibTeX entry with a title');
  }
  const arxivId = extractArxivId(text);
  if (arxivId) return resolveArxiv(arxivId, fetchImpl);
  const url = httpUrl(text);
  const doi = extractDoi(text);
  if (doi && (!url || /^(?:dx\.)?doi\.org$/.test(url.hostname)))
    return resolveDoi(doi, fetchImpl);
  const pmid = extractPmid(text);
  if (pmid) return resolvePubmed(pmid, fetchImpl);
  if (url) return resolveUrl(url.href, fetchImpl);
  const isbn = extractIsbn(text);
  if (isbn) return resolveIsbn(isbn, fetchImpl);
  throw new Error('Enter a DOI, arXiv ID, ISBN, HTTP(S) URL, or BibTeX entry');
}
