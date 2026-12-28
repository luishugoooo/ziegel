import { expect, test } from 'bun:test';
import {
  abstractSearchChunk,
  type BibliographicFields,
  buildCitationGraph,
  buildSemanticOutline,
  computeSearchTermIdf,
  consolidateMetadata,
  DuplicateMatcher,
  dehyphenateText,
  detectDuplicateOrPreprint,
  findEnclosingSection,
  firstAuthorMatches,
  formatHighlightBlock,
  formatTableAsMarkdown,
  formatTableAsTypst,
  matchBibItemToSources,
  type NoscoBibItem,
  type NoscoCallout,
  type NoscoDocument,
  type NoscoHeader,
  normalizeSearchLimit,
  normalizeTitle,
  noscoBibItemToSourceFields,
  noscoHeaderToSourceFields,
  noscoPersonToSourceAuthor,
  noteSearchChunk,
  reconcileSelectionText,
  resolveDataCite,
  resolveDoi,
  resolveSearchChunkBBoxes,
  type SemanticPdfIndex,
  type SemanticSearchChunk,
  type SemanticSearchHit,
  SemanticSearchIndex,
  type SemanticSearchNote,
  type SourceAuthor,
  type SourceHighlight,
  type SourceItem,
  scoreSemanticSearchChunk,
  searchTokens,
  titleSimilarity,
  visitHighlightSearchChunks,
  visitPdfSearchChunks,
  zoneWeights,
} from '../src/index.js';
import { mockHttp, pdfIndex, source } from './fixtures';

const box = (page: number, y: number) => ({
  page,
  x: 10,
  y,
  width: 50,
  height: 10,
});
const paragraph = (
  text: string,
  page: number,
  y: number,
  callouts?: NoscoCallout[],
) => ({
  Paragraph: { text, bboxes: [box(page, y)], callouts },
});

type IndexFields = Omit<Partial<NoscoDocument>, 'header' | 'references'> & {
  header?: Omit<NoscoHeader, 'schema_version'>;
  references?: Omit<NoscoBibItem, 'schema_version'>[];
};

function index({
  header,
  references,
  ...fields
}: IndexFields): SemanticPdfIndex {
  return pdfIndex('hash', 6, {
    ...fields,
    header: { schema_version: 2, ...header },
    references: references?.map((ref) => ({ schema_version: 2, ...ref })),
  });
}

test('Nosco header and bibliography fields map all publication data', () => {
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      title: ' Paper ',
      authors: [
        { first_name: 'Jane', middle_name: 'Q.', last_name: 'Doe' },
        {},
      ],
      publication_date: { month: 8 },
      dates: [{}, { raw: 'August 2021' }],
      doi: 'https://doi.org/10.1234/article.',
      arxiv_id: 'arXiv:2108.12345v2',
      meeting: 'Conference',
      volume: '1',
      issue: '2',
      pages: '10–15',
      publisher: 'Ziegel Press',
      abstract_text: 'Summary',
      keywords: ['notes'],
      urls: ['https://example.com/paper'],
    }),
  ).toMatchObject({
    title: 'Paper',
    authors: [{ kind: 'person', first: 'Jane Q.', last: 'Doe' }],
    year: '2021',
    doi: '10.1234/article',
    arxivId: '2108.12345v2',
    type: 'inproceedings',
    venue: 'Conference',
    volume: '1',
    issue: '2',
    pages: '10–15',
    publisher: 'Ziegel Press',
    abstract: 'Summary',
    tags: ['notes'],
    url: 'https://example.com/paper',
  });
  expect(
    noscoHeaderToSourceFields(
      { schema_version: 2, arxiv_id: '2108.12345' },
      'Fallback',
    ),
  ).toMatchObject({
    title: 'Fallback',
    type: 'preprint',
  });
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      title: 'A book',
      isbn: '978-0-14-032872-1',
    }),
  ).toMatchObject({ title: 'A book', isbn: '9780140328721', type: 'book' });
  expect(noscoPersonToSourceAuthor({ raw_name: 'Ziegel Group' })).toEqual({
    kind: 'org',
    name: 'Ziegel Group',
  });
  expect(
    noscoPersonToSourceAuthor({ email: 'author@example.com' }),
  ).toBeUndefined();
  expect(
    noscoBibItemToSourceFields({
      schema_version: 2,
      title: 'Chapter',
      book_title: 'Collected Works',
      authors: [{ last_name: 'Doe' }],
      date: { year: 2020 },
      first_page: '7',
      last_page: '9',
      volume: '4',
      issue: '5',
      isbn: '978-0-14-032872-1',
      doi: 'doi:10.1234/chapter',
      arxiv_id: '2108.12345',
      publisher: 'Press',
      url: 'https://example.com/chapter',
    }),
  ).toMatchObject({
    title: 'Chapter',
    type: 'incollection',
    venue: 'Collected Works',
    authors: [{ kind: 'person', last: 'Doe' }],
    year: '2020',
    pages: '7--9',
    volume: '4',
    issue: '5',
    isbn: '9780140328721',
    doi: '10.1234/chapter',
    arxivId: '2108.12345',
    publisher: 'Press',
    url: 'https://example.com/chapter',
  });
  expect(
    noscoBibItemToSourceFields({
      schema_version: 2,
      page_range: 'a–b',
      first_page: 'c',
    }).pages,
  ).toBe('a–b');
});

