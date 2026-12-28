import { expect, test } from 'bun:test';
import {
  appendAttachment,
  assertValidWorkspaceFileData,
  attachmentDisplayName,
  attachmentKindForFilePath,
  attachmentMenuLabel,
  buildHighlightLink,
  buildSourceLink,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractMetadataFromHtml,
  formatHighlightBlock,
  formatHighlightEmbed,
  generateBibtex,
  generateCitekey,
  isFreehandHighlight,
  isValidHighlightAnchor,
  isValidSourceAttachment,
  isValidSourceHighlight,
  isValidSourceItem,
  isValidWorkspaceData,
  noteFromSourceMarkdown,
  parseBibtex,
  parseSourceAuthor,
  parseZiegelUrl,
  promoteAttachment,
  removeAttachment,
  renameAttachment,
  resolveArxiv,
  resolveDoi,
  resolveIdentifierOrUrl,
  resolveIsbn,
  resolveUrl,
  type SourceHighlight,
  type SourceItem,
  sanitizeCitekey,
  storedAttachmentKindForPath,
  stripUndefined,
  UnsupportedWorkspaceVersionError,
  WORKSPACE_FORMAT_VERSION,
} from '../src/index.js';
import { mockHttp } from './fixtures';

const timestamp = '2026-11-20T12:00:00Z';
const sha = 'a'.repeat(64);
const source: SourceItem = {
  id: 'paper',
  citekey: 'vaswani2017attention',
  type: 'inproceedings',
  title: 'Attention Is All You Need',
  authors: [{ kind: 'person', first: 'Ashish', last: 'Vaswani' }],
  year: '2017',
  venue: 'NeurIPS',
  tags: [],
  collectionIds: [],
  attachments: [{ kind: 'pdf', path: 'sources/paper.pdf', sha256: sha }],
  highlights: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};
const highlight = {
  id: 'selection',
  sourceId: 'paper',
  attachmentSha256: sha,
  anchor: {
    kind: 'pdf',
    page: 3,
    rects: [{ x: 0.25, y: 0.4, width: 0.5, height: 0.02 }],
  },
  text: 'First line\n\nSecond paragraph.',
  annotation: 'Compare this with the baseline.',
  color: 'ziegel',
  createdAt: timestamp,
  updatedAt: timestamp,
} satisfies SourceHighlight;

test('citekeys fold accents and skip leading stopwords', () => {
  expect(generateCitekey(source)).toBe('vaswani2017attention');
  expect(
    generateCitekey({
      authors: [{ kind: 'person', last: 'García-López' }],
      year: '2024',
      title: 'On the rôle of attention',
    }),
  ).toBe('garcialopez2024role');
  expect(sanitizeCitekey('  JØRGEN_ÆŒ / Méta:-2023  ')).toBe(
    'jorgenaeoemeta2023',
  );
  expect(generateCitekey({})).toBe('anonuntitled');
});

test('citekey suffixes skip occupied keys and continue after z', () => {
  const base = generateCitekey(source);
  const used = new Set([
    base,
    ...[...'abcdefghijklmnopqrstuvwxyz'].map((letter) => base + letter),
  ]);
  expect(generateCitekey(source, [base, `${base}a`, `${base}c`])).toBe(
    `${base}b`,
  );
  expect(generateCitekey(source, used)).toBe(`${base}aa`);
});

test('BibTeX exports protected titles, authors and verbatim URLs and round trips supported fields', () => {
  const tricky = {
    ...source,
    citekey: 'case:Key',
    title: 'PDF & 50% of {data} #_ $ \\ ~^',
    authors: [
      { kind: 'person', first: 'Jane', last: 'Doe' },
      { kind: 'org', name: 'R&D and Labs' },
    ],
    url: 'https://example.org/a_b?read=1&part=2#chapter%20one',
    doi: '10.1234/has_underscores',
    abstract: 'An abstract with a "quote".',
    tags: ['analysis', 'computing'],
  } satisfies SourceItem;
  const output = generateBibtex([tricky]);
  expect(output).toContain('@inproceedings{case:Key,');
  expect(output).toContain('author = {Doe, Jane and {R\\&D and Labs}}');
  expect(output).toContain('booktitle = {NeurIPS}');
  expect(output).toContain('title = {{PDF \\& 50\\% of \\{data\\}');
  expect(output).toContain(`url = {${tricky.url}}`);
  expect(parseBibtex(output).map(({ source }) => source)).toEqual([
    {
      citekey: tricky.citekey,
      type: tricky.type,
      title: tricky.title,
      authors: tricky.authors,
      year: tricky.year,
      venue: tricky.venue,
      url: tricky.url,
      doi: tricky.doi,
      abstract: tricky.abstract,
      tags: tricky.tags,
    },
  ]);
});

