import { authorSortKey, type SourceItem } from '@ziegel/shared';

export type CitationForm = 'parenthetical' | 'intext';

function shortFallbackTitle(source: Pick<SourceItem, 'title' | 'citekey'>) {
  const title = source.title.trim().replace(/\s+/g, ' ');
  if (!title) return source.citekey;
  if (title.length <= 36) return title;
  const words = title.split(' ');
  let out = words[0] ?? title.slice(0, 36);
  for (let i = 1; i < words.length && i < 5; i++) {
    const next = `${out} ${words[i]}`;
    if (next.length > 36) break;
    out = next;
  }
  return `${out.replace(/[,:;.\-–—]+$/, '')}…`;
}

export function formatApaAuthors(
  source: Pick<SourceItem, 'authors' | 'title' | 'citekey'>,
  form: CitationForm,
): string {
  const names = source.authors
    .map((author) => authorSortKey(author).trim())
    .filter(Boolean);
  if (names.length === 0) return shortFallbackTitle(source);
  if (names.length === 1) return names[0];
  if (names.length === 2) {
    return form === 'intext'
      ? `${names[0]} and ${names[1]}`
      : `${names[0]} & ${names[1]}`;
  }
  return `${names[0]} et al.`;
}

function formatApaYear(source: Pick<SourceItem, 'year'>): string {
  const year = source.year == null ? '' : String(source.year).trim();
  return year || 'n.d.';
}

/**
 * Format a single item inside a parenthetical APA citation without outer
 * parentheses, e.g. `Smith, 2021` or `Smith & Jones, 2021, p. 12`.
 */
export function formatApaGroupItem(
  source: Pick<SourceItem, 'authors' | 'year' | 'title' | 'citekey'>,
  locator?: string,
): string {
  const authors = formatApaAuthors(source, 'parenthetical');
  const year = formatApaYear(source);
  const trimmedLocator = locator?.trim();
  return trimmedLocator
    ? `${authors}, ${year}, ${trimmedLocator}`
    : `${authors}, ${year}`;
}

export function pageLocator(page?: string, endPage?: string) {
  const start = page?.trim();
  if (!start) return undefined;
  const end = endPage?.trim();
  return end && end !== start ? `pp. ${start}–${end}` : `p. ${start}`;
}

/**
 * Format an APA 7th-edition citation in either parenthetical `(Smith, 2021)` or
 * narrative / in-text `Smith (2021)` form, with an optional locator such as
 * `p. 12`.
 */
export function formatApaCitation(
  source: Pick<SourceItem, 'authors' | 'year' | 'title' | 'citekey'>,
  form: CitationForm,
  locator?: string,
): string {
  const trimmedLocator = locator?.trim();
  if (form === 'parenthetical') {
    return `(${formatApaGroupItem(source, trimmedLocator)})`;
  }
  const authors = formatApaAuthors(source, 'intext');
  const year = formatApaYear(source);
  return trimmedLocator
    ? `${authors} (${year}, ${trimmedLocator})`
    : `${authors} (${year})`;
}
