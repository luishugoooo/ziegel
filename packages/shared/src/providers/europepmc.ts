import { parseSourceAuthor } from '../authors.js';
import { markupText } from '../html-metadata.js';
import { fetchWithRetry as request } from '../http-client.js';
import {
  extractDoi,
  extractPmcid,
  extractPmid,
  httpUrl,
} from '../identifiers.js';
import {
  clean,
  type Data,
  isAuthor,
  list,
  record,
  result,
  yearFrom,
} from '../metadata-fields.js';

type Fetch = typeof globalThis.fetch;
export async function europePmc(
  query: string,
  fetchImpl: Fetch,
  signal?: AbortSignal,
): Promise<Data[]> {
  const response = await request(
    `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${query}&format=json&resultType=core`,
    fetchImpl,
    'application/json',
    signal,
  );
  return list(record(record(await response.json()).resultList).result).map(
    record,
  );
}

export function europePmcPdfs(entry: Data): string[] {
  return list(record(entry.fullTextUrlList).fullTextUrl)
    .map(record)
    .filter(
      (url) =>
        /^pdf$/i.test(clean(url.documentStyle) ?? '') &&
        !/subscription|paid|restricted/i.test(clean(url.availability) ?? ''),
    )
    .map((url) => httpUrl(clean(url.url))?.href)
    .filter((href): href is string => Boolean(href));
}

function europePmcPdf(entry: Data): string | undefined {
  return europePmcPdfs(entry)[0];
}

export async function resolvePubmed(
  pmid: string,
  fetchImpl: Fetch = globalThis.fetch,
) {
  const id = extractPmid(pmid);
  if (!id) throw new Error('Invalid PMID');
  const entries = await europePmc(`EXT_ID:${id}`, fetchImpl);
  const entry = entries.find(
    (work) =>
      String(work.pmid ?? work.id) === id &&
      (!work.source || work.source === 'MED'),
  );
  const title = markupText(entry?.title);
  if (!entry || !title)
    throw new Error(`Europe PMC returned no record for PMID ${id}`);
  const authors = list(record(entry.authorList).author)
    .map((value) => {
      const author = record(value);
      const last = clean(author.lastName);
      return last
        ? { kind: 'person' as const, last, first: clean(author.firstName) }
        : parseSourceAuthor(author.collectiveName ?? author.fullName);
    })
    .filter(isAuthor);
  const journal = record(entry.journalInfo);
  return result(
    {
      title,
      type: 'article',
      pmid: id,
      pmcid: extractPmcid(clean(entry.pmcid) ?? '') ?? undefined,
      authors: authors.length ? authors : undefined,
      doi: extractDoi(clean(entry.doi) ?? '') ?? undefined,
      year: yearFrom(entry.pubYear),
      venue: clean(record(journal.journal).title),
      volume: clean(journal.volume),
      issue: clean(journal.issue),
      pages: clean(entry.pageInfo),
      abstract: markupText(entry.abstractText),
      url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
    },
    'pmid',
    europePmcPdf(entry),
  );
}
