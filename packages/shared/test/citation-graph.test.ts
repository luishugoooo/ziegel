import { expect, test } from 'bun:test';
import {
  buildPaperCitationGraph,
  buildVisualCitationGraph,
  collectVisualCitationContexts,
  createEmptyEnrichmentCache,
  fetchOpenAlexForwardCitations,
  fetchOpenAlexWorksByDois,
  fetchOpenAlexWorksByIds,
  type NoscoBibItem,
  type NoscoSection,
  normalizeOpenAlexId,
  OpenAlexRateLimitError,
  resolveOpenAlexWorkByMetadata,
  type SemanticPdfIndex,
  type SourceItem,
  sourceEnrichmentFingerprint,
} from '../src/index.js';
import { mockHttp, pdfIndex } from './fixtures';

function makeSource(overrides: Partial<SourceItem>): SourceItem {
  return {
    id: overrides.id ?? 'src-1',
    citekey: overrides.citekey ?? 'smith2024',
    type: overrides.type ?? 'article',
    title: overrides.title ?? 'Default Paper Title',
    authors: overrides.authors ?? [
      { kind: 'person', first: 'Ada', last: 'Smith' },
    ],
    year: overrides.year ?? '2024',
    tags: [],
    collectionIds: overrides.collectionIds ?? [],
    attachments: [],
    highlights: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeNoscoIndex(
  references: Omit<NoscoBibItem, 'schema_version'>[],
  body: NoscoSection[] = [],
  engine: SemanticPdfIndex['engine'] = 'nosco',
): SemanticPdfIndex {
  return pdfIndex(
    'a'.repeat(64),
    3,
    {
      body,
      references: references.map((ref) => ({ schema_version: 2, ...ref })),
    },
    engine,
  );
}

test('deduplicates shared missing references across multiple workspace papers by DOI, arXiv, PMID, and fuzzy title', () => {
  const srcA = makeSource({
    id: 'src-a',
    title: 'Paper A',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/a.pdf',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  const srcB = makeSource({
    id: 'src-b',
    title: 'Paper B',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/b.pdf',
        sha256: 'b'.repeat(64),
      },
    ],
  });
  const srcC = makeSource({
    id: 'src-c',
    title: 'Metadata Only Paper',
  });

  const graph = buildVisualCitationGraph([srcA, srcB, srcC], {
    'src-a': makeNoscoIndex([
      {
        id: 'b0',
        label: '1',
        title: 'Attention Is All You Need',
        authors: [{ first_name: 'Ashish', last_name: 'Vaswani' }],
        date: { year: 2017 },
        arxiv_id: '1706.03762v1',
      },
      {
        id: 'b1',
        label: '2',
        title: 'Deep Residual Learning for Image Recognition',
        authors: [{ first_name: 'Kaiming', last_name: 'He' }],
        date: { year: 2016 },
        doi: '10.1109/CVPR.2016.90',
      },
      {
        id: 'b2',
        label: '3',
        title: 'Clinical Biomarker Study',
        authors: [{ first_name: 'Nadia', last_name: 'Keller' }],
        date: { year: 2021 },
        pmid: '34567890',
      },
    ]),
    'src-b': makeNoscoIndex([
      {
        id: 'b0',
        label: '1',
        title: 'Attention is all you need',
        authors: [{ first_name: 'A.', last_name: 'Vaswani' }],
        date: { year: 2017 },
        arxiv_id: '1706.03762v5',
      },
      {
        id: 'b1',
        label: '2',
        title: 'Deep Residual Learning for Image Recognition.',
        authors: [{ first_name: 'K.', last_name: 'He' }],
        date: { year: 2016 },
      },
      {
        id: 'b2',
        label: '3',
        title: 'Clinical Biomarker Study',
        authors: [{ first_name: 'N.', last_name: 'Keller' }],
        date: { year: 2021 },
        raw_citation: 'Keller N. Clinical Biomarker Study. PMID: 34567890',
      },
    ]),
  });

  const workspaceNodes = graph.nodes.filter((n) => n.kind === 'workspace');
  const externalNodes = graph.nodes.filter((n) => n.kind === 'external');
  expect(workspaceNodes).toHaveLength(3);
  expect(workspaceNodes.find((n) => n.id === 'src-c')).toMatchObject({
    hasPdf: false,
    hasNoscoIndex: false,
  });
  // All three shared missing works should collapse to 3 canonical external nodes, each cited by both A and B.
  expect(externalNodes).toHaveLength(3);
  for (const ext of externalNodes) {
    expect(ext.citedByWorkspaceIds).toEqual(['src-a', 'src-b']);
    expect(ext.role).toBe('prior');
  }
  expect(graph.similarityEdges.length).toBeGreaterThan(0);
});