test('outline includes annexes and inherits the first positioned child', () => {
  const { document } = index({
    body: [
      {
        title: 'Methods',
        number: '1',
        elements: [{ List: [] }],
        subsections: [
          { title: 'Training', elements: [paragraph('Shared line', 2, 10)] },
          { title: 'Evaluation', elements: [paragraph('Shared line', 2, 60)] },
        ],
      },
    ],
    annexes: [
      {
        title: 'Appendix',
        number: 'A',
        elements: [{ Formula: { bboxes: [box(5, 20)] } }],
      },
    ],
  });
  expect(buildSemanticOutline(document)).toMatchObject([
    {
      title: 'Methods',
      number: '1',
      depth: 0,
      page: 2,
      y: 10,
      children: [
        { title: 'Training', depth: 1, page: 2, y: 10, children: [] },
        { title: 'Evaluation', depth: 1, page: 2, y: 60, children: [] },
      ],
    },
    { title: 'Appendix', number: 'A', depth: 0, page: 5, y: 20, children: [] },
  ]);
  expect(findEnclosingSection(document, 1)).toBeUndefined();
  expect(findEnclosingSection(document, 3)).toBe('Evaluation');
  expect(findEnclosingSection(document, 6)).toBe('Appendix');
  const rects = [{ x: 0.1, y: 0.05, width: 0.4, height: 0.05 }];
  const pageSize = { width: 100, height: 200 };
  expect(findEnclosingSection(document, 2, rects, pageSize)).toBe('Training');
  expect(
    reconcileSelectionText('Shared line', document, 2, rects, pageSize).section,
  ).toBe('Training');
  expect(buildSemanticOutline(index({}).document)).toEqual([]);
});

test('selection reconciliation restores punctuation and preserves contained UTF-8 callouts', () => {
  expect(
    dehyphenateText(
      '  col-\n umn re- ordering\t of well-known, self-\ncontained co\u00ad alesced PDF-\nready text  ',
    ),
  ).toBe(
    'column reordering of well-known, self-contained coalesced PDF-ready text',
  );
  const text = 'Éva said “column ordering [1]” and cited [2].';
  const callout = (label: string): NoscoCallout => {
    const start = Buffer.byteLength(text.slice(0, text.indexOf(label)));
    return {
      kind: 'Bibr',
      text: label,
      start,
      end: start + label.length,
      target_ids: [],
      target_groups: [[]],
      target_match: 'unmatched',
    };
  };
  const { document } = index({
    body: [
      {
        title: 'Results',
        elements: [paragraph(text, 3, 40, [callout('[1]'), callout('[2]')])],
      },
    ],
  });
  expect(
    reconcileSelectionText('"col-\numn ordering [1]"', document, 3),
  ).toEqual({
    text: '“column ordering [1]”',
    section: 'Results',
    callouts: [callout('[1]')],
  });
  expect(reconcileSelectionText('ordering [1', document, 3).callouts).toEqual(
    [],
  );
  expect(reconcileSelectionText(' un-\nmatched ', document, 3)).toEqual({
    text: 'unmatched',
    section: 'Results',
    callouts: [],
  });
  expect(reconcileSelectionText(' re- ordering ', null, 1)).toEqual({
    text: 'reordering',
    callouts: [],
  });
});

test('table formatters handle header cells, spans, escapes, and omitted rows', () => {
  const table = {
    rows: [
      { cells: [{ text: 'A | B', cols: 2, rows: 1, is_header: true }] },
      {
        cells: [
          { text: '#[Data] "quoted"', cols: 1, rows: 2 },
          { text: 'value', cols: 1, rows: 1 },
        ],
      },
      { cells: [{ text: 'next', cols: 1, rows: 1 }] },
    ],
  };
  expect(formatTableAsMarkdown(table)).toBe(
    '| A \\| B |  |\n| --- | --- |\n| #[Data] "quoted" | value |\n|  | next |',
  );
  expect(formatTableAsTypst(table)).toBe(String.raw`#table(columns: 2,
  table.header(table.cell(colspan: 2, [#text("A | B")])),
  table.cell(rowspan: 2, [#text("#[Data] \"quoted\"")]),
  [#text("value")],
  [#text("next")],
)`);
  expect(formatTableAsMarkdown({ content: 'raw' })).toBe('raw');
  expect(formatTableAsTypst({ rows: [{}], content: '#raw[]' })).toBe(
    '#text("#raw[]")',
  );
});

