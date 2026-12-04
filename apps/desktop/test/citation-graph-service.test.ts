import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NoscoDocument } from '@ziegel/shared';
import { CitationEnrichmentService } from '../src/main/citation-enrichment-service';
import { NoscoService } from '../src/main/nosco-service';
import { ProjectManager } from '../src/main/project-manager';
import { SemanticIndexService } from '../src/main/semantic-index-service';
import {
  computeGraphLayout,
  defaultExternalThreshold,
  getPinnedNodeId,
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
  const projects = new ProjectManager({
    nosco,
    registryDir: join(dir, 'registry'),
  });
  await projects.createProject(join(dir, 'proj'), 'Header Only');
  const semantic = new SemanticIndexService(projects, nosco);
  const enrichment = new CitationEnrichmentService({
    projects,
    nosco,
    semanticIndex: semantic,
  });

  expect(await semantic.getVisualCitationGraph()).toBeNull();
  expect(await semantic.getCitationContexts(['any'], 'any')).toEqual({});
  await expect(enrichment.enrich()).rejects.toThrow(/fulltext models/i);
  enrichment.dispose();
  await projects.closeProject();
});

test('vertical slice: 1 indexed paper -> missing ref -> context jump -> atomic idempotent promotion -> cross-project guard', async () => {
  const nosco = new MockNosco();
  const noopFetch = Object.assign(
    async () => new Response(null, { status: 404 }),
    { preconnect: fetch.preconnect },
  );
  const projects = new ProjectManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl: noopFetch,
  });
  const projA = await projects.createProject(join(dir, 'proj-a'), 'Project A');
  const semantic = new SemanticIndexService(projects, nosco);
  const enrichment = new CitationEnrichmentService({
    projects,
    nosco,
    semanticIndex: semantic,
    fetchImpl: noopFetch,
  });

  const imported = await projects.importAttachmentFromPath(pdfPath);
  expect(imported.status).toBe('imported');
  if (imported.status !== 'imported') throw new Error('expected imported');
  await semantic.indexSource(imported.source.id);

  const graph = await semantic.getVisualCitationGraph();
  expect(graph).not.toBeNull();
  if (!graph) throw new Error('expected graph');
  expect(defaultExternalThreshold(graph, '')).toBe(1);

  const missing = graph.nodes.find((n) => n.kind === 'external');
  expect(missing).toBeDefined();
  if (missing?.kind !== 'external')
    throw new Error('expected missing external node');
  expect(missing.title).toBe('Missing Foundational Paper');
  const filters = {
    collectionId: '',
    minProjectLinks: 1,
    roleFilter: 'all',
  } as const;
  expect(getPinnedNodeId(graph, filters, imported.source.id)).toBeNull();
  expect(getPinnedNodeId(graph, filters, missing.id)).toBeNull();
  expect(
    getPinnedNodeId(graph, { ...filters, minProjectLinks: 2 }, missing.id),
  ).toBe(missing.id);

  // Lazy batched context returns exact page & paragraph bbox.
  const contextsBySource = await semantic.getCitationContexts(
    [imported.source.id],
    missing.id,
  );
  const contexts = contextsBySource[imported.source.id] ?? [];
  expect(contexts).toHaveLength(1);
  expect(contexts[0].page).toBe(1);
  expect(contexts[0].bboxes?.length).toBe(1);
  expect(await semantic.getVisualCitationGraph()).toBe(graph);

  // Atomic promotion: double-click produces only one source.
  const first = await projects.promoteGraphSource({
    projectId: projA.project.meta.id,
    payload: missing.importPayload,
  });
  const second = await projects.promoteGraphSource({
    projectId: projA.project.meta.id,
    payload: missing.importPayload,
  });
  expect(first.created).toBe(true);
  expect(second.created).toBe(false);
  expect(second.source.id).toBe(first.source.id);

  // Promoting a distinct chapter sharing a proceedings ISBN must NOT false-match an existing chapter.
  const ch1 = await projects.promoteGraphSource({
    projectId: projA.project.meta.id,
    payload: {
      title: 'Graph Neural Networks for Chemistry',
      type: 'inproceedings',
      authors: [{ kind: 'person', last: 'Chen' }],
      year: '2023',
      isbn: '978-0-306-40615-7',
    },
  });
  const ch2 = await projects.promoteGraphSource({
    projectId: projA.project.meta.id,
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
  const beforeLayout = computeGraphLayout(
    graph,
    { collectionId: '', minProjectLinks: 1, roleFilter: 'all' },
    'local',
  );
  const extPos = beforeLayout.nodeById.get(missing.id);
  if (!extPos) throw new Error('expected external layout position');
  const seedPos = beforeLayout.nodeById.get(imported.source.id);
  if (!seedPos) throw new Error('expected seed layout position');
  const afterGraph = await semantic.getVisualCitationGraph();
  if (!afterGraph) throw new Error('expected graph after promotion');
  expect(afterGraph).not.toBe(graph);
  const positions = new Map(
    beforeLayout.nodes.map(({ id, x, y }) => [id, { x, y }]),
  );
  positions.set(first.source.id, { x: extPos.x, y: extPos.y });
  const afterLayout = computeGraphLayout(
    afterGraph,
    filters,
    'local',
    positions,
  );
  expect(afterLayout.nodeById.get(first.source.id)).toMatchObject({
    node: { kind: 'project' },
    x: extPos.x,
    y: extPos.y,
  });
  expect(afterLayout.nodeById.get(imported.source.id)).toMatchObject({
    x: seedPos.x,
    y: seedPos.y,
  });

  // Imports are unfiled. Keep the selected paper visible in a collection view.
  const scopedFilters = { ...filters, collectionId: 'collection' };
  const pinnedNodeId = getPinnedNodeId(
    afterGraph,
    scopedFilters,
    first.source.id,
  );
  const scopedLayout = computeGraphLayout(
    afterGraph,
    { ...scopedFilters, pinnedNodeId },
    'local',
    positions,
  );
  expect(scopedLayout.nodes.map(({ id }) => id)).toEqual([first.source.id]);
  expect(scopedLayout.nodes[0]).toMatchObject({ x: extPos.x, y: extPos.y });

  // Switching project prevents a stale click from writing into Project B.
  await projects.createProject(join(dir, 'proj-b'), 'Project B');
  await expect(
    projects.promoteGraphSource({
      projectId: projA.project.meta.id,
      payload: { title: 'Stale Write Attempt' },
    }),
  ).rejects.toThrow();

  enrichment.dispose();
  await projects.closeProject();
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

  const projects = new ProjectManager({
    nosco,
    registryDir: join(dir, 'registry'),
    fetchImpl,
  });
  const proj = await projects.createProject(join(dir, 'proj-oa'), 'OA Project');
  const semantic = new SemanticIndexService(projects, nosco);
  const enrichment = new CitationEnrichmentService({
    projects,
    nosco,
    semanticIndex: semantic,
    fetchImpl,
  });

  const imported = await projects.importAttachmentFromPath(pdfPath);
  if (imported.status !== 'imported') throw new Error('expected imported');
  await semantic.indexSource(imported.source.id);

  const status = await enrichment.enrich();
  expect(status.state).toBe('idle');
  expect(status.enrichedAt).toBeDefined();

  const cache = await enrichment.readActiveCache();
  const graph = await semantic.getVisualCitationGraph(cache);
  const derivative = graph?.nodes.find(
    (n) => n.kind === 'external' && n.openAlexId === 'W300',
  );
  expect(derivative).toBeDefined();
  expect(derivative?.kind === 'external' && derivative.role).toBe('derivative');

  // Promoting a DOI-less OpenAlex work atomically records its alias so repeat promotion is idempotent.
  if (derivative?.kind !== 'external') throw new Error('expected derivative');
  const input = {
    projectId: proj.project.meta.id,
    payload: derivative.importPayload,
  };
  const promoted = await projects.promoteGraphSource(input);
  expect(promoted.source.openAlexId).toBe(derivative.openAlexId);
  const repeat = await projects.promoteGraphSource(input);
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
      proj.project.meta.id,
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
      loadWorkspaceLayout(proj, { includeGraph: true })?.panes[0].tabs[0]?.kind,
    ).toBe('graph');
    expect(
      loadWorkspaceLayout(proj, { includeGraph: false })?.panes[0].tabs.length,
    ).toBe(0);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevStorage,
    });
  }

  expect(ipcDescriptor.requests.semantic).toMatchObject({
    getVisualCitationGraph: 'ziegel:semantic:getVisualCitationGraph',
    getCitationContexts: 'ziegel:semantic:getCitationContexts',
    enrichCitationGraph: 'ziegel:semantic:enrichCitationGraph',
    cancelCitationEnrichment: 'ziegel:semantic:cancelCitationEnrichment',
    promoteGraphNode: 'ziegel:semantic:promoteGraphNode',
  });
  expect(ipcDescriptor.events).toMatchObject({
    onNoscoAvailabilityUpdated: NOSCO_AVAILABILITY_UPDATED,
    onCitationEnrichmentUpdated: CITATION_ENRICHMENT_UPDATED,
  });

  enrichment.dispose();
  await projects.closeProject();
});