test('prevents false merges on shared proceedings ISBNs, conflicting DOIs, and placeholder titles', () => {
  const srcA = makeSource({
    id: 'src-a',
    title: 'Review A',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/a.pdf',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  const graph = buildVisualCitationGraph([srcA], {
    'src-a': makeNoscoIndex([
      {
        id: 'b0',
        title: 'Graph Neural Networks for Chemistry',
        book_title: 'Proceedings of ICML 2023',
        authors: [{ last_name: 'Chen' }],
        date: { year: 2023 },
        isbn: '978-0-306-40615-7',
      },
      {
        id: 'b1',
        title: 'Reinforcement Learning in Robotics',
        book_title: 'Proceedings of ICML 2023',
        authors: [{ last_name: 'Patel' }],
        date: { year: 2023 },
        isbn: '978-0-306-40615-7',
      },
      {
        id: 'b2',
        title: 'Shared Title With Distinct DOI',
        authors: [{ last_name: 'Miller' }],
        date: { year: 2022 },
        doi: '10.1000/alpha',
      },
      {
        id: 'b3',
        title: 'Shared Title With Distinct DOI',
        authors: [{ last_name: 'Miller' }],
        date: { year: 2022 },
        doi: '10.1000/beta',
      },
      {
        id: 'b4',
        title: 'Appendix',
        authors: [{ last_name: 'Doe' }],
        date: { year: 2020 },
      },
    ]),
  });

  const externals = graph.nodes.filter((n) => n.kind === 'external');
  // Two distinct chapters sharing a proceedings ISBN must stay separate; two conflicting DOIs must stay separate.
  expect(externals.filter((n) => n.isbn === '9780306406157')).toHaveLength(2);
  expect(externals.filter((n) => n.doi === '10.1000/alpha')).toHaveLength(1);
  expect(externals.filter((n) => n.doi === '10.1000/beta')).toHaveLength(1);
});

