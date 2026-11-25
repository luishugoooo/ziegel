import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { cpus } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { EMBEDDING_DIMENSION, formatEmbeddingQuery } from '@ziegel/shared';

type PathProvider = () => string | undefined | Promise<string | undefined>;
interface Options {
  getBinaryPath: PathProvider;
  getModelPath: PathProvider;
  idleTimeoutMs?: number;
  startupTimeoutMs?: number;
  threads?: number;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
}
interface Session {
  url: string;
  key: string;
  child: ChildProcess;
  closed: Promise<void>;
  abort: AbortController;
}
async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  if (!address || typeof address === 'string')
    throw new Error('Failed to allocate local port');
  return address.port;
}
export class LlamaEmbeddingsRuntime {
  private session?: Session;
  private starting?: Promise<Session>;
  private stopping?: Promise<void>;
  private generation = 0;
  private disposed = false;
  private idle?: ReturnType<typeof setTimeout>;
  private active = 0;
  private readonly fetch: typeof fetch;
  constructor(private readonly options: Options) {
    this.fetch = options.fetchImpl ?? globalThis.fetch;
  }
  private async start(): Promise<Session> {
    const generation = this.generation;
    const [binary, model, port] = await Promise.all([
      this.options.getBinaryPath(),
      this.options.getModelPath(),
      reservePort(),
    ]);
    if (generation !== this.generation || !binary || !model)
      throw new Error('Embedding runtime unavailable');
    const key = randomBytes(32).toString('hex');
    const threads = String(
      this.options.threads ?? Math.max(1, Math.min(4, cpus().length)),
    );
    const child = (this.options.spawnImpl ?? spawn)(
      binary,
      [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--embeddings',
        '--api-key',
        key,
        '-m',
        model,
        '-c',
        '2048',
        '-ub',
        '512',
        '-b',
        '512',
        '-np',
        '1',
        '-t',
        threads,
        '-tb',
        threads,
      ],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4096);
    });
    const abort = new AbortController();
    const session: Session = {
      url: `http://127.0.0.1:${port}`,
      key,
      child,
      abort,
      closed: new Promise<void>((resolve) =>
        child.once('close', () => resolve()),
      ),
    };
    this.session = session;
    const ended = () => {
      abort.abort(
        new Error(
          `Embedding server exited. ${stderr.replaceAll(key, '[redacted]')}`,
        ),
      );
      if (this.session === session) this.session = undefined;
    };
    child.once('error', ended);
    child.once('exit', ended);
    const signal = AbortSignal.any([
      abort.signal,
      AbortSignal.timeout(this.options.startupTimeoutMs ?? 25000),
    ]);
    try {
      while (true) {
        signal.throwIfAborted();
        const response = await this.fetch(`${session.url}/health`, {
          signal,
          redirect: 'error',
        }).catch(() => undefined);
        await response?.body?.cancel();
        if (response?.status === 200) return session;
        await delay(50, undefined, { signal });
      }
    } catch (error) {
      await this.terminate(session);
      throw signal.reason ?? error;
    }
  }
  private async terminate(session: Session) {
    session.abort.abort();
    if (session.child.exitCode === null && session.child.signalCode === null) {
      session.child.kill('SIGTERM');
      const exited = await Promise.race([
        session.closed.then(() => true),
        delay(2000, false, { ref: false }),
      ]);
      if (!exited) session.child.kill('SIGKILL');
    }
    await session.closed;
  }
  stop() {
    clearTimeout(this.idle);
    if (this.stopping) return this.stopping;
    this.generation++;
    const session = this.session;
    this.session = undefined;
    this.stopping = Promise.allSettled([
      session && this.terminate(session),
      this.starting,
    ])
      .then(() => {})
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
  dispose() {
    this.disposed = true;
    return this.stop();
  }
  private async post(path: string, body: unknown, signal: AbortSignal) {
    this.active++;
    clearTimeout(this.idle);
    try {
      if (this.stopping) await this.stopping;
      signal.throwIfAborted();
      if (this.disposed) throw new Error('Runtime disposed');
      if (!this.session && !this.starting) {
        this.starting = this.start().finally(() => {
          this.starting = undefined;
        });
      }
      const startup = this.starting ?? this.session;
      if (!startup) throw new Error('Embedding runtime unavailable');
      const session = await new Promise<Session>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        Promise.resolve(startup)
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', cancel));
      });
      const response = await this.fetch(session.url + path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, session.abort.signal]),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Embedding server returned HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        throw new Error('Invalid embedding server response');
      return payload as Record<string, unknown>;
    } finally {
      if (--this.active === 0 && !this.disposed)
        this.idle = setTimeout(
          () => void this.stop(),
          this.options.idleTimeoutMs ?? 180000,
        );
      this.idle?.unref();
    }
  }
  async embed(
    inputs: string[],
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<number[][]> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60000);
    const { data } = await this.post(
      '/v1/embeddings',
      { input: inputs },
      options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    );
    if (!Array.isArray(data) || data.length !== inputs.length)
      throw new Error('Invalid embedding count');
    return data
      .sort((a, b) => a.index - b.index)
      .map(({ index, embedding }, i) => {
        if (
          index !== i ||
          !Array.isArray(embedding) ||
          embedding.length < EMBEDDING_DIMENSION ||
          !embedding.every(Number.isFinite)
        )
          throw new Error('Invalid embedding vector');
        return embedding;
      });
  }
  async countTokens(text: string, options: { signal?: AbortSignal } = {}) {
    try {
      const timeout = AbortSignal.timeout(30000);
      const { tokens } = await this.post(
        '/tokenize',
        { content: text },
        options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      );
      if (Array.isArray(tokens) && tokens.every(Number.isInteger))
        return tokens.length + 4;
    } catch {
      options.signal?.throwIfAborted();
    }
    return Buffer.byteLength(text) + 4;
  }
  async probe(options: { signal?: AbortSignal } = {}) {
    try {
      const start = performance.now();
      const [vector] = await this.embed([formatEmbeddingQuery('probe')], {
        ...options,
        timeoutMs: this.options.startupTimeoutMs ?? 25000,
      });
      if (!vector.slice(0, EMBEDDING_DIMENSION).some((value) => value !== 0))
        throw new Error('Zero embedding vector');
      return {
        ok: true as const,
        backend: 'cpu' as const,
        latencyMs: performance.now() - start,
        dimensions: vector.length,
      };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
