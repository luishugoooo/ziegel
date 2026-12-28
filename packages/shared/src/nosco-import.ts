import { WorkMatcherIndex } from './work-matching.js';

export { isBookCompatibleIsbnMatch } from './work-matching.js';

import { parseSourceAuthor, stripAuthorAffiliations } from './authors.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  sourceIdentifiers,
} from './identifiers.js';
import type {
  NoscoBibItem,
  NoscoDate,
  NoscoHeader,
  NoscoInspectResult,
  NoscoPerson,
} from './nosco-contract.js';
import {
  firstAuthorMatches,
  normalizeTitle,
  preparedAuthorsMatch,
  preparedTitleSimilarity,
  prepareFirstAuthor,
  prepareTitle,
  titleSimilarity,
} from './title-matching.js';
import type {
  BibliographicFields,
  DuplicateMatch,
  SourceAuthor,
  SourceItem,
} from './types.js';

export {
  firstAuthorKey,
  firstAuthorMatches,
  normalizeTitle,
  titleSimilarity,
} from './title-matching.js';

export function noscoPersonToSourceAuthor(
  person: NoscoPerson,
): SourceAuthor | undefined {
  if (person.organization?.trim())
    return { kind: 'org', name: person.organization };
  const first = [
    stripAuthorAffiliations(person.first_name ?? ''),
    stripAuthorAffiliations(person.middle_name ?? ''),
  ]
    .filter(Boolean)
    .join(' ');
  const last = stripAuthorAffiliations(person.last_name ?? '');
  if (last)
    return first ? { kind: 'person', first, last } : { kind: 'person', last };
  const author = parseSourceAuthor(person.raw_name ?? undefined);
  if (author) return author;
  if (first) return { kind: 'person', last: first };
}

function authorsFrom(people?: NoscoPerson[]): SourceAuthor[] | undefined {
  const authors = (people ?? [])
    .map(noscoPersonToSourceAuthor)
    .filter((author) => author !== undefined);
  return authors.length ? authors : undefined;
}

function dateYear(date?: NoscoDate | null): string | undefined {
  return date?.year != null
    ? String(date.year)
    : date?.raw?.match(/\b\d{4}\b/)?.[0];
}

function sanitizeHeaderText(value?: string | null): string | undefined {
  return (
    value
      ?.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\p{Cc}/gu, '')
      .trim() || undefined
  );
}

export function noscoHeaderToSourceFields(
  header: NoscoHeader,
  fallbackTitle = 'Untitled',
): Partial<BibliographicFields> & { title: string } {
  const doi = extractDoi(header.doi ?? '') ?? undefined;
  const arxivId = extractArxivId(header.arxiv_id ?? doi ?? '') ?? undefined;
  const isbn = extractIsbn(header.isbn ?? '') ?? undefined;
  const journal = sanitizeHeaderText(header.journal);
  const meeting = sanitizeHeaderText(header.meeting);
  const isTechnicalReport = /^10\.(?:17487\/rfc\d+|6028\/nist\.)/i.test(
    doi ?? '',
  );
  return {
    title: sanitizeHeaderText(header.title) || fallbackTitle,
    authors: authorsFrom(header.authors) ?? authorsFrom(header.editors),
    year:
      dateYear(header.publication_date) ??
      header.dates?.map(dateYear).find(Boolean) ??
      meeting?.match(/\b(19\d\d|20[0-2]\d)\b/)?.[1],
    venue: journal ?? meeting,
    doi,
    arxivId,
    pmid: extractPmid(header.pmid ?? '') ?? undefined,
    pmcid: extractPmcid(header.pmcid ?? '') ?? undefined,
    isbn,
    volume: header.volume ?? undefined,
    issue: header.issue ?? undefined,
    pages: header.pages ?? undefined,
    publisher: sanitizeHeaderText(header.publisher),
    abstract: sanitizeHeaderText(header.abstract_text),
    tags: header.keywords,
    url: header.urls?.[0],
    type: isTechnicalReport
      ? 'techreport'
      : doi?.toLowerCase().startsWith('10.48550/arxiv.') ||
          (arxivId && !journal && !meeting)
        ? 'preprint'
        : doi && /^(?:10\.1007\/978-[^/]+_|10\.1093\/acrefore\/)/i.test(doi)
          ? 'incollection'
          : meeting
            ? 'inproceedings'
            : isbn && !journal
              ? 'book'
              : journal || doi
                ? 'article'
                : 'misc',
  };
}

