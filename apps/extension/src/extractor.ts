import {
  extractIsbn,
  extractMetadataFromHtml,
  type SourceType,
} from '@ziegel/shared';
import { pageFromUrl } from './extractor-fallback';
import type { PageDetection } from './messages';
import {
  clean,
  cleanDoi,
  extractSite,
  httpUrl,
  json,
  pageRange,
  people,
  plainText,
  record,
  year,
} from './sites';

const scholarlyTypes: Record<string, SourceType> = {
  scholarlyarticle: 'article',
  medicalscholarlyarticle: 'article',
  book: 'book',
  chapter: 'incollection',
  thesis: 'phdthesis',
  preprint: 'preprint',
  report: 'techreport',
};

function schemaNodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(schemaNodes);
  const node = record(value);
  return [
    node,
    ...(Array.isArray(node['@graph'])
      ? node['@graph'].flatMap(schemaNodes)
      : []),
  ];
}

function schemaType(node: Record<string, unknown>): SourceType | undefined {
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  return types
    .map((type) => String(type).split('/').at(-1)?.toLowerCase() ?? '')
    .filter((type) => Object.hasOwn(scholarlyTypes, type))
    .map((type) => scholarlyTypes[type])[0];
}

function dcType(value: string | undefined): SourceType | undefined {
  if (!value) return;
  if (/chapter/i.test(value)) return 'incollection';
  if (/\bbook\b/i.test(value)) return 'book';
  if (/conference|proceedings/i.test(value)) return 'inproceedings';
  if (/journal.?article|^article$/i.test(value)) return 'article';
  if (/preprint/i.test(value)) return 'preprint';
  if (/thesis|dissertation/i.test(value)) return 'phdthesis';
  if (/technical report/i.test(value)) return 'techreport';
}

