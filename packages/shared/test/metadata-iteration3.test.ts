import { expect, test } from 'bun:test';
import {
  type BibliographicFields,
  consolidateMetadata,
  extractIsbn,
  firstAuthorMatches,
  noscoHeaderToSourceFields,
  searchCrossrefByTitle,
  searchOpenAlexByTitle,
} from '../src/index.js';
import { mockHttp } from './fixtures';

const missing = () => new Response(null, { status: 404 });
const crossref = (message: unknown) => Response.json({ message });
const openAlex = (...results: unknown[]) => Response.json({ results });
const work = (
  title: string,
  family: string,
  fields: Record<string, unknown> = {},
) => ({
  title: [title],
  type: 'journal-article',
  author: [{ family }],
  ...fields,
});

test.each(['empty', 'bad request'])(
  'uses sanitized OpenAlex title filter and falls back on %s',
  async (failure) => {
    const title =
      'New Social Movements: A Critical Review, [1979]* (Draft)? "|';
    const requests: string[] = [];
    const results = await searchOpenAlexByTitle(
      title,
      'Pichardo',
      mockHttp(async (url) => {
        requests.push(new URL(url).search);
        if (requests.length === 1) {
          return failure === 'empty'
            ? openAlex()
            : new Response(null, { status: 400 });
        }
        return openAlex(
          { title, authorships: [{ author: { display_name: 'Ada Bell' } }] },
          {
            title,
            authorships: [{ author: { display_name: 'Nelson Pichardo' } }],
          },
          {
            title: 'Another Review',
            authorships: [{ author: { display_name: 'Nelson Pichardo' } }],
          },
        );
      }),
    );
    const sanitized =
      'New%20Social%20Movements%20A%20Critical%20Review%201979%20Draft';
    expect(requests).toEqual([
      `?filter=title.search:${sanitized}&per-page=5`,
      `?search=${sanitized}&per-page=5`,
    ]);
    expect(results[0].source.authors).toEqual([
      { kind: 'person', first: 'Nelson', last: 'Pichardo' },
    ]);
    expect(results[0].source.title).toBe(title);
  },
);

test.each([undefined, '2025'])(
  'prefers the canonical OpenAlex publication over Crossref posted content (local year %s)',
  async (year) => {
    const title = 'Attention Is All You Need';
    const result = await consolidateMetadata(
      { title, year, authors: [{ kind: 'person', last: 'Vaswani' }] },
      mockHttp(async (url) =>
        new URL(url).hostname === 'api.crossref.org'
          ? crossref({
              items: [
                work(title, 'Vaswani', {
                  type: 'posted-content',
                  DOI: '10.65215/r5bs2d54',
                  issued: { 'date-parts': [[2025]] },
                }),
              ],
            })
          : openAlex({
              title,
              type: 'conference-paper',
              publication_year: 2017,
              doi: '10.1234/canonical',
              authorships: [{ author: { display_name: 'Ashish Vaswani' } }],
            }),
      ),
    );
    expect(result).toMatchObject({
      provider: 'openalex',
      source: { doi: '10.1234/canonical', year: '2017', type: 'inproceedings' },
    });
  },
);

test('retries Crossref 429 twice with immediate Retry-After', async () => {
  let calls = 0;
  const response = await searchCrossrefByTitle(
    'Ziegel Trees',
    undefined,
    mockHttp(async () =>
      ++calls < 3
        ? new Response(null, { status: 429, headers: { 'Retry-After': '0' } })
        : crossref({ items: [work('Ziegel Trees', 'Bell')] }),
    ),
  );
  expect(calls).toBe(3);
  expect(response[0].source.title).toBe('Ziegel Trees');
});

const arxivId = '2611.26622';
const doi = `10.48550/arxiv.${arxivId}`;
const arxivPdf = `https://arxiv.org/pdf/${arxivId}.pdf`;
function atom(extra = '') {
  return new Response(`<feed xmlns:arxiv="http://arxiv.org/schemas/atom"><entry>
    <title>A Study of Trees</title><author><name>Ada Bell</name></author>
    <published>2026-11-01</published>${extra}</entry></feed>`);
}

