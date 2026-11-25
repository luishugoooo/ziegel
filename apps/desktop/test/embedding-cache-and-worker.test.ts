import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeEmbeddingFingerprint,
  copySourceEmbeddingShard,
  defaultEmbeddingRecipe,
  pruneUnusedShards,
  readManifest,
  readShard,
  withProjectEmbeddingCacheLock,
  writeManifest,
  writeShard,
} from '../src/main/embedding-cache';
import {
  type VectorPassageMeta,
  VectorSearchClient,
} from '../src/main/vector-search-client';

test('fingerprinted shards copy independently of project mappings and recover from corruption', async () => {
  const a = await mkdtemp(join(tmpdir(), 'ziegel-a')),
    b = await mkdtemp(join(tmpdir(), 'ziegel-b'));
  try {
    const input = [{ formattedInput: 'title: title | text: abstract' }],
      fp = computeEmbeddingFingerprint(input);
    for (const s of [
      'title: edit | text: abstract',
      'title: title | text: edit',
      'title: title | text: nosco extraction',
    ])
      expect(computeEmbeddingFingerprint([{ formattedInput: s }])).not.toBe(fp);
    expect(
      computeEmbeddingFingerprint(input, {
        chunkerVersion: defaultEmbeddingRecipe.chunkerVersion + 1,
      }),
    ).not.toBe(fp);
    const v = new Float32Array(256).fill(1 / 16);
    await writeShard(a, fp, defaultEmbeddingRecipe, ['abstract:0'], v);
    await writeManifest(a, {
      s: { fingerprint: fp, pdfSha256: 'pdf', updatedAt: 'now', passages: [] },
    });
    expect(await copySourceEmbeddingShard(a, b, 'other', 'pdf')).toBe(true);
    expect((await readShard(b, fp))?.vectors).toEqual(v);
    expect(await readManifest(b)).toEqual({});
    await pruneUnusedShards(b, []);
    expect(await readShard(b, fp)).toBeNull();
    await writeFile(join(a, '.ziegel/cache/embeddings', `${fp}.mvec`), 'bad');
    expect(await readShard(a, fp)).toBeNull();
    await writeFile(join(a, '.ziegel/cache/embeddings/manifest.json'), '{');
    expect(await readManifest(a)).toEqual({});
  } finally {
    await Promise.all(
      [a, b].map((p) => rm(p, { recursive: true, force: true })),
    );
  }
});
test('a destination manifest transaction, copy, and prune retain both sources', async () => {
  const from = await mkdtemp(join(tmpdir(), 'ziegel-copy-from-'));
  const to = await mkdtemp(join(tmpdir(), 'ziegel-copy-to-'));
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const vectors = new Float32Array(defaultEmbeddingRecipe.dim).fill(1 / 16);
    const entry = (sourceId: string) => ({
      fingerprint: computeEmbeddingFingerprint([{ formattedInput: sourceId }]),
      passages: [
        {
          row: 0,
          passageKey: 'abstract:0',
          lexicalIds: [`${sourceId}:abstract`],
          zone: 'abstract' as const,
          title: sourceId,
          snippet: sourceId,
        },
      ],
      updatedAt: 'now',
    });
    const original = entry('original');
    const local = entry('local');
    await writeShard(
      from,
      original.fingerprint,
      defaultEmbeddingRecipe,
      ['abstract:0'],
      vectors,
    );
    await writeShard(
      to,
      local.fingerprint,
      defaultEmbeddingRecipe,
      ['abstract:0'],
      vectors,
    );
    await writeManifest(from, { original });
    await writeManifest(to, {});

    const write = withProjectEmbeddingCacheLock(to, async () => {
      const manifest = await readManifest(to);
      writing.resolve();
      await release.promise;
      await writeFile(
        join(to, '.ziegel/cache/embeddings/manifest.json'),
        JSON.stringify({ ...manifest, local }),
      );
    });
    await writing.promise;
    const copy = copySourceEmbeddingShard(
      from,
      to,
      'original',
      undefined,
      'copied',
    );
    // Wait for the source-side transaction so the copy can join the destination queue.
    await withProjectEmbeddingCacheLock(from, () => {});
    const prune = pruneUnusedShards(to);
    release.resolve();
    const [, copied] = await Promise.all([write, copy, prune]);
    expect(copied).toBe(true);

    const manifest = await readManifest(to);
    expect(manifest.local?.fingerprint).toBe(local.fingerprint);
    expect(manifest.copied?.fingerprint).toBe(original.fingerprint);
    expect(manifest.copied?.passages[0].lexicalIds).toEqual([
      'copied:abstract',
    ]);
    await pruneUnusedShards(to);
    expect(await readShard(to, local.fingerprint)).not.toBeNull();
    expect(await readShard(to, original.fingerprint)).not.toBeNull();
  } finally {
    release.resolve();
    await Promise.all(
      [from, to].map((root) => rm(root, { recursive: true, force: true })),
    );
  }
});

const meta = (
  id: string,
  zone: VectorPassageMeta['zone'] = 'body',
): VectorPassageMeta => ({
  id,
  sourceId: 's',
  zone,
  title: 't',
  snippet: '',
  lexicalIds: [id],
});
test('worker filters before ranking and replaces stale rows', async () => {
  const c = new VectorSearchClient(),
    queryVector = Float32Array.of(1, 0);
  try {
    await c.setSource({
      sourceId: 's',
      dim: 2,
      vectors: Float32Array.of(1, 0, 0, 1),
      passages: [meta('old'), meta('caption', 'caption')],
    });
    expect(
      (await c.search({ queryVector, zones: ['caption'], limit: 1 }))[0].id,
    ).toBe('caption');
    for (const clear of ['remove', 'empty', 'reset']) {
      await c.setSource({
        sourceId: 's',
        dim: 2,
        vectors: queryVector,
        passages: [meta('new')],
      });
      expect(
        (await c.search({ queryVector, limit: 3 })).map((h) => h.id),
      ).toEqual(['new']);
      if (clear === 'reset') await c.reset();
      else if (clear === 'empty')
        await c.setSource({
          sourceId: 's',
          dim: 2,
          vectors: new Float32Array(),
          passages: [],
        });
      else await c.removeSource('s');
      expect(await c.stats()).toEqual({ totalSources: 0, totalPassages: 0 });
    }
  } finally {
    await c.dispose();
  }
});
test('120k x 256 exact search leaves main loop responsive', async () => {
  const c = new VectorSearchClient(),
    n = 120000,
    dim = 256,
    vectors = new Float32Array(n * dim),
    queryVector = new Float32Array(dim);
  queryVector[0] = 1;
  for (let i = 0; i < n; i++) vectors[i * dim + (i === n - 1 ? 0 : 1)] = 1;
  try {
    await c.setSource({
      sourceId: 's',
      dim,
      vectors,
      passages: Array.from({ length: n }, (_, i) => meta(String(i))),
    });
    let ticks = 0;
    const start = performance.now(),
      timer = setInterval(() => ticks++, 1);
    try {
      const [hit] = await c.search({ queryVector, limit: 1 });
      const ms = performance.now() - start;
      expect(hit.id).toBe(String(n - 1));
      expect(hit.score).toBe(1);
      expect(ticks).toBeGreaterThan(0);
      expect(ms).toBeLessThan(2000);
      console.log(
        `120k × 256 search: ${ms.toFixed(1)} ms, ${ticks} timer ticks`,
      );
    } finally {
      clearInterval(timer);
    }
  } finally {
    await c.dispose();
  }
}, 20000);
