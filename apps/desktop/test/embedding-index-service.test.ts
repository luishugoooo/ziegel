import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSourceEmbeddingPassages,
  EMBEDDING_DIMENSION,
  type SemanticPdfIndex,
  type SourceItem,
} from '@ziegel/shared';
import {
  computeEmbeddingFingerprint,
  copySourceEmbeddingShard,
  defaultEmbeddingRecipe,
  readManifest,
  readShard,
  withProjectEmbeddingCacheLock,
  writeManifest,
  writeShard,
} from '../src/main/embedding-cache';
import {
  EmbeddingIndexService,
  type EmbeddingIndexServiceOptions,
} from '../src/main/embedding-index-service';
import { LlamaEmbeddingsRuntime } from '../src/main/llama-embeddings-runtime';
import { NoscoService } from '../src/main/nosco-service';
import * as projectFiles from '../src/main/project-files';
import { ProjectManager } from '../src/main/project-manager';
import { SemanticIndexService } from '../src/main/semantic-index-service';
import { SettingsStore } from '../src/main/settings-store';
import { VectorSearchClient } from '../src/main/vector-search-client';
import type {
  EmbeddingsAvailability,
  EmbeddingsHardwareCheck,
  ProjectChangeEvent,
  ProjectSnapshot,
} from '../src/shared/ipc';

const passingHardware: EmbeddingsHardwareCheck = {
  supported: true,
  meetsFloor: true,
  platform: 'linux/x64',
  totalMemoryBytes: 16 * 1024 ** 3,
  cpuCores: 8,
  hasSimd: true,
  toolsDiskFreeBytes: 20 * 1024 ** 3,
  projectDiskFreeBytes: 20 * 1024 ** 3,
  downloadBytes: 333_152_354,
  reasons: [],
};

function makeSource(
  id: string,
  overrides: Partial<SourceItem> = {},
): SourceItem {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id,
    citekey: id,
    type: 'article',
    title: `Source ${id}`,
    authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
    year: '2025',
    abstract: `Default abstract for ${id}.`,
    tags: [],
    collectionIds: [],
    highlights: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

import { noscoDocument, noscoIndex } from './fixtures/nosco-v2';

function makePdfIndex(
  sha256: string,
  paragraphs: Array<{ section: string; text: string; page: number }>,
  abstractText?: string,
): SemanticPdfIndex {
  const pageCount = Math.max(
    1,
    ...paragraphs.map((paragraph) => paragraph.page),
  );
  return noscoIndex(
    sha256,
    noscoDocument(pageCount, {
      header: {
        schema_version: 2,
        title: 'Test Paper',
        ...(abstractText ? { abstract_text: abstractText } : {}),
      },
      body: paragraphs.map((p, i) => ({
        title: p.section,
        number: String(i + 1),
        elements: [
          {
            Paragraph: {
              text: p.text,
              bboxes: [{ page: p.page, x: 0, y: 0, width: 100, height: 20 }],
            },
          },
        ],
      })),
    }),
  );
}

function makeSnapshot(
  projectId: string,
  path: string,
  sources: SourceItem[],
): ProjectSnapshot {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    path,
    project: {
      meta: {
        id: projectId,
        name: projectId,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources,
    },
    notes: [],
    typstFiles: [],
    typstAssets: [],
    typstFolders: [],
  };
}

class FakeProjectManager {
  private listeners = new Set<{
    onProjectChange?: (
      event: ProjectChangeEvent,
      updatedPdfHashes?: ReadonlySet<string>,
    ) => void;
  }>();
  active: { projectId: string; path: string; sources: SourceItem[] } | null =
    null;

  addListener(listener: {
    onProjectChange?: (
      event: ProjectChangeEvent,
      updatedPdfHashes?: ReadonlySet<string>,
    ) => void;
  }): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getActiveProjectLocation() {
    return this.active
      ? { projectId: this.active.projectId, path: this.active.path }
      : null;
  }

  async getActiveProjectContext() {
    return this.active
      ? {
          projectId: this.active.projectId,
          path: this.active.path,
          sources: structuredClone(this.active.sources),
        }
      : null;
  }

  private revision = 0;

  emitOpen(
    projectId: string,
    path: string,
    sources: SourceItem[],
    updatedPdfHashes?: ReadonlySet<string>,
  ) {
    const previous = this.active;
    const sameProject =
      previous?.projectId === projectId && previous.path === path;
    this.active = { projectId, path, sources: structuredClone(sources) };
    const event: ProjectChangeEvent = {
      projectId,
      activeProjectId: projectId,
      revision: ++this.revision,
      kind: sameProject ? 'delta' : 'activated',
      ...(sameProject
        ? {
            upsertedSources: structuredClone(sources),
            deletedSourceIds: previous.sources
              .filter((old) => !sources.some(({ id }) => old.id === id))
              .map(({ id }) => id),
          }
        : {
            snapshot: makeSnapshot(projectId, path, structuredClone(sources)),
          }),
    };
    for (const listener of this.listeners) {
      listener.onProjectChange?.(event, updatedPdfHashes);
    }
  }

  emitClose() {
    const projectId = this.active?.projectId;
    this.active = null;
    if (!projectId) return;
    const event: ProjectChangeEvent = {
      projectId,
      kind: 'closed',
      revision: ++this.revision,
      activeProjectId: null,
      snapshot: null,
    };
    for (const listener of this.listeners) {
      listener.onProjectChange?.(event);
    }
  }
}

/** Deterministic keyword-based 768d mock embedder matching EmbeddingGemma's cosine scale. */
function makeKeywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(768).fill(0.001);
  // Shared baseline axis models EmbeddingGemma's anisotropic cone (~0.26–0.51 unrelated, ~0.76+ multi-topic match).
  vec[10] = 6;
  const axes: Array<[RegExp, number]> = [
    [/neural|transformer|attention/, 0],
    [/glacier|climate|ice|arctic/, 1],
    [/enzyme|protein|catalys/, 2],
    [/quantum|entangle|qubit/, 3],
    [/updated|revised|reparse/, 4],
  ];
  for (const [pattern, index] of axes) {
    if (pattern.test(lower)) vec[index] = 10;
  }
  return vec;
}