test('defaultExternalThreshold adapts from ≥1 to ≥2 to ≥3 based on graph density', () => {
  const makeProjectNode = (id: string, refs = 10) => ({
    kind: 'project' as const,
    id,
    sourceId: id,
    citekey: id,
    title: `Paper ${id}`,
    authors: [{ kind: 'person', last: 'Author' }],
    collectionIds: [],
    hasPdf: true,
    hasNoscoIndex: true,
    inProjectCitedByCount: 0,
    inProjectRefCount: refs,
  });
  const makeExtNode = (id: string, citedByProjectIds: string[]) => ({
    kind: 'external' as const,
    id,
    title: `External ${id}`,
    authors: [{ kind: 'person', last: 'Ref' }],
    role: 'prior' as const,
    citedByProjectIds,
    citesProjectIds: [],
    aliases: [],
    importPayload: {
      title: `External ${id}`,
      authors: [{ kind: 'person', last: 'Ref' }],
    },
  });

  // 2 papers with disjoint references -> falls back to ≥1.
  expect(
    defaultExternalThreshold(
      {
        nodes: [
          makeProjectNode('p1'),
          makeProjectNode('p2'),
          makeExtNode('e1', ['p1']),
        ],
        edges: [],
        similarityEdges: [],
      },
      '',
    ),
  ).toBe(1);

  // Small shared overlap -> defaults to ≥2.
  expect(
    defaultExternalThreshold(
      {
        nodes: [
          makeProjectNode('p1'),
          makeProjectNode('p2'),
          makeProjectNode('p3'),
          ...Array.from({ length: 10 }, (_, i) =>
            makeExtNode(`e${i}`, ['p1', 'p2']),
          ),
        ],
        edges: [],
        similarityEdges: [],
      },
      '',
    ),
  ).toBe(2);

  // Dense multi-paper graph (>35 at ≥2 and >=5 at ≥3) -> automatically raises default to ≥3.
  expect(
    defaultExternalThreshold(
      {
        nodes: [
          makeProjectNode('p1'),
          makeProjectNode('p2'),
          makeProjectNode('p3'),
          makeProjectNode('p4'),
          ...Array.from({ length: 34 }, (_, i) =>
            makeExtNode(`e2-${i}`, ['p1', 'p2']),
          ),
          ...Array.from({ length: 6 }, (_, i) =>
            makeExtNode(`e3-${i}`, ['p1', 'p2', 'p3']),
          ),
        ],
        edges: [],
        similarityEdges: [],
      },
      '',
    ),
  ).toBe(3);
});