test('BibTeX parses macros, nested values, TeX accents, and common aliases', () => {
  const entries = parseBibtex(String.raw`
    % @article{ignored, title={Ignored}}
    @comment{ @article{alsoIgnored, title={Ignored}} }
    @string{venue = "Proceedings"}
    @conference(example,
      title = "A {NASA} Result" # { with nested {braces}},
      author = {Jos\'e de la Cruz and Bront{\"e}, Anne and {Council for R and D}},
      booktitle = venue # " of Example",
      date = "2024-01-20", number = 4, pages = {10--19},
    )
    @misc{snapshot, title={An arXiv Paper}, eprint={1706.03762v2}, archivePrefix={arXiv}}
  `);
  expect(entries.map(({ source }) => source)).toEqual([
    {
      citekey: 'example',
      type: 'inproceedings',
      title: 'A NASA Result with nested braces',
      authors: [
        { kind: 'person', first: 'José', last: 'de la Cruz' },
        { kind: 'person', first: 'Anne', last: 'Brontë' },
        { kind: 'org', name: 'Council for R and D' },
      ],
      venue: 'Proceedings of Example',
      year: '2024',
      date: '2024-01-20',
      issue: '4',
      pages: '10--19',
      tags: [],
    },
    {
      citekey: 'snapshot',
      type: 'preprint',
      title: 'An arXiv Paper',
      arxivId: '1706.03762v2',
      authors: [],
      tags: [],
    },
  ]);
  const output = generateBibtex([
    { ...source, type: 'preprint', arxivId: '1706.03762' },
    { ...source, citekey: 'site', type: 'webpage' },
  ]);
  expect(output).toContain('@unpublished{');
  expect(output).toContain('@online{');
  expect(parseBibtex(output).map(({ source }) => source.type)).toEqual([
    'preprint',
    'webpage',
  ]);
});

test('Ziegel links round trip escaped IDs and validate highlight/page links', () => {
  expect(buildSourceLink('paper')).toBe('ziegel://source/paper');
  expect(parseZiegelUrl(buildSourceLink('paper'))).toEqual({
    sourceId: 'paper',
  });
  expect(
    parseZiegelUrl(
      buildSourceLink('paper', {
        workspaceId: 'proj-1',
        page: 2,
        highlightId: 'mark',
      }),
    ),
  ).toEqual({
    sourceId: 'paper',
    workspaceId: 'proj-1',
    page: 2,
    highlightId: 'mark',
  });
  expect(buildSourceLink('paper', { workspaceId: 'proj-1' })).toBe(
    'ziegel://source/paper?workspace=proj-1',
  );
  expect(
    buildSourceLink('Source / α', {
      workspaceId: 'proj & 1',
      page: 4,
      highlightId: 'mark (1)',
    }),
  ).toBe(
    'ziegel://source/Source%20%2F%20%CE%B1?workspace=proj%20%26%201&page=4&hl=mark%20%281%29',
  );
  expect(buildHighlightLink('paper', 'selection')).toBe(
    'ziegel://source/paper?hl=selection',
  );
  expect(buildSourceLink('paper', { page: 3 })).toBe(
    'ziegel://source/paper?page=3',
  );
  expect(
    parseZiegelUrl(buildHighlightLink('Source / α', 'mark & (1)')),
  ).toEqual({
    sourceId: 'Source / α',
    highlightId: 'mark & (1)',
  });
  expect(parseZiegelUrl('ziegel://source/paper?page=1')).toEqual({
    sourceId: 'paper',
    page: 1,
  });
  expect(parseZiegelUrl('ziegel://source/paper?page=2&hl=mark')).toEqual({
    sourceId: 'paper',
    page: 2,
    highlightId: 'mark',
  });
  for (const url of [
    'https://source/paper?page=1',
    'ziegel://source/a/b?page=1',
    'ziegel://source/%A0?page=1',
    'ziegel://source/paper?page=0',
    'ziegel://source/paper?page=2.1',
    'ziegel://source/paper?page=9007199254740993',
  ])
    expect(parseZiegelUrl(url)).toBeNull();
});

