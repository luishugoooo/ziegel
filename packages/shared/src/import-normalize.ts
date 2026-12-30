import { formatAuthorName, parseSourceAuthor } from './authors.js';
import { isValidCitekey } from './citekey.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  normalizeOpenAlexId,
} from './identifiers.js';
import { publicationDate } from './metadata-fields.js';
import type { SourceItem } from './types.js';

export const masterThesisPattern =
  /\b(?:master(?:'s)?|m\.?\s*(?:sc|s|a|phil|eng|ed|ba|fa)|diplom|magister)\b/i;

export interface ExtraReferenceFields {
  citationKey?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
}

export function parseExtraKeyValues(
  extra: string | undefined,
): ExtraReferenceFields {
  const result: ExtraReferenceFields = {};
  if (!extra?.trim()) return result;

  for (const rawLine of extra.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([A-Za-z][A-Za-z0-9 _.-]*):\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (!value) continue;

    if (
      (key === 'citation key' || key === 'citationkey' || key === 'citekey') &&
      !result.citationKey
    ) {
      const candidate = value.split(/\s+/)[0];
      if (candidate && isValidCitekey(candidate))
        result.citationKey = candidate;
    } else if (key === 'doi' && !result.doi) {
      result.doi = extractDoi(value) ?? value;
    } else if (key === 'arxiv' && !result.arxivId) {
      result.arxivId = extractArxivId(`arXiv:${value}`) ?? undefined;
    } else if (key === 'pmid' && !result.pmid) {
      result.pmid = extractPmid(value) ?? undefined;
    } else if (key === 'pmcid' && !result.pmcid) {
      result.pmcid = extractPmcid(value) ?? undefined;
    } else if (key === 'isbn' && !result.isbn) {
      result.isbn = extractIsbn(value) ?? undefined;
    }
  }

  if (!result.arxivId) result.arxivId = extractArxivId(extra) ?? undefined;
  if (!result.pmid) {
    const pmidMatch = /\bPMID\s*:?\s*(\d{1,9})\b/i.exec(extra);
    if (pmidMatch) result.pmid = pmidMatch[1];
  }
  if (!result.pmcid) result.pmcid = extractPmcid(extra) ?? undefined;

  return result;
}

export function normalizeImportedReference<T extends Partial<SourceItem>>(
  raw: T,
): T {
  const source = { ...raw };
  if (raw.date) source.date = publicationDate(raw.date);
  if (raw.year) source.year = publicationDate(raw.year);
  const doi = raw.doi && extractDoi(raw.doi);
  const isbn = raw.isbn && extractIsbn(raw.isbn);
  const pmid = raw.pmid && extractPmid(raw.pmid);
  const pmcid = raw.pmcid && extractPmcid(raw.pmcid);
  const arxivId =
    extractArxivId(raw.arxivId ?? '') ??
    extractArxivId(doi || '') ??
    extractArxivId(raw.url ?? '');
  const openAlexId = normalizeOpenAlexId(raw.openAlexId);
  if (doi) source.doi = doi.toLowerCase();
  if (isbn) source.isbn = isbn;
  if (pmid) source.pmid = pmid;
  if (pmcid) source.pmcid = pmcid;
  if (openAlexId) source.openAlexId = openAlexId;
  if (arxivId) {
    source.arxivId = arxivId;
    if (!source.type || source.type === 'misc' || source.type === 'webpage')
      source.type = 'preprint';
  }
  if (raw.authors) {
    const seen = new Set<string>();
    source.authors = raw.authors.map(parseSourceAuthor).filter((author) => {
      if (!author) return false;
      const key = `${author.kind}:${formatAuthorName(author).toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }) as SourceItem['authors'];
  }
  if (raw.tags)
    source.tags = [
      ...new Set(raw.tags.map((tag) => tag.trim()).filter(Boolean)),
    ];
  for (const key of Object.keys(source) as Array<keyof SourceItem>) {
    if (source[key] === undefined) delete source[key];
  }
  return source;
}