test.each(['arxivId', 'doi', 'candidate'])(
  'routes arXiv %s through Atom before generic DOI lookup',
  async (via) => {
    const calls: string[] = [];
    const result = await consolidateMetadata(
      {
        title: 'A Study of Trees',
        venue: 'The Matrix',
        ...(via === 'arxivId' ? { arxivId } : via === 'doi' ? { doi } : {}),
      },
      mockHttp(async (url) => {
        calls.push(new URL(url).hostname);
        return atom(
          '<arxiv:journal_ref>Unverified journal reference</arxiv:journal_ref>',
        );
      }),
      { candidateDois: via === 'candidate' ? ['10.1234/cited', doi] : [] },
    );
    expect(calls).toEqual(['export.arxiv.org']);
    expect(result).toMatchObject({
      provider: 'arxiv',
      pdfUrl: arxivPdf,
      source: {
        arxivId,
        type: 'preprint',
        venue: 'Unverified journal reference',
      },
    });
    if (via !== 'arxivId') expect(result.source.doi).toBe(doi);
  },
);

test.each(['crossref', 'openalex'])(
  'upgrades an Atom publication link through %s and preserves arXiv PDF',
  async (provider) => {
    const calls: string[] = [];
    const result = await consolidateMetadata(
      { title: 'A Study of Trees', doi },
      mockHttp(async (url) => {
        const endpoint = new URL(url);
        calls.push(endpoint.hostname);
        if (endpoint.hostname === 'export.arxiv.org')
          return atom(
            '<arxiv:doi>10.1234/trees</arxiv:doi><arxiv:journal_ref>Forest Journal</arxiv:journal_ref>',
          );
        if (provider === 'crossref' && endpoint.hostname === 'api.crossref.org')
          return crossref(work('A Study of Trees', 'Bell'));
        if (endpoint.hostname === 'api.openalex.org') {
          expect(endpoint.pathname).toBe(
            '/works/https://doi.org/10.1234/trees',
          );
          return Response.json({
            title: 'A Study of Trees',
            type: 'article',
            doi: 'https://doi.org/10.1234/trees',
          });
        }
        return missing();
      }),
    );
    expect(calls[0]).toBe('export.arxiv.org');
    expect(result).toMatchObject({
      provider,
      pdfUrl: arxivPdf,
      source: {
        arxivId,
        doi: '10.1234/trees',
        type: 'article',
        venue: 'Forest Journal',
      },
    });
  },
);

test('uses a separate publication DOI when the source also has an arXiv identifier', async () => {
  const calls: string[] = [];
  const result = await consolidateMetadata(
    { title: 'A Study of Trees', doi: '10.1234/trees', arxivId },
    mockHttp(async (url) => {
      calls.push(new URL(url).hostname);
      return crossref(work('A Study of Trees', 'Bell'));
    }),
  );
  expect(calls).toEqual(['api.crossref.org']);
  expect(result.source).toMatchObject({
    arxivId,
    doi: '10.1234/trees',
    type: 'article',
  });
});

test.each(["1HROLEHUDOLVP DV&UHDWLYH 'HVWUXFWLRQ", 'A damaged � title'])(
  'keeps a valid DOI despite a garbled title (%s)',
  async (title) => {
    const result = await consolidateMetadata(
      {
        title,
        doi: '10.1177/0002716206296780',
        authors: [{ kind: 'person', last: 'Wrong' }],
      },
      mockHttp(async () =>
        crossref(work('Neoliberalism as Creative Destruction', 'Harvey')),
      ),
    );
    expect(result.source.title).toBe('Neoliberalism as Creative Destruction');
  },
);

test.each([
  'This page intentionally left blank',
  'DISCUSSION PAPER SERIES',
  'WORKING PAPER SERIES',
  'Working Paper Number 17',
  'Online Appendix',
  '2. Background',
  '2. Method',
  'G LO B A L I N E Q UA L I T Y',
])('allows a catalog ISBN to replace the placeholder %s', async (title) => {
  const result = await consolidateMetadata(
    { title, isbn: '0691076766', type: 'misc', venue: 'Unrelated local venue' },
    mockHttp(async (url) =>
      new URL(url).hostname === 'api.crossref.org'
        ? crossref({
            items: [work('Global Inequality', 'Milanovic', { type: 'book' })],
          })
        : missing(),
    ),
  );
  expect(result.source).toMatchObject({
    title: 'Global Inequality',
    isbn: '9780691076768',
    type: 'book',
  });
});