test('validates PDF highlight continuations in increasing page order', () => {
  const { anchor } = highlight;
  const continuation = { page: anchor.page + 1, rects: anchor.rects };
  expect(
    isValidHighlightAnchor({ ...anchor, continuations: [continuation] }),
  ).toBe(true);
  expect(
    isValidHighlightAnchor({
      ...anchor,
      continuations: [continuation, continuation],
    }),
  ).toBe(false);
  expect(
    isValidHighlightAnchor({
      ...anchor,
      continuations: [{ ...continuation, rects: [] }],
    }),
  ).toBe(false);
});

test('primary labels show custom names but never fall back to filenames', () => {
  const primary = source.attachments[0];
  if (!primary) throw new Error('Missing fixture attachment');
  for (const name of [undefined, '   ']) {
    const file = { ...primary, name };
    expect(attachmentDisplayName(source, file)).toBeUndefined();
    expect(attachmentMenuLabel(source, file)).toBe('Primary PDF');
  }
  const renamed = { ...primary, name: '  Accepted manuscript  ' };
  expect(attachmentDisplayName(source, renamed)).toBe('Accepted manuscript');
  expect(attachmentMenuLabel(source, renamed)).toBe('Accepted manuscript');
  const extra = {
    ...primary,
    sha256: 'b'.repeat(64),
    path: 'sources/extra.pdf',
  };
  expect(attachmentMenuLabel(source, extra)).toBe('extra.pdf');
  expect(attachmentMenuLabel(source, { ...extra, name: '   ' })).toBe(
    'extra.pdf',
  );
  expect(attachmentMenuLabel(source, { ...extra, name: 'Appendix' })).toBe(
    'Appendix',
  );
});

