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

export interface RenderedCitationEntry {
  sourceId: string;
  label: string;
  page?: number;
  title?: string;
}

function findPageLabelIndex(
  token: string,
  pageLabels?: readonly string[] | null,
): number | undefined {
  if (!pageLabels?.length) return undefined;
  const normalized = token.trim().toLowerCase();
  if (!normalized) return undefined;
  const index = pageLabels.findIndex(
    (label) => label.trim().toLowerCase() === normalized,
  );
  return index >= 0 ? index + 1 : undefined;
}

/**
 * Resolve a page locator such as `p. 12`, `pp. 12–15`, `p. A-1`, or `p. iv` to
 * a 1-based physical PDF page number, checking exact embedded PDF page labels
 * before splitting ranges.
 */
export function resolveLocatorPage(
  locator: string | undefined,
  pageLabels?: readonly string[] | null,
): number | undefined {
  if (!locator) return undefined;
  const trimmed = locator.trim();
  if (!trimmed) return undefined;
  const bodyMatch = /^(?:(?:pp?\.?|pages?)\s+)?(.+)$/i.exec(trimmed);
  const body = bodyMatch?.[1]?.trim();
  if (!body) return undefined;

  // Prefer an exact PDF page label match (e.g. `A-1`, `S-[1]`, `ii`) before splitting ranges.
  const exact = findPageLabelIndex(body, pageLabels);
  if (exact !== undefined) return exact;

  // Split ranges (en/em dash or hyphenated ranges like `12-15` / `pp. A-1–A-3`).
  const rangeParts = body.split(/\s*[–—]\s*/);
  const firstCandidate =
    rangeParts.length > 1
      ? rangeParts[0].trim()
      : /^\d+\s*-\s*\d+$/.test(body)
        ? body.split('-')[0].trim()
        : body;

  const fromLabel = findPageLabelIndex(firstCandidate, pageLabels);
  if (fromLabel !== undefined) return fromLabel;

  if (/^\d+$/.test(firstCandidate)) {
    const page = Number(firstCandidate);
    if (Number.isSafeInteger(page) && page > 0) return page;
  }
  return undefined;
}

export function resolveCitationEntries(
  form: CitationForm,
  items: readonly { citekey: string; locator?: string }[],
  byCitekey: ReadonlyMap<string, SourceItem>,
  pageLabels?: ReadonlyMap<string, readonly string[] | null>,
): RenderedCitationEntry[] | null {
  const resolved: {
    source: SourceItem;
    locator?: string;
    page?: number;
  }[] = [];
  for (const item of items) {
    const source = byCitekey.get(item.citekey);
    if (!source) return null;
    const labels =
      source.attachment?.kind === 'pdf'
        ? pageLabels?.get(source.attachment.sha256)
        : undefined;
    const page = resolveLocatorPage(item.locator, labels);
    resolved.push({ source, locator: item.locator, page });
  }
  if (!resolved.length) return null;
  if (resolved.length === 1) {
    const { source, locator, page } = resolved[0];
    return [
      {
        sourceId: source.id,
        label: formatApaCitation(source, form, locator),
        page,
        title: source.title,
      },
    ];
  }
  return resolved.map(({ source, locator, page }) => ({
    sourceId: source.id,
    label: formatApaGroupItem(source, locator),
    page,
    title: source.title,
  }));
}