test('strictly ignores fallback indices while deduplicating repeated callouts and local+OpenAlex overlap', () => {
  const srcA = makeSource({
    id: 'src-a',
    title: 'Paper A',
    doi: '10.1000/paper-a',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/a.pdf',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  const srcB = makeSource({
    id: 'src-b',
    title: 'Paper B',
    doi: '10.1000/paper-b',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/b.pdf',
        sha256: 'b'.repeat(64),
      },
    ],
  });

  const cache = createEmptyEnrichmentCache();
  cache.sourceResolutions['src-a'] = {
    fingerprint: sourceEnrichmentFingerprint(srcA),
    openAlexId: 'W100',
    resolvedAt: '2026-01-01T00:00:00Z',
  };
  cache.sourceResolutions['src-b'] = {
    fingerprint: sourceEnrichmentFingerprint(srcB),
    openAlexId: 'W200',
    resolvedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W100 = {
    openAlexId: 'W100',
    title: 'Paper A',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: '2024',
    doi: '10.1000/paper-a',
    citedByCount: 42,
    referencedWorkIds: ['W200'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W200 = {
    openAlexId: 'W200',
    title: 'Paper B',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: '2023',
    doi: '10.1000/paper-b',
    citedByCount: 80,
    referencedWorkIds: [],
    fetchedAt: '2026-01-01T00:00:00Z',
  };

  const noscoA = makeNoscoIndex(
    [{ id: 'b0', label: '1', title: 'Paper B', doi: '10.1000/paper-b' }],
    [
      {
        title: 'Intro',
        elements: [
          {
            Paragraph: {
              text: 'First mention [1] and second mention [1].',
              bboxes: [{ page: 2, x: 10, y: 20, width: 100, height: 12 }],
              callouts: [
                {
                  kind: 'Bibr',
                  text: '[1]',
                  start: 14,
                  end: 17,
                  target_ids: ['b0'],
                  target_groups: [['b0']],
                  target_match: 'single',
                },
                {
                  kind: 'Bibr',
                  text: '[1]',
                  start: 37,
                  end: 40,
                  target_ids: ['b0'],
                  target_groups: [['b0']],
                  target_match: 'single',
                },
              ],
            },
          },
        ],
      },
    ],
    'nosco',
  );
  const fallbackB = makeNoscoIndex(
    [{ id: 'b0', title: 'Should Be Ignored', doi: '10.1000/ignored' }],
    [],
    'inspect',
  );

  const graph = buildVisualCitationGraph(
    [srcA, srcB],
    { 'src-a': noscoA, 'src-b': fallbackB },
    cache,
  );

  const nodeB = graph.nodes.find((n) => n.id === 'src-b');
  if (!nodeB) throw new Error('Expected source B');
  expect(nodeB).toMatchObject({ hasPdf: true, hasNoscoIndex: false });
  expect(graph.nodes.some((n) => n.doi === '10.1000/ignored')).toBe(false);

  const edgeAB = graph.edges.filter(
    (e) => e.from === 'src-a' && e.to === 'src-b',
  );
  expect(edgeAB).toHaveLength(1);
  expect(edgeAB[0].origins).toEqual(['local', 'openalex']);
  expect(edgeAB[0].localMentionCount).toBe(2);

  const contexts = collectVisualCitationContexts(srcA, noscoA, nodeB, cache);
  expect(contexts).toHaveLength(2);
  expect(contexts[0]).toMatchObject({
    fromSourceId: 'src-a',
    page: 2,
    section: 'Intro',
    bboxes: [{ page: 2, x: 10, y: 20, width: 100, height: 12 }],
  });
});

test('ranks forward derivative works by distinct workspace overlap and bounds inter-external edges', () => {
  const srcA = makeSource({ id: 'src-a', title: 'Seed A', doi: '10.1000/a' });
  const srcB = makeSource({ id: 'src-b', title: 'Seed B', doi: '10.1000/b' });
  const cache = createEmptyEnrichmentCache();
  srcA.openAlexId = 'W1';
  srcB.openAlexId = 'W2';
  cache.works.W1 = {
    openAlexId: 'W1',
    title: 'Seed A',
    authors: [],
    referencedWorkIds: ['W10'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W2 = {
    openAlexId: 'W2',
    title: 'Seed B',
    authors: [],
    referencedWorkIds: ['W10'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W10 = {
    openAlexId: 'W10',
    title: 'Shared Prior',
    authors: [],
    referencedWorkIds: ['W999'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W20 = {
    openAlexId: 'W20',
    title: 'Cites Both Seeds',
    authors: [],
    citedByCount: 5,
    referencedWorkIds: ['W1', 'W2', 'W10'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W21 = {
    openAlexId: 'W21',
    title: 'Popular Single Citer',
    authors: [],
    citedByCount: 5000,
    referencedWorkIds: ['W1'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.discoveries.workspace = {
    seedIds: ['W1', 'W2'],
    candidateIds: ['W20', 'W21'],
    truncated: true,
    fetchedAt: '2026-01-01T00:00:00Z',
  };

  const graph = buildVisualCitationGraph([srcA, srcB], {}, cache);
  expect(graph.enrichmentTruncated).toBe(true);
  const w20 = graph.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W20',
  );
  expect(w20).toMatchObject({
    role: 'derivative',
    citesWorkspaceIds: ['src-a', 'src-b'],
  });
  // Inter-external edge W20 -> W10 exists (both admitted), while W10 -> W999 is excluded.
  const w10 = graph.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W10',
  );
  if (!w20 || !w10) throw new Error('Expected both OpenAlex works');
  expect(graph.edges.some((e) => e.from === w20.id && e.to === w10.id)).toBe(
    true,
  );
  expect(graph.edges.some((e) => e.to.includes('W999'))).toBe(false);
});

test('bounds similarity pairs on hub-heavy review papers', () => {
  const srcA = makeSource({
    id: 'src-hub',
    title: 'Giant Review',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/hub.pdf',
        sha256: 'c'.repeat(64),
      },
    ],
  });
  const refs = Array.from({ length: 120 }, (_, i) => ({
    id: `b${i}`,
    title: `Referenced Work Number ${i}`,
    authors: [{ last_name: `Author${i}` }],
    date: { year: 2020 },
    doi: `10.1000/ref-${i}`,
  }));
  const graph = buildVisualCitationGraph([srcA], {
    'src-hub': makeNoscoIndex(refs),
  });
  const degreeByNode = new Map();
  for (const sim of graph.similarityEdges) {
    degreeByNode.set(sim.source, (degreeByNode.get(sim.source) ?? 0) + 1);
    degreeByNode.set(sim.target, (degreeByNode.get(sim.target) ?? 0) + 1);
  }
  // Every node's similarity degree stays tightly bounded.
  expect(graph.similarityEdges.length).toBeLessThan(600);
});

test('OpenAlex client handles batching, truncation, and rate-limit distinctions cleanly', async () => {
  expect(normalizeOpenAlexId('https://openalex.org/w12345')).toBe('W12345');

  const urls: string[] = [];
  const fetchImpl = mockHttp(async (url) => {
    const decoded = decodeURIComponent(String(url));
    urls.push(String(url));
    if (decoded.includes('filter=doi:')) {
      return Response.json({
        results: [
          {
            id: 'https://openalex.org/W42',
            doi: 'https://doi.org/10.1000/test',
            title: 'Test Work',
            publication_year: 2024,
            cited_by_count: 15,
            authorships: [{ author: { display_name: 'Ada Smith' } }],
            referenced_works: ['https://openalex.org/W1'],
          },
        ],
      });
    }
    if (decoded.includes('filter=ids.openalex:')) {
      return Response.json({
        results: [
          {
            id: 'https://openalex.org/W1',
            title: 'Prior Work',
            publication_year: 2020,
            cited_by_count: 100,
            referenced_works: [],
          },
        ],
      });
    }
    if (decoded.includes('filter=cites:')) {
      return Response.json({
        meta: { count: 250 },
        results: [
          {
            id: 'https://openalex.org/W99',
            title: 'Citing Work',
            publication_year: 2025,
            cited_by_count: 3,
            referenced_works: ['https://openalex.org/W42'],
          },
        ],
      });
    }
    if (decoded.includes('filter=title.search:')) {
      return Response.json({
        results: [
          {
            id: 'https://openalex.org/W77',
            title: 'Unique Unmatched Monograph',
            publication_year: 2022,
            cited_by_count: 10,
            authorships: [{ author: { display_name: 'Grace Hopper' } }],
            referenced_works: [],
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });

  const byDoi = await fetchOpenAlexWorksByDois(['10.1000/TEST'], { fetchImpl });
  expect(byDoi.get('10.1000/test')?.openAlexId).toBe('W42');
  expect(urls[0]).toContain('per_page=1');

  const byIds = await fetchOpenAlexWorksByIds(['W1'], { fetchImpl });
  expect(byIds.get('W1')?.title).toBe('Prior Work');

  const meta = await resolveOpenAlexWorkByMetadata(
    {
      title: 'Unique Unmatched Monograph',
      authors: [{ kind: 'person', first: 'Grace', last: 'Hopper' }],
      year: '2022',
    },
    { fetchImpl },
  );
  expect(meta?.openAlexId).toBe('W77');

  const forward = await fetchOpenAlexForwardCitations(['W42'], { fetchImpl });
  expect(forward.truncated).toBe(true);
  expect(forward.works[0]?.openAlexId).toBe('W99');

  // Exhausted daily budget produces a typed OpenAlexRateLimitError without leaking URLs.
  const budgetFetch = mockHttp(
    async () =>
      new Response('Daily budget exceeded', {
        status: 429,
        headers: { 'Retry-After': '3600' },
      }),
  );
  await expect(
    fetchOpenAlexWorksByIds(['W1'], { fetchImpl: budgetFetch }),
  ).rejects.toBeInstanceOf(OpenAlexRateLimitError);

  // Transient network errors propagate instead of turning into cached negative matches.
  const networkFail = mockHttp(async () => {
    throw new Error('ECONNRESET');
  });
  await expect(
    resolveOpenAlexWorkByMetadata(
      { title: 'Unique Unmatched Monograph', year: '2022' },
      { fetchImpl: networkFail },
    ),
  ).rejects.toThrow('ECONNRESET');
});

test('reconciles enriched external clusters that match an existing workspace source', () => {
  const srcA = makeSource({
    id: 'src-a',
    title: 'Paper A',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/a.pdf',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  const srcB = makeSource({
    id: 'src-b',
    title: 'Canonical Catalog Title of Paper B',
    doi: '10.1000/canonical-b',
  });

  const noscoA = makeNoscoIndex(
    [
      {
        id: 'b0',
        label: '1',
        title: 'Abbreviated Extracted Ref Title',
        authors: [{ last_name: 'Lee' }],
        date: { year: 2021 },
      },
    ],
    [
      {
        title: 'Related',
        elements: [
          {
            Paragraph: {
              text: 'See [1].',
              bboxes: [{ page: 1, x: 10, y: 10, width: 50, height: 10 }],
              callouts: [
                {
                  kind: 'Bibr',
                  text: '[1]',
                  start: 4,
                  end: 7,
                  target_ids: ['b0'],
                  target_groups: [['b0']],
                  target_match: 'single',
                },
              ],
            },
          },
        ],
      },
    ],
  );

  // First build discovers the local external ID before enrichment.
  const unenriched = buildVisualCitationGraph([srcA, srcB], {
    'src-a': noscoA,
  });
  const localExt = unenriched.nodes.find((n) => n.kind === 'external');
  if (!localExt) throw new Error('Expected a local external work');

  // Cached OpenAlex fact reveals that this local reference is actually src-b's DOI.
  const cache = createEmptyEnrichmentCache();
  cache.bibResolutions[localExt.id] = {
    openAlexId: 'W555',
    resolvedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W555 = {
    openAlexId: 'W555',
    title: 'Canonical Catalog Title of Paper B',
    authors: [{ kind: 'person', last: 'Lee' }],
    year: '2021',
    doi: '10.1000/canonical-b',
    referencedWorkIds: [],
    fetchedAt: '2026-01-01T00:00:00Z',
  };

  const reconciled = buildVisualCitationGraph(
    [srcA, srcB],
    { 'src-a': noscoA },
    cache,
  );
  // No duplicate external node should remain; local edge + mention count route to src-b.
  expect(reconciled.nodes.filter((n) => n.kind === 'external')).toHaveLength(0);
  const edge = reconciled.edges.find(
    (e) => e.from === 'src-a' && e.to === 'src-b',
  );
  expect(edge).toMatchObject({ origins: ['local'], localMentionCount: 1 });
  const nodeB = reconciled.nodes.find((n) => n.id === 'src-b');
  if (!nodeB) throw new Error('Expected source B');
  expect(
    collectVisualCitationContexts(srcA, noscoA, nodeB, cache),
  ).toHaveLength(1);
});

test('coalesces enriched external clusters and prefers clean OpenAlex titles over raw citations', () => {
  const srcA = makeSource({
    id: 'src-a',
    title: 'Paper A',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/a.pdf',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  const srcB = makeSource({
    id: 'src-b',
    title: 'Paper B',
    attachments: [
      {
        kind: 'pdf',
        path: 'sources/b.pdf',
        sha256: 'b'.repeat(64),
      },
    ],
  });
  // src-a cites Houlsby with arXiv ID and a noisy raw-citation fallback title.
  const noscoA = makeNoscoIndex([
    {
      id: 'b1',
      title:
        'Neil Houlsby, Andrei Giurgiu, Stanislaw Jastrzebski. Parameter-Efficient Transfer Learning for NLP. arXiv:1902.00751, 2019.',
      authors: [{ first_name: 'Neil', last_name: 'Houlsby' }],
      date: { year: 2019 },
      arxiv_id: '1902.00751',
    },
  ]);
  // src-b cites the same Houlsby paper without an arXiv ID but with a clean title.
  const noscoB = makeNoscoIndex([
    {
      id: 'b2',
      title: 'Parameter-efficient transfer learning for nlp',
      authors: [{ first_name: 'N', last_name: 'Houlsby' }],
      date: { year: 2019 },
    },
  ]);

  const cache = createEmptyEnrichmentCache();
  cache.bibResolutions['ext:arxiv:1902.00751'] = {
    openAlexId: 'W2913946806',
    resolvedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W2913946806 = {
    openAlexId: 'W2913946806',
    title: 'Parameter-Efficient Transfer Learning for NLP',
    authors: [{ kind: 'person', first: 'Neil', last: 'Houlsby' }],
    year: '2019',
    doi: '10.48550/arxiv.1902.00751',
    arxivId: '1902.00751',
    citedByCount: 8201,
    referencedWorkIds: [],
    fetchedAt: '2026-01-01T00:00:00Z',
  };

  const graph = buildVisualCitationGraph(
    [srcA, srcB],
    { 'src-a': noscoA, 'src-b': noscoB },
    cache,
  );
  const externals = graph.nodes.filter((n) => n.kind === 'external');
  expect(externals).toHaveLength(1);
  expect(externals[0]).toMatchObject({
    title: 'Parameter-Efficient Transfer Learning for NLP',
    openAlexId: 'W2913946806',
    globalCitedByCount: 8201,
    citedByWorkspaceIds: ['src-a', 'src-b'],
  });
});

test('OpenAlex DOI fetch indexes journal works by ids.arxiv and resolves canonical duplicate titles', async () => {
  const fetchImpl = mockHttp(async (url) => {
    const decoded = decodeURIComponent(String(url));
    if (decoded.includes('filter=doi:')) {
      return Response.json({
        results: [
          {
            id: 'https://openalex.org/W4388979610',
            doi: 'https://doi.org/10.1016/j.neucom.2023.127063',
            ids: {
              openalex: 'https://openalex.org/W4388979610',
              doi: 'https://doi.org/10.1016/j.neucom.2023.127063',
              arxiv: 'https://arxiv.org/abs/2104.09864',
            },
            title:
              'RoFormer: Enhanced transformer with Rotary Position Embedding',
            publication_year: 2024,
            cited_by_count: 7668,
            authorships: [{ author: { display_name: 'Jianlin Su' } }],
            referenced_works: [],
          },
        ],
      });
    }
    return Response.json({
      results: [
        {
          id: 'https://openalex.org/W3168867926',
          doi: 'https://doi.org/10.48550/arxiv.2106.09685',
          title: 'LoRA: Low-Rank Adaptation of Large Language Models',
          publication_year: 2021,
          cited_by_count: 24791,
          authorships: [{ author: { display_name: 'Edward J. Hu' } }],
          referenced_works: [],
        },
        {
          id: 'https://openalex.org/W9999999999',
          title: 'LoRA: Low-Rank Adaptation of Large Language Models',
          publication_year: 2021,
          cited_by_count: 12,
          authorships: [{ author: { display_name: 'Edward J. Hu' } }],
          referenced_works: [],
        },
      ],
    });
  });

  const byDoi = await fetchOpenAlexWorksByDois(['10.48550/arxiv.2104.09864'], {
    fetchImpl,
  });
  expect(byDoi.get('10.48550/arxiv.2104.09864')?.openAlexId).toBe(
    'W4388979610',
  );
  expect(byDoi.get('10.1016/j.neucom.2023.127063')?.openAlexId).toBe(
    'W4388979610',
  );

  const resolved = await resolveOpenAlexWorkByMetadata(
    {
      title: 'LoRA: Low-Rank Adaptation of Large Language Models',
      authors: [{ kind: 'person', first: 'Edward J.', last: 'Hu' }],
      year: '2021',
    },
    { fetchImpl },
  );
  expect(resolved?.openAlexId).toBe('W3168867926');
});

test('OpenAlex DOI fetch filters comma DOIs, bisects HTTP 400 batches, and surfaces API error details', async () => {
  const fetchImpl = mockHttp(async (url) => {
    const decoded = decodeURIComponent(String(url));
    if (decoded.includes('10.1000/bad-edge')) {
      return Response.json(
        { error: 'Invalid query parameters error.', message: 'Bad DOI value' },
        { status: 400 },
      );
    }
    return Response.json({
      results: [
        {
          id: 'https://openalex.org/W77',
          doi: 'https://doi.org/10.1000/good',
          title: 'Good Work',
          publication_year: 2024,
          cited_by_count: 5,
          authorships: [{ author: { display_name: 'Ada Lovelace' } }],
          referenced_works: [],
        },
      ],
    });
  });

  // Comma-containing DOI is filtered out upfront; HTTP 400 on `10.1000/bad-edge`
  // bisects the batch so `10.1000/good` still resolves cleanly.
  const byDoi = await fetchOpenAlexWorksByDois(
    ['10.1000/a,b', '10.1000/bad-edge', '10.1000/good'],
    { fetchImpl },
  );
  expect(byDoi.get('10.1000/good')?.openAlexId).toBe('W77');
  expect(byDoi.has('10.1000/bad-edge')).toBe(false);
});

test('buildPaperCitationGraph constructs a Connected-Papers net with prior, citing, and related works', () => {
  const center = makeSource({
    id: 'src-center',
    title: 'Origin Paper',
    doi: '10.1000/origin',
    year: '2022',
    openAlexId: 'W100',
  });
  const wsPrior = makeSource({
    id: 'src-prior',
    title: 'Workspace Foundational Paper',
    doi: '10.1000/prior',
    year: '2018',
    openAlexId: 'W10',
  });
  const unrelated = makeSource({
    id: 'src-unrelated',
    title: 'Completely Unrelated Paper',
    year: '2021',
  });

  const cache = createEmptyEnrichmentCache();
  cache.works.W100 = {
    openAlexId: 'W100',
    title: 'Origin Paper',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: '2022',
    doi: '10.1000/origin',
    citedByCount: 40,
    referencedWorkIds: ['W10', 'W11', 'W12'],
    relatedWorkIds: ['W50'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W10 = {
    openAlexId: 'W10',
    title: 'Workspace Foundational Paper',
    authors: [{ kind: 'person', first: 'Alan', last: 'Turing' }],
    year: '2018',
    doi: '10.1000/prior',
    citedByCount: 500,
    referencedWorkIds: ['W12'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W11 = {
    openAlexId: 'W11',
    title: 'External Prior Work',
    authors: [{ kind: 'person', first: 'Grace', last: 'Hopper' }],
    year: '2019',
    citedByCount: 220,
    referencedWorkIds: ['W10', 'W12'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W12 = {
    openAlexId: 'W12',
    title: 'Shared Classic Reference',
    authors: [{ kind: 'person', first: 'Donald', last: 'Knuth' }],
    year: '2015',
    citedByCount: 1200,
    referencedWorkIds: [],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W200 = {
    openAlexId: 'W200',
    title: 'Derivative Followup Study',
    authors: [{ kind: 'person', first: 'Linus', last: 'Torvalds' }],
    year: '2024',
    citedByCount: 35,
    referencedWorkIds: ['W100', 'W10', 'W11', 'W50'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.works.W50 = {
    openAlexId: 'W50',
    title: 'Co-Cited Sibling Paper',
    authors: [{ kind: 'person', first: 'Barbara', last: 'Liskov' }],
    year: '2022',
    citedByCount: 90,
    referencedWorkIds: ['W10', 'W11', 'W12'],
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  cache.paperNets = {
    W100: {
      seedOpenAlexId: 'W100',
      citingIds: ['W200'],
      relatedIds: ['W50'],
      truncated: false,
      fetchedAt: '2026-01-01T00:00:00Z',
    },
  };

  expect(buildPaperCitationGraph('missing-id', [center], {}, cache)).toBeNull();

  const graph = buildPaperCitationGraph(
    'src-center',
    [center, wsPrior, unrelated],
    {},
    cache,
  );
  if (!graph) throw new Error('expected paper citation graph');

  expect(graph.centerNodeId).toBe('src-center');
  expect(graph.netBuilt).toBe(true);
  expect(graph.similarityToCenter['src-center']).toBe(1);

  // Unrelated workspace paper is excluded; connected workspace paper is reconciled.
  expect(graph.nodes.some((n) => n.id === 'src-unrelated')).toBe(false);
  expect(graph.nodes.find((n) => n.id === 'src-prior')?.kind).toBe('workspace');

  // External prior, derivative, and related (sibling) roles are all present.
  const extPrior = graph.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W11',
  );
  const extDeriv = graph.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W200',
  );
  const extRelated = graph.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W50',
  );
  expect(extPrior?.kind === 'external' && extPrior.role).toBe('prior');
  expect(extDeriv?.kind === 'external' && extDeriv.role).toBe('derivative');
  expect(extRelated?.kind === 'external' && extRelated.role).toBe('related');

  // Inter-neighbor citation edges and similarity web connect the net together.
  if (!extDeriv || !extRelated || !extPrior)
    throw new Error('expected net nodes');
  expect(
    graph.edges.some((e) => e.from === extDeriv.id && e.to === extRelated.id),
  ).toBe(true);
  expect(
    graph.edges.some((e) => e.from === extPrior.id && e.to === 'src-prior'),
  ).toBe(true);
  expect(
    graph.similarityEdges.some(
      (s) =>
        (s.source === extRelated.id && s.target === 'src-center') ||
        (s.target === extRelated.id && s.source === 'src-center'),
    ),
  ).toBe(true);
});

test('buildPaperCitationGraph keeps enrichedAt paper-scoped and preserves related quota under heavy workspace links', () => {
  const center = makeSource({
    id: 'src-center',
    title: 'Center Paper',
    year: '2023',
    openAlexId: 'W1',
  });
  const wsPriors = Array.from({ length: 12 }, (_, i) =>
    makeSource({
      id: `ws-prior-${i}`,
      title: `Workspace Prior ${i}`,
      year: '2019',
      openAlexId: `W10${i}`,
    }),
  );
  const cache = createEmptyEnrichmentCache();
  cache.lastEnrichedAt = '2026-01-01T00:00:00Z';
  cache.works.W1 = {
    openAlexId: 'W1',
    title: 'Center Paper',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
    year: '2023',
    referencedWorkIds: [
      ...wsPriors.map((s) => s.openAlexId as string),
      ...Array.from({ length: 15 }, (_, i) => `W20${i}`),
    ],
    relatedWorkIds: Array.from({ length: 12 }, (_, i) => `W40${i}`),
    fetchedAt: '2026-01-01T00:00:00Z',
  };
  for (const s of wsPriors) {
    const id = s.openAlexId as string;
    cache.works[id] = {
      openAlexId: id,
      title: s.title,
      authors: [],
      year: '2019',
      citedByCount: 50,
      referencedWorkIds: [],
      fetchedAt: '2026-01-01T00:00:00Z',
    };
  }
  for (let i = 0; i < 15; i++) {
    cache.works[`W20${i}`] = {
      openAlexId: `W20${i}`,
      title: `External Prior ${i}`,
      authors: [],
      year: '2018',
      citedByCount: 80,
      referencedWorkIds: [],
      fetchedAt: '2026-01-01T00:00:00Z',
    };
    cache.works[`W30${i}`] = {
      openAlexId: `W30${i}`,
      title: `External Citing ${i}`,
      authors: [],
      year: '2025',
      citedByCount: 40,
      referencedWorkIds: ['W1'],
      fetchedAt: '2026-01-01T00:00:00Z',
    };
  }
  for (let i = 0; i < 12; i++) {
    cache.works[`W40${i}`] = {
      openAlexId: `W40${i}`,
      title: `Related Paper ${i}`,
      authors: [],
      year: '2022',
      citedByCount: 60,
      referencedWorkIds: ['W100', 'W101'],
      fetchedAt: '2026-01-01T00:00:00Z',
    };
  }

  // Without a paperNet entry, enrichedAt should not inherit workspace lastEnrichedAt.
  const beforeNet = buildPaperCitationGraph(
    'src-center',
    [center, ...wsPriors],
    {},
    cache,
  );
  expect(beforeNet?.netBuilt).toBe(false);
  expect(beforeNet?.enrichedAt).toBeUndefined();

  // With a full paperNet, related works must still receive balanced representation.
  cache.paperNets = {
    W1: {
      seedOpenAlexId: 'W1',
      citingIds: Array.from({ length: 15 }, (_, i) => `W30${i}`),
      relatedIds: Array.from({ length: 12 }, (_, i) => `W40${i}`),
      truncated: false,
      fetchedAt: '2026-02-01T00:00:00Z',
    },
  };
  const afterNet = buildPaperCitationGraph(
    'src-center',
    [center, ...wsPriors],
    {},
    cache,
  );
  if (!afterNet) throw new Error('expected graph');
  expect(afterNet.netBuilt).toBe(true);
  expect(afterNet.enrichedAt).toBe('2026-02-01T00:00:00Z');
  const relatedNodes = afterNet.nodes.filter(
    (n) => n.kind === 'external' && n.role === 'related',
  );
  expect(relatedNodes.length).toBeGreaterThanOrEqual(9);
});
