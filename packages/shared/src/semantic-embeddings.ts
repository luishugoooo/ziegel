import {
  abstractSearchChunk,
  type SemanticPdfIndex,
  type SemanticSearchChunk,
  visitPdfSearchChunks,
} from './nosco.js';
import type { SourceItem } from './types.js';
export const EMBEDDING_RECIPE_VERSION = 1,
  EMBEDDING_CHUNKER_VERSION = 1,
  EMBEDDING_DIMENSION = 256,
  EMBEDDING_MAX_TOKENS = 480;
export const EMBEDDING_MODEL_ID = 'embeddinggemma-2-Q8_0',
  EMBEDDING_MODEL_SHA256 =
    '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135';
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
export const formatEmbeddingQuery = (query: string) =>
  `task: search result | query: ${clean(query)}`;
export const formatEmbeddingPassage = (content: string, title = '') =>
  `title: ${clean(title) || 'none'} | text: ${clean(content)}`;
export function truncateAndNormalizeEmbedding(
  vector: ArrayLike<number>,
  dim = EMBEDDING_DIMENSION,
) {
  if (!Number.isSafeInteger(dim) || dim < 1 || vector.length < dim)
    throw Error('Invalid embedding dimension or insufficient coordinates');
  let scale = 0;
  for (let i = 0; i < dim; i++) {
    if (!Number.isFinite(vector[i]))
      throw Error('Non-finite embedding coordinate');
    scale = Math.max(scale, Math.abs(vector[i]));
  }
  if (!scale) throw Error('Zero embedding norm');
  let sum = 0;
  for (let i = 0; i < dim; i++) sum += (vector[i] / scale) ** 2;
  return Float32Array.from(
    { length: dim },
    (_, i) => vector[i] / scale / Math.sqrt(sum),
  );
}
export function makeSemanticSnippet(text: string, maxLength = 160) {
  const s = clean(text);
  if (maxLength < 1) return '';
  if (s.length <= maxLength) return s;
  const prefix = s.slice(0, maxLength - 1);
  return `${(
    s[maxLength - 1] === ' ' ? prefix : prefix.replace(/\s+\S*$/, '')
  ).trimEnd()}…`;
}
export type EmbeddingZone = 'abstract' | 'body' | 'caption';
export interface EmbeddingPassage {
  passageKey: string;
  lexicalIds: string[];
  zone: EmbeddingZone;
  title: string;
  section?: string;
  page?: number;
  text: string;
  snippet: string;
  formattedInput: string;
}

export interface SourceEmbeddingInputItem {
  chunkSuffix: string;
  lexicalId: string;
  zone: EmbeddingZone;
  section?: string;
  page?: number;
  text: string;
}

export interface SourceEmbeddingInputs {
  title: string;
  items: SourceEmbeddingInputItem[];
}

export function collectSourceEmbeddingInputs(
  source: SourceItem,
  index: SemanticPdfIndex | null,
): SourceEmbeddingInputs {
  const doc = index?.document;
  const title = clean(source.title);
  const items: SourceEmbeddingInputItem[] = [];
  function collect(chunk: SemanticSearchChunk, text?: string) {
    const normalized = text ? clean(text) : '';
    if (!normalized || !['abstract', 'body', 'caption'].includes(chunk.zone)) {
      return;
    }
    const prefix = `${source.id}:`;
    const chunkSuffix = chunk.id.startsWith(prefix)
      ? chunk.id.slice(prefix.length)
      : chunk.id;
    items.push({
      chunkSuffix,
      lexicalId: chunk.id,
      zone: chunk.zone as EmbeddingZone,
      ...(chunk.section ? { section: chunk.section } : {}),
      ...(chunk.page !== undefined ? { page: chunk.page } : {}),
      text: normalized,
    });
  }
  collect(
    abstractSearchChunk(source, doc?.page_count ? 1 : undefined),
    doc?.header.abstract_text || source.abstract,
  );
  if (doc) visitPdfSearchChunks(source, doc, collect);
  return { title, items };
}

