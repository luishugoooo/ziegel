import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  NoscoDocument,
  VisualCitationGraph,
  VisualCitationNode,
} from '@ziegel/shared';
import { CitationEnrichmentService } from '../src/main/citation-enrichment-service';
import { NoscoService } from '../src/main/nosco-service';
import { WorkspaceIndexService } from '../src/main/workspace-index-service';
import { WorkspaceManager } from '../src/main/workspace-manager';
import {
  hitTestLayoutNode,
  paperYearFill,
  screenToWorld,
} from '../src/renderer/src/components/graph/graph-canvas';
import {
  computeGraphLayout,
  computePaperGraphLayout,
  connectedPaperIds,
  connectedPaperNetNeighbors,
  fitCameraToCenteredLayout,
  fitCameraToLayout,
  scopeGraph,
} from '../src/renderer/src/components/graph/graph-layout';
import {
  loadWorkspaceLayout,
  saveWorkspaceLayout,
} from '../src/renderer/src/lib/workspace-layout';
import {
  CITATION_ENRICHMENT_UPDATED,
  NOSCO_AVAILABILITY_UPDATED,
  type NoscoAvailability,
} from '../src/shared/ipc';
import { ipcDescriptor } from '../src/shared/ipc-descriptor';

import { noscoInspection } from './fixtures/nosco-v2';