function makeMockRuntime(
  overrides: Partial<EmbeddingIndexServiceOptions['runtime']> = {},
) {
  const calls = {
    probe: 0,
    embed: [] as string[][],
    countTokens: 0,
    stop: 0,
    dispose: 0,
  };
  const runtime: EmbeddingIndexServiceOptions['runtime'] = {
    async probe() {
      calls.probe++;
      return {
        ok: true as const,
        backend: 'cpu' as const,
        latencyMs: 12,
        dimensions: 768,
      };
    },
    async embed(inputs, opts) {
      opts?.signal?.throwIfAborted();
      calls.embed.push([...inputs]);
      return inputs.map((text) => makeKeywordVector(text));
    },
    async countTokens(text, opts) {
      opts?.signal?.throwIfAborted();
      calls.countTokens++;
      return Math.ceil(text.length / 3);
    },
    async stop() {
      calls.stop++;
    },
    async dispose() {
      calls.dispose++;
    },
    ...overrides,
  };
  return { runtime, calls };
}

async function indexedEmbeddingProject() {
  const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-review-fixes-'));
  const projectDir = join(dir, 'proj-r');
  await mkdir(projectDir, { recursive: true });
  const settings = new SettingsStore(dir);
  await settings.update({ embeddingsEnabled: true });

  // The character estimator splits this abstract while the mock tokenizer keeps it whole.
  const longAbstract = 'The evidence supports this finding. '.repeat(50).trim();
  const source = makeSource('s-long', {
    title: 'Long Abstract Paper',
    abstract: longAbstract,
  });

  const wordTokenizer = (text: string) =>
    text.trim().split(/\s+/).filter(Boolean).length + 4;
  const calls = { tokens: 0, embed: 0 };
  const { runtime } = makeMockRuntime({
    async countTokens(text) {
      calls.tokens++;
      return wordTokenizer(text);
    },
    async embed(inputs, opts) {
      opts?.signal?.throwIfAborted();
      calls.embed++;
      for (const text of inputs) {
        if (wordTokenizer(text) > 512) {
          throw new Error('Embedding server returned HTTP 500');
        }
      }
      return inputs.map((text) => makeKeywordVector(text));
    },
  });

  const projects = new FakeProjectManager();
  const crashListeners = new Set<(error: Error) => void>();
  const innerWorker = new VectorSearchClient();
  const hooks: {
    afterSetSource?: () => void;
    afterSearch?: () => Promise<void>;
  } = {};
  const wrappedWorker = {
    async setSource(payload: Parameters<VectorSearchClient['setSource']>[0]) {
      await innerWorker.setSource(payload);
      hooks.afterSetSource?.();
    },
    removeSource: (id: string) => innerWorker.removeSource(id),
    search: async (
      query: Parameters<VectorSearchClient['search']>[0],
      signal?: AbortSignal,
    ) => {
      const hits = await innerWorker.search(query, signal);
      await hooks.afterSearch?.();
      return hits;
    },
    reset: () => innerWorker.reset(),
    dispose: () => innerWorker.dispose(),
    onCrash: (listener: (error: Error) => void) => {
      crashListeners.add(listener);
      return () => crashListeners.delete(listener);
    },
  };

  const service = new EmbeddingIndexService({
    projects,
    settings,
    toolchains: {
      getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
      getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
    },
    runtime,
    worker: wrappedWorker,
    readCachedPdfIndex: async () => null,
    userDataDir: dir,
    checkHardware: async () => passingHardware,
  });

  function reopen() {
    projects.emitClose();
    projects.emitOpen('proj-r', projectDir, [source]);
  }

  async function dispose() {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }

  projects.emitOpen('proj-r', projectDir, [source]);
  await service.whenIdle();
  return {
    service,
    worker: innerWorker,
    calls,
    hooks,
    source,
    projects,
    projectDir,
    reopen,
    dispose,
    crash: async () => {
      await innerWorker.reset();
      for (const listener of crashListeners)
        listener(new Error('Simulated worker crash'));
    },
  };
}

