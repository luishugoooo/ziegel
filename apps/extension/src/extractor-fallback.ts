import { extractArxivId, extractDoi } from '@maple/shared';
import type { PageDetection } from './messages';

function clean(value: string | null | undefined): string | undefined {
  return value?.replace(/\s+/g, ' ').trim() || undefined;
}

export function pageFromUrl(
  value: string | undefined,
  title?: string,
  contentType?: string,
): PageDetection | undefined {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return;
  const arxivId = extractArxivId(url.href);
  const doi = extractDoi(url.href);
  const pubmed =
    url.hostname === 'pubmed.ncbi.nlm.nih.gov' &&
    /^\/\d+\/?$/.test(url.pathname);
  const directPdf =
    contentType === 'application/pdf' ||
    /\.pdf$/i.test(url.pathname) ||
    (arxivId !== null && /^\/pdf\//i.test(url.pathname));
  const detectedAcademic = Boolean(arxivId || doi || pubmed || directPdf);

  return {
    hostname: url.hostname,
    detectedAcademic,
    source: {
      title: clean(title) ?? url.hostname,
      type: arxivId ? 'preprint' : doi || pubmed ? 'article' : 'webpage',
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : url.href,
      ...(arxivId ? { arxivId, venue: 'arXiv' } : {}),
      ...(doi ? { doi } : {}),
    },
    pdfUrl: directPdf
      ? url.href
      : arxivId
        ? `https://arxiv.org/pdf/${arxivId}.pdf`
        : undefined,
  };
}