export function noscoBibItemToSourceFields(
  bib: NoscoBibItem,
  fallbackTitle = 'Untitled',
): Partial<BibliographicFields> & { title: string } {
  const fallbackText = [bib.url, bib.note, bib.raw_citation]
    .filter(Boolean)
    .join(' ');
  const doi =
    extractDoi(bib.doi ?? '') ?? extractDoi(fallbackText) ?? undefined;
  const arxivId =
    extractArxivId(bib.arxiv_id ?? '') ??
    extractArxivId(fallbackText) ??
    undefined;
  const isbn = extractIsbn(bib.isbn ?? '') ?? undefined;
  const pmid =
    extractPmid(bib.pmid ?? '') ?? extractPmid(fallbackText) ?? undefined;
  const pmcid =
    extractPmcid(bib.pmcid ?? '') ?? extractPmcid(fallbackText) ?? undefined;
  const title = sanitizeHeaderText(bib.title) || fallbackTitle;
  const year = dateYear(bib.date);
  return {
    title,
    authors: authorsFrom(bib.authors),
    year,
    venue: bib.journal ?? bib.book_title ?? bib.series ?? undefined,
    doi,
    arxivId,
    pmid,
    pmcid,
    isbn,
    volume: bib.volume ?? undefined,
    issue: bib.issue ?? undefined,
    pages:
      bib.page_range ||
      [bib.first_page, bib.last_page].filter(Boolean).join('--') ||
      undefined,
    publisher: bib.publisher ?? undefined,
    url: bib.url ?? undefined,
    type: bib.journal
      ? 'article'
      : bib.book_title
        ? /\b(proceedings|conference|symposium|workshop)\b/i.test(
            bib.book_title,
          )
          ? 'inproceedings'
          : 'incollection'
        : arxivId
          ? 'preprint'
          : isbn
            ? 'book'
            : bib.institution
              ? 'techreport'
              : doi
                ? 'article'
                : 'misc',
  };
}

function hasPublishedDoi(source: Partial<SourceItem>): boolean {
  const doi = extractDoi(source.doi ?? '');
  return !!doi && !/^10\.48550\/arxiv\./i.test(doi);
}

function isPublished(source: Partial<SourceItem>): boolean {
  const venue = source.venue?.trim();
  return hasPublishedDoi(source) || (!!venue && !/\barxiv\b/i.test(venue));
}

type IndexedTitle = {
  source: SourceItem;
  title: ReturnType<typeof prepareTitle>;
  author: ReturnType<typeof prepareFirstAuthor>;
  order: number;
};

export class DuplicateMatcher {
  private readonly pending: SourceItem[] = [];
  private readonly citations = new WorkMatcherIndex<SourceItem>();
  private readonly byAuthor = new Map<string, IndexedTitle[]>();
  private readonly byToken = new Map<string, IndexedTitle[]>();
  private readonly byTitle = new Map<string, IndexedTitle[]>();
  private hasAuthorless = false;
  private nextOrder = 0;

  constructor(sources: readonly SourceItem[] = []) {
    for (const source of sources) this.add(source);
  }

  add(source: SourceItem) {
    this.citations.add(source, source);
    this.pending.push(source);
  }

  // Exact-only lookups never need to prepare destination titles.
  private prepareTitles() {
    for (const source of this.pending) this.indexTitle(source);
    this.pending.length = 0;
  }