describe('EmbeddingIndexService', () => {
  test('warm cache loads shards into worker without spawning runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-warm-'));
    const projectDir = join(dir, 'proj-a');
    await mkdir(projectDir, { recursive: true });
    const settings = new SettingsStore(dir);
    await settings.update({ embeddingsEnabled: true });

    const source = makeSource('s1', {
      title: 'Attention Mechanisms',
      abstract: 'Transformer models rely on self-attention over sequences.',
    });
    const passages = await buildSourceEmbeddingPassages(source, null);
    const fp = computeEmbeddingFingerprint(passages);
    const vec = new Float32Array(EMBEDDING_DIMENSION);
    vec[0] = 1;
    await writeShard(
      projectDir,
      fp,
      defaultEmbeddingRecipe,
      passages.map((p) => p.passageKey),
      vec,
    );
    await writeManifest(projectDir, {
      [source.id]: {
        fingerprint: fp,
        updatedAt: '2026-01-01T00:00:00.000Z',
        passages: passages.map((p, row) => ({
          row,
          passageKey: p.passageKey,
          lexicalIds: p.lexicalIds,
          zone: p.zone,
          title: p.title,
          section: p.section,
          page: p.page,
          snippet: p.snippet,
        })),
      },
    });

    const projects = new FakeProjectManager();
    const { runtime, calls } = makeMockRuntime();
    const worker = new VectorSearchClient();
    const service = new EmbeddingIndexService({
      projects,
      settings,
      toolchains: {
        getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
        getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
      },
      runtime,
      worker,
      readCachedPdfIndex: async () => null,
      userDataDir: dir,
      checkHardware: async () => passingHardware,
    });

    try {
      projects.emitOpen('proj-a', projectDir, [source]);
      await service.whenIdle();

      // Zero runtime calls during warm cache load!
      expect(calls.probe).toBe(0);
      expect(calls.countTokens).toBe(0);
      expect(calls.embed).toHaveLength(0);
      expect(await worker.stats()).toEqual({
        totalSources: 1,
        totalPassages: 1,
      });

      // Foreground search queries worker directly after embedding query.
      const hits = await service.searchVectors({
        requestId: 'q1',
        query: 'neural transformer attention',
      });
      expect(hits).toHaveLength(1);
      expect(hits[0].sourceId).toBe('s1');
      expect(hits[0].id).toStartWith('vec:s1:');
      expect(calls.embed).toHaveLength(1);
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('incremental indexing and cross-project copied shard reuse skip re-embedding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-copy-'));
    const projectA = join(dir, 'proj-a');
    const projectB = join(dir, 'proj-b');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    const settings = new SettingsStore(dir);
    await settings.update({ embeddingsEnabled: true });

    const sha = 'a'.repeat(64);
    const pdfIndex = makePdfIndex(sha, [
      {
        section: 'Methods',
        text: 'Glacier mass balance measurements across Arctic basins.',
        page: 3,
      },
    ]);
    const sourceA = makeSource('s-a', {
      title: 'Arctic Ice Sheet Study',
      abstract: 'Climate warming accelerates glacier retreat.',
      attachment: { kind: 'pdf', path: 'sources/ice.pdf', sha256: sha },
    });

    const projects = new FakeProjectManager();
    const { runtime, calls } = makeMockRuntime();
    const worker = new VectorSearchClient();
    const service = new EmbeddingIndexService({
      projects,
      settings,
      toolchains: {
        getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
        getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
      },
      runtime,
      worker,
      readCachedPdfIndex: async (_root, hash) =>
        hash === sha ? pdfIndex : null,
      userDataDir: dir,
      checkHardware: async () => passingHardware,
    });

    try {
      // Cold index in Project A.
      projects.emitOpen('proj-a', projectA, [sourceA]);
      await service.whenIdle();
      expect(calls.embed.length).toBeGreaterThan(0);
      const manifestA = await readManifest(projectA);
      expect(manifestA['s-a']).toBeDefined();
      expect(
        await readShard(projectA, manifestA['s-a'].fingerprint),
      ).not.toBeNull();

      // Copy shard to Project B (without manifest entry, mirroring ProjectManager.copySourcesFromProject).
      const copied = await copySourceEmbeddingShard(
        projectA,
        projectB,
        's-a',
        sha,
      );
      expect(copied).toBe(true);
      expect(await readManifest(projectB)).toEqual({});

      // Open Project B with a new source ID for the same source content.
      const embedCallsBeforeB = calls.embed.length;
      const countCallsBeforeB = calls.countTokens;
      const sourceB = makeSource('s-b-copied', {
        title: sourceA.title,
        abstract: sourceA.abstract,
        attachment: sourceA.attachment,
      });
      projects.emitOpen('proj-b', projectB, [sourceB]);
      await service.whenIdle();

      // Zero new inference or tokenize calls — reused copied shard!
      expect(calls.embed.length).toBe(embedCallsBeforeB);
      expect(calls.countTokens).toBe(countCallsBeforeB);
      const manifestB = await readManifest(projectB);
      expect(manifestB['s-b-copied']?.fingerprint).toBe(
        manifestA['s-a'].fingerprint,
      );

      const hits = await service.searchVectors({
        requestId: 'q-b',
        query: 'arctic glacier ice',
      });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].sourceId).toBe('s-b-copied');
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('suppresses stale rows on title edit, abstract edit, PDF reparse, deletion, and project switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-stale-'));
    const projectA = join(dir, 'proj-a');
    const projectB = join(dir, 'proj-b');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    const settings = new SettingsStore(dir);
    await settings.update({ embeddingsEnabled: true });

    const sha = 'b'.repeat(64);
    let currentPdfIndex = makePdfIndex(sha, [
      {
        section: 'Intro',
        text: 'Enzyme catalysis lowers activation energy.',
        page: 1,
      },
    ]);

    const projects = new FakeProjectManager();
    let gateEmbed: (() => void) | undefined;
    let embedBlockedResolve: (() => void) | undefined;
    let embedBlockedPromise: Promise<void> | undefined;
    let blockNextEmbed = false;
    const { runtime } = makeMockRuntime({
      async embed(inputs, opts) {
        opts?.signal?.throwIfAborted();
        if (blockNextEmbed) {
          blockNextEmbed = false;
          await new Promise<void>((resolve, reject) => {
            gateEmbed = resolve;
            embedBlockedResolve?.();
            opts?.signal?.addEventListener(
              'abort',
              () => reject(opts.signal?.reason),
              { once: true },
            );
          });
        }
        return inputs.map((text) => makeKeywordVector(text));
      },
    });
    const worker = new VectorSearchClient();
    const service = new EmbeddingIndexService({
      projects,
      settings,
      toolchains: {
        getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
        getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
      },
      runtime,
      worker,
      readCachedPdfIndex: async (_root, hash) =>
        hash === sha ? currentPdfIndex : null,
      userDataDir: dir,
      checkHardware: async () => passingHardware,
    });

    try {
      const s1 = makeSource('s1', {
        title: 'Enzyme Dynamics',
        abstract: 'Enzyme catalysis study.',
        attachment: { kind: 'pdf', path: 'sources/enzyme.pdf', sha256: sha },
      });
      projects.emitOpen('proj-a', projectA, [s1]);
      await service.whenIdle();

      let hits = await service.searchVectors({
        requestId: 'q1',
        query: 'enzyme catalysis',
      });
      expect(hits.some((h) => h.sourceId === 's1')).toBe(true);

      // 1. Title edit immediately suppresses stale rows while re-embedding is blocked.
      blockNextEmbed = true;
      embedBlockedPromise = new Promise<void>((resolve) => {
        embedBlockedResolve = resolve;
      });
      const s1TitleEdited = { ...s1, title: 'Quantum Systems' };
      projects.emitOpen('proj-a', projectA, [s1TitleEdited]);
      await embedBlockedPromise;
      // While re-embed is in flight, old enzyme rows are already suppressed!
      expect(
        await service.searchVectors({
          requestId: 'q2',
          query: 'enzyme catalysis',
        }),
      ).toEqual([]);
      gateEmbed?.();
      await service.whenIdle();
      hits = await service.searchVectors({
        requestId: 'q3',
        query: 'quantum qubit',
      });
      expect(hits[0]?.title).toBe('Quantum Systems');

      // 2. Abstract edit updates indexed text.
      const s1AbstractEdited = {
        ...s1TitleEdited,
        abstract: 'Glacier climate ice study.',
      };
      projects.emitOpen('proj-a', projectA, [s1AbstractEdited]);
      await service.whenIdle();
      hits = await service.searchVectors({
        requestId: 'q4',
        query: 'glacier climate',
      });
      expect(hits.some((h) => h.zone === 'abstract')).toBe(true);

      // 3. PDF reparse via onPdfIndexUpdated immediately removes stale PDF rows and re-indexes.
      currentPdfIndex = makePdfIndex(sha, [
        {
          section: 'Updated Results',
          text: 'Updated revised neural transformer architecture.',
          page: 2,
        },
      ]);
      service.onPdfIndexUpdated('proj-a', 's1');
      await service.whenIdle();
      hits = await service.searchVectors({
        requestId: 'q5',
        query: 'updated revised neural',
      });
      expect(hits.some((h) => h.section === 'Updated Results')).toBe(true);

      // 4. Source deletion removes rows immediately from worker & manifest.
      projects.emitOpen('proj-a', projectA, []);
      await service.whenIdle();
      expect(await worker.stats()).toEqual({
        totalSources: 0,
        totalPassages: 0,
      });
      expect(await readManifest(projectA)).toEqual({});

      // 5. Project switch clears old project rows completely.
      projects.emitOpen('proj-a', projectA, [s1AbstractEdited]);
      await service.whenIdle();
      expect((await worker.stats()).totalSources).toBe(1);

      projects.emitOpen('proj-b', projectB, []);
      await service.whenIdle();
      expect(await worker.stats()).toEqual({
        totalSources: 0,
        totalPassages: 0,
      });
      expect(
        await service.searchVectors({
          requestId: 'q6',
          query: 'glacier climate',
        }),
      ).toEqual([]);

      // Close project resets cleanly.
      projects.emitClose();
      await service.whenIdle();
      expect(await worker.stats()).toEqual({
        totalSources: 0,
        totalPassages: 0,
      });
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('prioritizes foreground search, cancels superseded queries, and skips non-embedding zones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-prio-'));
    const projectDir = join(dir, 'proj-p');
    await mkdir(projectDir, { recursive: true });
    const settings = new SettingsStore(dir);
    await settings.update({ embeddingsEnabled: true });

    const events: string[] = [];
    let releaseFirstBatch: (() => void) | undefined;
    let firstBatchStartedResolve: (() => void) | undefined;
    const firstBatchStarted = new Promise<void>((resolve) => {
      firstBatchStartedResolve = resolve;
    });

    const sha = 'c'.repeat(64);
    const pdfIndex = makePdfIndex(
      sha,
      Array.from({ length: 6 }, (_, i) => ({
        section: `Section ${i + 1}`,
        text: `Neural transformer paragraph ${i + 1}.`,
        page: i + 1,
      })),
    );
    const s1 = makeSource('s1', {
      title: 'Seed Source',
      abstract: 'Neural transformer seed.',
    });
    const s2 = makeSource('s2', {
      title: 'Multi-Batch Source',
      abstract: 'Neural transformer overview.',
      attachment: { kind: 'pdf', path: 'sources/multi.pdf', sha256: sha },
    });

    let blockBatchOnce = false;
    let queryHoldResolve: (() => void) | undefined;
    let holdQuery = false;
    const { runtime } = makeMockRuntime({
      async embed(inputs, opts) {
        opts?.signal?.throwIfAborted();
        const isQuery = inputs[0]?.startsWith('task: search result');
        if (isQuery) {
          events.push(`query:${inputs[0]}`);
          if (holdQuery) {
            await new Promise<void>((resolve, reject) => {
              queryHoldResolve = resolve;
              opts?.signal?.addEventListener(
                'abort',
                () => reject(opts.signal?.reason),
                { once: true },
              );
            });
          }
          return inputs.map((text) => makeKeywordVector(text));
        }
        events.push(`batch:${inputs.length}`);
        if (blockBatchOnce) {
          blockBatchOnce = false;
          firstBatchStartedResolve?.();
          await new Promise<void>((resolve, reject) => {
            releaseFirstBatch = resolve;
            opts?.signal?.addEventListener(
              'abort',
              () => reject(opts.signal?.reason),
              { once: true },
            );
          });
        }
        return inputs.map((text) => makeKeywordVector(text));
      },
    });

    const projects = new FakeProjectManager();
    const worker = new VectorSearchClient();
    const service = new EmbeddingIndexService({
      projects,
      settings,
      toolchains: {
        getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
        getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
      },
      runtime,
      worker,
      readCachedPdfIndex: async (_root, hash) =>
        hash === sha ? pdfIndex : null,
      userDataDir: dir,
      checkHardware: async () => passingHardware,
      batchSize: 2,
    });

    try {
      // Index s1 first so worker has passages.
      projects.emitOpen('proj-p', projectDir, [s1]);
      await service.whenIdle();
      events.length = 0;

      // Non-embedding zones short-circuit with zero runtime calls.
      expect(
        await service.searchVectors({
          requestId: 'z-ref',
          query: 'neural',
          zones: ['reference', 'note', 'highlight'],
        }),
      ).toEqual([]);
      expect(events).toHaveLength(0);

      // Add s2 (7 passages -> multiple batches of 2). Pause inside batch 1.
      blockBatchOnce = true;
      projects.emitOpen('proj-p', projectDir, [s1, s2]);
      await firstBatchStarted;

      // Launch foreground query while batch 1 is running: it should jump ahead of batch 2!
      const fgPromise = service.searchVectors({
        requestId: 'fg-1',
        query: 'neural transformer',
      });
      releaseFirstBatch?.();
      const fgHits = await fgPromise;
      expect(fgHits.length).toBeGreaterThan(0);
      await service.whenIdle();

      // Verify foreground query ran BEFORE the remaining background batches finished.
      const queryIndex = events.findIndex((e) => e.startsWith('query:'));
      const lastBatchIndex = events.findLastIndex((e) =>
        e.startsWith('batch:'),
      );
      expect(queryIndex).toBeGreaterThan(0);
      expect(queryIndex).toBeLessThan(lastBatchIndex);

      // Superseded search and explicit cancelVectorSearch both resolve cleanly to [].
      holdQuery = true;
      const reqA = service.searchVectors({
        requestId: 'req-a',
        query: 'neural',
      });
      const reqB = service.searchVectors({
        requestId: 'req-b',
        query: 'neural',
      });
      expect(await reqA).toEqual([]);
      service.cancelVectorSearch('req-b');
      expect(await reqB).toEqual([]);
      holdQuery = false;
      queryHoldResolve?.();
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('degrades gracefully on runtime failure, hardware floor failure, and uninstall', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-degrade-'));
    const projectDir = join(dir, 'proj-d');
    await mkdir(projectDir, { recursive: true });
    const settings = new SettingsStore(dir);
    const projects = new FakeProjectManager();
    const statuses: EmbeddingsAvailability[] = [];

    let binaryInstalled = true;
    let failEmbed = false;
    const { runtime, calls } = makeMockRuntime({
      async embed(inputs, opts) {
        if (failEmbed) throw new Error('llama-server crashed (SIGSEGV)');
        opts?.signal?.throwIfAborted();
        return inputs.map((text) => makeKeywordVector(text));
      },
    });
    const worker = new VectorSearchClient();
    let hardware: EmbeddingsHardwareCheck = passingHardware;

    const service = new EmbeddingIndexService({
      projects,
      settings,
      toolchains: {
        getInstalledEmbeddingsServerBinary: async () =>
          binaryInstalled ? '/bin/llama-server' : undefined,
        getInstalledEmbeddingsModel: async () =>
          binaryInstalled ? '/models/gemma.gguf' : undefined,
      },
      runtime,
      worker,
      readCachedPdfIndex: async () => null,
      userDataDir: dir,
      checkHardware: async () => hardware,
      onStatusUpdated: (status) => statuses.push(status),
    });

    try {
      const s1 = makeSource('s1', {
        title: 'Quantum Paper',
        abstract: 'Quantum entanglement measurements.',
      });
      projects.emitOpen('proj-d', projectDir, [s1]);

      // Disabled by default -> searchVectors returns [] without spawning runtime.
      expect(
        await service.searchVectors({ requestId: 'off', query: 'quantum' }),
      ).toEqual([]);
      expect(calls.probe).toBe(0);

      // Enable -> persists setting, probes once, indexes in background.
      const enabledStatus = await service.setEnabled(true);
      expect(enabledStatus.enabled).toBe(true);
      expect(enabledStatus.available).toBe(true);
      expect(enabledStatus.backend).toBe('cpu');
      expect((await settings.get()).embeddingsEnabled).toBe(true);
      await service.whenIdle();

      expect(
        (await service.searchVectors({ requestId: 'ok', query: 'quantum' }))
          .length,
      ).toBe(1);

      // Sidecar crash during foreground search never throws.
      failEmbed = true;
      expect(
        await service.searchVectors({ requestId: 'crash', query: 'quantum' }),
      ).toEqual([]);
      failEmbed = false;

      // Uninstall stops runtime, resets worker, disables setting, emits uninstalled status.
      binaryInstalled = false;
      await service.onUninstalled();
      expect((await settings.get()).embeddingsEnabled).toBeUndefined();
      expect(await worker.stats()).toEqual({
        totalSources: 0,
        totalPassages: 0,
      });
      expect(calls.stop).toBeGreaterThan(0);
      expect(statuses.at(-1)?.installed).toBe(false);
      expect(
        await service.searchVectors({
          requestId: 'after-uninstall',
          query: 'quantum',
        }),
      ).toEqual([]);

      // Hardware floor failure surfaces cleanly in checkAvailability and never probes or enables.
      binaryInstalled = true;
      hardware = {
        ...passingHardware,
        meetsFloor: false,
        reasons: ['Requires 7.25 GiB of usable RAM'],
      };
      const probesBeforeFloor = calls.probe;
      const lowRam = await service.checkAvailability({ runProbe: true });
      expect(lowRam.available).toBe(false);
      expect(lowRam.hardware.meetsFloor).toBe(false);
      expect(lowRam.error).toBe('Requires 7.25 GiB of usable RAM');
      expect(calls.probe).toBe(probesBeforeFloor);

      const blockedEnable = await service.setEnabled(true);
      expect(blockedEnable.enabled).toBe(false);
      expect(blockedEnable.available).toBe(false);
      expect((await settings.get()).embeddingsEnabled).toBeUndefined();
      expect(calls.probe).toBe(probesBeforeFloor);
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('reuses inputDigest cache when tokenizer and estimator chunk differently', async () => {
    const project = await indexedEmbeddingProject();
    try {
      expect(
        await buildSourceEmbeddingPassages(project.source, null),
      ).toHaveLength(2);
      expect((await project.worker.stats()).totalPassages).toBe(1);
      const before = { ...project.calls };
      project.reopen();
      await project.service.whenIdle();
      expect(project.calls).toEqual(before);
      expect((await project.worker.stats()).totalPassages).toBe(1);
    } finally {
      await project.dispose();
    }
  });

  test('fits oversized pasted queries to the runtime token budget', async () => {
    const project = await indexedEmbeddingProject();
    try {
      const hits = await project.service.searchVectors({
        requestId: 'huge-query',
        query: 'evidence '.repeat(650),
      });
      expect(hits).toHaveLength(1);
    } finally {
      await project.dispose();
    }
  });

  test('republishes cached vectors after a worker crash', async () => {
    const project = await indexedEmbeddingProject();
    try {
      const before = { ...project.calls };
      await project.crash();
      await project.service.whenIdle();
      expect(project.calls).toEqual(before);
      expect((await project.worker.stats()).totalPassages).toBe(1);
    } finally {
      await project.dispose();
    }
  });

  test('suppresses hits from sources edited during an in-flight worker query', async () => {
    const project = await indexedEmbeddingProject();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    project.hooks.afterSearch = () => {
      started.resolve();
      return release.promise;
    };
    try {
      const search = project.service.searchVectors({
        requestId: 'edited-source',
        query: 'evidence finding',
      });
      await started.promise;
      project.projects.emitOpen('proj-r', project.projectDir, [
        { ...project.source, abstract: 'Revised' },
      ]);
      release.resolve();
      expect(await search).toEqual([]);
      await project.service.whenIdle();
    } finally {
      release.resolve();
      await project.dispose();
    }
  });

  test('drains sources queued during final pruning', async () => {
    const project = await indexedEmbeddingProject();
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    project.hooks.afterSetSource = () => {
      project.hooks.afterSetSource = undefined;
      void withProjectEmbeddingCacheLock(project.projectDir, async () => {
        blocked.resolve();
        await release.promise;
      });
    };
    try {
      project.reopen();
      await blocked.promise;
      // Search waits for warm publication and completes while pruning waits for the lock.
      expect(
        await project.service.searchVectors({
          requestId: 'during-prune',
          query: 'evidence',
        }),
      ).toHaveLength(1);
      project.projects.emitOpen('proj-r', project.projectDir, [
        project.source,
        makeSource('added'),
      ]);
      release.resolve();
      await project.service.whenIdle();
      expect((await project.worker.stats()).totalSources).toBe(2);
    } finally {
      release.resolve();
      await project.dispose();
    }
  });

  const realBinary = '/tmp/ziegel-phase0/llama/llama-b12655/llama-server';
  const realModel = '/tmp/ziegel-phase0/embeddinggemma-2-Q8_0.gguf';

  test.skipIf(!existsSync(realBinary) || !existsSync(realModel))(
    'end-to-end EmbeddingGemma 2 paraphrase search finds target PDF passage',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ziegel-emb-e2e-'));
      const projectDir = join(dir, 'proj-e2e');
      await mkdir(projectDir, { recursive: true });
      const settings = new SettingsStore(dir);
      const projects = new FakeProjectManager();
      const sha1 = '1'.repeat(64);
      const sha2 = '2'.repeat(64);

      const pdf1 = makePdfIndex(sha1, [
        {
          section: 'Architecture',
          text: 'The decoder attends over encoder states using scaled dot-product attention so distant tokens exchange information directly without recurrence.',
          page: 4,
        },
      ]);
      const pdf2 = makePdfIndex(sha2, [
        {
          section: 'Field Observations',
          text: 'Alpine glaciers lost twenty percent of their mass over the last decade as summer freezing altitudes rose sharply.',
          page: 2,
        },
      ]);

      const s1 = makeSource('src-transformers', {
        title: 'Sequence Modeling Without Recurrence',
        abstract: 'Neural sequence transduction using self-attention layers.',
        attachment: {
          kind: 'pdf',
          path: 'sources/transformers.pdf',
          sha256: sha1,
        },
      });
      const s2 = makeSource('src-glaciers', {
        title: 'Mountain Ice Retreat',
        abstract: 'Long-term mass balance of high-altitude ice fields.',
        attachment: {
          kind: 'pdf',
          path: 'sources/glaciers.pdf',
          sha256: sha2,
        },
      });

      const runtime = new LlamaEmbeddingsRuntime({
        getBinaryPath: () => realBinary,
        getModelPath: () => realModel,
      });
      const worker = new VectorSearchClient();
      const service = new EmbeddingIndexService({
        projects,
        settings,
        toolchains: {
          getInstalledEmbeddingsServerBinary: async () => realBinary,
          getInstalledEmbeddingsModel: async () => realModel,
        },
        runtime,
        worker,
        readCachedPdfIndex: async (_root, sha) =>
          sha === sha1 ? pdf1 : sha === sha2 ? pdf2 : null,
        userDataDir: dir,
        checkHardware: async () => passingHardware,
      });

      try {
        projects.emitOpen('proj-e2e', projectDir, [s1, s2]);
        const status = await service.setEnabled(true);
        expect(status.available).toBe(true);
        expect(status.backend).toBe('cpu');
        await service.whenIdle();

        // Paraphrase query with almost no lexical overlap against pdf2!
        const hits = await service.searchVectors({
          requestId: 'e2e-paraphrase',
          query: 'shrinking frozen rivers in warming mountains',
          limit: 5,
        });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0].sourceId).toBe('src-glaciers');
        expect(hits[0].page).toBe(2);
        expect(hits.every((hit) => hit.sourceId === 'src-glaciers')).toBe(true);
      } finally {
        await service.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    },
    60000,
  );
});

