import {
  abstractSearchChunk,
  type SemanticPdfIndex,
  type SemanticSearchChunk,
  type SemanticSearchHit,
  visitPdfSearchChunks,
} from './nosco.js';
import type { SourceItem } from './types.js';
export const EMBEDDING_RECIPE_VERSION = 1,
  EMBEDDING_CHUNKER_VERSION = 2,
  EMBEDDING_DIMENSION = 256,
  EMBEDDING_MAX_TOKENS = 480;
export const EMBEDDING_MODEL_ID = 'embeddinggemma-2-Q8_0',
  EMBEDDING_MODEL_SHA256 =
    '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135';
/**
 * Calibrated for EmbeddingGemma 2 (256d Matryoshka cosine similarity):
 * unrelated/off-topic and absent in-domain queries peak around 0.58–0.71,
 * while genuine semantic/conceptual/cross-lingual matches land at 0.73–0.89.
 */
export const EMBEDDING_MIN_SCORE = 0.73,
  EMBEDDING_SCORE_DROPOFF = 0.08,
  EMBEDDING_MIN_QUERY_LENGTH = 3,
  /** Full term coverage in abstract (1.4), body (1.25), highlight (1.2), or caption (1.15). */
  LEXICAL_STRONG_SCORE = 1.15,
  /** Top semantic score required to promote semantic matches above partial lexical hits. */
  SEMANTIC_PROMOTE_SCORE = 0.75;
