import type { PageDetection } from './messages';
import { extractSite, httpUrl } from './sites';

export function isPdfUrl(url: URL): boolean {
  return (
    /\.pdf$/i.test(url.pathname) ||
    /\/(?:doi\/pdf(?:direct)?\/|article\/download\/|stampPDF\/)|\/pdfft\/?$/i.test(
      url.pathname,
    ) ||
    (url.hostname === 'arxiv.org' && url.pathname.startsWith('/pdf/')) ||
    (url.hostname === 'openreview.net' && url.pathname === '/pdf') ||
    (url.hostname.endsWith('.plos.org') &&
      url.pathname.endsWith('/article/file') &&
      url.searchParams.get('type') === 'printable') ||
    (url.hostname === 'pmc.ncbi.nlm.nih.gov' &&
      /^\/articles\/PMC\d+\/pdf\/?$/i.test(url.pathname))
  );
}

export function pageFromUrl(
  value: string | undefined,
  title?: string,
  contentType?: string,
): PageDetection | undefined {
  const url = httpUrl(value);
  if (!url) return;
  const isDirectPdf = contentType === 'application/pdf' || isPdfUrl(url);
  const site = extractSite(url);
  const [pdfUrl, ...pdfFallbackUrls] = [
    ...new Set(
      [isDirectPdf ? url.href : undefined, ...(site?.pdfs ?? [])]
        .map((candidate) => httpUrl(candidate, url.href)?.href)
        .filter((candidate): candidate is string => Boolean(candidate)),
    ),
  ];
  return {
    hostname: url.hostname,
    pageUrl: url.href,
    detectedAcademic: Boolean(site || isDirectPdf),
    isDirectPdf,
    source: {
      title: title?.replace(/\s+/g, ' ').trim() || url.hostname,
      type: isDirectPdf ? 'misc' : 'webpage',
      url: url.href,
      ...site?.source,
    },
    pdfUrl,
    pdfFallbackUrls,
  };
}