test('duplicate detection prioritizes identifiers and gates fuzzy matches', () => {
  const title = 'The Étude of Semantic PDF Extraction';
  const paper = source('paper', {
    title,
    doi: '10.1234/paper',
    authors: [{ kind: 'person', first: 'Jane', last: 'García' }],
    year: '2020',
  });
  const preprint = source('preprint', {
    arxivId: '2108.12345v1',
    type: 'preprint',
  });
  const book = source('book', { isbn: '978-0-14-032872-1' });
  expect(normalizeTitle(title)).toBe('etude of semantic pdf extraction');
  expect(titleSimilarity(title, 'Etude of Semantic PDF Extraction')).toBe(1);
  expect(titleSimilarity('ab', 'xy')).toBe(0);
  expect(
    firstAuthorMatches(paper.authors, [
      { kind: 'person', first: 'J.', last: 'Garcia' },
    ]),
  ).toBe(true);
  expect(
    detectDuplicateOrPreprint(
      {
        doi: 'https://doi.org/10.1234/PAPER',
        attachments: [
          {
            kind: 'pdf',
            path: 'sources/new.pdf',
            sha256: 'a'.repeat(64),
          },
        ],
      },
      [paper],
    ),
  ).toMatchObject({
    kind: 'duplicate',
    existingSourceId: 'paper',
  });
  expect(
    detectDuplicateOrPreprint(
      { arxivId: '2108.12345v3', venue: 'Proceedings of Ziegel' },
      [preprint],
    ),
  ).toMatchObject({
    kind: 'preprint-upgrade',
    existingSourceId: 'preprint',
  });
  expect(
    detectDuplicateOrPreprint(
      {
        arxivId: '2108.12345v3',
        venue: 'arXiv.org',
        doi: '10.48550/arXiv.2108.12345',
      },
      [preprint],
    )?.kind,
  ).toBe('duplicate');
  expect(
    detectDuplicateOrPreprint({ isbn: '9780140328721' }, [book])
      ?.existingSourceId,
  ).toBe('book');
  expect(
    detectDuplicateOrPreprint(
      { title, authors: [{ kind: 'person', last: 'Garcia' }] },
      [paper],
    )?.kind,
  ).toBe('duplicate');
  expect(detectDuplicateOrPreprint({ title }, [paper])?.kind).toBe('duplicate');
  expect(
    detectDuplicateOrPreprint(
      { title, authors: [{ kind: 'person', first: 'John', last: 'Garcia' }] },
      [paper],
    ),
  ).toBeNull();
  expect(
    detectDuplicateOrPreprint({ title: 'Semantic coding' }, [paper]),
  ).toBeNull();
  expect(
    matchBibItemToSources(
      {
        schema_version: 2,
        title,
        authors: [{ last_name: 'Garcia' }],
        date: { year: 2021 },
      },
      [paper],
    ),
  ).toBe(paper);
  expect(
    matchBibItemToSources(
      {
        schema_version: 2,
        title,
        authors: [{ last_name: 'Garcia' }],
        date: { year: 2022 },
      },
      [paper],
    ),
  ).toBeUndefined();
});

test('citation graph maps references and collects nested and annex contexts', () => {
  const citing = source('citing', { doi: '10.1234/citing' });
  const cited = source('cited', { doi: '10.1234/cited' });
  const bib: NoscoBibItem = {
    schema_version: 2,
    id: 'b1',
    label: '1.',
    doi: '10.1234/CITED',
  };
  const self: NoscoBibItem = { schema_version: 2, id: 'b2', doi: citing.doi };
  const unknown: NoscoBibItem = { schema_version: 2, label: '3' };
  const indices = {
    citing: index({
      references: [bib, self, unknown],
      body: [
        {
          title: 'Methods',
          subsections: [
            {
              title: 'Design',
              elements: [
                paragraph('Prior work [1].', 2, 10, [
                  {
                    kind: 'Bibr',
                    text: '[1]',
                    target_ids: ['b1'],
                    target_groups: [['b1']],
                    target_match: 'single',
                    start: 11,
                    end: 14,
                  },
                  {
                    kind: 'Bibr',
                    text: '[1]',
                    target_ids: ['wrong'],
                    target_groups: [['wrong']],
                    target_match: 'single',
                    start: 11,
                    end: 14,
                  },
                ]),
              ],
            },
          ],
        },
      ],
      annexes: [
        {
          title: 'Appendix',
          elements: [
            paragraph('More work (1).', 6, 20, [
              {
                kind: 'Bibr',
                text: '(1)',
                start: 10,
                end: 13,
                target_ids: ['b1'],
                target_groups: [['b1']],
                target_match: 'single',
              },
            ]),
          ],
        },
      ],
    }),
    cited: index({}),
  };
  expect(buildCitationGraph([citing, cited], indices)).toEqual({
    referencesBySource: {
      citing: [
        { bibItem: bib, matchedSourceId: 'cited' },
        { bibItem: self, matchedSourceId: 'citing' },
        { bibItem: unknown },
      ],
      cited: [],
    },
    citedBySource: {
      cited: [
        {
          citingSourceId: 'citing',
          bibItem: bib,
          contexts: [
            {
              section: 'Design',
              page: 2,
              paragraphText: 'Prior work [1].',
              calloutText: '[1]',
            },
            {
              section: 'Appendix',
              page: 6,
              paragraphText: 'More work (1).',
              calloutText: '(1)',
            },
          ],
        },
      ],
    },
  });
});

test('citation graph preserves identifier precedence and fuzzy match ordering', () => {
  const title =
    'Modeling the long term effects of persistent seasonal ocean temperature changes';
  const authors: SourceAuthor[] = [
    { kind: 'person', first: 'Maria', last: 'García-López' },
  ];
  const fuzzy = {
    schema_version: 2 as const,
    title,
    authors: [{ first_name: 'M.', last_name: 'Garcia Lopez' }],
    date: { year: 2021 },
  };
  const doi = '10.1234/paper';
  const arxivId = '2108.12345v2';
  const isbn = '9780306406157';
  const citing = source('citing');
  const sources = [
    citing,
    source('isbn-first', { isbn }),
    source('isbn-second', { isbn }),
    source('arxiv-first', { arxivId }),
    source('arxiv-second', { arxivId: '2108.12345v3' }),
    source('doi-first', { doi }),
    source('doi-second', { doi }),
    source('wrong-year', { title, authors, year: '2023' }),
    source('wrong-first-name', {
      title,
      authors: [{ kind: 'person', first: 'Elena', last: 'Garcia Lopez' }],
    }),
    source('low-similarity', { title: 'Completely unrelated work', authors }),
    source('similar', { title: `${title} worldwide`, authors }),
    source('best-first', { title, authors, year: '2020' }),
    source('best-second', { title, authors, year: '2021' }),
  ];
  const references = [
    {
      ...fuzzy,
      doi: 'https://doi.org/10.1234/PAPER',
      arxiv_id: '2108.12345v8',
      isbn,
    },
    { ...fuzzy, arxiv_id: 'ARXIV:2108.12345v8', isbn },
    { ...fuzzy, isbn: '978-0-306-40615-7' },
    fuzzy,
    { ...fuzzy, date: { year: 2015 } },
    { ...fuzzy, authors: [] },
    { ...fuzzy, title: 'Unmatched research' },
  ];
  const { referencesBySource, citedBySource } = buildCitationGraph(sources, {
    citing: index({ references }),
    'doi-first': index({ references: [{ isbn }] }),
  });
  expect(
    referencesBySource.citing.map(({ matchedSourceId }) => matchedSourceId),
  ).toEqual([
    'doi-first',
    'arxiv-first',
    'isbn-first',
    'best-first',
    'similar',
    undefined,
    undefined,
  ]);
  expect(
    referencesBySource.citing.map(({ matchedSourceId }) => matchedSourceId),
  ).toEqual(references.map((bib) => matchBibItemToSources(bib, sources)?.id));
  expect(
    citedBySource['isbn-first'].map(({ citingSourceId }) => citingSourceId),
  ).toEqual(['citing', 'doi-first']);
});

