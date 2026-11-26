import { XMLParser } from 'fast-xml-parser';
import {
  type DefaultTreeAdapterTypes,
  parse,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';
import { parseBibtex } from './bibtex.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  isCorruptedOrPlaceholderTitle,
  isOrganizationAuthor,
  normalizeTitle,
  stripAuthorAffiliations,
  subtitleAwareTitleSimilarity,
  supplementaryTitle,
  titleSimilarity,
} from './title-matching.js';
import type {
  MetadataConsolidationResult,
  MetadataLookupResult,
  OpenAccessPdfCandidate,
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

export function extractAllDois(input: string): string[] {
  const url = httpUrl(input.trim());
  const text = (url?.pathname ?? input).replace(
    /%(?:2f|28|29|3a|3b|2b)/gi,
    decodeURIComponent,
  );
  const dois = new Set<string>();
  for (const match of text.matchAll(
    /\b10\.\d{4,9}(?:\.\d+)*\/[^\s"'<>?#⟩›»”’）】」]+/gi,
  )) {
    let doi = match[0].replace(/[.,;:]+$/, '');
    const pairs = { ')': '(', ']': '[', '}': '{' } as const;
    while (doi) {
      const tail = doi.at(-1) as keyof typeof pairs;
      const opening = pairs[tail];
      if (!opening || doi.split(tail).length <= doi.split(opening).length)
        break;
      doi = doi.slice(0, -1).replace(/[.,;:]+$/, '');
    }
    doi = doi.replace(
      /(?:\/(?:html|full|abs|pdf|epdf|pdfdirect|abstract|references|meta|download|suppl|metrics|citations))+\/?$/i,
      '',
    );
    if (/^10\.1101\//i.test(doi)) doi = doi.replace(/v\d+$/i, '');
    if (doi.length - doi.indexOf('/') - 1 >= 3) dois.add(doi);
  }
  return [...dois];
}

export function extractDoi(input: string): string | null {
  return extractAllDois(input)[0] ?? null;
}

const arxivIdentifier =
  /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?$/i;

export function extractArxivId(input: string): string | null {
  const text = input.trim();
  if (arxivIdentifier.test(text)) return text;
  return (
    text.match(
      /(?:\b10\.48550\/arxiv\.|\barxiv(?::\s*|\s+)|\bcorr[,\s]+abs\/|(?<![\w.-])(?:https?:\/\/)?(?:(?:www|export)\.)?arxiv\.org\/(?:abs|pdf|html|format)\/|(?<![\w.-])(?:https?:\/\/)?huggingface\.co\/papers\/)((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?)(?!\w)/i,
    )?.[1] ?? null
  );
}

export function extractAllIsbns(input: string): string[] {
  const candidates = input.matchAll(
    /(?<!\d)(?:97[89](?:[ \t–—−-]*\d){10}|(?:\d[ \t–—−-]*){9}[\dX])(?!\w)/gi,
  );
  const isbns = new Set<string>();
  for (const match of candidates) {
    const isbn = match[0].replace(/[\s–—−-]/g, '').toUpperCase();
    if (
      /^20\d{8}$/.test(isbn) &&
      !/\bISBN(?:-10)?\s*:?\s*$/i.test(input.slice(0, match.index))
    )
      continue;
    const sum = [...isbn].reduce((total, digit, index) => {
      const weight = isbn.length === 10 ? 10 - index : 1 + 2 * (index % 2);
      return total + (digit === 'X' ? 10 : Number(digit)) * weight;
    }, 0);
    if (sum % (isbn.length === 10 ? 11 : 10) !== 0) continue;
    if (isbn.length === 13) {
      isbns.add(isbn);
      continue;
    }
    const prefix = `978${isbn.slice(0, 9)}`;
    const weighted = [...prefix].reduce(
      (total, digit, index) => total + Number(digit) * (1 + 2 * (index % 2)),
      0,
    );
    isbns.add(`${prefix}${(10 - (weighted % 10)) % 10}`);
  }
  return [...isbns];
}

export function extractIsbn(input: string): string | null {
  return extractAllIsbns(input)[0] ?? null;
}

export function extractPmid(input: string): string | null {
  return (
    input.trim().match(/^(\d{1,9})$/)?.[1] ??
    input.match(
      /(?:\bPMID\s*:?\s*|\bpubmed\.ncbi\.nlm\.nih\.gov\/)(\d{1,9})(?!\w)/i,
    )?.[1] ??
    null
  );
}

export function extractPmcid(input: string): string | null {
  return input.match(/\bPMC\d+\b/i)?.[0].toUpperCase() ?? null;
}

export function parseSourceAuthor(value: unknown): SourceAuthor | undefined {
  const name = clean(
    typeof value === 'string' ? stripAuthorAffiliations(value) : value,
  );
  if (!name) return;
  if (isOrganizationAuthor(name)) return { last: name, literal: name };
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
  externalSignal?: AbortSignal,
): Promise<Response> {
  const headers = { Accept: accept };
  const options = {
    headers: /^(?:https:\/\/(?:api\.crossref\.org|api\.openalex\.org)\/)/.test(
      url,
    )
      ? {
          ...headers,
          'User-Agent':
            'Ziegel/0.1 (+https://github.com/luishugoooo/ziegel; mailto:support@ziegel.app)',
        }
      : headers,
  };
  const fetchAttempt = () => {
    const timeout = AbortSignal.timeout(8000);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeout])
      : timeout;
    return fetchImpl(url, { ...options, signal });
  };
  let response = await fetchAttempt();
  const crossref = url.startsWith('https://api.crossref.org/');
  for (
    let attempt = 0;
    (response.status === 429 && attempt < (crossref ? 2 : 1)) ||
    (response.status === 503 && attempt === 0);
    attempt++
  ) {
    const retry = response.headers.get('Retry-After');
    const delay = retry
      ? Number.isFinite(Number(retry))
        ? Number(retry) * 1000
        : Date.parse(retry) - Date.now()
      : crossref
        ? 100 * (attempt + 1) + Math.random() * 50
        : 250;
    await response.body?.cancel().catch(() => undefined);
    const wait = Math.max(
      0,
      Math.min(crossref ? 1500 : 3000, Number.isFinite(delay) ? delay : 250),
    );
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    response = await fetchAttempt();
  }
  if (!response.ok)
    throw Object.assign(
      new Error(`Metadata request failed (HTTP ${response.status}) for ${url}`),
      { status: response.status },
    );
  return response;
}

const crossrefTypes: Record<string, SourceType> = {
  'journal-article': 'article',
  'proceedings-article': 'inproceedings',
  'book-chapter': 'incollection',
  'book-section': 'incollection',
  'reference-entry': 'incollection',
  'reference-book': 'book',
  'report-component': 'techreport',
  'report-series': 'techreport',
  standard: 'techreport',
  proceedings: 'book',
  dataset: 'misc',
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
  const { metadata, provider } = await lookupDoi(doi, fetchImpl);
  if (provider === 'crossref') metadata.source.type ??= 'misc';
  return metadata;
}

async function lookupDoi(doi: string, fetchImpl: Fetch) {
  const id = extractDoi(doi);
  if (!id) throw new Error('Invalid DOI');
  const url =
    'https://api.crossref.org/works/' +
    id.split('/').map(encodeURIComponent).join('/');
  try {
    const response = await request(url, fetchImpl, 'application/json');
    const metadata = crossrefMetadata(
      record(record(await response.json()).message),
      id,
    );
    if (metadata) return { metadata, provider: 'crossref' as const };
  } catch {
    // DataCite also registers DOIs and can respond when Crossref is unavailable.
  }
  return {
    metadata: await resolveDataCite(id, fetchImpl),
    provider: 'datacite' as const,
  };
}

function markupText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const html = value
    .replace(/(<\/?)\w+:/g, '$1')
    .replace(/<\/?(?:p|br|div|section|title)\b[^>]*>/gi, ' ');
  return clean(textContent(parseFragment(html)));
}

function withSubtitle(title: string, subtitle?: string): string {
  return subtitle && !normalizeTitle(title).includes(normalizeTitle(subtitle))
    ? `${title}: ${subtitle}`
    : title;
}

function crossrefMetadata(
  message: Data,
  id?: string,
): MetadataLookupResult | undefined {
  const title = markupText(list(message.title)[0]);
  if (!title) return;
  const doiValue = clean(message.DOI) ?? id;
  const url =
    httpUrl(clean(message.URL))?.href ??
    (doiValue ? `https://doi.org/${doiValue}` : undefined);
  const published = [
    'published-print',
    'published',
    'issued',
    'published-online',
    'created',
  ]
    .map((field) => list(list(record(message[field])['date-parts'])[0])[0])
    .map(yearFrom)
    .find(Boolean);
  const authors = (
    list(message.author).length ? list(message.author) : list(message.editor)
  )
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
  const type = clean(message.type) ?? '';
  return result(
    {
      title: withSubtitle(title, markupText(list(message.subtitle)[0])),
      type: Object.hasOwn(crossrefTypes, type)
        ? crossrefTypes[type]
        : undefined,
      doi: doiValue,
      url,
      authors: authors.length ? authors : undefined,
      year: published,
      venue: markupText(list(message['container-title'])[0]),
      volume: clean(message.volume),
      issue: clean(message.issue),
      pages: clean(message.page),
      publisher: clean(message.publisher),
      isbn: extractIsbn(list(message.ISBN).join(' ')) ?? undefined,
      abstract: markupText(message.abstract),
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
    .map((value) => parseSourceAuthor(record(value).name))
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
  const match = await lookupIsbn(id, fetchImpl);
  if (!match) throw new Error(`No catalog record for ISBN ${id}`);
  match.metadata.source.isbn ??= id;
  return match.metadata;
}

export async function searchCrossrefByIsbn(
  isbn: string,
  fetchImpl: Fetch = globalThis.fetch,
) {
  const id = extractIsbn(isbn);
  if (!id) throw new Error('Invalid ISBN');
  const response = await request(
    `https://api.crossref.org/works?filter=isbn:${id}&rows=5`,
    fetchImpl,
    'application/json',
  );
  return list(record(record(await response.json()).message).items)
    .map((entry) => crossrefMetadata(record(entry)))
    .filter((entry) => entry !== undefined)
    .sort(
      (a, b) =>
        Number(b.source.type === 'book') - Number(a.source.type === 'book'),
    );
}

async function lookupIsbn(
  id: string,
  fetchImpl: Fetch,
  accept = (_: MetadataLookupResult) => true,
) {
  const responses = await Promise.allSettled([
    searchCrossrefByIsbn(id, fetchImpl),
    searchLobid(id, fetchImpl),
    openLibraryIsbn(id, fetchImpl).then((entry) => [entry]),
  ]);
  const providers = ['crossref', 'lobid', 'openlibrary'] as const;
  const matches = responses.flatMap((response, index) =>
    response.status === 'fulfilled'
      ? response.value
          .filter(accept)
          .map((metadata) => ({ metadata, provider: providers[index] }))
      : [],
  );
  const book = matches.find(({ metadata }) => metadata.source.type === 'book');
  if (book) return book;
  try {
    const metadata = (await searchK10plus(id, fetchImpl)).find(accept);
    if (metadata) return { metadata, provider: 'k10plus' as const };
  } catch {
    // Keep any compatible catalog record already available.
  }
  return matches[0];
}

async function searchLobid(id: string, fetchImpl: Fetch) {
  const response = await request(
    `https://lobid.org/resources/search?q=isbn:${id}&format=json&size=3`,
    fetchImpl,
    'application/json',
  );
  return list(record(await response.json()).member).flatMap((value) => {
    const entry = record(value);
    const title = clean(entry.title);
    if (!title) return [];
    const authors = list(entry.contribution)
      .map((value) => parseSourceAuthor(record(record(value).agent).label))
      .filter(isAuthor);
    const publication = record(list(entry.publication)[0]);
    return [
      result(
        {
          title: withSubtitle(
            title,
            clean(list(entry.otherTitleInformation)[0]),
          ),
          type: 'book',
          authors: authors.length ? authors : undefined,
          isbn: extractIsbn(list(entry.isbn).join(' ')) ?? id,
          year: yearFrom(publication.startDate),
          publisher: clean(list(publication.publishedBy)[0]),
          url: httpUrl(clean(entry.id))?.href,
        },
        'isbn',
      ),
    ];
  });
}

async function searchK10plus(id: string, fetchImpl: Fetch) {
  const response = await request(
    `https://sru.k10plus.de/opac-de-627?version=1.1&operation=searchRetrieve&query=pica.isb%3D${id}&recordSchema=mods36&maximumRecords=2`,
    fetchImpl,
    'application/xml',
  );
  const xml = await response.text();
  if (/<!DOCTYPE/i.test(xml)) return [];
  const parser = new XMLParser({
    removeNSPrefix: true,
    parseTagValue: false,
    ignoreAttributes: false,
  });
  const root = record(record(parser.parse(xml)).searchRetrieveResponse);
  return list(record(root.records).record).flatMap((value) => {
    const entry = record(record(record(value).recordData).mods);
    const heading = record(list(entry.titleInfo)[0]);
    const title = clean(heading.title);
    if (!title) return [];
    const authors = list(entry.name)
      .map((value) => {
        const parts = list(record(value).namePart);
        const last = clean(
          record(parts.find((part) => record(part)['@_type'] === 'family'))[
            '#text'
          ],
        );
        const first = clean(
          record(parts.find((part) => record(part)['@_type'] === 'given'))[
            '#text'
          ],
        );
        return last ? { last, first } : parseSourceAuthor(parts[0]);
      })
      .filter(isAuthor);
    const publication = record(list(entry.originInfo)[0]);
    const date = list(publication.dateIssued)[0];
    return [
      result(
        {
          title: withSubtitle(title, clean(heading.subTitle)),
          type: 'book',
          authors: authors.length ? authors : undefined,
          isbn: id,
          year: yearFrom(record(date)['#text'] ?? date),
          publisher: clean(list(publication.publisher)[0]),
        },
        'isbn',
      ),
    ];
  });
}

async function openLibraryIsbn(
  id: string,
  fetchImpl: Fetch,
): Promise<MetadataLookupResult> {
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
    .map((value) => parseSourceAuthor(record(value).name))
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
  medicalscholarlyarticle: 'article',
  bookchapter: 'incollection',
  preprint: 'preprint',
  report: 'techreport',
  thesis: 'phdthesis',
  book: 'book',
  chapter: 'incollection',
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

function serializedAbstract(value?: string): string | undefined {
  if (!value || !/^a:\d+:\{/.test(value)) return markupText(value);
  const content = value.match(/s:7:"content";s:(\d+):"/);
  if (!content || content.index === undefined) return;
  const start = content.index + content[0].length;
  const bytes = new TextEncoder().encode(value.slice(start));
  const length = Number(content[1]);
  if (bytes[length] === 34 && bytes[length + 1] === 59)
    return markupText(new TextDecoder().decode(bytes.subarray(0, length)));
}

function referenceContainer(node: DefaultTreeAdapterTypes.Element): boolean {
  for (
    let parent = node.parentNode;
    parent && tree.isElementNode(parent);
    parent = parent.parentNode
  ) {
    if (
      parent.attrs.some(
        ({ name, value }) =>
          (name === 'role' &&
            /doc-(?:bibliography|footnote|endnote)/i.test(value)) ||
          (['id', 'class'].includes(name) &&
            /\b(?:references?|bibliography|footnotes?|reflist|ref-list|ref-bib|citations?)\b/i.test(
              value,
            )),
      )
    )
      return true;
  }
  return false;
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

export function extractMetadataFromHtml(
  html: string,
  url: string,
): MetadataLookupResult {
  const meta = new Map<string, string[]>();
  const links: Array<Record<string, string>> = [];
  const schemas: Data[] = [];
  const coins: URLSearchParams[] = [];
  const domAuthors: string[] = [];
  let domAbstract: string | undefined;
  const googleBook = new Map<string, string>();
  const elementClass = (element: DefaultTreeAdapterTypes.Element) =>
    element.attrs.find(({ name }) => name === 'class')?.value ?? '';
  const page = httpUrl(url);
  const host = page?.hostname ?? '';
  const wikipedia = /(?:^|\.)wikipedia\.org$/i.test(host);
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
        .toLowerCase()
        .replace(/^bepress_citation_/, 'citation_');
      const content =
        name === 'citation_abstract' && /^a:\d+:\{/.test(attrs.content ?? '')
          ? attrs.content
          : clean(attrs.content);
      if (name && content) meta.set(name, [...(meta.get(name) ?? []), content]);
    }
    if (
      ['link', 'a', 'base', 'embed', 'object'].includes(node.tagName) &&
      (node.tagName === 'link' ||
        node.tagName === 'base' ||
        !referenceContainer(node))
    )
      links.push({
        ...attrs,
        tag: node.tagName,
        text: clean(textContent(node)) ?? '',
        icon: node.childNodes
          .filter(tree.isElementNode)
          .map(elementClass)
          .join(' '),
      });
    if (
      !wikipedia &&
      node.tagName === 'span' &&
      /(?:^|\s)Z3988(?:\s|$)/.test(attrs.class ?? '')
    )
      coins.push(new URLSearchParams(attrs.title));
    if (/\bltx_personname\b/.test(attrs.class ?? '')) {
      const name = clean(textContent(node))?.replace(/\s*\d+\s*$/, '');
      if (name) domAuthors.push(name);
    }
    if (
      /\b(?:ltx_abstract|article-abstract)\b/.test(attrs.class ?? '') ||
      (/(?:^|\.)nber\.org$/.test(host) &&
        /\bpage-header__intro-inner\b/.test(attrs.class ?? ''))
    )
      domAbstract ??= clean(textContent(node))?.replace(/^Abstract\s*/i, '');
    if (
      /^h[2-6]$/.test(node.tagName) &&
      /^abstract$/i.test(clean(textContent(node)) ?? '')
    ) {
      const siblings = node.parentNode?.childNodes ?? [];
      for (const next of siblings
        .slice(siblings.indexOf(node) + 1)
        .filter(tree.isElementNode)
        .slice(0, 3)) {
        if (!['p', 'span', 'div'].includes(next.tagName)) break;
        const text = clean(textContent(next));
        if (text) {
          domAbstract ??= text;
          break;
        }
      }
    }
    if (
      /^books\.google\./.test(host) &&
      node.tagName === 'tr' &&
      /\bmetadata_row\b/.test(attrs.class ?? '')
    ) {
      const [label, cell] = node.childNodes.filter(tree.isElementNode);
      const key = label && clean(textContent(label))?.toLowerCase();
      const value =
        cell &&
        clean(
          key && /^(?:author|autor)/.test(key)
            ? cell.childNodes
                .map(textContent)
                .filter((name) => /\p{L}/u.test(name))
                .join('; ')
            : textContent(cell),
        );
      if (key && value) googleBook.set(key, value);
    }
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
    coinAuthor ? [{ last: coinAuthor, first: coinValue('aufirst') }] : [],
    meta.get('citation_editor')?.map(parseSourceAuthor),
    list(schema.editor).map(schemaAuthor),
    meta.get('dc.contributor')?.map(parseSourceAuthor),
    [parseSourceAuthor(first('author', 'article:author'))],
  ]
    .map((names) => names?.filter(isAuthor))
    .find((names) => names?.length);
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
    [first('citation_doi', 'prism.doi'), ...identifiers, sourceUrl, url]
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
  const genericTitle = first('og:title') ?? clean(schema.name) ?? titleTag;
  const title =
    sourceType === 'webpage'
      ? (genericTitle ?? explicitTitle ?? clean(schema.headline) ?? sourceUrl)
      : (explicitTitle ??
        coinValue('atitle', 'btitle', 'title') ??
        clean(schema.headline) ??
        genericTitle?.replace(/^Paper page - /, '') ??
        sourceUrl);
  const pdfMeta = first('citation_pdf_url', 'eprints.document_url');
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
        serializedAbstract(first('citation_abstract')) ??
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
  const pmid = extractPmid(text);
  if (pmid) return resolvePubmed(pmid, fetchImpl);
  if (url) return resolveUrl(url.href, fetchImpl);
  const isbn = extractIsbn(text);
  if (isbn) return resolveIsbn(isbn, fetchImpl);
  throw new Error('Enter a DOI, arXiv ID, ISBN, HTTP(S) URL, or BibTeX entry');
}

const dataCiteTypes: Record<string, SourceType> = {
  journalarticle: 'article',
  conferencepaper: 'inproceedings',
  book: 'book',
  bookchapter: 'incollection',
  dissertation: 'phdthesis',
  preprint: 'preprint',
  report: 'techreport',
};

export async function resolveDataCite(
  doi: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult> {
  const id = extractDoi(doi);
  if (!id) throw new Error('Invalid DOI');
  const response = await request(
    `https://api.datacite.org/dois/${encodeURIComponent(id)}`,
    fetchImpl,
    'application/json',
  );
  const work = record(record(record(await response.json()).data).attributes);
  const title = list(work.titles)
    .map((entry) => clean(record(entry).title))
    .find(Boolean);
  if (!title) throw new Error(`DataCite returned no title for ${id}`);
  const authors = list(work.creators)
    .map((entry) => {
      const creator = record(entry);
      const last = clean(creator.familyName);
      const first = clean(creator.givenName);
      const name = clean(creator.name);
      if (last) return first ? { first, last } : { last };
      if (creator.nameType === 'Organizational' && name)
        return { last: name, literal: name };
      return parseSourceAuthor(name ?? first);
    })
    .filter(isAuthor);
  const tags = list(work.subjects)
    .map((entry) => clean(record(entry).subject))
    .filter((subject) => subject !== undefined);
  const abstract = list(work.descriptions)
    .map(record)
    .find((entry) => entry.descriptionType === 'Abstract');
  const container = record(work.container);
  const doiValue = extractDoi(clean(work.doi) ?? '') ?? id;
  const arxivDoi = doiValue.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
  const arxivId =
    extractArxivId(arxivDoi ?? clean(work.url) ?? '') ?? undefined;
  const type =
    clean(record(work.types).resourceTypeGeneral)?.toLowerCase() ?? '';
  const url = httpUrl(clean(work.url))?.href ?? `https://doi.org/${doiValue}`;
  const pdf = list(work.contentUrl)
    .map((entry) => httpUrl(clean(entry), url))
    .find((entry) => entry && /\.pdf$/i.test(entry.pathname));
  return result(
    {
      title,
      doi: doiValue,
      arxivId,
      url,
      type: arxivId
        ? 'preprint'
        : Object.hasOwn(dataCiteTypes, type)
          ? dataCiteTypes[type]
          : undefined,
      authors: authors.length ? authors : undefined,
      tags: tags.length ? tags : undefined,
      year: yearFrom(work.publicationYear),
      publisher: clean(work.publisher) ?? clean(record(work.publisher).name),
      abstract: clean(abstract?.description),
      venue: clean(container.title),
      volume: clean(container.volume),
      issue: clean(container.issue),
      pages:
        [clean(container.firstPage), clean(container.lastPage)]
          .filter(Boolean)
          .join('--') || undefined,
    },
    'doi',
    pdf?.href ?? (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
  );
}

export async function searchCrossrefByTitle(
  title: string,
  firstAuthorLast?: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult[]> {
  const query = new URLSearchParams({ 'query.title': title, rows: '5' });
  if (firstAuthorLast) query.set('query.author', firstAuthorLast);
  const response = await request(
    `https://api.crossref.org/works?${query}`,
    fetchImpl,
    'application/json',
  );
  return list(record(record(await response.json()).message).items)
    .map((entry) => crossrefMetadata(record(entry)))
    .filter((entry) => entry !== undefined);
}

function openAlexAbstract(value: unknown): string | undefined {
  const words: Array<{ index: number; word: string }> = [];
  for (const [word, indices] of Object.entries(record(value))) {
    for (const index of list(indices)) {
      if (typeof index === 'number') words.push({ index, word });
    }
  }
  return clean(
    words
      .sort((a, b) => a.index - b.index)
      .map(({ word }) => word)
      .join(' '),
  );
}

const openAlexTypes: Record<string, SourceType> = {
  ...crossrefTypes,
  article: 'article',
  'conference-paper': 'inproceedings',
  preprint: 'preprint',
};

function looksLikePdfUrl(raw: string | undefined): string | undefined {
  const parsed = httpUrl(raw);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === 'doi.org' || host === 'dx.doi.org') return undefined;
  if (
    /\.pdf$/i.test(parsed.pathname) ||
    /\/(?:pdf|pdfdirect|bitstream)\//i.test(parsed.pathname) ||
    /\/article\/download\/\d+\/\d+/i.test(parsed.pathname)
  ) {
    return parsed.href;
  }
  return undefined;
}

function aclAnthologyPdfUrl(doi?: string, url?: string): string | undefined {
  const doiMatch = doi?.match(/^10\.18653\/v1\/(.+)$/i);
  if (doiMatch) return `https://aclanthology.org/${doiMatch[1]}.pdf`;
  const urlMatch = url?.match(
    /^https?:\/\/(?:www\.)?(?:aclweb\.org\/anthology|aclanthology\.org)\/([^/?#]+?)(?:\.pdf)?\/?$/i,
  );
  if (urlMatch) return `https://aclanthology.org/${urlMatch[1]}.pdf`;
  return undefined;
}

function repositoryPdfUrlFromLandingPage(
  raw: string | undefined,
): string | undefined {
  const parsed = httpUrl(raw);
  if (!parsed) return undefined;
  const href = parsed.href;
  const host = parsed.hostname.toLowerCase();
  const arxiv = extractArxivId(href);
  if (arxiv) return `https://arxiv.org/pdf/${arxiv}.pdf`;
  const acl = aclAnthologyPdfUrl(undefined, href);
  if (acl) return acl;
  const nberPaper = parsed.pathname.match(/^\/papers\/(w\d+)\/?$/i);
  if ((host === 'nber.org' || host === 'www.nber.org') && nberPaper) {
    return `https://www.nber.org/system/files/working_papers/${nberPaper[1]}/${nberPaper[1]}.pdf`;
  }
  const nberChapter = parsed.pathname.match(/^\/chapters\/(c\d+)\/?$/i);
  if ((host === 'nber.org' || host === 'www.nber.org') && nberChapter) {
    return `https://www.nber.org/system/files/chapters/${nberChapter[1]}/${nberChapter[1]}.pdf`;
  }
  const pmlr = parsed.pathname.match(/^\/(v\d+)\/([^/]+)\.html$/i);
  if (host === 'proceedings.mlr.press' && pmlr) {
    return `https://proceedings.mlr.press/${pmlr[1]}/${pmlr[2]}/${pmlr[2]}.pdf`;
  }
  const neurips = parsed.pathname.match(
    /^\/paper(?:_files)?\/paper\/(\d{4})\/hash\/([a-f0-9]+)-Abstract\.html$/i,
  );
  if (
    (host === 'proceedings.neurips.cc' || host === 'papers.nips.cc') &&
    neurips
  ) {
    return `https://proceedings.neurips.cc/paper_files/paper/${neurips[1]}/file/${neurips[2]}-Paper.pdf`;
  }
  if (host === 'openreview.net' && parsed.pathname === '/forum') {
    const id = parsed.searchParams.get('id');
    if (id) return `https://openreview.net/pdf?id=${encodeURIComponent(id)}`;
  }
  const hal = parsed.pathname.match(
    /^\/((?:hal|tel|cea|inria|inserm)-[a-z0-9-]+?)(?:v\d+)?\/?$/i,
  );
  if (
    (host === 'hal.science' ||
      host === 'hal.archives-ouvertes.fr' ||
      host.endsWith('.hal.science')) &&
    hal
  ) {
    return `https://hal.science/${hal[1]}/document`;
  }
  const iacr = parsed.pathname.match(/^\/(\d{4}\/\d+)\/?$/);
  if (host === 'eprint.iacr.org' && iacr) {
    return `https://eprint.iacr.org/${iacr[1]}.pdf`;
  }
  return looksLikePdfUrl(href);
}

function openAlexMetadata(work: Data): MetadataLookupResult | undefined {
  const title = clean(work.title) ?? clean(work.display_name);
  if (!title) return;
  const location = record(work.primary_location);
  const bestOa = record(work.best_oa_location);
  const venue = record(location.source);
  const biblio = record(work.biblio);
  const authors = list(work.authorships)
    .map((entry) =>
      parseSourceAuthor(record(record(entry).author).display_name),
    )
    .filter(isAuthor);
  const doi = extractDoi(clean(work.doi) ?? '') ?? undefined;
  const type = clean(work.type) ?? '';
  const landingUrl = httpUrl(clean(location.landing_page_url))?.href;
  const bestLandingUrl = httpUrl(clean(bestOa.landing_page_url))?.href;
  const pdfUrls: string[] = [];
  const addPdf = (candidate: string | undefined) => {
    const normalized = httpUrl(candidate)?.href;
    if (normalized && !pdfUrls.includes(normalized)) pdfUrls.push(normalized);
  };
  addPdf(clean(bestOa.pdf_url));
  addPdf(clean(location.pdf_url));
  for (const rawLoc of list(work.locations)) {
    const loc = record(rawLoc);
    if (loc.is_oa === false) continue;
    addPdf(clean(loc.pdf_url));
    addPdf(repositoryPdfUrlFromLandingPage(clean(loc.landing_page_url)));
  }
  addPdf(repositoryPdfUrlFromLandingPage(bestLandingUrl));
  addPdf(repositoryPdfUrlFromLandingPage(landingUrl));
  addPdf(aclAnthologyPdfUrl(doi, bestLandingUrl ?? landingUrl));
  const res = result(
    {
      title,
      doi,
      type: Object.hasOwn(openAlexTypes, type)
        ? openAlexTypes[type]
        : undefined,
      authors: authors.length ? authors : undefined,
      year: yearFrom(work.publication_year),
      venue: clean(venue.display_name),
      publisher: clean(venue.host_organization_name),
      volume: clean(biblio.volume),
      issue: clean(biblio.issue),
      pages:
        [clean(biblio.first_page), clean(biblio.last_page)]
          .filter(Boolean)
          .join('--') || undefined,
      abstract: openAlexAbstract(work.abstract_inverted_index),
      url: landingUrl ?? (doi ? `https://doi.org/${doi}` : undefined),
    },
    'citation',
    pdfUrls[0],
  );
  if (pdfUrls.length > 1) res.pdfUrls = pdfUrls;
  return res;
}

export async function searchOpenAlexByTitle(
  title: string,
  firstAuthorLast?: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<MetadataLookupResult[]> {
  const sanitized = title
    .replace(/[*:,?"|()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized) return [];
  const query = async (search: string) => {
    const response = await request(
      `https://api.openalex.org/works?${search}&per-page=5`,
      fetchImpl,
      'application/json',
    );
    return list(record(await response.json()).results).map(record);
  };
  const encoded = encodeURIComponent(sanitized);
  const results = await query(`filter=title.search:${encoded}`).catch(
    (error) => {
      if (
        !(error instanceof Error) ||
        !('status' in error) ||
        error.status !== 400
      )
        throw error;
      return [];
    },
  );
  const works = results.length ? results : await query(`search=${encoded}`);
  const author = firstAuthorLast ? [{ last: firstAuthorLast }] : undefined;
  return works
    .flatMap((work) => {
      const metadata = openAlexMetadata(work);
      return metadata
        ? [{ metadata, citations: Number(work.cited_by_count) || 0 }]
        : [];
    })
    .sort((left, right) => {
      const a = left.metadata.source;
      const b = right.metadata.source;
      return (
        Number(firstAuthorMatches(author, b.authors)) -
          Number(firstAuthorMatches(author, a.authors)) ||
        subtitleAwareTitleSimilarity(title, b.title) -
          subtitleAwareTitleSimilarity(title, a.title) ||
        right.citations - left.citations
      );
    })
    .map(({ metadata }) => metadata);
}

async function europePmc(
  query: string,
  fetchImpl: Fetch,
  signal?: AbortSignal,
): Promise<Data[]> {
  const response = await request(
    `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${query}&format=json&resultType=core`,
    fetchImpl,
    'application/json',
    signal,
  );
  return list(record(record(await response.json()).resultList).result).map(
    record,
  );
}

function europePmcPdfs(entry: Data): string[] {
  return list(record(entry.fullTextUrlList).fullTextUrl)
    .map(record)
    .filter(
      (url) =>
        /^pdf$/i.test(clean(url.documentStyle) ?? '') &&
        !/subscription|paid|restricted/i.test(clean(url.availability) ?? ''),
    )
    .map((url) => httpUrl(clean(url.url))?.href)
    .filter((href): href is string => Boolean(href));
}

function europePmcPdf(entry: Data): string | undefined {
  return europePmcPdfs(entry)[0];
}

export async function resolvePubmed(
  pmid: string,
  fetchImpl: Fetch = globalThis.fetch,
) {
  const id = extractPmid(pmid);
  if (!id) throw new Error('Invalid PMID');
  const entries = await europePmc(`EXT_ID:${id}`, fetchImpl);
  const entry = entries.find(
    (work) =>
      String(work.pmid ?? work.id) === id &&
      (!work.source || work.source === 'MED'),
  );
  const title = markupText(entry?.title);
  if (!entry || !title)
    throw new Error(`Europe PMC returned no record for PMID ${id}`);
  const authors = list(record(entry.authorList).author)
    .map((value) => {
      const author = record(value);
      const last = clean(author.lastName);
      return last
        ? { last, first: clean(author.firstName) }
        : parseSourceAuthor(author.collectiveName ?? author.fullName);
    })
    .filter(isAuthor);
  const journal = record(entry.journalInfo);
  return result(
    {
      title,
      type: 'article',
      pmid: id,
      pmcid: extractPmcid(clean(entry.pmcid) ?? '') ?? undefined,
      authors: authors.length ? authors : undefined,
      doi: extractDoi(clean(entry.doi) ?? '') ?? undefined,
      year: yearFrom(entry.pubYear),
      venue: clean(record(journal.journal).title),
      volume: clean(journal.volume),
      issue: clean(journal.issue),
      pages: clean(entry.pageInfo),
      abstract: markupText(entry.abstractText),
      url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
    },
    'pmid',
    europePmcPdf(entry),
  );
}

export function sourceOpenUrl(source: Partial<SourceItem>): string | undefined {
  const doi = extractDoi(source.doi ?? '');
  if (doi) return `https://doi.org/${encodeURI(doi)}`;
  const arxivId = extractArxivId(source.arxivId ?? '');
  if (arxivId) return `https://arxiv.org/abs/${encodeURIComponent(arxivId)}`;
  const pmcid = extractPmcid(source.pmcid ?? '');
  if (pmcid) return `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`;
  const pmid = extractPmid(source.pmid ?? '');
  if (pmid) return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  return httpUrl(source.url)?.href;
}

export interface OpenAccessPdfOptions {
  consolidationPdfUrl?: string;
  consolidationPdfUrls?: string[];
  skipOpenAlexLookup?: boolean;
  tried?: ReadonlySet<string>;
  signal?: AbortSignal;
}

/**
 * Lazily yields deduplicated Open Access PDF candidates for a source,
 * querying each external provider at most once and stopping as soon as the
 * caller succeeds or aborts.
 */
export async function* listOpenAccessPdfCandidates(
  source: Partial<SourceItem>,
  fetchImpl: Fetch = globalThis.fetch,
  options: OpenAccessPdfOptions = {},
): AsyncGenerator<OpenAccessPdfCandidate> {
  const seen = new Set<string>(options.tried);
  const { signal } = options;
  if (signal?.aborted) return;
  const accept = (url: string | undefined): string | undefined => {
    if (signal?.aborted) return;
    const normalized = httpUrl(url)?.href;
    if (!normalized || seen.has(normalized)) return undefined;
    seen.add(normalized);
    return normalized;
  };

  const arxivId = [source.arxivId, source.doi, source.url]
    .map((id) => extractArxivId(id ?? ''))
    .find(Boolean);
  if (arxivId) {
    const arxivPdf = accept(`https://arxiv.org/pdf/${arxivId}.pdf`);
    if (arxivPdf) {
      yield {
        url: arxivPdf,
        provider: 'arxiv',
        version: arxivId.match(/v\d+$/i)?.[0],
        identifier: arxivId,
      };
    }
  }

  const doi = extractDoi(source.doi ?? '');
  const aclPdf = accept(aclAnthologyPdfUrl(doi ?? undefined, source.url));
  if (aclPdf) {
    yield {
      url: aclPdf,
      provider: 'aclanthology',
      identifier: doi ?? source.url ?? undefined,
    };
  }

  const consolidationUrls = [
    ...(options.consolidationPdfUrl ? [options.consolidationPdfUrl] : []),
    ...(options.consolidationPdfUrls ?? []),
  ];
  for (const rawUrl of consolidationUrls) {
    const direct = accept(rawUrl);
    if (direct) {
      yield {
        url: direct,
        provider: 'consolidation',
        identifier: doi ?? arxivId ?? undefined,
      };
    }
  }

  const directSourcePdf = accept(repositoryPdfUrlFromLandingPage(source.url));
  if (directSourcePdf) {
    yield {
      url: directSourcePdf,
      provider: 'source-url',
      identifier: source.url,
    };
  }

  const pmid = extractPmid(source.pmid ?? source.url ?? '');
  const pmcid = extractPmcid(source.pmcid ?? source.url ?? '');
  let queriedEuropePmc = false;

  const queryEuropePmc = async (query: string) => {
    queriedEuropePmc = true;
    const entries = await europePmc(query, fetchImpl, signal).catch(() => []);
    const urls: string[] = [];
    for (const entry of entries) {
      for (const pdf of europePmcPdfs(entry)) {
        const next = accept(pdf);
        if (next) urls.push(next);
      }
    }
    return urls;
  };

  if (!signal?.aborted && (pmcid || pmid)) {
    const query = pmcid ? `PMCID:${pmcid}` : `EXT_ID:${pmid}`;
    for (const url of await queryEuropePmc(query)) {
      yield {
        url,
        provider: 'europepmc',
        identifier: pmcid ?? pmid ?? undefined,
      };
    }
  }

  if (!signal?.aborted && doi && !options.skipOpenAlexLookup) {
    try {
      const response = await request(
        `https://api.openalex.org/works/https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`,
        fetchImpl,
        'application/json',
        signal,
      );
      const work = record(await response.json());
      const bestOa = record(work.best_oa_location);
      const bestUrl = accept(clean(bestOa.pdf_url));
      if (bestUrl) {
        yield {
          url: bestUrl,
          provider: 'openalex',
          version: clean(bestOa.version),
          identifier: doi,
        };
      }
      for (const rawLocation of list(work.locations)) {
        const loc = record(rawLocation);
        if (loc.is_oa === false) continue;
        const locUrl = accept(clean(loc.pdf_url));
        if (locUrl) {
          yield {
            url: locUrl,
            provider: 'openalex',
            version: clean(loc.version),
            identifier: doi,
          };
        }
        const landing = clean(loc.landing_page_url);
        if (landing) {
          const locArxiv = extractArxivId(landing);
          if (locArxiv) {
            const locArxivPdf = accept(`https://arxiv.org/pdf/${locArxiv}.pdf`);
            if (locArxivPdf) {
              yield {
                url: locArxivPdf,
                provider: 'arxiv',
                version: locArxiv.match(/v\d+$/i)?.[0],
                identifier: locArxiv,
              };
            }
          }
          const locAcl = accept(aclAnthologyPdfUrl(undefined, landing));
          if (locAcl) {
            yield {
              url: locAcl,
              provider: 'aclanthology',
              identifier: doi,
            };
          }
          const locDirectPdf = accept(looksLikePdfUrl(landing));
          if (locDirectPdf) {
            yield {
              url: locDirectPdf,
              provider: 'openalex',
              version: clean(loc.version),
              identifier: doi,
            };
          }
        }
      }
    } catch {
      // Europe PMC or Unpaywall can still have a full-text URL.
    }
  }

  if (!signal?.aborted && !queriedEuropePmc && doi) {
    for (const url of await queryEuropePmc(`DOI:${encodeURIComponent(doi)}`)) {
      yield {
        url,
        provider: 'europepmc',
        identifier: doi,
      };
    }
  }

  if (!signal?.aborted && doi) {
    try {
      const response = await request(
        `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=ziegel-app@users.noreply.github.com`,
        fetchImpl,
        'application/json',
        signal,
      );
      const data = record(await response.json());
      const locations = [
        record(data.best_oa_location),
        ...list(data.oa_locations).map(record),
      ];
      for (const loc of locations) {
        const pdfUrl = accept(clean(loc.url_for_pdf));
        if (pdfUrl) {
          yield {
            url: pdfUrl,
            provider: 'unpaywall',
            version: clean(loc.version),
            identifier: doi,
          };
        }
      }
    } catch {
      // Unpaywall is optional.
    }
  }

  const parsedYear = source.year ? Number(source.year) : undefined;
  const plausibleArxiv =
    !arxivId &&
    source.type !== 'book' &&
    !source.isbn &&
    (!parsedYear || !Number.isFinite(parsedYear) || parsedYear >= 1991);
  if (!signal?.aborted && plausibleArxiv && source.title) {
    const titleWords = meaningfulWords(source.title);
    if (
      titleWords.length >= 3 &&
      !isCorruptedOrPlaceholderTitle(source.title)
    ) {
      try {
        const cleanQuery = source.title
          .replace(/[^a-zA-Z0-9\s-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleanQuery) {
          const response = await request(
            `https://export.arxiv.org/api/query?search_query=ti:${encodeURIComponent(`"${cleanQuery}"`)}&max_results=3`,
            fetchImpl,
            'application/atom+xml',
            signal,
          );
          const feed = record(atomParser.parse(await response.text()).feed);
          for (const rawEntry of list(feed.entry)) {
            const entry = record(rawEntry);
            const entryTitle = clean(entry.title);
            const entryId = extractArxivId(clean(entry.id) ?? '');
            if (!entryTitle || !entryId) continue;
            const score = subtitleAwareTitleSimilarity(
              source.title,
              entryTitle,
            );
            if (score < 0.92) continue;
            const entryAuthors = list(entry.author)
              .map((a) => parseSourceAuthor(clean(record(a).name)))
              .filter(isAuthor);
            const authorOk =
              !source.authors?.length ||
              !entryAuthors.length ||
              firstAuthorMatches(source.authors, entryAuthors) ||
              authorSurnameOverlap(source.authors, entryAuthors) >= 2;
            if (!authorOk) continue;
            const pdf = accept(`https://arxiv.org/pdf/${entryId}.pdf`);
            if (pdf) {
              yield {
                url: pdf,
                provider: 'arxiv',
                version: entryId.match(/v\d+$/i)?.[0],
                identifier: entryId,
              };
            }
          }
        }
      } catch {
        // arXiv title lookup is best-effort.
      }
    }
  }
}

export async function findOpenAccessPdf(
  source: Partial<SourceItem>,
  fetchImpl: Fetch = globalThis.fetch,
  tried: ReadonlySet<string> = new Set(),
): Promise<string | undefined> {
  for await (const candidate of listOpenAccessPdfCandidates(source, fetchImpl, {
    tried,
  })) {
    return candidate.url;
  }
}

function consolidateResult(
  local: MetadataLookupResult['source'],
  metadata: MetadataLookupResult,
  provider: NonNullable<MetadataConsolidationResult['provider']>,
): MetadataConsolidationResult {
  const remote = metadata.source;
  const source = withoutEmptySourceFields({
    ...local,
    ...remote,
    arxivId: local.arxivId ?? remote.arxivId,
    isbn:
      (metadata.resolvedFrom === 'isbn'
        ? extractIsbn(remote.isbn ?? '')
        : undefined) ??
      extractIsbn(local.isbn ?? '') ??
      extractIsbn(remote.isbn ?? '') ??
      local.isbn,
    type:
      remote.type === 'misc'
        ? (local.type ?? remote.type)
        : (remote.type ?? local.type),
    abstract:
      (local.abstract?.length ?? 0) > (remote.abstract?.length ?? 0)
        ? local.abstract
        : remote.abstract,
    tags:
      local.tags || remote.tags
        ? [...new Set([...(local.tags ?? []), ...(remote.tags ?? [])])]
        : undefined,
  });
  return {
    source,
    upgraded: true,
    provider,
    ...(metadata.pdfUrl ? { pdfUrl: metadata.pdfUrl } : {}),
    ...(metadata.pdfUrls?.length ? { pdfUrls: metadata.pdfUrls } : {}),
  };
}

function authorSurnameOverlap(
  left: SourceAuthor[] | undefined,
  right: SourceAuthor[] | undefined,
): number {
  if (!left?.length || !right?.length) return 0;
  const surnameSet = (authors: SourceAuthor[]) =>
    new Set(
      authors
        .map((a) => firstAuthorKey([a]))
        .filter((k): k is string => Boolean(k && k.length >= 2)),
    );
  const rightSet = surnameSet(right);
  let count = 0;
  for (const name of surnameSet(left)) {
    if (rightSet.has(name)) count++;
  }
  return count;
}

function meaningfulWords(title: string): string[] {
  return normalizeTitle(title)
    .split(' ')
    .filter(
      (word) =>
        word.length > 1 &&
        !/^(?:and|or|of|in|on|for|to|by|with|from|at|as|is|be)$/.test(word),
    );
}

export interface MetadataConsolidationOptions {
  candidateDois?: string[];
  candidateIsbns?: string[];
  trustedIdentifier?: boolean;
  titleIsFallback?: boolean;
}

export async function consolidateMetadata(
  local: MetadataLookupResult['source'],
  fetchImpl: Fetch = globalThis.fetch,
  options?: MetadataConsolidationOptions,
): Promise<MetadataConsolidationResult> {
  const meaningful = meaningfulWords(local.title);
  const genericTitle =
    options?.titleIsFallback ||
    isCorruptedOrPlaceholderTitle(local.title) ||
    /^(?:(?:untitled|document|pdf)(?:[ -]?\d+)?$|https?:\/\/)|\.(?:pdf|docx?|tex)$/i.test(
      local.title,
    ) ||
    !local.title.trim().includes(' ');
  const arxivDoi = /^10\.48550\/arxiv\./i;
  const supplement = /_(?:app|supp|suppl|si|appendix)\b.*$/i;
  const localDoi = extractDoi(local.doi ?? '')?.toLowerCase();
  const dois = new Set(
    [localDoi, ...(options?.candidateDois ?? [])]
      .map((value) => extractDoi(value ?? '')?.toLowerCase())
      .filter((doi) => doi !== undefined),
  );
  const localArxivId =
    extractArxivId(local.arxivId ?? '') ?? extractArxivId(localDoi ?? '');
  const arxivDois = [...dois].filter((doi) => arxivDoi.test(doi));
  const candidateArxivId = arxivDois.map(extractArxivId).find(Boolean);
  const realTitle = !genericTitle && meaningful.length >= 2;
  const arxivId = localArxivId ?? (realTitle ? candidateArxivId : undefined);
  const checked = new Set<string>();
  const tryDoi = async (doi: string) => {
    const parent = realTitle ? doi.replace(supplement, '') : doi;
    const secondary = doi !== localDoi;
    if (secondary && !realTitle) return;
    if (checked.has(parent)) return;
    checked.add(parent);
    const match = await lookupDoi(parent, fetchImpl).catch(() => undefined);
    if (!match) return;
    const candidate = match.metadata.source;
    const titleScore = subtitleAwareTitleSimilarity(
      local.title,
      candidate.title,
    );
    if (
      realTitle &&
      (supplement.test(candidate.doi ?? '') ||
        supplementaryTitle.test(candidate.title) ||
        (parent !== doi && titleScore < 0.85))
    )
      return;
    const authorOverlap = local.authors?.some((author) =>
      candidate.authors?.some((other) => firstAuthorMatches([author], [other])),
    );
    // Alternative identifiers may come from citations or other editions.
    if (secondary && titleScore < (authorOverlap ? 0.7 : 0.85)) return;
    const venueOverlap =
      local.venue &&
      candidate.venue &&
      subtitleAwareTitleSimilarity(local.venue, candidate.venue) >= 0.5;
    if (
      !(options?.trustedIdentifier && parent === localDoi) &&
      realTitle &&
      titleScore < 0.35 &&
      local.authors?.length &&
      !authorOverlap &&
      !venueOverlap
    )
      return;
    return consolidateResult(local, match.metadata, match.provider);
  };

  if (localDoi && !arxivDoi.test(localDoi)) {
    const match = await tryDoi(localDoi);
    if (match) {
      if (localArxivId) match.source.arxivId = localArxivId;
      return match;
    }
  }

  if (arxivId) {
    const metadata = await resolveArxiv(arxivId, fetchImpl).catch(
      () => undefined,
    );
    if (
      metadata &&
      (localArxivId ||
        subtitleAwareTitleSimilarity(local.title, metadata.source.title) >=
          0.85)
    ) {
      const { doi, venue, ...atom } = metadata.source;
      const unversioned = (id: string) => id.toLowerCase().replace(/v\d+$/, '');
      const preprint = consolidateResult(
        local,
        {
          ...metadata,
          source: {
            ...atom,
            doi: arxivDois.find((candidate) => {
              const id = extractArxivId(candidate);
              return id && unversioned(id) === unversioned(arxivId);
            }),
            venue: 'arXiv',
          },
        },
        'arxiv',
      );
      if (!doi || arxivDoi.test(doi)) return preprint;
      const publication = await lookupDoi(doi, fetchImpl).catch(
        () => undefined,
      );
      const published = (source?: Partial<SourceItem>) =>
        !!source?.type && !['preprint', 'misc'].includes(source.type);
      const openAlex = !published(publication?.metadata.source)
        ? await request(
            `https://api.openalex.org/works/https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`,
            fetchImpl,
            'application/json',
          )
            .then(async (response) =>
              openAlexMetadata(record(await response.json())),
            )
            .catch(() => undefined)
        : undefined;
      const match = published(publication?.metadata.source)
        ? publication
        : openAlex && published(openAlex.source)
          ? { metadata: openAlex, provider: 'openalex' as const }
          : undefined;
      if (!match) return preprint;
      return consolidateResult(
        preprint.source,
        {
          ...match.metadata,
          source: {
            ...match.metadata.source,
            venue: match.metadata.source.venue ?? venue,
          },
          pdfUrl: preprint.pdfUrl ?? match.metadata.pdfUrl,
        },
        match.provider,
      );
    }
  }
  for (const doi of dois) {
    const match = await tryDoi(doi);
    if (match) return match;
  }
  const pmid = local.pmid ?? extractPmid(local.url ?? '');
  if (pmid) {
    const metadata = await resolvePubmed(pmid, fetchImpl).catch(
      () => undefined,
    );
    if (metadata) return consolidateResult(local, metadata, 'europepmc');
  }
  if (local.type === 'book' || local.type === 'misc' || !local.venue) {
    const localIsbn = extractIsbn(local.isbn ?? '');
    for (const isbn of new Set(
      [localIsbn, ...(options?.candidateIsbns ?? [])].map((value) =>
        extractIsbn(value ?? ''),
      ),
    )) {
      if (!isbn || (isbn !== localIsbn && !realTitle)) continue;
      const match = await lookupIsbn(
        isbn,
        fetchImpl,
        ({ source }) =>
          source.type === 'book' &&
          (genericTitle ||
            meaningful.length < 2 ||
            (subtitleAwareTitleSimilarity(local.title, source.title) >= 0.7 &&
              (!local.authors?.length ||
                !source.authors?.length ||
                firstAuthorMatches(local.authors, source.authors)))),
      );
      if (match)
        return consolidateResult(
          { ...local, isbn },
          { ...match.metadata, resolvedFrom: 'isbn' },
          match.provider,
        );
    }
  }
  const last = firstAuthorKey(local.authors)
    ? stripAuthorAffiliations(local.authors?.[0]?.last ?? '')
    : undefined;
  if (
    !genericTitle &&
    (meaningful.length >= 3 || (meaningful.length === 2 && last))
  ) {
    const providers = ['crossref', 'openalex'] as const;
    const responses = await Promise.allSettled([
      searchCrossrefByTitle(local.title, last, fetchImpl),
      searchOpenAlexByTitle(local.title, last, fetchImpl),
    ]);
    const candidates = responses.flatMap((response, index) =>
      response.status === 'fulfilled'
        ? response.value.map((metadata) => ({
            metadata,
            provider: providers[index],
            score: subtitleAwareTitleSimilarity(
              local.title,
              metadata.source.title,
            ),
          }))
        : [],
    );
    const accepted = candidates.filter(({ metadata: { source }, score }) => {
      const authorMatch = firstAuthorMatches(local.authors, source.authors);
      const overlapCount = authorSurnameOverlap(local.authors, source.authors);
      const yearClose =
        !local.year ||
        !source.year ||
        Math.abs(Number(local.year) - Number(source.year)) <= 2;
      const prefixDotIndex = local.title.lastIndexOf('. ');
      const titleBeforeVenue =
        prefixDotIndex > 0 ? local.title.slice(0, prefixDotIndex).trim() : '';
      const leakedVenueMatch =
        Boolean(titleBeforeVenue) &&
        meaningfulWords(titleBeforeVenue).length >= 3 &&
        subtitleAwareTitleSimilarity(titleBeforeVenue, source.title) >= 0.95 &&
        authorMatch &&
        yearClose;
      const strongMultiAuthorMatch =
        score >= 0.95 &&
        meaningful.length >= 4 &&
        yearClose &&
        overlapCount >= 2;
      const unambiguous =
        (score >= 0.92 &&
          authorMatch &&
          (yearClose || meaningful.length >= 4)) ||
        (score >= 0.96 && !local.authors?.length && meaningful.length >= 6) ||
        strongMultiAuthorMatch ||
        leakedVenueMatch;
      return (
        !supplementaryTitle.test(source.title) &&
        !supplement.test(source.doi ?? '') &&
        (unambiguous ||
          (meaningful.length > 2 &&
            score >= 0.85 &&
            yearClose &&
            (!local.authors?.length || !source.authors?.length || authorMatch)))
      );
    });
    const topScore = Math.max(...accepted.map(({ score }) => score));
    const published = (source: Partial<SourceItem>) =>
      Number(
        [
          'article',
          'inproceedings',
          'book',
          'incollection',
          'techreport',
        ].includes(source.type ?? ''),
      );
    const yearDistance = (source: Partial<SourceItem>) =>
      local.year
        ? source.year
          ? Math.abs(Number(local.year) - Number(source.year))
          : 1000
        : 0;
    const completeness = (source: Partial<SourceItem>) =>
      Number(!!source.authors?.length) + Number(!!source.venue);
    const fullSimilarity = (source: Partial<SourceItem>) =>
      titleSimilarity(local.title, source.title ?? '');
    const best = accepted
      .filter(({ score }) => topScore - score <= 0.05)
      .sort((a, b) => {
        const left = a.metadata.source;
        const right = b.metadata.source;
        const fullDelta = fullSimilarity(right) - fullSimilarity(left);
        return (
          published(right) - published(left) ||
          (Math.abs(fullDelta) >= 0.15 ? Math.sign(fullDelta) : 0) ||
          (left.type === 'preprint' &&
          right.type === 'preprint' &&
          left.year &&
          right.year
            ? Number(left.year) - Number(right.year)
            : 0) ||
          yearDistance(left) - yearDistance(right) ||
          completeness(right) - completeness(left) ||
          b.score - a.score
        );
      })[0];
    if (best) return consolidateResult(local, best.metadata, best.provider);
  }
  return { source: local, upgraded: false };
}