const MIN_PASSAGE_LETTERS = 4,
  MAX_PRIMARY_SEMANTIC_HITS = 6,
  MAX_SECONDARY_SEMANTIC_HITS = 5,
  MAX_PRIMARY_LEXICAL_WITH_SEMANTIC = 8,
  MAX_SECONDARY_LEXICAL_HITS = 6;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const hasSemanticText = (s: string) =>
  (s.match(/\p{L}/gu)?.length ?? 0) >= MIN_PASSAGE_LETTERS;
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
    if (
      !normalized ||
      !hasSemanticText(normalized) ||
      !['abstract', 'body', 'caption'].includes(chunk.zone)
    ) {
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

const QUERY_TOKEN_OVERHEAD = 4;
const QUERY_FIT_TOLERANCE_TOKENS = 8;

function isSurrogateSplit(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function floorCodePoint(text: string, index: number): number {
  return isSurrogateSplit(text, index) ? index - 1 : index;
}

function ceilCodePoint(text: string, index: number): number {
  return isSurrogateSplit(text, index) ? index + 1 : index;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Exact exponential + binary prefix search for passage chunking.
 * Preserves probe points on BMP/ASCII text so existing cached passage boundaries
 * remain identical, while avoiding lone UTF-16 surrogates.
 */
async function fittingPrefix(
  s: string,
  maxTokens: number,
  fits: (prefix: string) => Promise<boolean>,
) {
  if (!s.length) return 0;
  // Most paragraphs fit in one prompt. Avoid repeated tokenizer round trips.
  if (s.length <= maxTokens * 4 && (await fits(s))) return s.length;
  let low = 0;
  let high = 1;
  while (high < s.length) {
    const probe = ceilCodePoint(s, high);
    if (probe >= s.length) {
      high = s.length;
      break;
    }
    if (!(await fits(s.slice(0, probe)))) {
      high = probe;
      break;
    }
    low = probe;
    high = probe * 2;
  }
  high = Math.min(high, s.length);
  while (low < high) {
    const rawMid = Math.ceil((low + high) / 2);
    let mid = rawMid;
    if (isSurrogateSplit(s, rawMid)) {
      if (rawMid - 1 > low) mid = rawMid - 1;
      else if (rawMid + 1 <= high) mid = rawMid + 1;
      else break;
    }
    if (await fits(s.slice(0, mid))) {
      low = mid;
    } else {
      high = floorCodePoint(s, mid - 1);
    }
  }
  return low;
}

/**
 * Safeguarded proportional interpolation for oversized queries.
 * Converges in a few tokenizer calls while probing only valid code-point boundaries.
 */
async function fitQueryPrefix(
  s: string,
  maxTokens: number,
  initialTokens: number,
  countPrefix: (prefix: string) => Promise<number>,
  toleranceTokens: number,
): Promise<number> {
  if (!s.length || initialTokens <= maxTokens) return s.length;
  let low = 0;
  let lowTokens = 0;
  let high = s.length;
  let highTokens = initialTokens;

  while (low + 1 < high) {
    let rawMid: number;
    if (highTokens > lowTokens && high - low > 4) {
      const ratio = (maxTokens - lowTokens) / (highTokens - lowTokens);
      const clamped = Math.max(0.05, Math.min(0.95, ratio));
      rawMid =
        low +
        Math.max(
          1,
          Math.min(high - low - 1, Math.round((high - low) * clamped)),
        );
    } else {
      rawMid = Math.floor((low + high) / 2);
    }
    let mid = floorCodePoint(s, rawMid);
    if (mid <= low) mid = ceilCodePoint(s, rawMid);
    if (mid <= low || mid >= high) break;

    const tokens = await countPrefix(s.slice(0, mid));
    if (tokens <= maxTokens) {
      low = mid;
      lowTokens = tokens;
      if (toleranceTokens > 0 && maxTokens - tokens <= toleranceTokens) {
        return low;
      }
    } else {
      high = mid;
      highTokens = tokens;
    }
  }
  return low;
}

interface TokenBudgetOptions {
  maxTokens?: number;
  countTokens?: (text: string) => number | Promise<number>;
  /**
   * Opt-in shortcut for byte-fallback tokenizers (such as Gemma's via llama-server)
   * guaranteed to emit at most `utf8ByteLength(text) + 4` tokens.
   */
  trustUtf8ByteBound?: boolean;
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
  // Default estimator has no I/O cost; check it directly.
  if (
    !options.countTokens &&
    full.length <= max * 3 &&
    (await count(full)) <= max
  ) {
    return full;
  }
  // When the runtime guarantees a byte-fallback tokenizer, skip /tokenize for queries
  // that mathematically cannot exceed the token budget.
  if (
    options.trustUtf8ByteBound &&
    utf8ByteLength(full) + QUERY_TOKEN_OVERHEAD <= max
  ) {
    return full;
  }
  const fullTokens = await count(full);
  if (fullTokens <= max) return full;
  const n = await fitQueryPrefix(
    normalized,
    max,
    fullTokens,
    async (s) => await count(formatEmbeddingQuery(s)),
    Math.min(QUERY_FIT_TOLERANCE_TOKENS, Math.floor(max / 20)),
  );
  if (n <= 0) return formatEmbeddingQuery('');
  let end = n;
  if (n < normalized.length) {
    const prefix = normalized.slice(0, ceilCodePoint(normalized, n + 1));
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
        const prefix = rest.slice(0, ceilCodePoint(rest, n + 1));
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

export type VectorSearchHitLike = SemanticSearchHit & {
  lexicalIds?: string[];
};

export interface BalancedPdfSearchResult<
  TLex extends SemanticSearchHit = SemanticSearchHit,
  TVec extends VectorSearchHitLike = VectorSearchHitLike,
> {
  semanticFirst: boolean;
  lexicalHits: TLex[];
  semanticHits: TVec[];
}

function pdfPassageKey(hit: SemanticSearchHit): string {
  return `${hit.sourceId ?? ''}:${hit.page ?? ''}:${hit.snippet.trim().toLowerCase()}`;
}

function dedupeVectorAgainstLexical<TVec extends VectorSearchHitLike>(
  vectorHits: readonly TVec[],
  lexicalHits: readonly SemanticSearchHit[],
): TVec[] {
  const seenLexicalIds = new Set(lexicalHits.map((hit) => hit.id));
  const seenPassages = new Set(lexicalHits.map(pdfPassageKey));
  return vectorHits.filter((hit) => {
    if (hit.lexicalIds?.some((id) => seenLexicalIds.has(id))) return false;
    return !seenPassages.has(pdfPassageKey(hit));
  });
}

function dedupeLexicalAgainstVector<TLex extends SemanticSearchHit>(
  lexicalHits: readonly TLex[],
  vectorHits: readonly VectorSearchHitLike[],
): TLex[] {
  const seenLexicalIds = new Set(
    vectorHits.flatMap((hit) => hit.lexicalIds ?? []),
  );
  const seenPassages = new Set(vectorHits.map(pdfPassageKey));
  return lexicalHits.filter(
    (hit) =>
      !seenLexicalIds.has(hit.id) && !seenPassages.has(pdfPassageKey(hit)),
  );
}

function isStrongLexicalHit(hit: SemanticSearchHit): boolean {
  return hit.score >= LEXICAL_STRONG_SCORE && hit.fullCoverage !== false;
}

/**
 * Balances lexical and semantic PDF hits:
 * - Filters semantic hits by `EMBEDDING_MIN_SCORE` and a relative dropoff from the top hit.
 * - Promotes semantic hits above lexical hits when no full-coverage lexical hit exists
 *   and semantic confidence is strong (`>= SEMANTIC_PROMOTE_SCORE`,
 *   or when lexical returned no PDF hits at all).
 * - When full-coverage lexical hits exist alongside unique semantic hits, trims weak partial
 *   lexical tail hits so semantic results remain reachable instead of buried off-screen.
 */
export function balancePdfSearchHits<
  TLex extends SemanticSearchHit,
  TVec extends VectorSearchHitLike,
>(
  lexicalHits: readonly TLex[],
  vectorHits: readonly TVec[],
): BalancedPdfSearchResult<TLex, TVec> {
  const validVec = vectorHits.filter(
    (hit) => hit.score >= EMBEDDING_MIN_SCORE && hasSemanticText(hit.snippet),
  );
  const bestVec = validVec[0]?.score ?? 0;
  const floor = Math.max(
    EMBEDDING_MIN_SCORE,
    bestVec - EMBEDDING_SCORE_DROPOFF,
  );
  const prunedVec =
    bestVec > 0 ? validVec.filter((hit) => hit.score >= floor) : [];

  const strongLex = lexicalHits.filter(isStrongLexicalHit);
  const semanticFirst =
    prunedVec.length > 0 &&
    strongLex.length === 0 &&
    (lexicalHits.length === 0 || bestVec >= SEMANTIC_PROMOTE_SCORE);

  if (semanticFirst) {
    const primarySem = prunedVec.slice(0, MAX_PRIMARY_SEMANTIC_HITS);
    const secondaryLex = dedupeLexicalAgainstVector(
      lexicalHits,
      primarySem,
    ).slice(0, MAX_SECONDARY_LEXICAL_HITS);
    return {
      semanticFirst: true,
      lexicalHits: secondaryLex,
      semanticHits: primarySem,
    };
  }

  if (strongLex.length > 0) {
    const primaryLex = strongLex.slice(0, MAX_PRIMARY_LEXICAL_WITH_SEMANTIC);
    const secondarySem = dedupeVectorAgainstLexical(
      prunedVec,
      primaryLex,
    ).slice(0, MAX_SECONDARY_SEMANTIC_HITS);
    if (secondarySem.length > 0) {
      return {
        semanticFirst: false,
        lexicalHits: primaryLex,
        semanticHits: secondarySem,
      };
    }
    return {
      semanticFirst: false,
      lexicalHits: [...lexicalHits],
      semanticHits: [],
    };
  }

  const secondarySem = dedupeVectorAgainstLexical(prunedVec, lexicalHits).slice(
    0,
    MAX_SECONDARY_SEMANTIC_HITS,
  );
  return {
    semanticFirst: false,
    lexicalHits: secondarySem.length
      ? lexicalHits.slice(0, MAX_PRIMARY_LEXICAL_WITH_SEMANTIC)
      : [...lexicalHits],
    semanticHits: secondarySem,
  };
}