test('attachment and highlight validators cover PDF, EPUB, and snapshot anchors', () => {
  expect(storedAttachmentKindForPath('sources/paper.pdf')).toBe('pdf');
  expect(storedAttachmentKindForPath('sources/book.epub')).toBe('epub');
  expect(storedAttachmentKindForPath('sources/page.html')).toBe('snapshot');
  expect(storedAttachmentKindForPath('sources/page.htm')).toBeUndefined();
  expect(storedAttachmentKindForPath('sources/sub/book.epub')).toBeUndefined();
  expect(attachmentKindForFilePath('/tmp/article.HTM')).toBe('snapshot');
  expect(
    isValidSourceAttachment({
      kind: 'epub',
      path: 'sources/book.epub',
      sha256: sha,
    }),
  ).toBe(true);
  expect(
    isValidSourceAttachment({
      kind: 'pdf',
      path: 'sources/book.epub',
      sha256: sha,
    }),
  ).toBe(false);

  const epubHighlight = {
    id: 'hl-epub',
    sourceId: 'book',
    attachmentSha256: sha,
    anchor: {
      kind: 'epub',
      sectionIndex: 2,
      spineHref: 'OEBPS/ch3.xhtml',
      quote: {
        exact: 'repeated phrase',
        prefix: 'before ',
        suffix: ' after',
        start: 10,
        end: 25,
      },
    },
    text: 'repeated phrase',
    section: 'Chapter Three',
    color: 'sage',
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SourceHighlight;
  const snapshotHighlight = {
    id: 'hl-snap',
    sourceId: 'web',
    attachmentSha256: sha,
    anchor: {
      kind: 'snapshot',
      sectionIndex: 0,
      quote: {
        exact: 'quoted text',
        prefix: '',
        suffix: '',
        start: 0,
        end: 11,
      },
    },
    text: 'quoted text',
    color: 'amber',
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SourceHighlight;
  expect(isValidSourceHighlight(highlight, 'paper')).toBe(true);
  expect(isValidSourceHighlight(epubHighlight, 'book')).toBe(true);
  expect(isValidSourceHighlight(snapshotHighlight, 'web')).toBe(true);
  expect(
    isValidHighlightAnchor({
      kind: 'epub',
      sectionIndex: 0,
      spineHref: '../secret.xhtml',
      quote: snapshotHighlight.anchor.quote,
    }),
  ).toBe(false);
  expect(formatHighlightBlock(epubHighlight)).toContain(
    '[Chapter Three](ziegel://source/book?hl=hl-epub)',
  );
  expect(
    formatHighlightBlock({ ...epubHighlight, section: undefined }),
  ).toContain('[Chapter 3](ziegel://source/book?hl=hl-epub)');
  expect(formatHighlightBlock(snapshotHighlight)).toContain(
    '[Webpage](ziegel://source/web?hl=hl-snap)',
  );
  expect(
    formatHighlightBlock({ ...snapshotHighlight, section: 'Overview' }),
  ).toContain('[Overview](ziegel://source/web?hl=hl-snap)');
});

test('creating a note from a source optionally seeds a citation and live embeds once', () => {
  const paper = { ...source, highlights: [highlight] };
  const initial = noteFromSourceMarkdown(paper, {
    citation: true,
    highlights: true,
  });
  expect(initial).toBe(
    `# ${source.title}\n\n[@${source.citekey}]\n\n${formatHighlightEmbed(highlight.id)}\n\n`,
  );
  expect(
    noteFromSourceMarkdown(paper, { citation: false, highlights: false }),
  ).toBe(`# ${source.title}\n\n`);
  expect(
    noteFromSourceMarkdown(paper, { citation: true, highlights: false }),
  ).toBe(`# ${source.title}\n\n[@${source.citekey}]\n\n`);
  expect(formatHighlightBlock(highlight)).toContain(
    '> First line\n>\n> Second paragraph.',
  );
  expect(formatHighlightBlock(highlight)).toContain(
    '[p. 3](ziegel://source/paper?hl=selection)',
  );
  const earlier = {
    ...highlight,
    id: 'first',
    anchor: { ...highlight.anchor, page: 1 },
  };
  const outOfOrder = { ...source, highlights: [highlight, earlier] };
  const body = noteFromSourceMarkdown(outOfOrder, {
    citation: false,
    highlights: true,
  });
  expect(body).toEndWith('![[hl:first]]\n\n![[hl:selection]]\n\n');
  expect(outOfOrder.highlights).toEqual([highlight, earlier]);
  const freehand = {
    ...highlight,
    id: 'freehand-1',
    text: '',
    annotation: undefined,
    anchor: {
      kind: 'pdf',
      page: 3,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }],
      strokes: [
        {
          points: [
            { x: 0.1, y: 0.2 },
            { x: 0.4, y: 0.25 },
          ],
          width: 0.026,
          style: 'highlighter',
        },
      ],
    },
  } satisfies SourceHighlight;
  expect(isFreehandHighlight(highlight)).toBe(false);
  expect(isFreehandHighlight(freehand)).toBe(true);
  const annotatedFreehand = { ...freehand, annotation: 'Check denominator' };
  const options = { citation: false, highlights: true };
  expect(
    noteFromSourceMarkdown({ ...paper, highlights: [freehand] }, options),
  ).toBe(`# ${source.title}\n\n`);
  expect(
    noteFromSourceMarkdown(
      { ...paper, highlights: [annotatedFreehand] },
      options,
    ),
  ).toEndWith(`${formatHighlightEmbed(freehand.id)}\n\n`);
  expect(formatHighlightBlock(annotatedFreehand)).toBe(
    [
      '[p. 3](ziegel://source/paper?hl=freehand-1)',
      '',
      'Check denominator',
    ].join('\n'),
  );
});

