import { parseSourceAuthor } from './authors.js';
import {
  extractAllIsbns,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  httpUrl,
} from './identifiers.js';
import {
  clean,
  type Data,
  isAuthor,
  list,
  record,
  result,
  yearFrom,
} from './metadata-fields.js';
import { normalizeTitle } from './title-matching.js';
import type {
  MetadataLookupResult,
  SourceAuthor,
  SourceType,
} from './types.js';

export interface PageMetadataBag {
  url: string;
  meta: ReadonlyMap<string, string[]>;
  links: Array<Record<string, string>>;
  jsonLd: unknown[];
  coins?: URLSearchParams[];
  domAuthors?: string[];
  domAbstract?: string;
  googleBook?: ReadonlyMap<string, string>;
  titleTag?: string;
}

type MetadataTextDecoder = (value: unknown) => string | undefined;

export function plainMetadataText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return clean(
    value
      .replace(/<[^>]*>/g, ' ')
      .replace(
        /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
        (entity, code: string) => {
          if (code.startsWith('#')) {
            const point = /^#x/i.test(code)
              ? Number.parseInt(code.slice(2), 16)
              : Number(code.slice(1));
            return point > 0 && point <= 0x10ffff
              ? String.fromCodePoint(point)
              : entity;
          }
          return (
            { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[
              code.toLowerCase()
            ] ?? entity
          );
        },
      ),
  );
}

const schemaTypes: Record<string, SourceType> = {
  scholarlyarticle: 'article',
  dataset: 'dataset',
  softwareapplication: 'software',
  softwaresourcecode: 'software',
  newsarticle: 'newspaper',
  medicalscholarlyarticle: 'article',
  bookchapter: 'incollection',
  preprint: 'preprint',
  report: 'techreport',
  thesis: 'phdthesis',
  book: 'book',
  chapter: 'incollection',
};

function declaredType(value?: string): SourceType | undefined {
  if (!value) return;
  if (/chapter/i.test(value)) return 'incollection';
  if (/\bbook\b/i.test(value)) return 'book';
  if (/conference|proceedings/i.test(value)) return 'inproceedings';
  if (/journal.?article|^article$/i.test(value)) return 'article';
  if (/preprint/i.test(value)) return 'preprint';
  if (/thesis|dissertation/i.test(value)) return 'phdthesis';
  if (/technical report/i.test(value)) return 'techreport';
}

