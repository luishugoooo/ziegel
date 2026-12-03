import { normalizeOpenAlexId, sourceIdentifiers } from './identifiers.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  isCorruptedOrPlaceholderTitle,
  titleSimilarity,
} from './title-matching.js';
import type { BibliographicFields } from './types.js';

/**
 * Proceedings volumes and edited collections share one ISBN across distinct
 * chapters/papers. Only allow ISBN-only identity matching when both records
 * represent compatible book-level works (or share a closely matching title).
 */
export function isBookCompatibleIsbnMatch(
  left: Partial<BibliographicFields>,
  right: Partial<BibliographicFields>,
): boolean {
  const nonBookTypes = new Set([
    'inproceedings',
    'incollection',
    'article',
    'preprint',
  ]);
  const leftIsPart = left.type !== undefined && nonBookTypes.has(left.type);
  const rightIsPart = right.type !== undefined && nonBookTypes.has(right.type);
  if (leftIsPart || rightIsPart) {
    return (
      Boolean(left.title && right.title) &&
      titleSimilarity(left.title ?? '', right.title ?? '') >= 0.86
    );
  }
  if (left.title && right.title) {
    const sim = titleSimilarity(left.title, right.title);
    if (sim < 0.6) return false;
  }
  return true;
}

export interface StrongIds {
  DOI?: string;
  arXiv?: string;
  PMID?: string;
  PMCID?: string;
  ISBN?: string;
  openAlex?: string;
}

export function extractStrongIds(
  item: Partial<BibliographicFields>,
  openAlexId?: string,
): StrongIds {
  const base = sourceIdentifiers(item);
  return {
    ...base,
    openAlex: normalizeOpenAlexId(openAlexId ?? item.openAlexId),
  };
}

export function hasConflictingStrongIds(
  left: StrongIds,
  right: StrongIds,
): boolean {
  for (const key of ['DOI', 'arXiv', 'PMID', 'PMCID', 'openAlex'] as const) {
    if (left[key] && right[key] && left[key] !== right[key]) return true;
  }
  return false;
}

export function canonicalAliases(
  item: Partial<BibliographicFields>,
  openAlexId?: string,
): string[] {
  const ids = extractStrongIds(item, openAlexId);
  const aliases: string[] = [];
  if (ids.DOI) aliases.push(`doi:${ids.DOI}`);
  if (ids.arXiv) aliases.push(`arxiv:${ids.arXiv}`);
  if (ids.PMID) aliases.push(`pmid:${ids.PMID}`);
  if (ids.PMCID) aliases.push(`pmcid:${ids.PMCID}`);
  if (ids.openAlex) aliases.push(`openalex:${ids.openAlex}`);
  if (ids.ISBN && (!item.type || item.type === 'book')) {
    aliases.push(`isbn:${ids.ISBN}`);
  }
  return aliases;
}

export function hasUsableTitle(title?: string): boolean {
  const trimmed = title?.trim();
  if (!trimmed || trimmed.length < 4) return false;
  return !isCorruptedOrPlaceholderTitle(trimmed);
}

export function yearsCompatible(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const na = Number(a);
  const nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) && Math.abs(na - nb) <= 1;
}

function pushToMap<T>(map: Map<string, T[]>, key: string | undefined, item: T) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

type Fields = Partial<BibliographicFields>;
type Entry<T> = { value: T; fields: Fields; ids: StrongIds };
const idOrder = ['openAlex', 'DOI', 'arXiv', 'PMID', 'PMCID', 'ISBN'] as const;

export class WorkMatcherIndex<T> {
  private readonly byIdentifier = new Map<string, Entry<T>[]>();
  private readonly byAuthor = new Map<string, Entry<T>[]>();

  add(value: T, fields: Fields, ids = extractStrongIds(fields)): void {
    const entry = { value, fields, ids };
    for (const kind of idOrder) {
      const id = ids[kind];
      if (id) pushToMap(this.byIdentifier, `${kind}:${id}`, entry);
    }
    pushToMap(this.byAuthor, firstAuthorKey(fields.authors), entry);
  }

  exact(
    fields: Fields,
    ids = extractStrongIds(fields),
    options?: { allowConflicts?: boolean; isbnParts?: boolean },
  ): Array<{ kind: (typeof idOrder)[number]; matches: T[] }> {
    return idOrder.flatMap((kind) => {
      const id = ids[kind];
      if (!id) return [];
      const bucket = this.byIdentifier.get(`${kind}:${id}`) ?? [];
      const compatible = bucket.filter(
        (entry) =>
          (options?.allowConflicts ||
            !hasConflictingStrongIds(ids, entry.ids)) &&
          (kind !== 'ISBN' ||
            options?.isbnParts ||
            isBookCompatibleIsbnMatch(fields, entry.fields)),
      );
      return compatible.length
        ? [{ kind, matches: compatible.map(({ value }) => value) }]
        : [];
    });
  }

  fuzzy(
    fields: Fields,
    ids = extractStrongIds(fields),
    allowConflicts = false,
  ): T[] {
    const author = firstAuthorKey(fields.authors);
    if (!author || !hasUsableTitle(fields.title)) return [];
    return (this.byAuthor.get(author) ?? [])
      .filter(
        (entry) =>
          (allowConflicts || !hasConflictingStrongIds(ids, entry.ids)) &&
          hasUsableTitle(entry.fields.title) &&
          firstAuthorMatches(fields.authors, entry.fields.authors) &&
          yearsCompatible(fields.year, entry.fields.year),
      )
      .map((entry) => ({
        entry,
        score: titleSimilarity(fields.title ?? '', entry.fields.title ?? ''),
      }))
      .filter(({ score }) => score >= 0.86)
      .sort((left, right) => right.score - left.score)
      .map(({ entry }) => entry.value);
  }
}