test('citation graph normalizes each source identifier once across 500 sources with 50 references each', () => {
  let doiReads = 0;
  const sources = Array.from({ length: 500 }, (_, i) => {
    const paper = source(`paper-${i}`);
    Object.defineProperty(paper, 'doi', {
      get() {
        doiReads++;
        return `10.1234/paper-${i}`;
      },
    });
    return paper;
  });
  const indices = Object.fromEntries(
    sources.map(({ id }, i) => [
      id,
      index({
        references: Array.from({ length: 50 }, (_, j) => ({
          doi: `10.1234/paper-${(i + j + 1) % sources.length}`,
        })),
      }),
    ]),
  );
  const graph = buildCitationGraph(sources, indices);
  expect(doiReads).toBe(sources.length);
  for (const [i, { id }] of sources.entries()) {
    expect(
      graph.referencesBySource[id].map(
        ({ matchedSourceId }) => matchedSourceId,
      ),
    ).toEqual(
      Array.from(
        { length: 50 },
        (_, j) => sources[(i + j + 1) % sources.length].id,
      ),
    );
    expect(graph.citedBySource[id]).toHaveLength(50);
  }
});

type SearchOptions = NonNullable<Parameters<SemanticSearchIndex['search']>[1]>;

function searchSemanticProject(
  query: string,
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
  options?: SearchOptions & { notes?: SemanticSearchNote[] },
): SemanticSearchHit[] {
  const limit = normalizeSearchLimit(options?.limit);
  if (limit === 0) return [];
  const words = searchTokens(query).map(({ word }) => word);
  if (!words.length) return [];
  const terms = new Set(words);
  const zones = new Set(options?.zones ?? Object.keys(zoneWeights));
  if (!zones.size) return [];
  const entries: { chunk: SemanticSearchChunk; text: string }[] = [];
  const docFreq = new Map<string, number>();
  let totalChunks = 0;
  function collect(chunk: SemanticSearchChunk, content?: string) {
    const text = content?.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const tokens = searchTokens(text);
    if (!tokens.length) return;
    totalChunks++;
    const seen = new Set();
    for (const { word } of tokens) {
      if (terms.has(word) && !seen.has(word)) {
        seen.add(word);
        docFreq.set(word, (docFreq.get(word) ?? 0) + 1);
      }
    }
    if (seen.size > 0 && zones.has(chunk.zone)) {
      entries.push({ chunk, text });
    }
  }
  for (const source of sources) {
    const doc = indicesBySourceId[source.id]?.document;
    collect(
      abstractSearchChunk(source, doc?.physical_page_count ? 1 : undefined),
      doc?.header.abstract_text || source.abstract,
    );
    if (doc) visitPdfSearchChunks(source, doc, collect);
    visitHighlightSearchChunks(source, collect);
  }
  for (const note of options?.notes ?? []) {
    collect(noteSearchChunk(note), note.content);
  }
  const orderedTerms = [...terms].sort(
    (a, b) => (docFreq.get(a) ?? 0) - (docFreq.get(b) ?? 0) || (a < b ? -1 : 1),
  );
  const termWeights = new Map<string, number>();
  let totalWeight = 0;
  for (const word of orderedTerms) {
    const weight = computeSearchTermIdf(totalChunks, docFreq.get(word) ?? 0);
    termWeights.set(word, weight);
    totalWeight += weight;
  }
  const hits: SemanticSearchHit[] = [];
  for (const { chunk, text } of entries) {
    const hit = scoreSemanticSearchChunk(
      chunk,
      text,
      words,
      terms,
      termWeights,
      totalWeight,
    );
    if (hit) hits.push(hit);
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function searchHighlight(
  sourceId: string,
  fields: Pick<
    SourceHighlight,
    'id' | 'text' | 'anchor' | 'section' | 'annotation'
  >,
): SourceHighlight {
  return {
    sourceId,
    attachmentSha256: 'a'.repeat(64),
    color: 'amber',
    createdAt: '',
    updatedAt: '',
    ...fields,
  };
}

test('semantic search weights zones, filters, centers snippets and returns jump info', () => {
  const highlight = searchHighlight('paper', {
    id: 'h',
    section: 'Design',
    text: 'SEMANTIC PDF',
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }],
    },
  });
  const paper = source('paper', { highlights: [highlight] });
  const indices = {
    paper: index({
      header: { abstract_text: 'Semantic PDF' },
      body: [
        {
          title: 'Design',
          elements: [
            paragraph(
              `${'before '.repeat(30)}semantic PDF${' after'.repeat(30)}`,
              2,
              40,
            ),
          ],
        },
      ],
      figures: [{ caption: 'Semantic PDF', bboxes: [box(3, 7)] }],
      references: [{ title: 'Semantic PDF', bboxes: [box(5, 7)] }],
    }),
  };
  const notes = [
    { path: 'notes/paper.md', title: 'Note', content: 'Semantic PDF' },
  ];
  const hits = searchSemanticProject('Semantic pdf', [paper], indices, {
    notes,
  });
  expect(hits.map(({ zone }) => zone)).toEqual([
    'abstract',
    'body',
    'highlight',
    'caption',
    'note',
    'reference',
  ]);
  expect(hits[1]).toMatchObject({
    sourceId: 'paper',
    section: 'Design',
    page: 2,
    bboxes: [box(2, 40)],
  });
  expect(hits[3].bboxes).toEqual([box(3, 7)]);
  expect(hits[5].bboxes).toEqual([box(5, 7)]);
  expect(hits[0].bboxes).toBeUndefined();
  expect(
    resolveSearchChunkBBoxes(indices.paper.document, 'paper', [
      hits[1].id,
      hits[3].id,
      hits[1].id,
    ]),
  ).toEqual([box(2, 40), box(3, 7)]);
  const fallbackIndex = index({
    body: [
      {
        title: 'Fallback',
        elements: [
          {
            Paragraph: {
              text: 'Fallback semantic text',
              bboxes: [{ page: 4, x: 0, y: 0, width: 0, height: 0 }],
            },
          },
        ],
      },
    ],
  });
  const fallbackHits = searchSemanticProject('Fallback semantic', [paper], {
    paper: fallbackIndex,
  });
  expect(fallbackHits[0]).toMatchObject({ page: 4 });
  expect(fallbackHits[0].bboxes).toBeUndefined();
  expect(hits[1].snippet).toMatch(/^….{50,90}semantic PDF.{50,90}…$/);
  expect(
    searchSemanticProject('PDF', [paper], indices, {
      zones: ['highlight', 'note'],
      notes,
      limit: 1,
    }),
  ).toMatchObject([{ zone: 'highlight', highlightId: 'h', page: 2 }]);
  expect(searchSemanticProject('??', [paper], indices)).toEqual([]);
});