const seedDoc: NoscoDocument = {
  schema_version: 2,
  sampled_pages: 2,
  failed_pages: [],
  extraction_status: 'complete',
  page_labels: null,
  xmp_diagnostics: [],
  header: {
    schema_version: 2,
    title: 'Seed Paper',
    authors: [{ first_name: 'Ada', last_name: 'Smith' }],
    doi: '10.1000/seed',
  },
  physical_page_count: 2,
  body: [
    {
      title: 'Background',
      elements: [
        {
          Paragraph: {
            text: 'We build directly on the foundational paper [1].',
            bboxes: [{ page: 1, x: 72, y: 120, width: 320, height: 14 }],
            callouts: [
              {
                kind: 'Bibr',
                text: '[1]',
                start: 44,
                end: 47,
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
  references: [
    {
      schema_version: 2,
      id: 'b0',
      label: '1',
      title: 'Missing Foundational Paper',
      authors: [{ first_name: 'Alan', last_name: 'Turing' }],
      date: { year: 1950 },
      doi: '10.1000/foundational',
    },
  ],
};

class MockNosco extends NoscoService {
  availability: NoscoAvailability = {
    available: true,
    binaryFound: true,
    modelsFound: true,
    source: 'external',
    modelMode: 'full',
    version: '0.4.0',
  };
  doc: NoscoDocument | undefined = seedDoc;

  async checkAvailability(): Promise<NoscoAvailability> {
    return { ...this.availability };
  }
  async inspectPdf() {
    return noscoInspection({ header: seedDoc.header });
  }
  async processFulltext() {
    if (!this.doc) throw new Error('Parse failed');
    return this.doc;
  }
}

let dir: string;
let pdfPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ziegel-graph-test-'));
  pdfPath = join(dir, 'Seed.pdf');
  await writeFile(pdfPath, '%PDF-1.7\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('strictly gates visual graph and enrichment when full Nosco models are unavailable', async () => {
  const nosco = new MockNosco();
  nosco.availability = {
    available: true,
    binaryFound: true,
    modelsFound: true,
    source: 'external',
    modelMode: 'header',
    version: '0.4.0',
  };
  const workspaces = new WorkspaceManager({
    nosco,
    registryDir: join(dir, 'registry'),
  });
  await workspaces.createWorkspace(join(dir, 'ws'), 'Header Only');
  const workspaceIndex = new WorkspaceIndexService(workspaces, nosco);
  const enrichment = new CitationEnrichmentService({
    workspaces,
    nosco,
    workspaceIndex,
  });

  expect(await workspaceIndex.getVisualCitationGraph()).toBeNull();
  expect(await workspaceIndex.getCitationContexts(['any'], 'any')).toEqual({});
  await expect(enrichment.enrich()).rejects.toThrow(/fulltext models/i);
  enrichment.dispose();
  await workspaces.closeWorkspace();
});

test('vertical slice: 1 indexed paper -> missing ref -> context jump -> atomic idempotent promotion -> cross-workspace guard', async () => {
  const nosco = new MockNosco();
  const noopFetch = Object.assign(
    async () => new Response(null, { status: 404 }),
    { preconnect: fetch.preconnect },
  );
  const workspaces = new WorkspaceManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl: noopFetch,
  });
  const workspaceA = await workspaces.createWorkspace(
    join(dir, 'ws-a'),
    'Workspace A',
  );
  const workspaceIndex = new WorkspaceIndexService(workspaces, nosco);
  const enrichment = new CitationEnrichmentService({
    workspaces,
    nosco,
    workspaceIndex,
    fetchImpl: noopFetch,
  });

  const imported = await workspaces.importAttachmentFromPath(pdfPath);
  expect(imported.status).toBe('imported');
  if (imported.status !== 'imported') throw new Error('expected imported');
  await workspaceIndex.indexSource(imported.source.id);

  const graph = await workspaceIndex.getVisualCitationGraph();
  expect(graph).not.toBeNull();
  if (!graph) throw new Error('expected graph');

  const missing = graph.nodes.find((n) => n.kind === 'external');
  expect(missing).toBeDefined();
  if (missing?.kind !== 'external')
    throw new Error('expected missing external node');
  expect(missing.title).toBe('Missing Foundational Paper');
  const filters = {
    collectionId: '',
    roleFilter: 'all',
  } as const;
  const scoped = scopeGraph(graph, filters);
  expect(scoped.overviewIds.has(imported.source.id)).toBe(true);
  expect(scoped.overviewIds.has(missing.id)).toBe(true);

  // Lazy batched context returns exact page & paragraph bbox.
  const contextsBySource = await workspaceIndex.getCitationContexts(
    [imported.source.id],
    missing.id,
  );
  const contexts = contextsBySource[imported.source.id] ?? [];
  expect(contexts).toHaveLength(1);
  expect(contexts[0].page).toBe(1);
  expect(contexts[0].bboxes?.length).toBe(1);
  expect(await workspaceIndex.getVisualCitationGraph()).toBe(graph);

  // Atomic promotion: double-click produces only one source.
  const first = await workspaces.promoteGraphSource({
    workspaceId: workspaceA.workspace.meta.id,
    payload: missing.importPayload,
  });
  const second = await workspaces.promoteGraphSource({
    workspaceId: workspaceA.workspace.meta.id,
    payload: missing.importPayload,
  });
  expect(first.created).toBe(true);
  expect(second.created).toBe(false);
  expect(second.source.id).toBe(first.source.id);

  // Promoting a distinct chapter sharing a proceedings ISBN must NOT false-match an existing chapter.
  const ch1 = await workspaces.promoteGraphSource({
    workspaceId: workspaceA.workspace.meta.id,
    payload: {
      title: 'Graph Neural Networks for Chemistry',
      type: 'inproceedings',
      authors: [{ kind: 'person', last: 'Chen' }],
      year: '2023',
      isbn: '978-0-306-40615-7',
    },
  });
  const ch2 = await workspaces.promoteGraphSource({
    workspaceId: workspaceA.workspace.meta.id,
    payload: {
      title: 'Reinforcement Learning in Robotics',
      type: 'inproceedings',
      authors: [{ kind: 'person', last: 'Patel' }],
      year: '2023',
      isbn: '978-0-306-40615-7',
    },
  });
  expect(ch1.created).toBe(true);
  expect(ch2.created).toBe(true);
  expect(ch2.source.id).not.toBe(ch1.source.id);

  // Promotion preserves both the imported paper and its neighbors as new nodes appear.
  const beforeLayout = computeGraphLayout(scoped, null, 'local');
  const extPos = beforeLayout.nodeById.get(missing.id);
  if (!extPos) throw new Error('expected external layout position');
  const seedPos = beforeLayout.nodeById.get(imported.source.id);
  if (!seedPos) throw new Error('expected seed layout position');
  const afterGraph = await workspaceIndex.getVisualCitationGraph();
  if (!afterGraph) throw new Error('expected graph after promotion');
  expect(afterGraph).not.toBe(graph);
  const positions = new Map(
    beforeLayout.nodes.map(({ id, x, y }) => [id, { x, y }]),
  );
  positions.set(first.source.id, { x: extPos.x, y: extPos.y });
  const afterLayout = computeGraphLayout(
    scopeGraph(afterGraph, filters),
    null,
    'local',
    positions,
  );
  expect(afterLayout.nodeById.get(first.source.id)).toMatchObject({
    node: { kind: 'workspace' },
    x: extPos.x,
    y: extPos.y,
  });
  expect(afterLayout.nodeById.get(imported.source.id)).toMatchObject({
    x: seedPos.x,
    y: seedPos.y,
  });

  // Imports are unfiled. Keep the selected paper visible in a collection view.
  const scopedFilters = { ...filters, collectionId: 'collection' };
  const scopedLayout = computeGraphLayout(
    scopeGraph(afterGraph, { ...scopedFilters, pinnedNodeId: first.source.id }),
    first.source.id,
    'local',
    positions,
  );
  expect(scopedLayout.nodes.map(({ id }) => id)).toEqual([first.source.id]);
  expect(scopedLayout.nodes[0]).toMatchObject({ x: extPos.x, y: extPos.y });

  // Switching workspace prevents a stale click from writing into Workspace B.
  await workspaces.createWorkspace(join(dir, 'ws-b'), 'Workspace B');
  await expect(
    workspaces.promoteGraphSource({
      workspaceId: workspaceA.workspace.meta.id,
      payload: { title: 'Stale Write Attempt' },
    }),
  ).rejects.toThrow();

  enrichment.dispose();
  await workspaces.closeWorkspace();
});

test('OpenAlex enrichment persists fact cache, supports DOI-less alias promotion, and keeps preload bridge in sync', async () => {
  const nosco = new MockNosco();
  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('filter=doi:')) {
        return Response.json({
          results: [
            {
              id: 'https://openalex.org/W100',
              doi: 'https://doi.org/10.1000/seed',
              title: 'Seed Paper',
              publication_year: 2024,
              cited_by_count: 12,
              authorships: [{ author: { display_name: 'Ada Smith' } }],
              referenced_works: ['https://openalex.org/W200'],
            },
            {
              id: 'https://openalex.org/W200',
              doi: 'https://doi.org/10.1000/foundational',
              title: 'Missing Foundational Paper',
              publication_year: 1950,
              cited_by_count: 900,
              authorships: [{ author: { display_name: 'Alan Turing' } }],
              referenced_works: [],
            },
          ],
        });
      }
      if (url.includes('filter=cites:')) {
        return Response.json({
          meta: { count: 1 },
          results: [
            {
              id: 'https://openalex.org/W300',
              title: 'DOI-less Followup Work',
              publication_year: 2026,
              cited_by_count: 7,
              authorships: [{ author: { display_name: 'Grace Hopper' } }],
              referenced_works: ['https://openalex.org/W100'],
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const workspaces = new WorkspaceManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl,
  });
  const snapshot = await workspaces.createWorkspace(
    join(dir, 'ws-oa'),
    'OA Workspace',
  );
  const workspaceIndex = new WorkspaceIndexService(workspaces, nosco);
  const enrichment = new CitationEnrichmentService({
    workspaces,
    nosco,
    workspaceIndex,
    fetchImpl,
  });

  const imported = await workspaces.importAttachmentFromPath(pdfPath);
  if (imported.status !== 'imported') throw new Error('expected imported');
  await workspaceIndex.indexSource(imported.source.id);

  const status = await enrichment.enrich();
  expect(status.state).toBe('idle');
  expect(status.enrichedAt).toBeDefined();

  const cache = await enrichment.readActiveCache();
  const graph = await workspaceIndex.getVisualCitationGraph(cache);
  const derivative = graph?.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W300',
  );
  expect(derivative).toBeDefined();
  expect(derivative?.kind === 'external' && derivative.role).toBe('derivative');

  // Promoting a DOI-less OpenAlex work atomically records its alias so repeat promotion is idempotent.
  if (derivative?.kind !== 'external') throw new Error('expected derivative');
  const input = {
    workspaceId: snapshot.workspace.meta.id,
    payload: derivative.importPayload,
  };
  const promoted = await workspaces.promoteGraphSource(input);
  expect(promoted.source.openAlexId).toBe(derivative.openAlexId);
  const repeat = await workspaces.promoteGraphSource(input);
  expect(repeat.created).toBe(false);
  expect(repeat.source.id).toBe(promoted.source.id);

  // Saved graph tab survives restore while includeGraph is unresolved, and drops when false.
  const storage = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  try {
    saveWorkspaceLayout(
      snapshot.workspace.meta.id,
      [
        {
          id: 'pane-1',
          tabs: [{ kind: 'graph', id: 'graph', preview: false, dirty: false }],
          activeId: 'graph',
          weight: 1,
        },
      ],
      'pane-1',
    );
    expect(
      loadWorkspaceLayout(snapshot, { includeGraph: true })?.panes[0].tabs[0]
        ?.kind,
    ).toBe('graph');
    expect(
      loadWorkspaceLayout(snapshot, { includeGraph: false })?.panes[0].tabs
        .length,
    ).toBe(0);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevStorage,
    });
  }

  expect(ipcDescriptor.requests.nosco).toMatchObject({
    getVisualCitationGraph: 'ziegel:nosco:getVisualCitationGraph',
    getCitationContexts: 'ziegel:nosco:getCitationContexts',
    enrichCitationGraph: 'ziegel:nosco:enrichCitationGraph',
    cancelCitationEnrichment: 'ziegel:nosco:cancelCitationEnrichment',
    promoteGraphNode: 'ziegel:nosco:promoteGraphNode',
  });
  expect(ipcDescriptor.events).toMatchObject({
    onNoscoAvailabilityUpdated: NOSCO_AVAILABILITY_UPDATED,
    onCitationEnrichmentUpdated: CITATION_ENRICHMENT_UPDATED,
  });

  enrichment.dispose();
  await workspaces.closeWorkspace();
});

function makeGraph(
  workspaces: string[],
  references: [string, string, number?][],
): VisualCitationGraph {
  const ids = new Set(workspaces);
  for (const [from, to] of references) {
    ids.add(from);
    ids.add(to);
  }
  const nodes = Array.from(ids, (id): VisualCitationNode => {
    const paper = { id, title: id, authors: [] };
    if (workspaces.includes(id)) {
      return {
        ...paper,
        kind: 'workspace',
        type: 'article',
        sourceId: id,
        citekey: id,
        collectionIds: [id],
        hasPdf: true,
        hasNoscoIndex: true,
        inWorkspaceCitedByCount: 0,
        inWorkspaceRefCount: 0,
      };
    }
    const citedByWorkspaceIds = references
      .filter(([from, to]) => to === id && workspaces.includes(from))
      .map(([from]) => from);
    const citesWorkspaceIds = references
      .filter(([from, to]) => from === id && workspaces.includes(to))
      .map(([, to]) => to);
    return {
      ...paper,
      kind: 'external',
      role: citesWorkspaceIds.length
        ? citedByWorkspaceIds.length
          ? 'both'
          : 'derivative'
        : 'prior',
      citedByWorkspaceIds,
      citesWorkspaceIds,
      aliases: [],
      importPayload: paper,
    };
  });
  return {
    nodes,
    edges: references.map(([from, to, localMentionCount = 0]) => ({
      from,
      to,
      localMentionCount,
      origins: ['local'],
    })),
    similarityEdges: [],
  };
}

const allPapers = { collectionId: '', roleFilter: 'all' } as const;

test('a shared reference does not remove unique works from a small graph', () => {
  const graph = makeGraph(
    ['a', 'b'],
    [
      ['a', 'one'],
      ['b', 'two'],
      ['a', 'shared'],
      ['b', 'shared'],
    ],
  );
  const scope = scopeGraph(graph, allPapers);
  expect(scope.overviewIds).toEqual(
    new Set(['a', 'b', 'one', 'two', 'shared']),
  );
  expect(scope.scopedDegreeById.get('shared')).toBe(2);
});

test('the overview balances sources and search can reveal an omitted work in place', () => {
  const graph = makeGraph(
    ['a', 'b', 'c'],
    [
      ...Array.from({ length: 100 }, (_, i): [string, string] => [
        'a',
        `ref${i}`,
      ]),
      ['a', 'shared'],
      ['b', 'shared'],
      ['a', 'often', 8],
      ['c', 'only'],
    ],
  );
  const scope = scopeGraph(graph, allPapers);
  const overview = computeGraphLayout(scope, null, 'local');
  expect(overview.nodes.length).toBeLessThan(40);
  expect(scope.overviewIds.has('shared')).toBe(true);
  expect(scope.overviewIds.has('often')).toBe(true);
  expect(scope.overviewIds.has('only')).toBe(true);
  expect(scope.scopedDegreeById.get('a')).toBe(102);
  expect(scope.edges).toHaveLength(graph.edges.length);
  const omitted = scope.nodes.find((node) => !scope.overviewIds.has(node.id));
  if (!omitted) throw new Error('expected a paper outside the overview');
  const focused = computeGraphLayout(
    scope,
    omitted.id,
    'local',
    overview.nodeById,
  );
  expect(focused.nodeById.get(omitted.id)?.node).toBe(omitted);
  expect(connectedPaperIds(focused, omitted.id)).toEqual(
    new Set([omitted.id, 'a']),
  );
  expect(
    focused.edges.some((edge) => edge.from === 'a' && edge.to === omitted.id),
  ).toBe(true);
  for (const { id, x, y } of overview.nodes) {
    expect(focused.nodeById.get(id)).toMatchObject({ x, y });
  }
});

test('direction and collection apply to both the overview and the full citation list', () => {
  const graph = makeGraph(
    ['a', 'b'],
    [
      ['a', 'both'],
      ['both', 'a'],
      ['both', 'b'],
      ['b', 'elsewhere'],
      ['elsewhere', 'both'],
    ],
  );
  expect(scopeGraph(graph, allPapers).scopedDegreeById.get('both')).toBe(2);
  const prior = scopeGraph(graph, { collectionId: 'a', roleFilter: 'prior' });
  expect(prior.overviewIds).toEqual(new Set(['a', 'both']));
  expect(prior.edges).toEqual([graph.edges[0]]);
  expect(prior.scopedDegreeById.get('both')).toBe(1);
  const citing = scopeGraph(graph, {
    collectionId: 'a',
    roleFilter: 'derivative',
  });
  expect(citing.edges).toEqual([graph.edges[1]]);
  expect(citing.nodeById.has('elsewhere')).toBe(false);
});

test('fit keeps distant papers visible and overlapping hit areas favor the nearest paper', () => {
  const scope = scopeGraph(
    makeGraph(
      ['a', 'b', 'c'],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    ),
    allPapers,
  );
  const layout = computeGraphLayout(
    scope,
    null,
    'local',
    new Map([
      ['a', { x: 0, y: 0 }],
      ['b', { x: 40, y: 0 }],
      ['c', { x: 2400, y: 0 }],
    ]),
  );
  expect(connectedPaperIds(layout, 'b')).toEqual(new Set(['a', 'b', 'c']));
  const camera = fitCameraToLayout(layout.nodes, 320, 240);
  expect(camera.x).toBeGreaterThan(0);
  expect(camera.x + camera.scale * 2400).toBeLessThan(320);
  const point = screenToWorld(camera.x + 1, camera.y, camera);
  expect(
    hitTestLayoutNode(layout.nodes, point.x, point.y, camera.scale)?.id,
  ).toBe('a');
});

test('standalone single-paper citation net builds without full Nosco, pins center at origin, and restores tab', async () => {
  const nosco = new MockNosco();
  nosco.availability = {
    available: true,
    binaryFound: true,
    modelsFound: true,
    source: 'external',
    modelMode: 'header',
    version: '0.4.0',
  };

  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('filter=doi:')) {
        return Response.json({
          results: [
            {
              id: 'https://openalex.org/W100',
              doi: 'https://doi.org/10.1000/seed',
              title: 'Seed Paper',
              publication_year: 2022,
              cited_by_count: 42,
              authorships: [{ author: { display_name: 'Ada Smith' } }],
              referenced_works: [
                'https://openalex.org/W200',
                'https://openalex.org/W201',
              ],
              related_works: ['https://openalex.org/W400'],
            },
          ],
        });
      }
      if (url.includes('filter=cites:W100')) {
        return Response.json({
          meta: { count: 1 },
          results: [
            {
              id: 'https://openalex.org/W300',
              title: 'Citing Derivative Paper',
              publication_year: 2025,
              cited_by_count: 18,
              authorships: [{ author: { display_name: 'Grace Hopper' } }],
              referenced_works: [
                'https://openalex.org/W100',
                'https://openalex.org/W200',
                'https://openalex.org/W400',
              ],
            },
          ],
        });
      }
      if (url.includes('filter=ids.openalex:')) {
        return Response.json({
          results: [
            {
              id: 'https://openalex.org/W200',
              doi: 'https://doi.org/10.1000/prior1',
              title: 'Foundational Prior Paper',
              publication_year: 2018,
              cited_by_count: 400,
              authorships: [{ author: { display_name: 'Alan Turing' } }],
              referenced_works: ['https://openalex.org/W201'],
            },
            {
              id: 'https://openalex.org/W201',
              title: 'Earlier Classic',
              publication_year: 2015,
              cited_by_count: 1000,
              authorships: [{ author: { display_name: 'Donald Knuth' } }],
              referenced_works: [],
            },
            {
              id: 'https://openalex.org/W400',
              title: 'Co-Cited Sibling Work',
              publication_year: 2022,
              cited_by_count: 95,
              authorships: [{ author: { display_name: 'Barbara Liskov' } }],
              referenced_works: [
                'https://openalex.org/W200',
                'https://openalex.org/W201',
              ],
            },
          ],
        });
      }
      if (url.includes('filter=cites:')) {
        return Response.json({
          meta: { count: 1 },
          results: [
            {
              id: 'https://openalex.org/W500',
              title: 'Coupled Contemporary Paper',
              publication_year: 2023,
              cited_by_count: 25,
              authorships: [{ author: { display_name: 'Edsger Dijkstra' } }],
              referenced_works: [
                'https://openalex.org/W200',
                'https://openalex.org/W201',
              ],
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const workspaces = new WorkspaceManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl,
  });
  const snapshot = await workspaces.createWorkspace(
    join(dir, 'ws-paper-net'),
    'Single Paper Net',
  );
  const source = await workspaces.addSource({
    title: 'Seed Paper',
    doi: '10.1000/seed',
    year: '2022',
    authors: [{ kind: 'person', first: 'Ada', last: 'Smith' }],
  });
  const workspaceIndex = new WorkspaceIndexService(workspaces, nosco);
  const enrichment = new CitationEnrichmentService({
    workspaces,
    nosco,
    workspaceIndex,
    fetchImpl,
  });

  // Works even when full Nosco models are unavailable.
  const status = await enrichment.enrichPaperNet(source.id);
  expect(status.state).toBe('idle');
  expect(status.sourceId).toBe(source.id);

  const cache = await enrichment.readActiveCache();
  expect(cache?.paperNets?.W100).toBeDefined();
  const paperGraph = await workspaceIndex.getPaperCitationGraph(
    source.id,
    cache,
  );
  if (!paperGraph) throw new Error('expected paper citation graph');
  expect(paperGraph.centerNodeId).toBe(source.id);
  expect(paperGraph.netBuilt).toBe(true);
  expect(paperGraph.nodes.length).toBeGreaterThanOrEqual(5);
  expect(
    paperGraph.nodes.some(
      (n) => n.kind === 'external' && n.openAlexId === 'W500',
    ),
  ).toBe(true);

  // Centered layout strictly pins the origin paper at (0, 0) and centers camera on it.
  const layout = computePaperGraphLayout(paperGraph, {
    roleFilter: 'all',
    sizeMode: 'citations',
  });
  const center = layout.nodeById.get(source.id);
  expect(center).toMatchObject({ isCenter: true, x: 0, y: 0 });
  expect(layout.yearRange).toEqual([2015, 2025]);
  expect(connectedPaperNetNeighbors(layout, source.id).size).toBeGreaterThan(1);

  const cam = fitCameraToCenteredLayout(layout.nodes, 800, 600);
  expect(cam.x).toBe(400);
  expect(cam.y).toBe(300);

  // Role filter keeps the pinned center paper intact.
  const relatedOnly = computePaperGraphLayout(paperGraph, {
    roleFilter: 'related',
    sizeMode: 'similarity',
  });
  expect(relatedOnly.nodeById.get(source.id)).toMatchObject({
    isCenter: true,
    x: 0,
    y: 0,
  });
  expect(
    relatedOnly.nodes.every((n) => n.isCenter || n.relation === 'related'),
  ).toBe(true);

  // Single-paper graph tab restores even when includeGraph is false.
  const latestSnapshot = await workspaces.getActiveWorkspace();
  if (!latestSnapshot) throw new Error('expected workspace snapshot');
  const storage = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  try {
    saveWorkspaceLayout(
      latestSnapshot.workspace.meta.id,
      [
        {
          id: 'pane-1',
          tabs: [
            {
              kind: 'paper-graph',
              sourceId: source.id,
              id: `paper-graph:${source.id}`,
              instanceId: 'inst-1',
              preview: false,
              dirty: false,
            },
          ],
          activeId: `paper-graph:${source.id}`,
          weight: 1,
        },
      ],
      'pane-1',
    );
    expect(
      loadWorkspaceLayout(latestSnapshot, { includeGraph: false })?.panes[0]
        .tabs[0],
    ).toMatchObject({ kind: 'paper-graph', sourceId: source.id });
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevStorage,
    });
  }

  expect(ipcDescriptor.requests.nosco).toMatchObject({
    getPaperCitationGraph: 'ziegel:nosco:getPaperCitationGraph',
    enrichPaperCitationGraph: 'ziegel:nosco:enrichPaperCitationGraph',
  });

  // Empty/invalid years resolve to the same neutral midpoint as undefined.
  expect(paperYearFill('', [2015, 2025], false)).toBe(
    paperYearFill(undefined, [2015, 2025], false),
  );
  expect(paperYearFill('   ', [2015, 2025], true)).toBe(
    paperYearFill(undefined, [2015, 2025], true),
  );
  expect(paperYearFill('', [2015, 2025], false)).not.toBe(
    paperYearFill('2015', [2015, 2025], false),
  );

  // Deleting a source cancels its in-flight paper enrichment job without leaking workspace enrichedAt.
  const added = await workspaces.addSource({
    title: 'Transient Paper',
    doi: '10.1000/transient',
    year: '2024',
  });
  let releaseAbort!: () => void;
  let fetchStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  const abortingFetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      fetchStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          releaseAbort();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    { preconnect: fetch.preconnect },
  );
  const abortedPromise = new Promise<void>((resolve) => {
    releaseAbort = resolve;
  });
  const cancelStatuses: Array<{
    sourceId?: string;
    state: string;
    enrichedAt?: string;
  }> = [];
  const cancelService = new CitationEnrichmentService({
    workspaces,
    nosco,
    workspaceIndex,
    fetchImpl: abortingFetch,
    onStatusUpdated: (ev) => cancelStatuses.push(ev),
  });
  const inFlight = cancelService.enrichPaperNet(added.id);
  await startedPromise;
  await workspaces.deleteSource(added.id);
  await abortedPromise;
  const finalStatus = await inFlight;
  expect(finalStatus.state).toBe('idle');
  expect(finalStatus.sourceId).toBe(added.id);
  expect(finalStatus.enrichedAt).toBeUndefined();
  expect(
    cancelStatuses.some(
      (ev) =>
        ev.sourceId === added.id &&
        ev.state === 'idle' &&
        ev.enrichedAt === undefined,
    ),
  ).toBe(true);
  cancelService.dispose();

  void snapshot;
  enrichment.dispose();
  await workspaces.closeWorkspace();
});
