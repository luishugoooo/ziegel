import { expect, test } from 'bun:test';
import {
  type BibliographicFields,
  consolidateMetadata,
  extractAllDois,
  extractAllIsbns,
  extractArxivId,
  extractMetadataFromHtml,
  firstAuthorKey,
  firstAuthorMatches,
  listOpenAccessPdfCandidates,
  noscoHeaderToSourceFields,
  resolveDoi,
  resolveIsbn,
  resolvePubmed,
  type SourceAuthor,
  subtitleAwareTitleSimilarity,
} from '../src/index.js';
import { mockHttp } from './fixtures';

test('normalizes PDF identifiers, affiliation markers, ligatures, and subtitles', () => {
  expect(
    extractAllDois('10.1007/sl; 10.1101/2020.05.01.072975v1” 10.1000/valid).'),
  ).toEqual(['10.1101/2020.05.01.072975', '10.1000/valid']);
  expect(
    extractAllDois(
      'https://publisher.example/10.1000%2F%28A%29%3AB%3BC%2BD/epdf?ref=2',
    ),
  ).toEqual(['10.1000/(A):B;C+D']);
  expect(extractAllIsbns('978–0–14–032872–1; 0−387−32458−5')).toEqual([
    '9780140328721',
    '9780387324586',
  ]);
  expect(extractArxivId('Preprint arXiv 2401.12345v2, updated')).toBe(
    '2401.12345v2',
  );
  expect(extractArxivId('https://huggingface.co/papers/2401.12345')).toBe(
    '2401.12345',
  );
  expect(extractArxivId('10.48550/arXiv.2401.12345')).toBe('2401.12345');
  const authors: SourceAuthor[] = [
    { kind: 'person', first: 'Yajiao', last: 'LIU ¹ , ²' },
  ];
  expect(firstAuthorKey(authors)).toBe('liu');
  expect(
    firstAuthorMatches(authors, [
      { kind: 'person', first: 'Y.', last: 'Liu3†' },
    ]),
  ).toBe(true);
  expect(
    subtitleAwareTitleSimilarity(
      'Fluﬀ, ﬁlm and Straße',
      'Fluff, film and Strasse: A study',
    ),
  ).toBe(1);
});

test('maps sanitized Nosco metadata and edited books and recognizes chapter and arXiv DOIs', () => {
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      title: 'A\u00ad Title\u200b\nTwo',
      authors: [],
      editors: [{ first_name: 'Ada', last_name: 'Bell ¹ , ²' }],
      isbn: '9780140328721',
      publisher: 'Ziegel\u200b Press',
      abstract_text: 'First\u0001\nSecond',
    }),
  ).toMatchObject({
    title: 'A Title Two',
    authors: [{ kind: 'person', first: 'Ada', last: 'Bell' }],
    type: 'book',
    publisher: 'Ziegel Press',
    abstract: 'First Second',
  });
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      doi: '10.1007/978-0-14-032872-1_3',
    }).type,
  ).toBe('incollection');
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      doi: '10.48550/arXiv.2401.12345',
    }),
  ).toMatchObject({ type: 'preprint', arxivId: '2401.12345' });
});

test('Crossref enrichment keeps PDF author casing while filling in publication details', async () => {
  const local = noscoHeaderToSourceFields({
    schema_version: 2,
    title: 'Research Note',
    doi: '10.1017/S0003055426101932',
    authors: [
      { first_name: 'Andrew', middle_name: 'C. W.', last_name: 'Myers' },
      { first_name: 'Maria', last_name: 'Silfa' },
      { first_name: 'Alexander', last_name: 'Fouirnaies' },
      { first_name: 'Andrew', middle_name: 'B.', last_name: 'Hall' },
    ],
  });
  const title = 'Do Incumbents Still Enjoy a Financial Advantage?';
  const { source } = await consolidateMetadata(
    local,
    mockHttp(() =>
      Response.json({
        message: {
          title: [title],
          published: { 'date-parts': [[2026]] },
          author: [
            { given: 'ANDREW C. W.', family: 'MYERS' },
            { given: 'MARIA', family: 'SILFA' },
            { given: 'ALEXANDER', family: 'FOUIRNAIES' },
            { given: 'ANDREW B.', family: 'HALL' },
          ],
        },
      }),
    ),
  );
  expect(source).toMatchObject({ title, year: '2026', authors: local.authors });
});

test('provider name casing preserves punctuation, mixed case and organizations', async () => {
  const { source } = await resolveDoi(
    '10.1234/example',
    mockHttp(() =>
      Response.json({
        message: {
          title: ['Example'],
          author: [
            { given: 'ÉVA-MARIE J.', family: 'O’NEILL' },
            { given: 'Jo', family: 'McDonald' },
            { given: 'J. P.', family: 'de Vries' },
            { name: 'WHO' },
          ],
        },
      }),
    ),
  );
  expect(source.authors).toEqual([
    { kind: 'person', first: 'Éva-Marie J.', last: 'O’Neill' },
    { kind: 'person', first: 'Jo', last: 'McDonald' },
    { kind: 'person', first: 'J. P.', last: 'de Vries' },
    { kind: 'org', name: 'WHO' },
  ]);
});