test('rejects an incompatible book record for a proceedings ISBN', async () => {
  const local: BibliographicFields = {
    title: 'A Study of Ziegel Trees',
    isbn: '9780691076768',
    type: 'misc',
    authors: [{ kind: 'person', last: 'Bell' }],
  };
  const result = await consolidateMetadata(
    local,
    mockHttp(async (url) =>
      new URL(url).searchParams.get('filter') === 'isbn:9780691076768'
        ? crossref({
            items: [work('A Study of Ziegel Trees', 'Smith', { type: 'book' })],
          })
        : missing(),
    ),
  );
  expect(result).toEqual({ source: local, upgraded: false });
});

test('protects a clean two-word title from a cited DOI', async () => {
  const local: BibliographicFields = {
    title: 'Weaponized Interdependence',
    venue: 'International Security',
    authors: [{ kind: 'person', last: 'Farrell' }],
    doi: '10.2469/cp.v29.n3.2',
  };
  const result = await consolidateMetadata(
    local,
    mockHttp(async (url) =>
      String(url).endsWith('cp.v29.n3.2')
        ? crossref(
            work('Anti-Money-Laundering', 'Wille', {
              'container-title': ['CFA Publications'],
            }),
          )
        : missing(),
    ),
  );
  expect(result.upgraded).toBe(false);
});

test('requires title evidence for secondary identifiers even with matching authors', async () => {
  const title = 'A Study of Ziegel Trees';
  const result = await consolidateMetadata(
    {
      title,
      authors: [{ kind: 'person', last: 'Bell' }],
      doi: '10.1234/unrelated',
    },
    mockHttp(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/unrelated'))
        return crossref(work('Historical Patterns of Migration', 'Smith'));
      if (path.endsWith('/cited'))
        return crossref(work('Harvesting Rainwater for Gardens', 'Bell'));
      if (path.endsWith('/ziegel')) return crossref(work(title, 'Bell'));
      return missing();
    }),
    { candidateDois: ['10.1234/cited', '10.1234/ziegel'] },
  );
  expect(result.source).toMatchObject({ title, doi: '10.1234/ziegel' });
});

test('does not upgrade to a preprint cited by the PDF', async () => {
  const local = { title: 'Forest Canopy Dynamics in Winter' };
  const result = await consolidateMetadata(
    local,
    mockHttp(async (url) =>
      new URL(url).hostname === 'export.arxiv.org' ? atom() : missing(),
    ),
    { candidateDois: [doi] },
  );
  expect(result).toEqual({ source: local, upgraded: false });
});

test.each([false, true])(
  'only attaches a DOI belonging to the resolved arXiv work (%s match)',
  async (matchingDoi) => {
    const result = await consolidateMetadata(
      { title: 'A Study of Trees', arxivId: `${arxivId}v2` },
      mockHttp(async () => atom()),
      {
        candidateDois: [
          '10.48550/arxiv.2301.99999',
          ...(matchingDoi ? [doi] : []),
        ],
      },
    );
    expect(result.source.arxivId).toBe(`${arxivId}v2`);
    expect(result.source.doi).toBe(matchingDoi ? doi : undefined);
  },
);

test('skips secondary identifiers for a filename without title evidence', async () => {
  const local = { title: 'Document 1' };
  let requests = 0;
  const result = await consolidateMetadata(
    local,
    mockHttp(async () => {
      requests++;
      return missing();
    }),
    {
      titleIsFallback: true,
      candidateDois: ['10.1234/cited', doi],
      candidateIsbns: ['9780691076768'],
    },
  );
  expect(requests).toBe(0);
  expect(result).toEqual({ source: local, upgraded: false });
});

test.each(['10.6028/NIST.SP.800-63b', '10.17487/RFC9114'])(
  'maps standards and technical report DOI %s without a provider',
  (id) => {
    expect(noscoHeaderToSourceFields({ schema_version: 2, doi: id }).type).toBe(
      'techreport',
    );
  },
);

