import { httpUrl } from '@ziegel/shared/identifiers';
import { extractPageMetadata } from '@ziegel/shared/page-metadata';
import { matchAcademicSite } from '@ziegel/shared/site-rules';
import { isPdfUrl } from './extractor-fallback';
import type { PageDetection } from './messages';
import { collectPageMetadata } from './page-metadata-bag';
import { clean, extractSite } from './sites';

export function detectAcademicPage(page: Document): boolean {
  const url = httpUrl(page.URL);
  if (!url) return false;
  if (
    page.contentType === 'application/pdf' ||
    isPdfUrl(url) ||
    matchAcademicSite(url)
  )
    return true;
  const bag = collectPageMetadata(page, url.href, false);
  return Boolean(
    extractSite(url, undefined, (key) => bag.meta.get(key)?.[0]) ||
      extractPageMetadata(bag).source.type !== 'webpage',
  );
}

export function extractPage(
  page: Document,
  value = page.URL,
): PageDetection | undefined {
  const url = httpUrl(value);
  if (!url) return;
  const bag = collectPageMetadata(page, url.href);
  const meta = (...keys: string[]) =>
    keys.map((key) => bag.meta.get(key)?.[0]).find(Boolean);
  const site = extractSite(url, page, meta);
  const rule = matchAcademicSite(url);
  const parsed = extractPageMetadata(bag);
  const isDirectPdf = page.contentType === 'application/pdf' || isPdfUrl(url);
  const detectedAcademic = Boolean(
    site || rule || isDirectPdf || parsed.source.type !== 'webpage',
  );
  const detection = {
    hostname: url.hostname,
    pageUrl: url.href,
    isDirectPdf,
    detectedAcademic,
  };

  if (!detectedAcademic) {
    return {
      ...detection,
      pdfUrl: undefined,
      pdfFallbackUrls: [],
      source: {
        type: 'webpage',
        authors: parsed.source.authors,
        year: parsed.source.year,
        title:
          meta('og:title', 'twitter:title') ??
          clean(page.title) ??
          url.hostname,
        url: url.href,
        abstract: meta('og:description', 'description'),
      },
    };
  }

  const base = bag.links.find((link) => link.tag === 'base')?.href;
  const resolutionBase = httpUrl(base, url.href)?.href ?? url.href;
  const candidates = site?.webOnly
    ? []
    : [
        isDirectPdf ? url.href : undefined,
        ...(site?.pdfs ?? []),
        parsed.pdfUrl,
        rule?.pdfUrl,
      ];
  const [pdfUrl, ...pdfFallbackUrls] = [
    ...new Set(
      candidates.flatMap((raw) => {
        const target = httpUrl(raw, resolutionBase);
        if (
          !target ||
          /MOESM|supplement|Special:DownloadAsPdf/i.test(target.pathname)
        )
          return [];
        if (
          /(?:^|\.)(nature\.com|springer\.com|biomedcentral\.com)$/.test(
            url.hostname,
          )
        ) {
          target.search = '';
          target.hash = '';
        }
        return [target.href];
      }),
    ),
  ];
  const type = site?.source.type ?? rule?.type;
  return {
    ...detection,
    pdfUrl,
    pdfFallbackUrls,
    source: {
      ...parsed.source,
      ...site?.source,
      title:
        site?.source.title ??
        (parsed.source.title === parsed.source.url
          ? (clean(page.title) ?? url.hostname)
          : parsed.source.title),
      type:
        type &&
        type !== 'misc' &&
        !['incollection', 'techreport'].includes(parsed.source.type ?? '')
          ? type
          : parsed.source.type === 'webpage'
            ? (type ?? 'article')
            : parsed.source.type,
    },
  };
}
