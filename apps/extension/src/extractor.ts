import {
  extractDoi,
  extractMetadataFromHtml,
  type SourceType,
} from '@maple/shared';
import { pageFromUrl } from './extractor-fallback';
import type { PageDetection } from './messages';

function clean(value: string | null | undefined): string | undefined {
  return value?.replace(/\s+/g, ' ').trim() || undefined;
}

function bibliographicType(page: Document): SourceType | undefined {
  const description = page.querySelector<HTMLMetaElement>(
    'meta[name="dc.type" i], meta[name="dcterms.type" i], meta[name="dc:type" i]',
  )?.content;
  if (!description) return;
  if (/bookchapter|book chapter/i.test(description)) return 'incollection';
  if (/book/i.test(description)) return 'book';
  if (/conference|proceedings/i.test(description)) return 'inproceedings';
  if (/article/i.test(description)) return 'article';
  if (/preprint/i.test(description)) return 'preprint';
}

export function extractPage(
  page: Document,
  url = page.URL,
): PageDetection | undefined {
  const fallback = pageFromUrl(url, page.title, page.contentType);
  if (!fallback) return;

  const { source, pdfUrl } = extractMetadataFromHtml(
    page.documentElement.outerHTML,
    url,
  );
  const pubmed = fallback.hostname === 'pubmed.ncbi.nlm.nih.gov';
  const doi =
    source.doi ??
    extractDoi(
      page.querySelector('a[href*="doi.org/" i]')?.getAttribute('href') ?? '',
    ) ??
    // biome-ignore lint/performance/useDomNodeTextContent: Ignore hidden text, styles, and inline scripts.
    extractDoi(page.body?.innerText ?? '');
  const citation = Boolean(
    page.querySelector(
      'meta[name="citation_title" i], meta[name="citation_journal_title" i], meta[name="citation_conference_title" i], meta[name="citation_book_title" i], meta[name="citation_dissertation_institution" i], meta[name="citation_isbn" i], meta[name="citation_pdf_url" i]',
    ),
  );
  const dcType = bibliographicType(page);
  const book =
    source.isbn || page.querySelector('meta[name="citation_book_title" i]');
  const directPdf = fallback.pdfUrl === url ? url : undefined;
  const title =
    source.title === source.url ? fallback.source.title : source.title;
  const detectedAcademic = Boolean(
    fallback.detectedAcademic ||
      citation ||
      dcType ||
      doi ||
      book ||
      source.arxivId ||
      (source.type && source.type !== 'webpage'),
  );
  const arxivId = source.arxivId ?? fallback.source.arxivId;
  const type = arxivId
    ? 'preprint'
    : source.type && source.type !== 'webpage'
      ? source.type
      : (dcType ??
        (book ? 'book' : citation || doi ? 'article' : fallback.source.type));

  return {
    ...fallback,
    detectedAcademic,
    pdfUrl:
      directPdf ??
      pdfUrl ??
      fallback.pdfUrl ??
      (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
    source: {
      ...source,
      title:
        (pubmed &&
          clean(page.querySelector('h1.heading-title')?.textContent)) ||
        title,
      type,
      doi: doi ?? undefined,
      arxivId,
      venue:
        source.venue ??
        (pubmed
          ? clean(page.querySelector('.journal-actions-trigger')?.textContent)
          : fallback.source.venue),
      url: arxivId
        ? `https://arxiv.org/abs/${arxivId}`
        : detectedAcademic
          ? source.url
          : url,
    },
  };
}