test('semantic search index matches scan results through incremental changes', () => {
  const searchIndex = new SemanticSearchIndex();
  let paper = source('paper', {
    abstract: 'Café theory metadata',
    highlights: [
      searchHighlight('paper', {
        id: 'h',
        text: 'Café',
        annotation: 'theory initial',
        anchor: {
          kind: 'pdf',
          page: 2,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }],
        },
      }),
    ],
  });
  const other = source('other', {
    abstract: 'Café theory',
    highlights: [
      searchHighlight('other', {
        id: 'other-h',
        text: 'Café theory',
        anchor: {
          kind: 'pdf',
          page: 4,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }],
        },
      }),
    ],
  });
  let pdf = index({
    header: { abstract_text: 'Café theory PDF' },
    body: [
      {
        title: 'Design',
        elements: [
          paragraph(
            `${'before '.repeat(35)}CAFÉ\n theory${' after'.repeat(35)}`,
            2,
            40,
          ),
          paragraph('Theory followed by café', 3, 15),
        ],
      },
    ],
    figures: [{ caption: 'Café theory figure', bboxes: [box(3, 7)] }],
    tables: [{ caption: 'Café theory table', bboxes: [box(4, 7)] }],
    references: [
      { raw_citation: 'Café theory reference', bboxes: [box(5, 7)] },
    ],
  });
  let note = {
    path: 'notes/paper.md',
    title: 'Note',
    content: 'Café theory note',
  };
  const otherNote = {
    path: 'notes/other.md',
    title: 'Other note',
    content: 'Theory café',
  };
  searchIndex.setNote(note);
  searchIndex.setSource(paper, pdf);
  searchIndex.setSourceMetadata(other);
  searchIndex.setNote(otherNote);

  function compare(
    sources: SourceItem[],
    indices: Record<string, SemanticPdfIndex>,
    notes: SemanticSearchNote[],
  ) {
    for (const query of [
      'cafe theory',
      'café café',
      'theory café',
      'cafe missing',
      'metadata',
      'initial',
      'revised',
      'replacement',
      'note',
      '??',
    ]) {
      const cases: SearchOptions[] = [
        {},
        { zones: ['body', 'note', 'abstract'], limit: 3 },
        { zones: [] },
        { limit: -1 },
      ];
      for (const options of cases) {
        expect(searchIndex.search(query, options)).toEqual(
          searchSemanticProject(query, sources, indices, { ...options, notes }),
        );
      }
    }
  }

  compare([paper, other], { paper: pdf }, [note, otherNote]);
  expect(searchIndex.search('cafe theory').map(({ zone }) => zone)).toEqual([
    'abstract',
    'abstract',
    'body',
    'highlight',
    'highlight',
    'caption',
    'caption',
    'note',
    'body',
    'reference',
    'note',
  ]);
  paper = {
    ...paper,
    title: 'Updated paper',
    abstract: 'Café theory revised',
    highlights: [
      searchHighlight('paper', {
        id: 'new',
        text: 'Café theory revised',
        anchor: {
          kind: 'snapshot',
          sectionIndex: 0,
          quote: {
            exact: 'Café theory revised',
            prefix: '',
            suffix: '',
            start: 0,
            end: 19,
          },
        },
      }),
    ],
  };
  searchIndex.setSourceMetadata(paper);
  note = { ...note, title: 'Updated note', content: 'Theory café replacement' };
  searchIndex.setNote(note);
  compare([paper, other], { paper: pdf }, [note, otherNote]);

  pdf = index({
    body: [{ elements: [paragraph('Café theory replacement', 1, 10)] }],
  });
  searchIndex.setSourcePdfIndex(paper, pdf);
  searchIndex.removeNote(note.path);
  compare([paper, other], { paper: pdf }, [otherNote]);

  searchIndex.setSource(paper);
  compare([paper, other], { paper: pdf }, [otherNote]);
  searchIndex.setSourcePdfIndex(paper, null);
  compare([paper, other], {}, [otherNote]);
  pdf.document.header.abstract_text = '   ';
  searchIndex.setSourcePdfIndex(paper, pdf);
  compare([paper, other], { paper: pdf }, [otherNote]);
  searchIndex.removeSource(paper.id);
  compare([other], {}, [otherNote]);
  searchIndex.clear();
  compare([], {}, []);
  searchIndex.setSourceMetadata(paper);
  compare([paper], {}, []);
});