async function fittingPrefix(
  s: string,
  maxTokens: number,
  fits: (prefix: string) => Promise<boolean>,
) {
  // Most paragraphs/queries fit in one prompt. Avoid repeated tokenizer round trips.
  if (s.length <= maxTokens * 4 && (await fits(s))) return s.length;
  let low = 0,
    high = 1;
  while (high < s.length && (await fits(s.slice(0, high)))) {
    low = high;
    high *= 2;
  }
  high = Math.min(high, s.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (await fits(s.slice(0, mid))) low = mid;
    else high = mid - 1;
  }
  return low;
}

interface TokenBudgetOptions {
  maxTokens?: number;
  countTokens?: (text: string) => number | Promise<number>;
}

function resolveTokenBudget(options: TokenBudgetOptions) {
  const max = options.maxTokens ?? EMBEDDING_MAX_TOKENS;
  if (!Number.isSafeInteger(max) || max < 1)
    throw Error('Invalid token budget');
  return {
    max,
    count:
      options.countTokens ?? ((text: string) => Math.ceil(text.length / 3)),
  };
}

export async function fitEmbeddingQuery(
  query: string,
  options: TokenBudgetOptions = {},
): Promise<string> {
  const { max, count } = resolveTokenBudget(options);
  const normalized = clean(query);
  const full = formatEmbeddingQuery(normalized);
  if (!normalized) return full;
  // Short ASCII-like queries cannot exceed the 480-token budget; skip tokenizer round trips.
  if (
    !options.countTokens &&
    full.length <= max * 3 &&
    (await count(full)) <= max
  ) {
    return full;
  }
  if (
    full.length <= Math.min(200, Math.floor(max / 2)) &&
    !/[^\x20-\x7e]/.test(full)
  ) {
    return full;
  }
  if ((await count(full)) <= max) return full;
  const n = await fittingPrefix(
    normalized,
    max,
    async (s) => (await count(formatEmbeddingQuery(s))) <= max,
  );
  if (n <= 0) return formatEmbeddingQuery('');
  let end = n;
  if (n < normalized.length) {
    const prefix = normalized.slice(0, n + 1);
    const space = prefix.lastIndexOf(' ');
    if (space > 0) end = space;
  }
  const candidate = formatEmbeddingQuery(normalized.slice(0, end));
  if (end !== n && (await count(candidate)) > max) {
    return formatEmbeddingQuery(normalized.slice(0, n));
  }
  return candidate;
}

export async function buildSourceEmbeddingPassages(
  source: SourceItem,
  index: SemanticPdfIndex | null,
  options: TokenBudgetOptions = {},
) {
  const { max, count } = resolveTokenBudget(options);
  const { title, items } = collectSourceEmbeddingInputs(source, index);
  const emptyCost = await count(formatEmbeddingPassage(''));
  const titleBudget = Math.max(emptyCost, max - 64);
  const promptTitle = title.slice(
    0,
    await fittingPrefix(
      title,
      max,
      async (s) => (await count(formatEmbeddingPassage('', s))) <= titleBudget,
    ),
  );
  const result: EmbeddingPassage[] = [];
  for (const item of items) {
    let rest = item.text,
      part = 0;
    while (rest) {
      const n = await fittingPrefix(
        rest,
        max,
        async (s) =>
          (await count(formatEmbeddingPassage(s, promptTitle))) <= max,
      );
      if (!n) throw Error('Token budget too small for passage prompt');
      let end = n;
      if (n < rest.length) {
        const prefix = rest.slice(0, n + 1);
        const sentence = prefix.match(/^.*[.!?](?=\s)/u)?.[0];
        end = sentence?.length || prefix.lastIndexOf(' ');
        if (end <= 0) end = n;
      }
      if (
        end !== n &&
        (await count(formatEmbeddingPassage(rest.slice(0, end), promptTitle))) >
          max
      )
        end = n;
      const body = rest.slice(0, end).trim();
      rest = rest.slice(end).trimStart();
      const formattedInput = formatEmbeddingPassage(body, promptTitle);

      result.push({
        passageKey: `${item.chunkSuffix}:${part++}`,
        lexicalIds: [item.lexicalId],
        zone: item.zone,
        title,
        section: item.section,
        page: item.page,
        text: body,
        snippet: makeSemanticSnippet(body),
        formattedInput,
      });
    }
  }
  return result;
}