test('identifier extraction handles DOI punctuation, arXiv versions and checksummed ISBNs', () => {
  expect(extractDoi('See (doi:10.1002/(SICI)1234).')).toBe(
    '10.1002/(SICI)1234',
  );
  expect(extractDoi('https://doi.org/10.1234%2Fsome_id?ref=1')).toBe(
    '10.1234/some_id',
  );
  expect(extractDoi('not a DOI')).toBeNull();
  expect(extractArxivId('arXiv:1706.03762v7')).toBe('1706.03762v7');
  expect(
    extractArxivId('https://arxiv.org/pdf/hep-th/9901001v2.pdf?download=1'),
  ).toBe('hep-th/9901001v2');
  expect(extractArxivId('https://example.org/pdf/1706.03762')).toBeNull();
  expect(extractIsbn('ISBN 978-0-14-032872-1')).toBe('9780140328721');
  expect(extractIsbn('0-8044-2957-X')).toBe('9780804429573');
  expect(extractIsbn('978-0-14-032872-2')).toBeNull();
});

test('HTML extraction combines Highwire, Dublin Core, JSON-LD and OpenGraph', () => {
  const html = `
    <base href="/papers/">
    <meta name="citation_title" content="Signal &amp; Noise">
    <meta content="Doe, Jane" name="citation_author">
    <meta name="citation_author" content="Mina Lee">
    <meta name="citation_firstpage" content="10">
    <meta name="citation_lastpage" content="14">
    <meta name="DCTERMS.issued" content="2024-04-09">
    <meta name="DC.identifier" content="doi:10.1234/signal">
    <meta property="og:description" content="A study of signal">
    <link rel="canonical" href="signal">
    <link type="application/pdf" rel="alternate" href="./download?id=123&amp;download=1">
    <script type="application/ld+json">{"@graph":[{"@type":"WebPage"},{"@type":"ScholarlyArticle",
      "isPartOf":{"name":"Journal of Signals"},"publisher":{"name":"Ziegel Press"}}]}</script>
    <title>Fallback</title>
  `;
  expect(extractMetadataFromHtml(html, 'https://example.org/page')).toEqual({
    source: {
      title: 'Signal & Noise',
      url: 'https://example.org/papers/signal',
      type: 'article',
      doi: '10.1234/signal',
      authors: [
        { kind: 'person', first: 'Jane', last: 'Doe' },
        { kind: 'person', first: 'Mina', last: 'Lee' },
      ],
      venue: 'Journal of Signals',
      year: '2024',
      pages: '10--14',
      publisher: 'Ziegel Press',
      abstract: 'A study of signal',
    },
    pdfUrl: 'https://example.org/papers/download?id=123&download=1',
    resolvedFrom: 'url',
  });
  expect(
    extractMetadataFromHtml(
      '<meta property="og:title" content="OG"><title>Fallback</title>',
      'https://example.org',
    ).source.title,
  ).toBe('OG');
  expect(
    extractMetadataFromHtml(
      '<title>Title &amp; text</title><a href="/item.PDF">PDF</a>',
      'https://example.org',
    ).pdfUrl,
  ).toBe('https://example.org/item.PDF');
});

test('Crossref lookup normalizes fields and extracts the direct PDF', async () => {
  const mockFetch = mockHttp(async (url) => {
    expect(url).toBe('https://api.crossref.org/works/10.1234/signal');
    return Response.json({
      message: {
        DOI: '10.1234/signal',
        type: 'journal-article',
        title: ['Signal'],
        URL: 'https://doi.org/10.1234/signal',
        author: [{ given: 'Jane', family: 'Doe' }, { name: 'Signal Group' }],
        issued: { 'date-parts': [[2023, 6]] },
        'container-title': ['Journal'],
        volume: '4',
        issue: '2',
        page: '10-15',
        abstract: '<jats:p>A &amp; B</jats:p>',
        link: [
          {
            URL: 'https://example.org/signal.pdf',
            'content-type': 'application/pdf',
          },
        ],
      },
    });
  });
  expect(await resolveDoi('https://doi.org/10.1234/signal', mockFetch)).toEqual(
    {
      source: {
        title: 'Signal',
        type: 'article',
        doi: '10.1234/signal',
        url: 'https://doi.org/10.1234/signal',
        authors: [
          { kind: 'person', first: 'Jane', last: 'Doe' },
          { kind: 'org', name: 'Signal Group' },
        ],
        year: '2023',
        date: '2023-06',
        venue: 'Journal',
        volume: '4',
        issue: '2',
        pages: '10-15',
        abstract: 'A & B',
      },
      pdfUrl: 'https://example.org/signal.pdf',
      resolvedFrom: 'doi',
    },
  );
});