test('retries a throttled Crossref request and uses the print year and clean edited title', async () => {
  let calls = 0;
  const work = await resolveDoi(
    '10.1234/edited',
    mockHttp(async (_url, options) => {
      expect(new Headers(options?.headers).get('User-Agent')).toContain(
        'mailto:support@ziegel.app',
      );
      if (++calls === 1)
        return new Response(null, {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      return Response.json({
        message: {
          title: ['<i>Music &amp; Sound</i>'],
          subtitle: ['Collected essays'],
          type: 'reference-book',
          editor: [{ family: 'Smith', given: 'Ada' }],
          published: { 'date-parts': [[2020]] },
          'published-online': { 'date-parts': [[2019]] },
          'published-print': { 'date-parts': [[2021]] },
          'container-title': ['Ziegel &amp; Oak'],
          abstract: '<jats:p>A &amp; B.</jats:p><jats:p>C.</jats:p>',
        },
      });
    }),
  );
  expect(calls).toBe(2);
  expect(work.source).toMatchObject({
    title: 'Music & Sound: Collected essays',
    year: '2021',
    type: 'book',
    editors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    venue: 'Ziegel & Oak',
    abstract: 'A & B. C.',
  });
});

test('uses a book-level ISBN catalog record and falls back to MODS when catalogs fail', async () => {
  const isbn = '9780140328721';
  const match = await resolveIsbn(
    isbn,
    mockHttp(async (url) => {
      const host = new URL(url).hostname;
      if (host === 'api.crossref.org')
        return Response.json({
          message: { items: [{ title: ['Chapter'], type: 'book-chapter' }] },
        });
      if (host === 'lobid.org')
        return Response.json({
          member: [
            {
              title: 'Das Buch',
              otherTitleInformation: ['Ein Handbuch'],
              isbn: [isbn],
              contribution: [{ agent: { label: 'Smith, Ada' } }],
              publication: [{ startDate: '2005', publishedBy: 'Ziegel Press' }],
            },
          ],
        });
      throw new Error('Unavailable');
    }),
  );
  expect(match.source).toMatchObject({
    title: 'Das Buch: Ein Handbuch',
    isbn,
    type: 'book',
    year: '2005',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    publisher: 'Ziegel Press',
  });
  const mods = await resolveIsbn(
    isbn,
    mockHttp(async (url) => {
      if (!String(url).includes('sru.k10plus.de'))
        return new Response(null, { status: 404 });
      return new Response(
        '<searchRetrieveResponse><records><record><recordData><mods><titleInfo><title>Ziegel Manual</title></titleInfo><name><namePart type="family">Smith</namePart><namePart type="given">Ada</namePart></name><originInfo><dateIssued encoding="w3cdtf">2006</dateIssued></originInfo></mods></recordData></record></records></searchRetrieveResponse>',
      );
    }),
  );
  expect(mods.source).toMatchObject({
    title: 'Ziegel Manual',
    year: '2006',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
  });
});

test('rejects a cited DOI and incompatible proceedings ISBN before matching a two-word title', async () => {
  const local: BibliographicFields = {
    title: 'Oak Trees',
    authors: [{ kind: 'person', last: 'Bell²' }],
    isbn: '9780140328721',
    arxivId: '2401.12345',
    abstract: 'A richer abstract already extracted from the PDF.',
    tags: ['trees'],
    type: 'inproceedings',
    year: '2024',
  };
  const work = (title: string, family: string, type: string, doi?: string) => ({
    title: [title],
    author: [{ family }],
    type,
    DOI: doi,
    published: { 'date-parts': [[2024]] },
  });
  const fetchImpl = mockHttp(async (url) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/cited'))
      return Response.json({
        message: work(
          'Unrelated Cited Report',
          'Wells',
          'report',
          '10.1234/cited',
        ),
      });
    if (target.searchParams.has('filter'))
      return Response.json({
        message: { items: [work('Conference Proceedings', 'Wells', 'book')] },
      });
    if (target.searchParams.has('query.title'))
      return Response.json({
        message: {
          items: [
            work('Oak Trees', 'Bell', 'posted-content', '10.1234/preprint'),
            work(
              'Oak Trees: An Introduction',
              'Bell',
              'proceedings-article',
              '10.1234/published',
            ),
          ],
        },
      });
    throw new Error('Provider unavailable');
  });
  const result = await consolidateMetadata(
    { ...local, title: 'Oak Trees: An Introduction', doi: '10.1234/cited' },
    fetchImpl,
  );
  expect(result.source).toMatchObject({
    doi: '10.1234/published',
    arxivId: local.arxivId,
    isbn: local.isbn,
    abstract: local.abstract,
    tags: local.tags,
    type: 'inproceedings',
  });
  expect((await consolidateMetadata(local, fetchImpl)).source.doi).toBe(
    '10.1234/published',
  );
});

test('extracts scholarly metadata from publisher formats and scopes PDF links', () => {
  const content = '<p>Résumé &amp; method</p>';
  const html = `
    <meta name="bepress_citation_title" content="A chapter">
    <meta name="bepress_citation_inbook_title" content="Ziegel Studies">
    <meta name="citation_authors" content="Ziegel Research Consortium; Ada Bell">
    <meta name="dc.date.issued" content="2024">
    <meta name="dc.identifier.doi" content="10.1234/chapter">
    <meta name="citation_keywords" content="Trees; Forests">
    <meta name="citation_pmid" content="12345"><meta name="citation_pmcid" content="PMC123">
    <meta name="citation_abstract" content='a:2:{s:4:"lang";s:2:"en";s:7:"content";s:${new TextEncoder().encode(content).length}:"${content.replaceAll('&', '&amp;')}";}'>
    <meta name="prism.startingpage" content="10"><meta name="prism.endingpage" content="14">
    <meta name="prism.isbn" content="9780140328721">
    <div class="references"><a href="/cited.pdf">Download PDF</a></div>
    <a href="https://other.example/paper.pdf">Download PDF</a>
    <a href="/appendix.pdf">Download appendix</a>
    <a class="galley-link" href="/article/view/p123/42"><i class="fa-file-pdf"></i>Paper</a>
  `;
  expect(
    extractMetadataFromHtml(html, 'https://press.example/article'),
  ).toMatchObject({
    source: {
      type: 'incollection',
      title: 'A chapter',
      venue: 'Ziegel Studies',
      year: '2024',
      doi: '10.1234/chapter',
      authors: [
        { kind: 'org', name: 'Ziegel Research Consortium' },
        { kind: 'person', first: 'Ada', last: 'Bell' },
      ],
      tags: ['Trees', 'Forests'],
      pages: '10--14',
      isbn: '9780140328721',
      abstract: 'Résumé & method',
      pmid: '12345',
      pmcid: 'PMC123',
    },
    pdfUrl: 'https://press.example/article/download/p123/42',
  });
});

test('classifies generic JSON-LD as a webpage and ignores reference-list COinS', () => {
  const coin =
    '<span class="Z3988" title="rft.atitle=Cited+Work&amp;rft_id=info:doi/10.1234/cited"></span>';
  const page = `<meta property="og:title" content="Oak Trees"><script type="application/ld+json">{"@type":"Article","headline":"Other Headline"}</script>${coin}`;
  expect(
    extractMetadataFromHtml(page, 'https://en.wikipedia.org/wiki/Oak').source,
  ).toMatchObject({ type: 'webpage', title: 'Oak Trees' });
  expect(
    extractMetadataFromHtml(page + coin.repeat(3), 'https://example.org').source
      .doi,
  ).toBeUndefined();
  expect(
    extractMetadataFromHtml(coin, 'https://example.org').source,
  ).toMatchObject({
    type: 'article',
    title: 'Cited Work',
    doi: '10.1234/cited',
  });
});

test('resolves PubMed metadata and falls through to Europe PMC for an OA PDF', async () => {
  const fetchImpl = mockHttp(async (url) => {
    if (String(url).includes('api.openalex.org'))
      throw new Error('Unavailable');
    expect(new URL(url).searchParams.get('query')).toBe('EXT_ID:12345');
    return Response.json({
      resultList: {
        result: [
          {
            source: 'MED',
            pmid: '12345',
            pmcid: 'PMC123',
            title: 'Ziegel Study',
            pubYear: '2020',
            abstractText: '<p>Abstract &amp; summary</p>',
            fullTextUrlList: {
              fullTextUrl: [
                {
                  documentStyle: 'pdf',
                  availability: 'Open access',
                  url: 'https://archive.example/ziegel.pdf',
                },
              ],
            },
          },
        ],
      },
    });
  });
  expect(await resolvePubmed('12345', fetchImpl)).toMatchObject({
    source: {
      title: 'Ziegel Study',
      year: '2020',
      pmid: '12345',
      pmcid: 'PMC123',
      abstract: 'Abstract & summary',
    },
    pdfUrl: 'https://archive.example/ziegel.pdf',
  });
  const candidates = listOpenAccessPdfCandidates(
    { pmid: '12345', doi: '10.1234/ziegel' },
    fetchImpl,
  );
  expect((await candidates.next()).value?.url).toBe(
    'https://archive.example/ziegel.pdf',
  );
  await candidates.return(undefined);
});

test('ignores arXiv title-search responses declaring a document type', async () => {
  const requests: string[] = [];
  const candidates = listOpenAccessPdfCandidates(
    { title: 'Matching Research Paper', year: '2024' },
    mockHttp(async (url) => {
      requests.push(new URL(url).hostname);
      return new Response(`<!DOCTYPE feed><feed><entry>
        <title>Matching Research Paper</title>
        <id>https://arxiv.org/abs/2401.00001</id>
      </entry></feed>`);
    }),
  );
  expect((await candidates.next()).done).toBe(true);
  expect(requests).toEqual(['export.arxiv.org']);
});