function schemaType(value: Data): SourceType | undefined {
  return list(value['@type'])
    .map((type) => clean(type)?.split(/[/#]/).at(-1)?.toLowerCase())
    .map((type) => {
      // Generic pages also embed headline-only NewsArticle cards.
      if (type === 'newsarticle' && !value.publisher && !value.isPartOf)
        return undefined;
      return type && Object.hasOwn(schemaTypes, type)
        ? schemaTypes[type]
        : undefined;
    })
    .find(Boolean);
}

export function schemaObjects(value: unknown): Data[] {
  return list(value).flatMap((item) => {
    const data = record(item);
    return [
      data,
      ...list(data['@graph']).map(record),
      ...list(data.mainEntity).map(record),
    ];
  });
}

function schemaAuthor(value: unknown): SourceAuthor | undefined {
  const data = record(value);
  const first = clean(data.givenName);
  const last = clean(data.familyName);
  if (last)
    return first
      ? { kind: 'person' as const, last, first }
      : { kind: 'person' as const, last };
  const name = clean(data.name);
  if (
    name &&
    list(data['@type']).some((type) => clean(type)?.endsWith('Organization'))
  ) {
    return { kind: 'org' as const, name: name };
  }
  return parseSourceAuthor(name ?? value);
}

function schemaIdentifier(value: unknown, kind: string): string | undefined {
  for (const item of list(value)) {
    const data = record(item);
    const property = clean(data.propertyID)?.toLowerCase();
    const identifier =
      typeof item === 'string'
        ? item
        : property === kind
          ? clean(data.value)
          : undefined;
    if (!identifier) continue;
    const id =
      kind === 'doi' ? extractDoi(identifier) : extractArxivId(identifier);
    if (id) return id;
  }
}

function pdfHref(value: string | undefined, url: string): string | undefined {
  return httpUrl(value, url)?.href;
}

export function serializedAbstract(
  markupText: MetadataTextDecoder,
  value?: string,
): string | undefined {
  if (!value || !/^a:\d+:\{/.test(value)) return markupText(value);
  const content = value.match(/s:7:"content";s:(\d+):"/);
  if (!content || content.index === undefined) return;
  const start = content.index + content[0].length;
  const bytes = new TextEncoder().encode(value.slice(start));
  const length = Number(content[1]);
  if (bytes[length] === 34 && bytes[length + 1] === 59)
    return markupText(new TextDecoder().decode(bytes.subarray(0, length)));
}

function schemaContainers(value: unknown, depth = 0): Data[] {
  if (depth === 5) return [];
  return list(value)
    .map(record)
    .flatMap((entry) => [
      ...schemaContainers(entry.isPartOf, depth + 1),
      entry,
    ]);
}

export function extractPageMetadata(
  {
    url,
    meta,
    links,
    jsonLd,
    coins = [],
    domAuthors = [],
    domAbstract,
    googleBook = new Map(),
    titleTag,
  }: PageMetadataBag,
  markupText: MetadataTextDecoder = plainMetadataText,
): MetadataLookupResult {
  const page = httpUrl(url);
  const host = page?.hostname ?? '';
  const schemas = jsonLd.flatMap(schemaObjects);
  const first = (...keys: string[]) =>
    keys.map((key) => meta.get(key)?.[0]).find(Boolean);
  const schema =
    schemas.find((entry) => schemaType(entry)) ??
    schemas.find((entry) => clean(entry.name) || clean(entry.headline)) ??
    {};
  const coin =
    coins.length <= 3
      ? coins.find(
          (entry) =>
            entry.has('rft.atitle') ||
            entry.has('rft.btitle') ||
            entry.has('rft.title'),
        )
      : undefined;
  const coinValue = (...keys: string[]) =>
    keys.map((key) => clean(coin?.get(`rft.${key}`))).find(Boolean);
  const canonical = links.find(
    (link) => link.tag === 'link' && /\bcanonical\b/i.test(link.rel ?? ''),
  )?.href;
  const base =
    httpUrl(links.find((link) => link.tag === 'base')?.href, url)?.href ?? url;
  const sourceUrl =
    httpUrl(canonical ?? first('og:url') ?? clean(schema.url), base)?.href ??
    url;
  const citationAuthors = [
    meta.get('citation_author'),
    meta.get('citation_authors')?.flatMap((names) => names.split(';')),
    meta.get('dc.creator.personalname'),
    meta.get('dc.creator'),
    meta.get('dcterms.creator'),
    meta.get('dc:creator'),
    meta.get('eprints.creators_name'),
  ].find((names) => names?.length);
  const coinAuthors = coin?.getAll('rft.au') ?? [];
  const coinAuthor = coinValue('aulast');
  const authors = [
    citationAuthors?.map(parseSourceAuthor),
    list(schema.author).map(schemaAuthor),
    domAuthors.map(parseSourceAuthor),
    (googleBook.get('authors') ?? googleBook.get('autoren'))
      ?.split(';')
      .map(parseSourceAuthor),
    coinAuthors.map(parseSourceAuthor),
    coinAuthor
      ? [
          {
            kind: 'person' as const,
            last: coinAuthor,
            first: coinValue('aufirst'),
          },
        ]
      : [],

    meta.get('dc.contributor')?.map(parseSourceAuthor),
    [parseSourceAuthor(first('author', 'article:author'))],
  ]
    .map((names) => names?.filter(isAuthor))
    .find((names) => names?.length);
  const editors = [
    meta.get('citation_editor')?.map(parseSourceAuthor),
    list(schema.editor).map(schemaAuthor),
  ]
    .map((list) => list?.filter(isAuthor))
    .find((list) => list?.length);
  const translators = list(schema.translator)
    .map(schemaAuthor)
    .filter(isAuthor);
  const identifiers = [
    'dc.identifier.doi',
    'dc.identifier',
    'dcterms.identifier',
    'dc:identifier',
  ]
    .flatMap((name) => meta.get(name) ?? [])
    .concat(
      coin?.getAll('rft_id') ?? [],
      list(schema.sameAs).map(
        (value) => clean(value) ?? clean(record(value)['@id']) ?? '',
      ),
    );
  const doi =
    [
      first('citation_doi', 'prism.doi', 'eprints.id_number'),
      ...identifiers,
      sourceUrl,
      url,
    ]
      .map((value) => extractDoi(value ?? ''))
      .find(Boolean) ?? schemaIdentifier(schema.identifier, 'doi');
  const arxivId =
    [
      first('citation_arxiv_id', 'citation_arxiv', 'arxiv'),
      ...identifiers,
      sourceUrl,
      url,
      doi,
    ]
      .map((value) => extractArxivId(value ?? ''))
      .find(Boolean) ?? schemaIdentifier(schema.identifier, 'arxiv');
  const pmid =
    [first('citation_pmid'), ...identifiers, sourceUrl, url]
      .map((value) => extractPmid(value ?? ''))
      .find(Boolean) ?? undefined;
  const pmcid =
    [first('citation_pmcid'), ...identifiers, sourceUrl, url]
      .map((value) => extractPmcid(value ?? ''))
      .find(Boolean) ?? undefined;
  const containers = schemaContainers(schema.isPartOf);
  const explicitTitle =
    first(
      'citation_title',
      'eprints.title',
      'dc.title',
      'dcterms.title',
      'dc:title',
    ) ??
    googleBook.get('title') ??
    googleBook.get('titel');
  const bookTitle = first('citation_book_title');
  const eprintsType = first('eprints.type')?.toLowerCase();
  const preprint =
    arxivId ||
    /(?:^|\.)(?:biorxiv\.org|medrxiv\.org|preprints\.org)$/.test(host) ||
    (/(?:^|\.)osf\.io$/.test(host) &&
      /^\/preprints\//.test(page?.pathname ?? ''));
  const venue =
    first(
      'citation_inbook_title',
      'citation_journal_title',
      'citation_conference_title',
      'citation_book_title',
      'eprints.publication',
      'prism.publicationname',
      'dc.source',
    ) ??
    coinValue('jtitle', 'btitle') ??
    containers.map((entry) => clean(entry.name)).find(Boolean);
  const googleIsbns = extractAllIsbns(googleBook.get('isbn') ?? '');
  const isbn =
    extractIsbn(
      first('citation_isbn', 'prism.isbn') ??
        clean(schema.isbn) ??
        coinValue('isbn') ??
        '',
    ) ??
    googleIsbns.find((id) => id.length === 13) ??
    googleIsbns[0];
  const googlePublisher =
    googleBook.get('publisher') ?? googleBook.get('verlag');
  const type = (): SourceType => {
    if (preprint) return 'preprint';
    if (
      first(
        'citation_technical_report_institution',
        'citation_technical_report_number',
      ) ||
      eprintsType === 'monograph'
    )
      return 'techreport';
    const conference = first('citation_conference_title');
    if (host === 'proceedings.mlr.press' && conference) return 'inproceedings';
    if (
      first('citation_inbook_title') ||
      (bookTitle &&
        explicitTitle &&
        normalizeTitle(bookTitle) !== normalizeTitle(explicitTitle)) ||
      eprintsType === 'book_section' ||
      coinValue('genre') === 'bookitem'
    )
      return 'incollection';
    if (
      conference ||
      ['papers.nips.cc', 'proceedings.neurips.cc'].includes(host) ||
      eprintsType === 'conference_item'
    )
      return 'inproceedings';
    if (first('citation_dissertation_institution') || eprintsType === 'thesis')
      return 'phdthesis';
    if (
      bookTitle ||
      first('og:type') === 'book' ||
      eprintsType === 'book' ||
      coinValue('genre') === 'book'
    )
      return 'book';
    return (
      schemaType(schema) ??
      declaredType(
        first('dc.type', 'dcterms.type', 'dc:type', 'eprints.type'),
      ) ??
      (doi ||
      pmid ||
      pmcid ||
      coin ||
      first(
        'citation_title',
        'citation_journal_title',
        'eprints.title',
        'prism.publicationname',
      )
        ? 'article'
        : 'webpage')
    );
  };
  const sourceType = type();
  const startPage =
    first('citation_firstpage', 'prism.startingpage') ??
    coinValue('spage') ??
    clean(schema.pageStart);
  const endPage =
    first('citation_lastpage', 'prism.endingpage') ??
    coinValue('epage') ??
    clean(schema.pageEnd);
  const genericTitle =
    first('og:title', 'twitter:title') ?? clean(schema.name) ?? titleTag;
  const title =
    sourceType === 'webpage'
      ? (genericTitle ?? explicitTitle ?? clean(schema.headline) ?? sourceUrl)
      : (explicitTitle ??
        coinValue('atitle', 'btitle', 'title') ??
        clean(schema.headline) ??
        genericTitle?.replace(/^Paper page - /, '') ??
        sourceUrl);
  const pdfMeta =
    first('citation_pdf_url', 'eprints.document_url') ??
    links.find(
      (link) =>
        link.tag === 'link' &&
        /\b(?:alternate|item)\b/i.test(link.rel ?? '') &&
        link.type?.split(';')[0].trim().toLowerCase() === 'application/pdf',
    )?.href;
  const pdfSchema = list(schema.encoding)
    .map(record)
    .find(
      (entry) =>
        clean(entry.encodingFormat)?.toLowerCase() === 'application/pdf',
    );
  const pdfLink = links
    .flatMap((link) => {
      const target = httpUrl(link.href ?? link.src ?? link.data, base);
      if (!target || target.origin !== page?.origin || link.tag === 'base')
        return [];
      const hints = [
        target.pathname,
        link.download,
        link.title,
        link.class,
        link.text,
        link.icon,
      ].join(' ');
      if (
        /Special(?::|%3a)DownloadAsPdf|\b(?:supplement(?:ary|al)?|appendix|errata|erratum|references?|footnotes?)\b/i.test(
          hints,
        )
      )
        return [];
      const mime =
        link.type?.split(';')[0].trim().toLowerCase() === 'application/pdf';
      const galley =
        /\b(?:obj_galley_link|galley-link)\b/.test(link.class ?? '') &&
        /\bpdf\b/i.test(hints);
      if (
        !mime &&
        !galley &&
        !/\.pdf$/i.test(target.pathname) &&
        !/\.pdf$/i.test(link.download ?? '')
      )
        return [];
      if (galley)
        target.pathname = target.pathname.replace(
          '/article/view/',
          '/article/download/',
        );
      return [
        {
          href: target.href,
          score:
            Number(mime) +
            Number(galley) +
            2 *
              Number(/full[- ]?text|download|view pdf/i.test(link.text ?? '')),
        },
      ];
    })
    .sort((a, b) => b.score - a.score)[0]?.href;
  const socialAbstract =
    sourceType === 'webpage' ||
    /(?:^|\.)(?:nber\.org|aclanthology\.org|theoj\.org|huggingface\.co|github\.com|wikipedia\.org)$/.test(
      host,
    )
      ? undefined
      : markupText(first('og:description', 'description'));
  const tags = ['citation_keywords', 'dc.subject', 'eprints.keywords']
    .flatMap((key) => meta.get(key) ?? [])
    .concat(
      list(schema.keywords).flatMap((value) =>
        typeof value === 'string' ? [value] : [],
      ),
    )
    .flatMap((value) => value.split(/[,;]/))
    .map((value) => value.trim())
    .filter(Boolean);
  return result(
    {
      title,
      url: sourceUrl,
      type: sourceType,
      doi,
      arxivId,
      pmid,
      pmcid,
      venue,
      authors,
      editors,
      translators: translators.length ? translators : undefined,
      date: (
        first(
          'citation_publication_date',
          'citation_date',
          'dc.date.issued',
          'article:published_time',
        ) ?? clean(schema.datePublished)
      )
        ?.match(/^\d{4}[-/]\d{2}(?:[-/]\d{2})?/)?.[0]
        .replaceAll('/', '-'),
      language:
        first('citation_language', 'dc.language') ?? clean(schema.inLanguage),
      issn: first('citation_issn', 'prism.issn') ?? clean(schema.issn),
      edition: first('citation_edition') ?? clean(schema.bookEdition),
      number: first('citation_technical_report_number'),
      tags: tags.length ? [...new Set(tags)] : undefined,
      year: yearFrom(
        first(
          'citation_publication_date',
          'citation_date',
          'citation_year',
          'citation_cover_date',
          'prism.publicationdate',
          'dc.date.issued',
          'eprints.date',
          'citation_online_date',
          'dc.date',
          'dcterms.issued',
          'dc:date',
          'article:published_time',
        ) ??
          schema.datePublished ??
          schema.copyrightYear ??
          schema.dateCreated ??
          coinValue('date') ??
          googlePublisher,
      ),
      volume:
        first(
          'citation_volume',
          'prism.volume',
          'citation_technical_report_number',
        ) ??
        coinValue('volume') ??
        clean(schema.volumeNumber) ??
        containers.map((entry) => clean(entry.volumeNumber)).find(Boolean),
      issue:
        first('citation_issue', 'prism.number') ??
        coinValue('issue') ??
        clean(schema.issueNumber) ??
        containers.map((entry) => clean(entry.issueNumber)).find(Boolean),
      pages:
        first('citation_pages') ??
        coinValue('pages') ??
        clean(schema.pagination) ??
        (startPage && endPage && startPage !== endPage
          ? `${startPage}--${endPage}`
          : (startPage ?? endPage)),
      publisher:
        first(
          'citation_publisher',
          'citation_technical_report_institution',
          'dc.publisher',
          'dcterms.publisher',
          'dc:publisher',
        ) ??
        clean(record(schema.publisher).name) ??
        clean(schema.publisher) ??
        googlePublisher?.replace(/,\s*\d{4}$/, ''),
      isbn,
      abstract:
        serializedAbstract(markupText, first('citation_abstract')) ??
        markupText(
          first(
            'dc.description',
            'dcterms.abstract',
            'dc:description',
            'eprints.abstract',
          ),
        ) ??
        markupText(schema.abstract) ??
        markupText(schema.description) ??
        domAbstract ??
        socialAbstract,
    },
    'url',
    pdfHref(pdfMeta, base) ??
      pdfHref(clean(pdfSchema?.contentUrl), base) ??
      pdfLink ??
      (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
  );
}
