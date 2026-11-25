import { expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlamaEmbeddingsRuntime } from '../src/main/llama-embeddings-runtime';

const binary = '/tmp/ziegel-phase0/llama/llama-b12655/llama-server';
const model = '/tmp/ziegel-phase0/embeddinggemma-2-Q8_0.gguf';
test.skipIf(!existsSync(binary) || !existsSync(model))(
  'cached llama-server projects embeddings to 768 dimensions',
  async () => {
    const runtime = new LlamaEmbeddingsRuntime({
      getBinaryPath: () => binary,
      getModelPath: () => model,
    });
    try {
      expect(await runtime.probe()).toMatchObject({
        ok: true,
        dimensions: 768,
      });
      expect(await runtime.countTokens('a')).toBeLessThan(10);
    } finally {
      await runtime.dispose();
    }
  },
  40000,
);
test('authenticates, orders vectors, cancels requests and reaps idle or crashed servers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ziegel-llama-'));
  const script = join(dir, 'server.cjs');
  await writeFile(
    script,
    `const http=require('node:http');const arg=k=>process.argv[process.argv.indexOf(k)+1];
 http.createServer(async(req,res)=>{if(req.url==='/health')return res.end('{}');
 if(req.headers.authorization!=='Bearer '+arg('--api-key')){res.writeHead(401);return res.end()}
 let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
 if(body.input?.includes('wait'))return;
 res.end(JSON.stringify(body.input?{data:body.input.map((_,index)=>({index,embedding:Array(256).fill(index+1)})).reverse()}:{tokens:[9,8]}))
 }).listen(Number(arg('--port')),'127.0.0.1')`,
  );
  const children: ChildProcess[] = [];
  const runtime = new LlamaEmbeddingsRuntime({
    getBinaryPath: () => script,
    getModelPath: () => 'model',
    idleTimeoutMs: 100,
    spawnImpl: ((_bin, args, opts) => {
      const child = spawn('node', [script, ...args], opts);
      children.push(child);
      return child;
    }) as typeof spawn,
  });
  try {
    expect((await runtime.embed(['a', 'b'])).map((v) => v[0])).toEqual([1, 2]);
    expect(await runtime.countTokens('abc')).toBe(6);
    await expect(
      runtime.embed(['wait'], { signal: AbortSignal.timeout(20) }),
    ).rejects.toThrow();
    const first = children[0];
    await new Promise((resolve) => first.once('close', resolve));
    expect(first.signalCode).toBe('SIGTERM');
    expect((await runtime.probe()).ok).toBe(true);
    const second = children[1];
    const dead = new Promise((resolve) => second.once('close', resolve));
    second.kill('SIGKILL');
    await dead;
    expect((await runtime.probe()).ok).toBe(true);
  } finally {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
  expect(children.at(-1)?.signalCode).toBe('SIGTERM');
});
