import { XMLParser } from 'fast-xml-parser';
import { parseSourceAuthor } from '../authors.js';
import { fetchWithRetry as request } from '../http-client.js';
import { extractArxivId, extractDoi } from '../identifiers.js';
import {
  clean,
  isAuthor,
  list,
  record,
  result,
  yearFrom,
} from '../metadata-fields.js';
import type { MetadataLookupResult } from '../types.js';

type Fetch = typeof globalThis.fetch;

const atomParser = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
});

export async function resolveArxiv(
  arxivId: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractArxivId(arxivId);
  if (!id) throw new Error('Invalid arXiv ID');
  const response = await request(
    `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`,
    fetchImpl,
    'application/atom+xml',
  );
  const entry = record((await readArxivEntries(response))[0]);
  const title = clean(entry.title);
  if (!title || title.toLowerCase() === 'error')
    throw new Error(`arXiv returned no record for ${id}`);
  const authors = list(entry.author)
    .map((value) => parseSourceAuthor(record(value).name))
    .filter(isAuthor);
  return result(
    {
      title,
      type: 'preprint',
      arxivId: id,
      url: `https://arxiv.org/abs/${id}`,
      authors: authors.length ? authors : undefined,
      year: yearFrom(entry.published),
      abstract: clean(entry.summary),
      venue: clean(entry.journal_ref) ?? 'arXiv',
      doi: extractDoi(clean(entry.doi) ?? '') ?? undefined,
    },
    'arxiv',
    `https://arxiv.org/pdf/${id}.pdf`,
  );
}

export async function readArxivEntries(response: Response): Promise<unknown[]> {
  const xml = await response.text();
  if (/<!DOCTYPE/i.test(xml))
    throw new Error('Unexpected document type in arXiv response');
  return list(record(record(atomParser.parse(xml)).feed).entry);
}
