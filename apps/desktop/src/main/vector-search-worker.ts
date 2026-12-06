import { parentPort } from 'node:worker_threads';
import type { EmbeddingZone } from '@ziegel/shared';
export interface VectorPassageMeta {
  id: string;
  sourceId: string;
  zone: EmbeddingZone;
  lexicalIds: string[];
  title: string;
  section?: string;
  page?: number;
  snippet: string;
}
export interface SourceVectors {
  sourceId: string;
  dim: number;
  vectors: Float32Array;
  passages: VectorPassageMeta[];
}
export interface VectorQuery {
  queryVector: Float32Array;
  zones?: string[];
  limit: number;
  minScore?: number;
}
export type VectorHit = VectorPassageMeta & { score: number };
export type VectorRequest =
  | ({ type: 'setSource' } & SourceVectors)
  | ({ type: 'search' } & VectorQuery)
  | { type: 'removeSource'; sourceId: string }
  | { type: 'stats' | 'reset' };
const sources = new Map<string, SourceVectors>();
function handle(request: VectorRequest) {
  switch (request.type) {
    case 'reset':
      sources.clear();
      break;
    case 'removeSource':
      sources.delete(request.sourceId);
      break;
    case 'stats':
      return {
        totalSources: sources.size,
        totalPassages: [...sources.values()].reduce(
          (count, source) => count + source.passages.length,
          0,
        ),
      };
    case 'setSource':
      if (!request.passages.length) {
        sources.delete(request.sourceId);
        break;
      }
      if (
        !Number.isSafeInteger(request.dim) ||
        request.dim < 1 ||
        request.vectors.length !== request.dim * request.passages.length ||
        !request.vectors.every(Number.isFinite)
      )
        throw Error('Invalid source matrix');
      sources.set(request.sourceId, request);
      break;
    case 'search': {
      const hits: VectorHit[] = [];
      if (request.limit <= 0) return { hits };
      const zoneSet = request.zones ? new Set(request.zones) : undefined;
      for (const { dim, vectors, passages } of sources.values()) {
        if (dim !== request.queryVector.length)
          throw Error('Query dimension mismatch');
        for (let row = 0; row < passages.length; row++) {
          const passage = passages[row];
          if (zoneSet && !zoneSet.has(passage.zone)) continue;
          let score = 0;
          for (let i = 0, start = row * dim; i < dim; i++)
            score += vectors[start + i] * request.queryVector[i];
          if (score < (request.minScore ?? -Infinity)) continue;
          const last = hits[hits.length - 1];
          if (
            hits.length === request.limit &&
            (score < last.score ||
              (score === last.score && passage.id >= last.id))
          )
            continue;
          let pos = hits.length;
          while (
            pos > 0 &&
            (score > hits[pos - 1].score ||
              (score === hits[pos - 1].score && passage.id < hits[pos - 1].id))
          )
            pos--;
          hits.splice(pos, 0, { ...passage, score });
          if (hits.length > request.limit) hits.pop();
        }
      }
      return { hits };
    }
  }
}
parentPort?.on('message', (request: VectorRequest & { id: number }) => {
  try {
    parentPort?.postMessage({ id: request.id, ...handle(request) });
  } catch (error) {
    parentPort?.postMessage({ id: request.id, error: String(error) });
  }
});
