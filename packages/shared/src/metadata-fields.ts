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
