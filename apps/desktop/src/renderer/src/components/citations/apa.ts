import type { SourceItem } from '@ziegel/shared';
import {
  type CitationForm,
  formatApaCitation,
  formatApaGroupItem,
} from '../../../../shared/apa';

export {
  type CitationForm,
  formatApaAuthors,
  formatApaCitation,
  formatApaGroupItem,
  pageLocator,
} from '../../../../shared/apa';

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
  const body = trimmed.replace(/^(?:pp?\.\s*|(?:pp?|pages?)\s+)/i, '');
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