export function extractPage(
  page: Document,
  value = page.URL,
): PageDetection | undefined {
  const url = httpUrl(value);
  if (!url) return;
  const fallback = pageFromUrl(value, page.title, page.contentType);
  if (!fallback) return;

  const tags = Array.from(
    page.querySelectorAll<HTMLMetaElement>('meta[content]'),
  );
  const metadata = new Map<string, string[]>();
  for (const tag of tags) {
    const key = clean(
      tag.name || tag.getAttribute('property') || tag.getAttribute('itemprop'),
    )?.toLowerCase();
    const content = clean(tag.content);
    if (key && content) {
      const normalized = key.replace(/^bepress_citation_/, 'citation_');
      const entries = metadata.get(normalized) ?? [];
      entries.push(content);
      metadata.set(normalized, entries);
    }
  }
  const meta = (...keys: string[]) =>
    keys.map((key) => metadata.get(key)?.[0]).find(Boolean);
  const site = extractSite(url, page, (key) =>
    key === 'bepress_citation_title' &&
    tags.some((tag) => tag.name.toLowerCase() === key)
      ? meta('citation_title')
      : meta(key),
  );
  const schemaTags = Array.from(
    page.querySelectorAll('script[type="application/ld+json"]'),
  );
  const schema = schemaTags
    .flatMap((tag) => schemaNodes(json(tag.textContent)))
    .find(schemaType);
  const bibliographicType = dcType(
    meta('dc.type', 'dcterms.type', 'dc:type', 'eprints.type'),
  );
  const citation = meta(
    'citation_title',
    'citation_journal_title',
    'citation_conference_title',
    'citation_book_title',
    'citation_isbn',
    'citation_pmid',
    'citation_technical_report_institution',
    'eprints.title',
  );
  const identifiedDoi = cleanDoi(
    meta(
      'citation_doi',
      'prism.doi',
      'dc.identifier.doi',
      'dc.identifier',
      'eprints.id_number',
    ),
  );
  const detectedAcademic = Boolean(
    site ||
      fallback.isDirectPdf ||
      schema ||
      bibliographicType ||
      citation ||
      identifiedDoi,
  );

  // The shared parser receives only page-level metadata. Article text, citations, and
  // download anchors cannot affect bibliographic classification or PDF selection.
  const canonical = page.querySelector('link[rel="canonical"]');
  const base = page.querySelector('base[href]');
  const html =
    tags.map((tag) => tag.outerHTML).join('') +
    (canonical?.outerHTML ?? '') +
    (base?.outerHTML ?? '') +
    (schema
      ? `<script type="application/ld+json">${JSON.stringify(schema).replaceAll('<', '\\u003c')}</script>`
      : '');
  const parsed = extractMetadataFromHtml(html, url.href);
  const parsedSource = parsed.source;
  const title =
    meta('og:title', 'twitter:title') ??
    clean(page.title) ??
    fallback.source.title;
  if (!detectedAcademic)
    return {
      ...fallback,
      source: {
        title,
        type: 'webpage',
        url: url.href,
        authors: parsedSource.authors,
        year: parsedSource.year,
        abstract: meta('og:description', 'description'),
      },
    };

  const type =
    meta('citation_inbook_title') &&
    (!site ||
      site.source.type === 'article' ||
      site.source.type === 'incollection')
      ? 'incollection'
      : meta('citation_technical_report_institution')
        ? 'techreport'
        : site?.source.type === 'misc' && schema
          ? schemaType(schema)
          : (site?.source.type ??
            bibliographicType ??
            (parsedSource.type === 'webpage' ? 'article' : parsedSource.type));
  const metadataBase =
    httpUrl(base?.getAttribute('href') ?? undefined, url.href)?.href ??
    url.href;
  const explicitPdf = httpUrl(
    meta('citation_pdf_url', 'eprints.document_url') ??
      page
        .querySelector(
          'link[rel="alternate"][type="application/pdf"], link[rel="item"][type="application/pdf"]',
        )
        ?.getAttribute('href') ??
      parsed.pdfUrl,
    metadataBase,
  )?.href;
  const platformPdf = httpUrl(
    page
      .querySelector('a.article-pdfLink, a.al-link.pdf')
      ?.getAttribute('href') ?? undefined,
    metadataBase,
  )?.href;
  const candidates = site?.webOnly
    ? []
    : [
        fallback.isDirectPdf ? url.href : undefined,
        ...(site?.pdfs ?? []),
        explicitPdf,
        platformPdf,
      ];
  const [pdfUrl, ...pdfFallbackUrls] = [
    ...new Set(
      candidates
        .map((candidate) => {
          const target = httpUrl(candidate, url.href);
          if (
            !target ||
            /(?:MOESM|supplement|Special:DownloadAsPdf)/i.test(target.pathname)
          )
            return undefined;
          if (
            /(?:^|\.)(nature\.com|springer\.com|biomedcentral\.com)$/.test(
              url.hostname,
            )
          )
            target.search = '';
          target.hash = '';
          return target.href;
        })
        .filter((candidate): candidate is string => Boolean(candidate)),
    ),
  ];
  const citationAuthors =
    metadata.get('citation_author') ??
    metadata.get('dc.creator.personalname') ??
    metadata.get('eprints.creators_name');
  const abstract =
    plainText(
      meta(
        'citation_abstract',
        'dc.description',
        'dcterms.abstract',
        'eprints.abstract',
      ) ??
        schema?.abstract ??
        schema?.description,
    ) ??
    clean(
      page.querySelector(
        'section[aria-labelledby*="abstract"] p, #abstract > p, .abstract > p, .paper-abstract',
      )?.textContent,
    );
  return {
    ...fallback,
    detectedAcademic,
    pdfUrl,
    pdfFallbackUrls,
    source: {
      ...parsedSource,
      title:
        meta('citation_title', 'eprints.title') ??
        (parsedSource.title !== parsedSource.url ? parsedSource.title : title),
      authors:
        people(citationAuthors) ??
        parsedSource.authors ??
        people(schema?.editor),
      year:
        parsedSource.year ??
        year(
          meta(
            'citation_publication_date',
            'citation_date',
            'dc.date.issued',
            'prism.publicationdate',
            'eprints.date',
          ) ?? schema?.copyrightYear,
        ),
      venue: meta('citation_inbook_title') ?? parsedSource.venue,
      pages:
        parsedSource.pages ??
        pageRange(meta('prism.startingpage'), meta('prism.endingpage')),
      isbn: extractIsbn(meta('citation_isbn') ?? '') ?? parsedSource.isbn,
      ...site?.source,
      type,
      doi: site?.source.doi ?? identifiedDoi ?? cleanDoi(parsedSource.doi),
      abstract: site?.source.abstract ?? abstract,
    },
  };
}