test('DOI lookup falls back to DataCite and records the provider in consolidation', async () => {
  const payload = {
    data: {
      attributes: {
        doi: '10.5281/zenodo.123',
        titles: [{ title: 'DataCite title' }],
        creators: [{ familyName: 'Doe', givenName: 'Jane' }],
        publicationYear: 2024,
        publisher: { name: 'Zenodo' },
        types: { resourceTypeGeneral: 'Preprint' },
        descriptions: [
          { descriptionType: 'Abstract', description: 'Research summary' },
        ],
        subjects: [{ subject: 'PDF' }],
        contentUrl: ['https://example.com/data.pdf?download=1'],
      },
    },
  };
  const lookup = mockHttp(async (url) => {
    if (url === 'https://api.crossref.org/works/10.5281/zenodo.123')
      return new Response(null, { status: 404 });
    expect(url).toBe('https://api.datacite.org/dois/10.5281%2Fzenodo.123');
    return Response.json(payload);
  });
  const direct = await resolveDataCite('10.5281/zenodo.123', lookup);
  expect(await resolveDoi('10.5281/zenodo.123', lookup)).toEqual(direct);
  expect(direct).toMatchObject({
    resolvedFrom: 'doi',
    source: {
      title: 'DataCite title',
      year: '2024',
      type: 'preprint',
      publisher: 'Zenodo',
      authors: [{ kind: 'person', first: 'Jane', last: 'Doe' }],
      abstract: 'Research summary',
      tags: ['PDF'],
    },
    pdfUrl: 'https://example.com/data.pdf?download=1',
  });
  expect(
    await consolidateMetadata(
      { title: 'Local', doi: '10.5281/zenodo.123' },
      lookup,
    ),
  ).toMatchObject({
    upgraded: true,
    provider: 'datacite',
    source: direct.source,
  });
});

test('title consolidation rejects unrelated and wrong-author results and accepts an exact match with a different year', async () => {
  const local: BibliographicFields = {
    title: 'Robust Semantic PDF Extraction',
    authors: [{ kind: 'person', first: 'Jane', last: 'Doe' }],
    year: '2024',
    abstract: 'Local abstract',
    tags: ['local'],
  };
  const canonical = {
    title: ['Robust Semantic PDF Extraction'],
    author: [{ given: 'Jane', family: 'Doe' }],
    published: { 'date-parts': [[2025]] },
    type: 'journal-article',
    DOI: '10.1234/final',
    'container-title': ['PDF Journal'],
    volume: '7',
    issue: '2',
    page: '12–18',
    publisher: 'Ziegel Press',
  };
  const outliers = [
    { ...canonical, title: ['Semantic Retrieval for Biomedical Images'] },
    { ...canonical, author: [{ given: 'John', family: 'Doe' }] },
  ];
  const fetchWith = (
    items: Record<string, unknown>[],
    works: Record<string, unknown>[] = [],
  ) =>
    mockHttp(async (url) => {
      const query = new URL(url);
      if (query.hostname === 'api.crossref.org') {
        expect(query.searchParams.get('query.title')).toBe(local.title);
        expect(query.searchParams.get('query.author')).toBe('Doe');
        return Response.json({ message: { items } });
      }
      expect(query.hostname).toBe('api.openalex.org');
      if (query.searchParams.has('filter'))
        expect(query.searchParams.get('filter')).toBe(
          `title.search:${local.title}`,
        );
      else expect(query.searchParams.get('search')).toBe(local.title);
      return Response.json({ results: works });
    });

  expect(await consolidateMetadata(local, fetchWith(outliers))).toEqual({
    source: local,
    upgraded: false,
  });
  expect(
    await consolidateMetadata(
      local,
      fetchWith([
        ...outliers,
        { ...canonical, published: { 'date-parts': [[2015]] } },
      ]),
    ),
  ).toMatchObject({
    upgraded: true,
    provider: 'crossref',
    source: {
      doi: '10.1234/final',
      venue: 'PDF Journal',
      volume: '7',
      issue: '2',
      pages: '12–18',
      year: '2015',
      publisher: 'Ziegel Press',
      abstract: local.abstract,
      tags: local.tags,
    },
  });
  expect(
    await consolidateMetadata(
      local,
      fetchWith(outliers, [
        {
          display_name: local.title,
          authorships: [{ author: { display_name: 'Jane Doe' } }],
          publication_year: 2024,
          type: 'article',
          doi: 'https://doi.org/10.1234/open',
          best_oa_location: { pdf_url: 'https://example.com/open.pdf' },
        },
      ]),
    ),
  ).toMatchObject({
    upgraded: true,
    provider: 'openalex',
    pdfUrl: 'https://example.com/open.pdf',
  });
  expect(
    await consolidateMetadata(
      local,
      mockHttp(() => {
        throw new Error('Offline');
      }),
    ),
  ).toEqual({ source: local, upgraded: false });
});