test('arXiv Atom lookup reads repeated authors, XML entities and versioned links', async () => {
  const mockFetch = mockHttp(async (url) => {
    expect(url).toBe('https://export.arxiv.org/api/query?id_list=1706.03762v2');
    return new Response(`<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
        <title>Feed title</title>
        <entry><title>Attention &amp; Memory</title><published>2017-06-12T00:00:00Z</published>
          <author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author>
          <summary>First line
            and second line.</summary><arxiv:doi>10.1234/attention</arxiv:doi>
        </entry>
      </feed>`);
  });
  expect(await resolveArxiv('1706.03762v2', mockFetch)).toEqual({
    source: {
      title: 'Attention & Memory',
      arxivId: '1706.03762v2',
      type: 'preprint',
      url: 'https://arxiv.org/abs/1706.03762v2',
      year: '2017',
      authors: [
        { kind: 'person', first: 'Ashish', last: 'Vaswani' },
        { kind: 'person', first: 'Noam', last: 'Shazeer' },
      ],
      abstract: 'First line and second line.',
      doi: '10.1234/attention',
      venue: 'arXiv',
    },
    pdfUrl: 'https://arxiv.org/pdf/1706.03762v2.pdf',
    resolvedFrom: 'arxiv',
  });
});

test('Open Library lookup and automatic ISBN and BibTeX routing', async () => {
  const mockFetch = mockHttp(async (url) => {
    expect(new URL(url).searchParams.get('bibkeys')).toBe('ISBN:9780140328721');
    return Response.json({
      'ISBN:9780140328721': {
        title: 'Matilda',
        authors: [{ name: 'Roald Dahl' }],
        publishers: [{ name: 'Puffin' }],
        publish_date: 'October 1988',
      },
    });
  });
  const book = await resolveIdentifierOrUrl(
    'ISBN 978-0-14-032872-1',
    mockFetch,
  );
  expect(book).toEqual(await resolveIsbn('9780140328721', mockFetch));
  expect(book.source).toMatchObject({
    title: 'Matilda',
    type: 'book',
    publisher: 'Puffin',
    year: '1988',
  });
  const imported = await resolveIdentifierOrUrl(
    '@book{x, title={A book}}',
    mockHttp(() => {
      throw new Error('BibTeX import should be local');
    }),
  );
  expect(imported).toMatchObject({
    resolvedFrom: 'bibtex',
    source: { title: 'A book', citekey: 'x' },
  });
});

test('URL lookup enriches page metadata and falls back on provider errors', async () => {
  const url = 'https://example.org/signal';
  const page =
    '<meta name="citation_doi" content="10.1234/signal"><title>Web title</title><a href="/signal.pdf">PDF</a>';
  const requests: string[] = [];
  const mockFetch = mockHttp(async (target) => {
    requests.push(target);
    if (target === url) return new Response(page);
    return Response.json({
      message: { title: ['Provider title'], type: 'journal-article' },
    });
  });
  const enriched = await resolveIdentifierOrUrl(url, mockFetch);
  expect(requests).toEqual([
    url,
    'https://api.crossref.org/works/10.1234/signal',
  ]);
  expect(enriched).toMatchObject({
    resolvedFrom: 'doi',
    source: { title: 'Provider title' },
    pdfUrl: 'https://example.org/signal.pdf',
  });
  const fallback = await resolveUrl(
    url,
    mockHttp(async (target) =>
      target === url ? new Response(page) : new Response(null, { status: 503 }),
    ),
  );
  expect(fallback).toMatchObject({
    resolvedFrom: 'url',
    source: { title: 'Web title' },
    pdfUrl: 'https://example.org/signal.pdf',
  });
});