test('standalone note edits perform no source comparisons, unrelated note stats, or reindex jobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ziegel-note-command-scope-'));
  const manager = new ProjectManager({ registryDir: join(root, 'registry') });
  const semantic = new SemanticIndexService(manager, new NoscoService());
  const { runtime } = makeMockRuntime();
  const settings = new SettingsStore(join(root, 'settings'));
  const service = new EmbeddingIndexService({
    projects: manager,
    settings,
    toolchains: {
      getInstalledEmbeddingsServerBinary: async () => '/bin/llama-server',
      getInstalledEmbeddingsModel: async () => '/models/gemma.gguf',
    },
    runtime,
    worker: new VectorSearchClient(),
    readCachedPdfIndex: async () => null,
    userDataDir: root,
    checkHardware: async () => passingHardware,
  });
  try {
    await manager.createProject(join(root, 'project'), 'Note scope');
    await manager.createNote('notes/edited.md', '# Original');
    await manager.createNote('notes/unrelated.md', '# Unrelated');
    await manager.addSource({
      title: 'Unrelated source',
      abstract: 'Searchable abstract',
    });
    await semantic.search('searchable');
    await service.setEnabled(true);
    await service.whenIdle();

    // Observe reads of the existing source record, including implicit cloning
    // and field comparisons used by snapshot-based listeners.
    const project = (
      manager as unknown as { active: { data: { sources: SourceItem[] } } }
    ).active;
    const source = project.data.sources[0];
    const title = source.title;
    let sourceReads = 0;
    Object.defineProperty(source, 'title', {
      enumerable: true,
      get() {
        sourceReads++;
        return title;
      },
    });
    const notes = spyOn(projectFiles, 'fileInfo');
    const embeds = spyOn(runtime, 'embed');
    const semanticUpdates = spyOn(
      semantic as unknown as { updateSearchSource: () => void },
      'updateSearchSource',
    );
    const changes: ProjectChangeEvent[] = [];
    const stop = manager.addListener({
      onProjectChange: (event) => changes.push(event),
    });
    try {
      await manager.writeNote('notes/edited.md', '# Changed');
      await service.whenIdle();
      expect(sourceReads).toBe(0);
      expect(
        notes.mock.calls.filter(([path]) => path.endsWith('unrelated.md')),
      ).toHaveLength(0);
      expect(semanticUpdates).not.toHaveBeenCalled();
      expect(embeds).not.toHaveBeenCalled();
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        kind: 'delta',
        upsertedSources: [],
        deletedSourceIds: [],
        upsertedNotes: [{ path: 'notes/edited.md', title: 'Changed' }],
      });
      expect(changes[0].snapshot).toBeUndefined();
    } finally {
      stop();
      notes.mockRestore();
      embeds.mockRestore();
      semanticUpdates.mockRestore();
    }
  } finally {
    await service.dispose();
    await manager.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