test('arXiv consolidation retains the arXiv ID and OA PDF after DOI resolution', async () => {
  const local = { title: 'Local', arxivId: '2108.12345v3', tags: ['saved'] };
  const lookup = mockHttp(async (url) => {
    if (url.startsWith('https://export.arxiv.org/'))
      return new Response(
        '<feed><entry><title>Preprint</title><summary>Abstract</summary><doi>10.1234/final</doi></entry></feed>',
      );
    return Response.json({
      message: { title: ['Journal title'], type: 'journal-article' },
    });
  });
  expect(await consolidateMetadata(local, lookup)).toMatchObject({
    upgraded: true,
    provider: 'crossref',
    source: {
      arxivId: '2108.12345v3',
      doi: '10.1234/final',
      title: 'Journal title',
      abstract: 'Abstract',
      tags: ['saved'],
    },
    pdfUrl: 'https://arxiv.org/pdf/2108.12345v3.pdf',
  });
});

test('section text extends the highlight link', () => {
  const highlight = {
    id: 'h',
    sourceId: 'paper',
    attachmentSha256: 'a'.repeat(64),
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }],
    },
    color: 'amber',
    text: 'A quotation',
    createdAt: '2026-11-20T12:00:00Z',
    updatedAt: '2026-11-20T12:00:00Z',
  } satisfies SourceHighlight;
  const withSection = { ...highlight, section: ' Methods\n [Analysis] ' };
  const link = '[p. 2](ziegel://source/paper?hl=h)';
  expect(formatHighlightBlock(highlight)).toBe(`> A quotation\n\n${link}`);
  expect(formatHighlightBlock({ ...highlight, section: ' ' })).toBe(
    formatHighlightBlock(highlight),
  );
  expect(formatHighlightBlock(withSection)).toContain(
    `${link} · Methods \\[Analysis\\]`,
  );
});

test('noscoBibItemToSourceFields extracts CoRR arXiv IDs from raw citations', () => {
  const withCorr = noscoBibItemToSourceFields({
    schema_version: 2,
    title: 'Few-shot natural language generation for task-oriented dialog',
    raw_citation:
      'Baolin Peng et al. 2020. Few-shot natural language generation for task-oriented dialog. CoRR, abs/2002.12328.',
  });
  expect(withCorr.arxivId).toBe('2002.12328');
});

test('firstAuthorMatches handles compact uppercase initials and openAlexMetadata recovers direct-PDF landing pages', async () => {
  expect(
    firstAuthorMatches(
      [{ kind: 'person', first: 'SM', last: 'Huse' }],
      [{ kind: 'person', first: 'Susan M.', last: 'Huse' }],
    ),
  ).toBe(true);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', first: 'CT', last: 'Parker' }],
      [{ kind: 'person', first: 'Charles Thomas', last: 'Parker' }],
    ),
  ).toBe(true);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', first: 'JM', last: 'Huse' }],
      [{ kind: 'person', first: 'Susan M.', last: 'Huse' }],
    ),
  ).toBe(false);

  const consolidated = await consolidateMetadata(
    {
      title:
        'Government Fragmentation and Fiscal Policy Outcomes: Evidence from OECD Countries',
      authors: [
        { kind: 'person', first: 'Yianos', last: 'Kontopoulos' },
        { kind: 'person', first: 'Roberto', last: 'Perotti' },
      ],
      year: '1999',
    },
    mockHttp(async (url) => {
      if (String(url).startsWith('https://api.openalex.org/')) {
        return Response.json({
          results: [
            {
              title:
                'Government Fragmentation and Fiscal Policy Outcomes: Evidence from OECD Countries',
              publication_year: 1999,
              type: 'preprint',
              authorships: [
                { author: { display_name: 'Yianos Kontopoulos' } },
                { author: { display_name: 'Roberto Perotti' } },
              ],
              primary_location: {
                landing_page_url: 'https://www.nber.org/chapters/c8024.pdf',
                pdf_url: null,
              },
              best_oa_location: {
                landing_page_url: 'https://www.nber.org/chapters/c8024.pdf',
                pdf_url: null,
              },
              locations: [],
            },
          ],
        });
      }
      return Response.json({ message: { items: [] } });
    }),
  );
  expect(consolidated.upgraded).toBe(true);
  expect(consolidated.pdfUrl).toBe('https://www.nber.org/chapters/c8024.pdf');
});