test('URL lookup uses an arXiv identifier declared on a different site', async () => {
  const url = 'https://example.org/paper';
  const lookups: string[] = [];
  const found = await resolveUrl(
    url,
    mockHttp(async (target) => {
      lookups.push(target);
      if (target === url) {
        return new Response(
          '<meta name="DC.identifier" content="repository-42"><meta name="DC.identifier" content="arXiv:1706.03762">',
        );
      }
      return new Response(
        '<feed><entry><title>arXiv title</title></entry></feed>',
      );
    }),
  );
  expect(lookups).toEqual([
    url,
    'https://export.arxiv.org/api/query?id_list=1706.03762',
  ]);
  expect(found).toMatchObject({
    resolvedFrom: 'arxiv',
    source: { title: 'arXiv title', arxivId: '1706.03762' },
    pdfUrl: 'https://arxiv.org/pdf/1706.03762.pdf',
  });
});

test('appendAttachment promotes non-snapshot files on snapshot-only sources and centralizes mutations', () => {
  const snap1 = {
    kind: 'snapshot' as const,
    path: 'sources/page.html',
    sha256: '1'.repeat(64),
  };
  const snap2 = {
    kind: 'snapshot' as const,
    path: 'sources/page-2.html',
    sha256: '2'.repeat(64),
  };
  const pdf = {
    kind: 'pdf' as const,
    path: 'sources/paper.pdf',
    sha256: '3'.repeat(64),
  };
  const epub = {
    kind: 'epub' as const,
    path: 'sources/book.epub',
    sha256: '4'.repeat(64),
  };
  const item: Pick<SourceItem, 'attachments'> = { attachments: [] };
  expect(appendAttachment(item, snap1)).toBe(true);
  expect(appendAttachment(item, snap1)).toBe(false);
  expect(appendAttachment(item, snap2)).toBe(true);
  expect(item.attachments).toEqual([snap1, snap2]);

  // Adding a PDF to a snapshot-only source promotes it to primary.
  expect(appendAttachment(item, pdf)).toBe(true);
  expect(item.attachments).toEqual([pdf, snap1, snap2]);

  // Adding another non-snapshot after one already exists appends it.
  expect(appendAttachment(item, epub)).toBe(true);
  expect(item.attachments).toEqual([pdf, snap1, snap2, epub]);

  // Explicit promotion, rename, and removal work cleanly.
  promoteAttachment(item, snap1.sha256);
  expect(item.attachments[0]).toEqual(snap1);
  // Source is no longer snapshot-only, so a new PDF does not override an explicit snapshot primary.
  const pdf2 = {
    kind: 'pdf' as const,
    path: 'sources/paper-2.pdf',
    sha256: '5'.repeat(64),
  };
  expect(appendAttachment(item, pdf2)).toBe(true);
  expect(item.attachments[0]).toEqual(snap1);

  renameAttachment(item, pdf.sha256, '  Main PDF  ');
  expect(item.attachments.find((f) => f.sha256 === pdf.sha256)?.name).toBe(
    'Main PDF',
  );
  removeAttachment(item, snap1.sha256);
  expect(item.attachments[0]?.sha256).toBe(pdf.sha256);
});