test.each(['parent', 'title', 'supplement title'])(
  'recovers the article via %s when the PDF identifier is supplementary',
  async (mode) => {
    const title = 'Parsing Party Polarization in Congress';
    const parent = '10.1561/100.00022039';
    const calls: URL[] = [];
    const result = await consolidateMetadata(
      {
        title,
        doi: mode === 'supplement title' ? '10.1561/appendix' : `${parent}_app`,
        authors: [{ kind: 'person', last: 'Bell' }],
      },
      mockHttp(async (url) => {
        const target = new URL(url);
        calls.push(target);
        if (target.pathname.endsWith(parent) && mode === 'parent')
          return crossref(work(title, 'Bell'));
        if (target.pathname.endsWith('/appendix'))
          return crossref(work('Supporting Information', 'Bell'));
        if (target.searchParams.has('query.title'))
          return crossref({ items: [work(title, 'Bell', { DOI: parent })] });
        return missing();
      }),
    );
    expect(result.source).toMatchObject({ title, doi: parent });
    expect(calls[0].pathname).toBe(
      `/works/${mode === 'supplement title' ? '10.1561/appendix' : parent}`,
    );
    expect(calls.some((url) => url.searchParams.has('query.title'))).toBe(
      mode !== 'parent',
    );
  },
);

test.each([
  { authors: [{ kind: 'person', last: 'RODWAN ABOUHARB' }] },
  { authors: undefined },
])(
  'ignores erroneous PDF years on unambiguous matches (%j)',
  async ({ authors }) => {
    const title =
      'Historical Patterns Across Modern Democratic Political Institutions';
    const result = await consolidateMetadata(
      { title, year: '2016', authors: authors && [...authors] },
      mockHttp(async (url) =>
        new URL(url).searchParams.has('query.title')
          ? crossref({
              items: [
                work(title, 'Abouharb', { issued: { 'date-parts': [[2003]] } }),
              ],
            })
          : missing(),
      ),
    );
    expect(result.source.year).toBe('2003');
  },
);

test.each(['book-chapter', 'reference-entry'])(
  'overrides the local book type for a %s',
  async (type) => {
    const title = 'Political Change in Europe';
    const remote = work(title, 'Tilly', {
      type,
      'container-title': ['Collected Essays'],
    });
    const result = await consolidateMetadata(
      { title, type: 'book', doi: '10.1234/chapter' },
      mockHttp(async () => crossref(remote)),
    );
    expect(result.source).toMatchObject({
      type: 'incollection',
      venue: 'Collected Essays',
    });
  },
);

test('uses a meeting year when publication_date is absent', () => {
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      title: 'Affluence and Reconfiguration in Action',
      meeting: 'USENIX OSDI 2023',
    }),
  ).toMatchObject({
    title: 'Affluence and Reconfiguration in Action',
    year: '2023',
    type: 'inproceedings',
  });
  expect(
    noscoHeaderToSourceFields({
      schema_version: 2,
      title: 'Measuring Change',
      meeting: 'USENIX OSDI 2023',
      publication_date: { year: 2022 },
    }),
  ).toMatchObject({ title: 'Measuring Change', year: '2022' });
});

test('accepts French ISBN-10 and ignores numbers explicitly labeled as LCCNs', () => {
  expect(extractIsbn('0691076766')).toBe('9780691076768');
  expect(extractIsbn('2018008676')).toBe('9782018008674');
  expect(extractIsbn('LCCN 2018008676')).toBeNull();
  expect(extractIsbn('ISBN-10: 2018008676')).toMatch(/^978/);
});

test('matches full names in surname fields and keeps particle and given-name matching', () => {
  expect(
    firstAuthorMatches(
      [{ kind: 'org', name: 'Ziegel Research Group' }],
      [{ kind: 'person', last: 'Group' }],
    ),
  ).toBe(false);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', last: 'Jeffry A. Frieden' }],
      [{ kind: 'person', last: 'Frieden' }],
    ),
  ).toBe(true);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', last: 'RODWAN ABOUHARB' }],
      [{ kind: 'person', last: 'Abouharb' }],
    ),
  ).toBe(true);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', first: 'J.', last: 'de Vries' }],
      [{ kind: 'person', first: 'Jan', last: 'Vries' }],
    ),
  ).toBe(true);
  expect(
    firstAuthorMatches(
      [{ kind: 'person', first: 'Ada', last: 'de Vries' }],
      [{ kind: 'person', first: 'Jan', last: 'Vries' }],
    ),
  ).toBe(false);
});