  private indexTitle(source: SourceItem) {
    const entry = {
      source,
      title: prepareTitle(source.title ?? ''),
      author: prepareFirstAuthor(source.authors),
      order: this.nextOrder++,
    };
    const index = (map: Map<string, IndexedTitle[]>, key: string) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(entry);
      else map.set(key, [entry]);
    };
    for (const token of entry.title.tokens) index(this.byToken, token);
    if (entry.title.text) index(this.byTitle, entry.title.text);
    if (!entry.author) this.hasAuthorless = true;
    else for (const name of entry.author.names) index(this.byAuthor, name);
  }

  private candidates(
    author: IndexedTitle['author'],
    title: IndexedTitle['title'],
  ) {
    const found = new Set<IndexedTitle>();
    if (author) {
      for (const name of author.names)
        for (const item of this.byAuthor.get(name) ?? []) found.add(item);
    }
    if (!author || this.hasAuthorless) {
      // Without authors a score of .94 requires Jaccard >= .88. At most
      // 12% of the candidate's tokens can be missing, so at least one of
      // the rarest floor(.12 * count) + 1 tokens must be shared.
      const buckets = [...title.tokens]
        .map((token) => this.byToken.get(token) ?? [])
        .sort((a, b) => a.length - b.length);
      for (const bucket of buckets.slice(
        0,
        Math.floor(buckets.length * 0.12) + 1,
      ))
        for (const item of bucket) if (!author || !item.author) found.add(item);
    }
    return [...found].sort((a, b) => a.order - b.order);
  }

  // The dialog only needs a boolean. An identical title with compatible
  // authors is sufficient even when other matches could change confidence.
  hasMatch(candidate: Partial<SourceItem>): boolean {
    this.prepareTitles();
    const identical = this.byTitle.get(normalizeTitle(candidate.title ?? ''));
    if (identical) {
      const author = prepareFirstAuthor(candidate.authors);
      if (
        identical.some(
          (entry) =>
            !author ||
            !entry.author ||
            preparedAuthorsMatch(author, entry.author),
        )
      )
        return true;
    }
    return this.match(candidate) !== null;
  }

  match(candidate: Partial<SourceItem>): DuplicateMatch | null {
    const exact = exactDuplicate(candidate, this.citations);
    if (exact) return exact;
    const title = prepareTitle(candidate.title ?? '');
    if (!title.text) return null;
    this.prepareTitles();
    const author = prepareFirstAuthor(candidate.authors);
    return rankDuplicates(
      candidate,
      this.candidates(author, title),
      (entry, bothAuthors, minimum) => {
        if (bothAuthors && !preparedAuthorsMatch(author, entry.author))
          return 0;
        return preparedTitleSimilarity(title, entry.title, minimum);
      },
    );
  }
}

function exactDuplicate(
  candidate: Partial<SourceItem>,
  index: WorkMatcherIndex<SourceItem>,
): DuplicateMatch | undefined {
  const exact = index.exact(candidate, undefined, {
    allowConflicts: true,
    isbnParts: true,
  })[0];
  if (!exact) return;
  const existing = exact.matches[0];
  const upgrade =
    exact.kind === 'arXiv' &&
    (existing.type === 'preprint' || !hasPublishedDoi(existing)) &&
    isPublished(candidate);
  return {
    kind: upgrade ? 'preprint-upgrade' : 'duplicate',
    existingSourceId: existing.id,
    reason: `Matching ${exact.kind}`,
    confidence: exact.matches.length === 1 ? 'exact' : 'fuzzy',
    matchCount: exact.matches.length,
  };
}

