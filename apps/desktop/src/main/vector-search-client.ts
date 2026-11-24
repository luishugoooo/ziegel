import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type {
  SourceVectors,
  VectorHit,
  VectorQuery,
  VectorRequest,
} from './vector-search-worker';

export type {
  SourceVectors,
  VectorHit,
  VectorPassageMeta,
  VectorQuery,
} from './vector-search-worker';
export class VectorSearchClient {
  private worker?: Worker;
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly crashListeners = new Set<(error: Error) => void>();

  onCrash(listener: (error: Error) => void): () => void {
    this.crashListeners.add(listener);
    return () => {
      this.crashListeners.delete(listener);
    };
  }

  private clear(worker: Worker, error: Error, notifyCrash: boolean) {
    if (worker !== this.worker) return;
    this.worker = undefined;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (notifyCrash) {
      for (const listener of this.crashListeners) {
        try {
          listener(error);
        } catch {
          // Ignore listener failures on crash notification.
        }
      }
    }
  }
  private start() {
    if (this.worker) return this.worker;
    const sibling = new URL('./vector-search-worker.js', import.meta.url);
    const worker = new Worker(
      existsSync(sibling)
        ? sibling
        : new URL('./vector-search-worker.ts', import.meta.url),
    );
    this.worker = worker;
    worker.on('message', (response) => {
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.error) pending?.reject(Error(response.error));
      else pending?.resolve(response);
    });
    worker.on('error', (error) => this.clear(worker, error, true));
    worker.on('exit', (code) =>
      this.clear(worker, Error(`Vector worker exited (${code})`), true),
    );
    return worker;
  }
  private async request<T>(
    message: VectorRequest,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const worker = this.start(),
      id = ++this.sequence;
    const abort = () => this.pending.get(id)?.reject(signal?.reason);
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
        signal?.addEventListener('abort', abort, { once: true });
        worker.postMessage({ ...message, id });
      });
    } finally {
      this.pending.delete(id);
      signal?.removeEventListener('abort', abort);
    }
  }
  async reset() {
    if (this.worker) await this.request({ type: 'reset' });
  }
  async setSource(source: SourceVectors) {
    await this.request({ type: 'setSource', ...source });
  }
  async removeSource(sourceId: string) {
    if (this.worker) await this.request({ type: 'removeSource', sourceId });
  }
  async search(query: VectorQuery, signal?: AbortSignal) {
    return (
      await this.request<{ hits: VectorHit[] }>(
        { type: 'search', ...query },
        signal,
      )
    ).hits;
  }
  async stats() {
    const { totalSources, totalPassages } = await this.request<{
      totalSources: number;
      totalPassages: number;
    }>({ type: 'stats' });
    return { totalSources, totalPassages };
  }
  async dispose() {
    const worker = this.worker;
    if (worker) {
      this.clear(worker, Error('Vector search disposed'), false);
      await worker.terminate();
    }
  }
}
