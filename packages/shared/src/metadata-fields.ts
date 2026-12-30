import { normalizeMetadataAuthor } from './authors.js';
import { normalizeTitle } from './title-matching.js';
import type {
  BibliographicFields,
  MetadataLookupResult,
  SourceAuthor,
} from './types.js';
export type Data = Record<string, unknown>;

export function record(value: unknown): Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : {};
}

export function list(value: unknown): unknown[] {
  return value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value
      : [value];
}

export function clean(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim() || undefined
    : undefined;
}

export function yearFrom(value: unknown): string | undefined {
  return clean(typeof value === 'number' ? String(value) : value)?.match(
    /\b\d{4}\b/,
  )?.[0];
}

/** Keep the available precision, stopping at the first missing date part. */
export function dateFromParts(parts: unknown[], includeYear = false) {
  const year = String(parts[0]);
  if (!/^\d{4}$/.test(year)) return;
  const valid = (value: unknown, max: number) =>
    /^\d{1,2}$/.test(String(value)) &&
    Number(value) >= 1 &&
    Number(value) <= max;
  if (!valid(parts[1], 12)) return includeYear ? year : undefined;
  const month = `${year}-${String(parts[1]).padStart(2, '0')}`;
  return valid(parts[2], 31)
    ? `${month}-${String(parts[2]).padStart(2, '0')}`
    : month;
}

// Typst prefers BibLaTeX date over year, even when a zero month or day
// makes the date unusable. Keep only the precision the record supplies.
export function publicationDate(value?: string) {
  const match = value
    ?.trim()
    .match(/^(\d{4})[-./](\d{1,2})(?:[-./](\d{1,2}))?$/);
  if (!match || (Number(match[2]) !== 0 && Number(match[3]) !== 0))
    return value;
  return dateFromParts(match.slice(1), true);
}

export function isAuthor(
  author: SourceAuthor | undefined,
): author is SourceAuthor {
  return author !== undefined;
}

export function withoutEmptySourceFields(
  source: MetadataLookupResult['source'],
): MetadataLookupResult['source'] {
  for (const key of Object.keys(source) as Array<keyof BibliographicFields>) {
    if (source[key] === undefined) delete source[key];
  }
  return source;
}

export function result(
  source: MetadataLookupResult['source'],
  resolvedFrom: MetadataLookupResult['resolvedFrom'],
  pdfUrl?: string,
): MetadataLookupResult {
  if (source.date) source.date = publicationDate(source.date);
  if (source.authors && resolvedFrom !== 'bibtex')
    source.authors = source.authors.map(normalizeMetadataAuthor);
  return {
    source: withoutEmptySourceFields(source),
    resolvedFrom,
    ...(pdfUrl ? { pdfUrl } : {}),
  };
}

export function withSubtitle(title: string, subtitle?: string): string {
  return subtitle && !normalizeTitle(title).includes(normalizeTitle(subtitle))
    ? `${title}: ${subtitle}`
    : title;
}