test('semantic search weights rare query terms above stopwords, anchors snippets on rare terms, and matches scan when pruning high-frequency postings', () => {
  const searchIndex = new SemanticSearchIndex();
  const sources = [];
  const indices: Record<string, SemanticPdfIndex> = {};
  // Create enough chunks containing common words to trigger posting-list skipping (limit=5).
  for (let i = 0; i < 40; i++) {
    const id = `paper-${i}`;
    const paper = source(id, { title: `Paper ${i}` });
    const body =
      i === 17
        ? `${'the noise of the study in the system with common words '.repeat(8)}matryoshka quantization${' trailing filler words'.repeat(8)}`
        : i < 10
          ? `how the system works with attention in the model for paper ${i}`
          : `the analysis of the method in the paper with results for case ${i}`;
    const pdf = index({
      body: [{ title: 'Body', elements: [paragraph(body, 1, 10)] }],
      figures:
        i === 17
          ? [
              {
                // All query terms present out of order -> no phrase bonus -> exact 1.15 boundary.
                caption: 'works quantization matryoshka attention the how',
                bboxes: [box(2, 10)],
              },
            ]
          : [],
    });
    sources.push(paper);
    indices[id] = pdf;
    searchIndex.setSource(paper, pdf);
  }

  const query = 'how the attention matryoshka quantization works';
  const indexHits = searchIndex.search(query, { limit: 5 });
  const scanHits = searchSemanticProject(query, sources, indices, { limit: 5 });
  expect(indexHits).toEqual(scanHits);
  // Full-coverage caption hit without phrase bonus lands on exact LEXICAL_STRONG_SCORE (1.15).
  expect(indexHits[0].zone).toBe('caption');
  expect(indexHits[0].score).toBe(1.15);
  expect(indexHits[0].fullCoverage).toBe(true);
  // Body chunk with the two rare terms beats chunks matching 4+ common words.
  expect(indexHits[1].sourceId).toBe('paper-17');
  expect(indexHits[1].zone).toBe('body');
  expect(indexHits[1].fullCoverage).toBe(false);
  // Non-phrase snippet anchors on the rare domain term instead of an early stopword.
  expect(indexHits[1].snippet).toContain('matryoshka');
  // NaN limit normalizes to zero hits like slice(0, NaN) and scan.
  expect(searchIndex.search(query, { limit: Number.NaN })).toEqual([]);
  expect(
    searchSemanticProject(query, sources, indices, { limit: Number.NaN }),
  ).toEqual([]);
});

test('semantic search maintains exact floating-point score parity independent of document word order', () => {
  const searchIndex = new SemanticSearchIndex();
  const notes = [
    { path: 'notes/1.md', title: '1', content: 'a b c' },
    { path: 'notes/2.md', title: '2', content: 'c b a' },
    { path: 'notes/3.md', title: '3', content: 'b c' },
    { path: 'notes/4.md', title: '4', content: 'c' },
    { path: 'notes/5.md', title: '5', content: 'c' },
    { path: 'notes/6.md', title: '6', content: 'filler' },
  ];
  for (const note of notes) searchIndex.setNote(note);

  for (const limit of [1, 2, 10]) {
    const indexHits = searchIndex.search('a b c missing', { limit });
    const scanHits = searchSemanticProject(
      'a b c missing',
      [],
      {},
      {
        notes,
        limit,
      },
    );
    expect(indexHits).toEqual(scanHits);
    for (let i = 1; i < indexHits.length; i++) {
      expect(indexHits[i - 1].score).toBeGreaterThanOrEqual(indexHits[i].score);
    }
  }
});

test('batch duplicate matching preserves author variants, ties, exact precedence and incremental additions', () => {
  const title = 'The Straße of human cognition';
  const authors: SourceAuthor[] = [
    { kind: 'person', first: 'Ada', last: 'van Berg' },
  ];
  const candidate = {
    title: 'Strasse of human cognition',
    authors: [{ kind: 'person' as const, first: 'A', last: 'Berg' }],
    year: '2024',
  };
  const first = source('first', { title, authors, year: '2023' });
  const wrong = source('wrong', {
    title,
    authors: [{ kind: 'person', first: 'Bob', last: 'Berg' }],
  });
  const matcher = new DuplicateMatcher([wrong]);
  expect(matcher.hasMatch(candidate)).toBe(false);
  matcher.add(first);
  expect(matcher.match(candidate)).toEqual({
    kind: 'duplicate',
    existingSourceId: 'first',
    reason: 'Similar title and compatible authors',
    confidence: 'high',
    matchCount: 1,
  });
  expect(matcher.match({ ...candidate, year: '2020' })?.confidence).toBe(
    'fuzzy',
  );
  const second = source('second', {
    title,
    arxivId: '2301.12345',
    type: 'preprint',
  });
  matcher.add(second);
  expect(matcher.match(candidate)).toMatchObject({
    existingSourceId: 'first',
    confidence: 'fuzzy',
    matchCount: 2,
  });
  expect(
    new DuplicateMatcher([second, first]).match(candidate)?.existingSourceId,
  ).toBe('second');
  const publication = {
    ...candidate,
    arxivId: '2301.12345v2',
    doi: '10.1234/abc',
  };
  expect(matcher.match(publication)).toMatchObject({
    kind: 'preprint-upgrade',
    confidence: 'exact',
    existingSourceId: 'second',
  });
  expect(detectDuplicateOrPreprint(publication, [first])?.confidence).toBe(
    'high',
  );
  expect(matcher.match({ title })?.matchCount).toBe(3);
  for (const item of [
    candidate,
    publication,
    { title: 'The' },
    { title: 'Unrelated' },
    { title },
  ]) {
    const expected = detectDuplicateOrPreprint(item, [wrong, first, second]);
    expect(matcher.match(item)).toEqual(expected);
    expect(matcher.hasMatch(item)).toBe(expected !== null);
  }
});

test('authorless title lookup can miss a rare token and still clear the threshold', () => {
  const title =
    'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen';
  const matcher = new DuplicateMatcher([source('one', { title })]);
  expect(matcher.match({ title: `${title} x` })?.existingSourceId).toBe('one');
  expect(
    matcher.match({
      title: `${title} x`,
      authors: [{ kind: 'org', name: 'Lab' }],
    })?.existingSourceId,
  ).toBe('one');
  expect(matcher.match({ title: 'an the a' })).toBeNull();
});