function rankDuplicates<T extends { source: SourceItem }>(
  candidate: Partial<SourceItem>,
  entries: T[],
  score: (entry: T, bothAuthors: boolean, minimum: number) => number,
): DuplicateMatch | null {
  let best: SourceItem | undefined;
  let bestSimilarity = 0;
  let matchCount = 0;
  let bestBothAuthors = false;
  for (const entry of entries) {
    const existing = entry.source;
    const bothAuthors = Boolean(
      candidate.authors?.length && existing.authors?.length,
    );
    const minimum = bothAuthors ? 0.88 : 0.94;
    const similarity = score(entry, bothAuthors, minimum);
    if (similarity < minimum) continue;
    matchCount++;
    if (similarity <= bestSimilarity) continue;
    best = existing;
    bestSimilarity = similarity;
    bestBothAuthors = bothAuthors;
  }
  if (!best) return null;
  const yearCompatible =
    !candidate.year ||
    !best.year ||
    Math.abs(Number(candidate.year) - Number(best.year)) <= 1;
  const candidateIds = sourceIdentifiers(candidate);
  const bestIds = sourceIdentifiers(best);
  const conflictingIdentifier = (
    Object.keys(candidateIds) as Array<keyof typeof candidateIds>
  ).some(
    (kind) =>
      candidateIds[kind] &&
      bestIds[kind] &&
      candidateIds[kind] !== bestIds[kind],
  );
  const highConfidence =
    !conflictingIdentifier &&
    matchCount === 1 &&
    bestBothAuthors &&
    bestSimilarity >= 0.94 &&
    yearCompatible;
  const upgrade =
    (best.type === 'preprint' || !!best.arxivId) && isPublished(candidate);
  return {
    kind: upgrade ? 'preprint-upgrade' : 'duplicate',
    existingSourceId: best.id,
    reason: 'Similar title and compatible authors',
    confidence: highConfidence ? 'high' : 'fuzzy',
    matchCount,
  };
}

export function detectDuplicateOrPreprint(
  candidate: Partial<SourceItem>,
  existingSources: SourceItem[],
): DuplicateMatch | null {
  const exact = exactDuplicate(
    candidate,
    indexCitationSources(existingSources),
  );
  if (exact) return exact;
  // A single lookup (including an already filtered import pool) doesn't
  // benefit from building the batch matcher's title and author indexes.
  return rankDuplicates(
    candidate,
    existingSources.map((source) => ({ source })),
    ({ source }, bothAuthors) => {
      if (bothAuthors && !firstAuthorMatches(candidate.authors, source.authors))
        return 0;
      return titleSimilarity(candidate.title ?? '', source.title);
    },
  );
}

export function indexCitationSources(sources: SourceItem[]) {
  const index = new WorkMatcherIndex<SourceItem>();
  for (const source of sources) index.add(source, source);
  return index;
}

export function matchBibItemToIndexedSources(
  bib: NoscoBibItem,
  index: WorkMatcherIndex<SourceItem>,
): SourceItem | undefined {
  const candidate = noscoBibItemToSourceFields(bib, '');
  return (
    index.exact(candidate, undefined, {
      isbnParts: true,
      allowConflicts: true,
    })[0]?.matches[0] ?? index.fuzzy(candidate, undefined, true)[0]
  );
}

export function matchBibItemToSources(
  bib: NoscoBibItem,
  sources: SourceItem[],
): SourceItem | undefined {
  return matchBibItemToIndexedSources(bib, indexCitationSources(sources));
}

export function noscoInspectToSourceFields(
  inspection: NoscoInspectResult,
  fallbackTitle?: string,
) {
  const header = { ...inspection.header };
  const ranked = [...inspection.identifier_candidates].sort(
    (left, right) => right.rank - left.rank,
  );
  for (const kind of ['doi', 'isbn', 'arxiv', 'pmid', 'pmcid'] as const) {
    const key = kind === 'arxiv' ? 'arxiv_id' : kind;
    header[key] ||= ranked.find((candidate) => candidate.kind === kind)?.value;
  }
  return noscoHeaderToSourceFields(header, fallbackTitle);
}
