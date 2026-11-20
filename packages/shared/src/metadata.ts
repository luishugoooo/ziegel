import { XMLParser } from 'fast-xml-parser';
import {
  type DefaultTreeAdapterTypes,
  parse,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';
import { parseBibtex } from './bibtex.js';
import type {
  MetadataLookupResult,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';

type Fetch = typeof globalThis.fetch;
type Data = Record<string, unknown>;

function record(value: unknown): Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : {};
}

function list(value: unknown): unknown[] {
  return value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value
      : [value];
}

function clean(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim() || undefined
    : undefined;
}

function yearFrom(value: unknown): string | undefined {
  return clean(typeof value === 'number' ? String(value) : value)?.match(
    /\b\d{4}\b/,
  )?.[0];
}

function httpUrl(value: string | undefined, base?: string): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value, base);
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    return;
  }
}

export function extractDoi(input: string): string | null {
  const url = httpUrl(input.trim());
  let text = input;
  if (url && /^(?:dx\.)?doi\.org$/.test(url.hostname)) {
    try {
      text = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  }
  let doi = text.match(/\b10\.\d{4,9}(?:\.\d+)*\/[^\s"'<>?#]+/i)?.[0];
  if (!doi) return null;
  doi = doi.replace(/[.,;:]+$/, '');
  const pairs = { ')': '(', ']': '[', '}': '{' } as const;
  while (doi) {
    const tail = doi.at(-1) as keyof typeof pairs;
    const opening = pairs[tail];
    if (!opening || doi.split(tail).length <= doi.split(opening).length) break;
    doi = doi.slice(0, -1).replace(/[.,;:]+$/, '');
  }
  return doi.endsWith('/') ? null : doi;
}

const arxivIdentifier =
  /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?$/i;

export function extractArxivId(input: string): string | null {
  const text = input.trim();
  const url = httpUrl(text);
  if (url) {
    if (!/^(?:(?:www|export)\.)?arxiv\.org$/.test(url.hostname)) return null;
    const id = url.pathname
      .match(/^\/(?:abs|pdf|html|format)\/(.+?)\/?$/i)?.[1]
      ?.replace(/\.pdf$/i, '');
    return id && arxivIdentifier.test(id) ? id : null;
  }
  const id = text.replace(/^arxiv:\s*/i, '');
  return arxivIdentifier.test(id) ? id : null;
}

export function extractIsbn(input: string): string | null {
  const candidates = input.matchAll(
    /(?<!\d)(?:97[89](?:[ \t-]*\d){10}|(?:\d[ \t-]*){9}[\dX])(?!\w)/gi,
  );
  for (const match of candidates) {
    const isbn = match[0].replace(/[\s-]/g, '').toUpperCase();
    const sum = [...isbn].reduce((total, digit, index) => {
      const weight = isbn.length === 10 ? 10 - index : 1 + 2 * (index % 2);
      return total + (digit === 'X' ? 10 : Number(digit)) * weight;
    }, 0);
    if (sum % (isbn.length === 10 ? 11 : 10) === 0) return isbn;
  }
  return null;
}

function personName(value: unknown): SourceAuthor | undefined {
  const name = clean(value);
  if (!name) return;
  const comma = name.indexOf(',');
  if (comma > 0)
    return {
      last: name.slice(0, comma).trim(),
      first: name.slice(comma + 1).trim(),
    };
  const space = name.lastIndexOf(' ');
  return space < 0
    ? { last: name }
    : { first: name.slice(0, space), last: name.slice(space + 1) };
}

function isAuthor(author: SourceAuthor | undefined): author is SourceAuthor {
  return author !== undefined;
}

function withoutEmptySourceFields(
  source: MetadataLookupResult['source'],
): MetadataLookupResult['source'] {
  for (const key of Object.keys(source) as Array<keyof SourceItem>) {
    if (source[key] === undefined) delete source[key];
  }
  return source;
}

function result(
  source: MetadataLookupResult['source'],
  resolvedFrom: MetadataLookupResult['resolvedFrom'],
  pdfUrl?: string,
): MetadataLookupResult {
  return {
    source: withoutEmptySourceFields(source),
    resolvedFrom,
    ...(pdfUrl ? { pdfUrl } : {}),
  };
}

async function request(
  url: string,
  fetchImpl: Fetch,
  accept: string,
): Promise<Response> {
  const response = await fetchImpl(url, { headers: { Accept: accept } });
  if (!response.ok)
    throw new Error(
      `Metadata request failed (HTTP ${response.status}) for ${url}`,
    );
  return response;
}

const crossrefTypes: Record<string, SourceType> = {
  'journal-article': 'article',
  'proceedings-article': 'inproceedings',
  'book-chapter': 'incollection',
  'book-part': 'incollection',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  dissertation: 'phdthesis',
  'posted-content': 'preprint',
  report: 'techreport',
  'web-content': 'webpage',
};

function textContent(node: DefaultTreeAdapterTypes.Node): string {
  if (tree.isTextNode(node)) return tree.getTextNodeContent(node);
  return 'childNodes' in node ? node.childNodes.map(textContent).join('') : '';
}

export async function resolveDoi(
  doi: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractDoi(doi);
  if (!id) throw new Error('Invalid DOI');
  const response = await request(
    'https://api.crossref.org/works/' +
      id.split('/').map(encodeURIComponent).join('/'),
    fetchImpl,
    'application/json',
  );
  const message = record(record(await response.json()).message);
  const title = clean(list(message.title)[0]);
  if (!title) throw new Error(`Crossref returned no title for ${id}`);
  const doiValue = clean(message.DOI) ?? id;
  const url =
    httpUrl(clean(message.URL))?.href ?? `https://doi.org/${doiValue}`;
  const published = [
    'published',
    'issued',
    'published-print',
    'published-online',
    'created',
  ]
    .map((field) => list(list(record(message[field])['date-parts'])[0])[0])
    .map(yearFrom)
    .find(Boolean);
  const authors = list(message.author)
    .map((value): SourceAuthor | undefined => {
      const author = record(value);
      const last = clean(author.family);
      const first = clean(author.given);
      const literal = clean(author.name);
      if (last) return first ? { last, first } : { last };
      if (literal) return { last: literal, literal };
      return first ? { last: first } : undefined;
    })
    .filter(isAuthor);
  const pdf = list(message.link)
    .map(record)
    .find(
      (link) =>
        clean(link['content-type'])?.toLowerCase() === 'application/pdf',
    );
  const abstract = clean(message.abstract);
  const type = clean(message.type) ?? '';
  return result(
    {
      title,
      type: Object.hasOwn(crossrefTypes, type) ? crossrefTypes[type] : 'misc',
      doi: doiValue,
      url,
      authors: authors.length ? authors : undefined,
      year: published,
      venue: clean(list(message['container-title'])[0]),
      volume: clean(message.volume),
      issue: clean(message.issue),
      pages: clean(message.page),
      publisher: clean(message.publisher),
      isbn: clean(list(message.ISBN)[0]),
      abstract:
        abstract &&
        clean(
          textContent(parseFragment(abstract.replace(/(<\/?)\w+:/g, '$1'))),
        ),
    },
    'doi',
    httpUrl(clean(pdf?.URL), url)?.href,
  );
}

const atomParser = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
});

export async function resolveArxiv(
  arxivId: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractArxivId(arxivId);
  if (!id) throw new Error('Invalid arXiv ID');
  const response = await request(
    `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`,
    fetchImpl,
    'application/atom+xml',
  );
  const xml = await response.text();
  if (/<!DOCTYPE/i.test(xml))
    throw new Error('Unexpected document type in arXiv response');
  const entry = record(
    list(record(record(atomParser.parse(xml)).feed).entry)[0],
  );
  const title = clean(entry.title);
  if (!title || title.toLowerCase() === 'error')
    throw new Error(`arXiv returned no record for ${id}`);
  const authors = list(entry.author)
    .map((value) => personName(record(value).name))
    .filter(isAuthor);
  return result(
    {
      title,
      type: 'preprint',
      arxivId: id,
      url: `https://arxiv.org/abs/${id}`,
      authors: authors.length ? authors : undefined,
      year: yearFrom(entry.published),
      abstract: clean(entry.summary),
      venue: clean(entry.journal_ref) ?? 'arXiv',
      doi: extractDoi(clean(entry.doi) ?? '') ?? undefined,
    },
    'arxiv',
    `https://arxiv.org/pdf/${id}.pdf`,
  );
}

export async function resolveIsbn(
  isbn: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractIsbn(isbn);
  if (!id) throw new Error('Invalid ISBN');
  const key = `ISBN:${id}`;
  const response = await request(
    'https://openlibrary.org/api/books?bibkeys=' +
      key +
      '&jscmd=data&format=json',
    fetchImpl,
    'application/json',
  );
  const entry = record(record(await response.json())[key]);
  const title = clean(entry.title);
  if (!title) throw new Error(`Open Library returned no record for ${id}`);
  const authors = list(entry.authors)
    .map((value) => personName(record(value).name))
    .filter(isAuthor);
  const publishers = list(entry.publishers)
    .map((value) => clean(record(value).name))
    .filter(Boolean);
  const subtitle = clean(entry.subtitle);
  return result(
    {
      title: subtitle ? `${title}: ${subtitle}` : title,
      type: 'book',
      isbn: id,
      authors: authors.length ? authors : undefined,
      year: yearFrom(entry.publish_date),
      publisher: publishers.join(', ') || undefined,
      url:
        httpUrl(clean(entry.url), 'https://openlibrary.org')?.href ??
        `https://openlibrary.org/isbn/${id}`,
    },
    'isbn',
  );
}

const schemaTypes: Record<string, SourceType> = {
  scholarlyarticle: 'article',
  article: 'article',
  newsarticle: 'article',
  techarticle: 'article',
  report: 'techreport',
  thesis: 'phdthesis',
  book: 'book',
  chapter: 'incollection',
  webpage: 'webpage',
  blogposting: 'webpage',
};

function schemaType(value: Data): SourceType | undefined {
  return list(value['@type'])
    .map((type) => clean(type)?.split(/[/#]/).at(-1)?.toLowerCase())
    .map((type) =>
      type && Object.hasOwn(schemaTypes, type) ? schemaTypes[type] : undefined,
    )
    .find(Boolean);
}

function schemaObjects(value: unknown): Data[] {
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
  if (last) return first ? { last, first } : { last };
  const name = clean(data.name);
  if (
    name &&
    list(data['@type']).some((type) => clean(type)?.endsWith('Organization'))
  ) {
    return { last: name, literal: name };
  }
  return personName(name ?? value);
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

export function extractMetadataFromHtml(
  html: string,
  url: string,
): MetadataLookupResult {
  const meta = new Map<string, string[]>();
  const links: Array<Record<string, string>> = [];
  const schemas: Data[] = [];
  let titleTag: string | undefined;
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) break;
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        nodes.push(node.childNodes[index]);
    }
    if (!tree.isElementNode(node)) continue;
    const attrs = Object.fromEntries(
      node.attrs.map(({ name, value }) => [name, value]),
    );
    if (node.tagName === 'meta') {
      const name = (attrs.name || attrs.property || attrs.itemprop)
        ?.trim()
        .toLowerCase();
      const content = clean(attrs.content);
      if (name && content) meta.set(name, [...(meta.get(name) ?? []), content]);
    }
    if (['link', 'a', 'base', 'embed', 'object'].includes(node.tagName))
      links.push({ ...attrs, tag: node.tagName });
    if (node.tagName === 'title') titleTag ??= clean(textContent(node));
    if (
      node.tagName === 'script' &&
      attrs.type?.trim().toLowerCase() === 'application/ld+json'
    ) {
      try {
        for (const schema of schemaObjects(JSON.parse(textContent(node))))
          schemas.push(schema);
      } catch {
        // Malformed JSON-LD is common; the remaining page metadata still applies.
      }
    }
  }
  const first = (...keys: string[]) =>
    keys.map((key) => meta.get(key)?.[0]).find(Boolean);
  const schema =
    schemas.find(
      (entry) => schemaType(entry) && schemaType(entry) !== 'webpage',
    ) ??
    schemas.find((entry) => schemaType(entry) === 'webpage') ??
    schemas.find((entry) => clean(entry.headline)) ??
    {};
  const canonical = links.find(
    (link) => link.tag === 'link' && /\bcanonical\b/i.test(link.rel ?? ''),
  )?.href;
  const base =
    httpUrl(links.find((link) => link.tag === 'base')?.href, url)?.href ?? url;
  const sourceUrl =
    httpUrl(canonical ?? first('og:url') ?? clean(schema.url), base)?.href ??
    url;
  const citationAuthors =
    meta.get('citation_author') ??
    meta.get('dc.creator') ??
    meta.get('dcterms.creator') ??
    meta.get('dc:creator');
  const authors = (
    citationAuthors
      ? citationAuthors.map(personName)
      : list(schema.author).map(schemaAuthor)
  ).filter(isAuthor);
  const fallbackAuthor = personName(first('author', 'article:author'));
  if (!authors.length && fallbackAuthor) authors.push(fallbackAuthor);
  const identifiers = [
    'dc.identifier',
    'dcterms.identifier',
    'dc:identifier',
  ].flatMap((name) => meta.get(name) ?? []);
  const doi =
    [first('citation_doi', 'prism.doi'), ...identifiers, sourceUrl, url]
      .map((value) => extractDoi(value ?? ''))
      .find(Boolean) ?? schemaIdentifier(schema.identifier, 'doi');
  const arxivId =
    [
      first('citation_arxiv_id', 'citation_arxiv', 'arxiv'),
      ...identifiers,
      sourceUrl,
      url,
    ]
      .map((value) => extractArxivId(value ?? ''))
      .find(Boolean) ?? schemaIdentifier(schema.identifier, 'arxiv');
  const venue =
    first(
      'citation_journal_title',
      'citation_conference_title',
      'citation_book_title',
      'prism.publicationname',
      'dc.source',
    ) ?? clean(record(schema.isPartOf).name);
  const type = arxivId
    ? 'preprint'
    : first('citation_conference_title')
      ? 'inproceedings'
      : first('citation_journal_title')
        ? 'article'
        : first('citation_dissertation_institution')
          ? 'phdthesis'
          : (schemaType(schema) ?? (doi ? 'article' : 'webpage'));
  const startPage = first('citation_firstpage') ?? clean(schema.pageStart);
  const endPage = first('citation_lastpage') ?? clean(schema.pageEnd);
  const title =
    first('citation_title', 'dc.title', 'dcterms.title', 'dc:title') ??
    clean(schema.headline) ??
    clean(schema.name) ??
    first('og:title', 'twitter:title') ??
    titleTag ??
    sourceUrl;
  const pdfMeta = first('citation_pdf_url', 'eprints.document_url');
  const pdfSchema = list(schema.encoding)
    .map(record)
    .find(
      (entry) =>
        clean(entry.encodingFormat)?.toLowerCase() === 'application/pdf',
    );
  const pdfLink = links
    .map((link) => {
      const href = link.href ?? link.src ?? link.data;
      const target = httpUrl(href, base);
      if (
        target &&
        (link.type?.split(';')[0].trim().toLowerCase() === 'application/pdf' ||
          /\.pdf$/i.test(target.pathname) ||
          /\.pdf$/i.test(link.download ?? ''))
      )
        return target.href;
      return undefined;
    })
    .find(Boolean);
  return result(
    {
      title,
      url: sourceUrl,
      type,
      doi,
      arxivId,
      venue,
      authors: authors.length ? authors : undefined,
      year: yearFrom(
        first(
          'citation_publication_date',
          'citation_date',
          'citation_year',
          'dc.date',
          'dcterms.issued',
          'dc:date',
          'article:published_time',
        ) ??
          schema.datePublished ??
          schema.dateCreated,
      ),
      volume:
        first('citation_volume', 'prism.volume') ?? clean(schema.volumeNumber),
      issue:
        first('citation_issue', 'prism.number') ?? clean(schema.issueNumber),
      pages:
        first('citation_pages') ??
        clean(schema.pagination) ??
        (startPage && endPage && startPage !== endPage
          ? `${startPage}--${endPage}`
          : (startPage ?? endPage)),
      publisher:
        first(
          'citation_publisher',
          'dc.publisher',
          'dcterms.publisher',
          'dc:publisher',
        ) ??
        clean(record(schema.publisher).name) ??
        clean(schema.publisher),
      isbn:
        extractIsbn(first('citation_isbn') ?? clean(schema.isbn) ?? '') ??
        undefined,
      abstract:
        first(
          'citation_abstract',
          'dc.description',
          'dcterms.abstract',
          'dc:description',
        ) ??
        clean(schema.abstract) ??
        clean(schema.description) ??
        first('og:description', 'description'),
    },
    'url',
    pdfHref(pdfMeta, base) ??
      pdfHref(clean(pdfSchema?.contentUrl), base) ??
      pdfLink,
  );
}

export async function resolveUrl(
  url: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const target = httpUrl(url.trim());
  if (!target) throw new Error('Expected an HTTP or HTTPS URL');
  const response = await request(
    target.href,
    fetchImpl,
    'text/html, application/xhtml+xml',
  );
  const base = httpUrl(response.url)?.href ?? target.href;
  const extracted = extractMetadataFromHtml(await response.text(), base);
  const arxivId = extracted.source.arxivId ?? extractArxivId(target.href);
  const doi = extracted.source.doi ?? extractDoi(target.href);
  // Keep usable page metadata if one provider is unavailable.
  const resolvers: Array<() => Promise<MetadataLookupResult>> = [];
  if (arxivId) resolvers.push(() => resolveArxiv(arxivId, fetchImpl));
  if (doi) resolvers.push(() => resolveDoi(doi, fetchImpl));
  for (const resolve of resolvers) {
    try {
      const enriched = await resolve();
      return result(
        { ...extracted.source, ...enriched.source },
        enriched.resolvedFrom,
        enriched.pdfUrl ?? extracted.pdfUrl,
      );
    } catch {
      // Try the next identifier or return the extracted page.
    }
  }
  return extracted;
}

export async function resolveIdentifierOrUrl(
  input: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const text = input.trim();
  if (/@[a-z]+\s*[{(]/i.test(text) && !httpUrl(text)) {
    const entry = parseBibtex(text).find((source) => source.title);
    if (entry?.title) return result({ ...entry, title: entry.title }, 'bibtex');
    throw new Error('No BibTeX entry with a title');
  }
  const arxivId = extractArxivId(text);
  if (arxivId) return resolveArxiv(arxivId, fetchImpl);
  const url = httpUrl(text);
  const doi = extractDoi(text);
  if (doi && (!url || /^(?:dx\.)?doi\.org$/.test(url.hostname)))
    return resolveDoi(doi, fetchImpl);
  if (url) return resolveUrl(url.href, fetchImpl);
  const isbn = extractIsbn(text);
  if (isbn) return resolveIsbn(isbn, fetchImpl);
  throw new Error('Enter a DOI, arXiv ID, ISBN, HTTP(S) URL, or BibTeX entry');
}