test('canonical workspace and source schema rejects legacy formats and strips nested undefined', () => {
  expect(WORKSPACE_FORMAT_VERSION).toBe(2);
  expect(parseSourceAuthor({ literal: 'Legacy Org' })).toBeUndefined();
  expect(parseSourceAuthor({ last: 'Taylor', first: 'Ada' })).toBeUndefined();
  expect(parseSourceAuthor('Taylor, Ada')).toEqual({
    kind: 'person',
    last: 'Taylor',
    first: 'Ada',
  });

  expect(
    stripUndefined({
      a: 1,
      b: undefined,
      c: null,
      nested: [{ kind: 'person', last: 'Simpson', first: undefined }],
      sparse: Array(1),
    }) as unknown,
  ).toEqual({
    a: 1,
    c: null,
    nested: [{ kind: 'person', last: 'Simpson' }],
    sparse: [],
  });

  expect(isValidSourceItem(source)).toBe(true);
  expect(isValidSourceItem({ ...source, authors: Array(1) })).toBe(false);
  expect(
    isValidSourceItem({
      ...source,
      highlights: [
        {
          id: 'hl-wide',
          sourceId: source.id,
          attachmentSha256: source.attachments[0].sha256,
          anchor: {
            kind: 'pdf',
            page: 1,
            rects: [],
            strokes: [{ width: 0.25, points: [{ x: 0.1, y: 0.1 }] }],
          },
          text: '',
          color: 'amber',
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    }),
  ).toBe(false);
  expect(
    isValidSourceItem({
      ...source,
      highlights: [
        {
          id: 'hl-blank-author',
          sourceId: source.id,
          attachmentSha256: source.attachments[0].sha256,
          anchor: {
            kind: 'pdf',
            page: 1,
            rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
          },
          text: 'Quote',
          color: 'amber',
          author: { id: '  ', name: 'Ada' },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    }),
  ).toBe(false);
  expect(
    isValidWorkspaceData({
      meta: {
        id: 'proj-1',
        name: 'Study',
        createdAt: timestamp,
        updatedAt: timestamp,
        version: WORKSPACE_FORMAT_VERSION,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [
        { ...source, id: 'foo' },
        { ...source, id: 'FOO' },
      ],
    }),
  ).toBe(false);
  const sharedHl = {
    id: 'dup-hl',
    sourceId: 'src-a',
    attachmentSha256: source.attachments[0].sha256,
    anchor: {
      kind: 'pdf' as const,
      page: 1,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
    text: 'Quote',
    color: 'amber' as const,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  expect(
    isValidWorkspaceData({
      meta: {
        id: 'proj-1',
        name: 'Study',
        createdAt: timestamp,
        updatedAt: timestamp,
        version: WORKSPACE_FORMAT_VERSION,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [
        { ...source, id: 'src-a', highlights: [sharedHl] },
        {
          ...source,
          id: 'src-b',
          highlights: [{ ...sharedHl, sourceId: 'src-b' }],
        },
      ],
    }),
  ).toBe(false);
  expect(
    isValidSourceItem({ ...source, attachment: source.attachments[0] }),
  ).toBe(false);
  expect(isValidSourceItem({ ...source, attachmentDocId: 'legacy' })).toBe(
    false,
  );
  expect(
    isValidSourceItem({
      ...source,
      attachments: [source.attachments[0], source.attachments[0]],
    }),
  ).toBe(false);
  expect(
    isValidSourceItem({
      ...source,
      attachments: [
        source.attachments[0],
        { ...source.attachments[0], sha256: 'b'.repeat(64) },
      ],
    }),
  ).toBe(false);
  expect(isValidSourceItem({ ...source, authors: [{ last: 'Legacy' }] })).toBe(
    false,
  );

  const validWorkspace = {
    meta: {
      id: 'proj-1',
      name: 'Study',
      createdAt: timestamp,
      updatedAt: timestamp,
      version: WORKSPACE_FORMAT_VERSION,
    },
    collections: [],
    noteCollections: [],
    noteCollectionIds: {},
  };
  expect(assertValidWorkspaceFileData(validWorkspace)).toEqual(validWorkspace);
  expect(() =>
    assertValidWorkspaceFileData({
      ...validWorkspace,
      meta: { ...validWorkspace.meta, version: 1 },
    }),
  ).toThrow(UnsupportedWorkspaceVersionError);
  expect(() =>
    assertValidWorkspaceFileData({
      ...validWorkspace,
      meta: { ...validWorkspace.meta, version: 999 },
    }),
  ).toThrow(UnsupportedWorkspaceVersionError);
});
