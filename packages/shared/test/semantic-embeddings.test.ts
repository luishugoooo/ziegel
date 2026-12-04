import { expect, test } from 'bun:test';
import {
  balancePdfSearchHits,
  buildSourceEmbeddingPassages,
  collectSourceEmbeddingInputs,
  EMBEDDING_MIN_SCORE,
  fitEmbeddingQuery,
  formatEmbeddingPassage,
  formatEmbeddingQuery,
  LEXICAL_STRONG_SCORE,
  SEMANTIC_PROMOTE_SCORE,
  type SemanticSearchHit,
  truncateAndNormalizeEmbedding,
  type VectorSearchHitLike,
} from '../src/index.js';
import { pdfIndex, source } from './fixtures';

test('prompt and truncated normalized coordinates', () => {
  expect(formatEmbeddingQuery(' a\n b ')).toBe(
    'task: search result | query: a b',
  );
  expect(formatEmbeddingPassage(' a   b ', ' ')).toBe(
    'title: none | text: a b',
  );
  const v = new Float32Array(768).fill(2);
  expect(truncateAndNormalizeEmbedding(v)).toEqual(
    new Float32Array(256).fill(1 / 16),
  );
  for (const bad of [
    v.slice(0, 255),
    v.fill(0),
    new Float32Array(256).fill(NaN),
    new Float32Array(256).fill(Infinity),
  ])
    expect(() => truncateAndNormalizeEmbedding(bad)).toThrow();
});
test('tokenizer budgets full prompts and preserves lexical anchors', async () => {
  const paper = source('s', {
    title: 'long'.repeat(200),
    abstract: 'fallback',
  });
  const index = pdfIndex('hash', 3, {
    header: { schema_version: 2, abstract_text: 'abc '.repeat(100) },
    body: [
      {
        title: 'Intro',
        elements: [
          {
            Paragraph: {
              text: 'xyz'.repeat(200),
              bboxes: [{ page: 2, x: 0, y: 0, width: 1, height: 1 }],
            },
          },
        ],
      },
    ],
    figures: [
      {
        caption: 'caption',
        bboxes: [{ page: 3, x: 0, y: 0, width: 1, height: 1 }],
      },
    ],
    references: [{ schema_version: 2, raw_citation: 'ignored' }],
  });
  const p = await buildSourceEmbeddingPassages(paper, index, {
    maxTokens: 90,
    countTokens: async (s) => s.length,
  });
  expect(new Set(p.flatMap((v) => v.lexicalIds))).toEqual(
    new Set(['s:abstract', 's:body:0', 's:caption:0']),
  );
  expect(p.length).toBeGreaterThan(5);
  for (const v of p) {
    expect(v.formattedInput.length).toBeLessThanOrEqual(90);
    if (v.zone === 'body') expect(v.section).toBe('Intro');
    expect(v.page).toBe({ abstract: 1, body: 2, caption: 3 }[v.zone]);
  }
  expect(
    p
      .filter((v) => v.zone === 'body')
      .map((v) => v.text)
      .join(''),
  ).toBe('xyz'.repeat(200));
});

test('collectSourceEmbeddingInputs skips punctuation and numeric PDF fragments', () => {
  const paper = source('s', { title: 'Paper Title', abstract: '...' });
  const index = pdfIndex('hash', 2, {
    header: { schema_version: 2, abstract_text: '   ' },
    body: [
      {
        title: 'Results',
        elements: [
          {
            Paragraph: {
              text: '.',
              bboxes: [{ page: 1, x: 0, y: 0, width: 1, height: 1 }],
            },
          },
          {
            Paragraph: {
              text: ').3',
              bboxes: [{ page: 1, x: 0, y: 0, width: 1, height: 1 }],
            },
          },
          {
            Paragraph: {
              text: '2017 2018 2019',
              bboxes: [{ page: 1, x: 0, y: 0, width: 1, height: 1 }],
            },
          },
          {
            Paragraph: {
              text: 'Valid prose passage explaining the finding.',
              bboxes: [{ page: 2, x: 0, y: 0, width: 1, height: 1 }],
            },
          },
        ],
      },
    ],
    figures: [
      {
        caption: 'Fig. 1',
        bboxes: [{ page: 2, x: 0, y: 0, width: 1, height: 1 }],
      },
    ],
    references: [],
  });
  const { items } = collectSourceEmbeddingInputs(paper, index);
  expect(items.map((item) => item.text)).toEqual([
    'Valid prose passage explaining the finding.',
  ]);
});

const lex = (
  id: string,
  score: number,
  overrides: Partial<SemanticSearchHit> = {},
): SemanticSearchHit => ({
  id,
  sourceId: 's1',
  zone: 'body',
  title: 'Paper',
  page: 1,
  snippet: `Lexical snippet for ${id}`,
  score,
  ...overrides,
});

const vec = (
  id: string,
  score: number,
  lexicalIds: string[] = [],
  overrides: Partial<VectorSearchHitLike> = {},
): VectorSearchHitLike => ({
  id: `vec:${id}`,
  sourceId: 's1',
  zone: 'body',
  title: 'Paper',
  page: 1,
  snippet: `Semantic snippet for ${id}`,
  score,
  lexicalIds,
  ...overrides,
});

test('balancePdfSearchHits promotes strong semantic hits above weak partial lexical hits', () => {
  const lexical = [
    lex('s1:body:1', 0.7),
    lex('s1:body:2', 0.56),
    lex('s1:body:3', 0.42),
  ];
  const vector = [
    vec('s1:body:2', 0.84, ['s1:body:2']),
    vec('s1:body:9', 0.81, ['s1:body:9']),
    vec('s1:body:10', 0.72, ['s1:body:10']), // below minScore
  ];
  const balanced = balancePdfSearchHits(lexical, vector);
  expect(balanced.semanticFirst).toBe(true);
  expect(balanced.semanticHits.map((h) => h.id)).toEqual([
    'vec:s1:body:2',
    'vec:s1:body:9',
  ]);
  // Deduplicates lexical hit already shown in promoted semantic hits.
  expect(balanced.lexicalHits.map((h) => h.id)).toEqual([
    's1:body:1',
    's1:body:3',
  ]);
});

test('balancePdfSearchHits keeps strong lexical hits first and trims weak partial tail before semantic', () => {
  const lexical = [
    lex('s1:abstract', 1.4, { zone: 'abstract' }),
    lex('s1:body:1', LEXICAL_STRONG_SCORE),
    lex('s1:body:2', 0.63),
    lex('s1:body:3', 0.42),
  ];
  const vector = [
    vec('s1:abstract', 0.88, ['s1:abstract']),
    vec('s1:body:9', 0.85, ['s1:body:9']),
    vec('s1:body:10', 0.78, ['s1:body:10']), // pruned by 0.08 dropoff from 0.88
  ];
  const balanced = balancePdfSearchHits(lexical, vector);
  expect(balanced.semanticFirst).toBe(false);
  expect(balanced.lexicalHits.map((h) => h.id)).toEqual([
    's1:abstract',
    's1:body:1',
  ]);
  expect(balanced.semanticHits.map((h) => h.id)).toEqual(['vec:s1:body:9']);
});

test('balancePdfSearchHits preserves all lexical hits when no unique semantic hits qualify', () => {
  const lexical = [lex('s1:body:1', 1.25), lex('s1:body:2', 0.63)];
  const balanced = balancePdfSearchHits(lexical, [
    vec('s1:body:9', EMBEDDING_MIN_SCORE - 0.01, ['s1:body:9']),
  ]);
  expect(balanced.semanticFirst).toBe(false);
  expect(balanced.lexicalHits.map((h) => h.id)).toEqual([
    's1:body:1',
    's1:body:2',
  ]);
  expect(balanced.semanticHits).toEqual([]);
});

test('balancePdfSearchHits does not promote borderline semantic hits above partial lexical hits', () => {
  const lexical = [lex('s1:body:1', 0.7)];
  const borderline = (EMBEDDING_MIN_SCORE + SEMANTIC_PROMOTE_SCORE) / 2;
  const vector = [vec('s1:body:9', borderline, ['s1:body:9'])];
  const balanced = balancePdfSearchHits(lexical, vector);
  expect(balanced.semanticFirst).toBe(false);
  expect(balanced.lexicalHits.map((h) => h.id)).toEqual(['s1:body:1']);
  expect(balanced.semanticHits.map((h) => h.id)).toEqual(['vec:s1:body:9']);
  // With zero lexical hits, the same qualifying semantic hit leads.
  const noLex = balancePdfSearchHits([], vector);
  expect(noLex.semanticFirst).toBe(true);
  expect(noLex.semanticHits.map((h) => h.id)).toEqual(['vec:s1:body:9']);
});

test('balancePdfSearchHits promotes strong semantic hits over high-IDF partial lexical hits', () => {
  const partialHighIdf = lex('s1:abstract', 1.384, {
    zone: 'abstract',
    fullCoverage: false,
  });
  const balanced = balancePdfSearchHits(
    [partialHighIdf],
    [vec('s1:body:9', 0.84, ['s1:body:9'])],
  );
  expect(balanced.semanticFirst).toBe(true);
  expect(balanced.semanticHits.map((h) => h.id)).toEqual(['vec:s1:body:9']);
  expect(balanced.lexicalHits.map((h) => h.id)).toEqual(['s1:abstract']);
});

test('fitEmbeddingQuery respects custom tokenizers, supports opt-in UTF-8 fast path, and avoids surrogate splits', async () => {
  let calls = 0;
  const countTokens = async (text: string) => {
    calls++;
    return Math.ceil(text.length / 4) + 4;
  };

  // Without trustUtf8ByteBound, custom tokenizers are never bypassed.
  let doubleCalls = 0;
  const doubleFitted = await fitEmbeddingQuery('a'.repeat(240), {
    countTokens: async (text) => {
      doubleCalls++;
      return 2 * text.length;
    },
  });
  expect(doubleCalls).toBeGreaterThan(0);
  expect(2 * doubleFitted.length).toBeLessThanOrEqual(480);

  // With trustUtf8ByteBound, medium-long ASCII (~350 chars) and non-ASCII queries skip /tokenize.
  const longishAscii = 'how does attention scale with sequence length '
    .repeat(7)
    .trim();
  expect(
    await fitEmbeddingQuery(longishAscii, {
      countTokens,
      trustUtf8ByteBound: true,
    }),
  ).toBe(formatEmbeddingQuery(longishAscii));
  expect(
    await fitEmbeddingQuery('über attention — scaling naïve café', {
      countTokens,
      trustUtf8ByteBound: true,
    }),
  ).toBe(formatEmbeddingQuery('über attention — scaling naïve café'));
  expect(calls).toBe(0);

  // Oversized pasted query (>480 tokens) converges in a small handful of tokenizer calls.
  const hugeQuery = 'transformer attention scaling '.repeat(90).trim();
  const fitted = await fitEmbeddingQuery(hugeQuery, {
    countTokens,
    trustUtf8ByteBound: true,
  });
  expect(calls).toBeGreaterThan(0);
  expect(calls).toBeLessThanOrEqual(6);
  expect(Math.ceil(fitted.length / 4) + 4).toBeLessThanOrEqual(480);
  expect(fitted.startsWith('task: search result | query: transformer')).toBe(
    true,
  );
  // Snapped cleanly on a word boundary.
  expect(
    fitted.endsWith('transformer') ||
      fitted.endsWith('attention') ||
      fitted.endsWith('scaling'),
  ).toBe(true);

  // Surrogate pairs (e.g. emoji) are never split during probing or truncation.
  const emojiQuery = '😀'.repeat(60);
  const emojiFitted = await fitEmbeddingQuery(emojiQuery, {
    maxTokens: 60,
    countTokens: async (text) => {
      // Fail immediately if any probe splits a UTF-16 surrogate pair.
      expect(text.isWellFormed()).toBe(true);
      return text.length;
    },
  });
  expect(emojiFitted.isWellFormed()).toBe(true);
  expect(emojiFitted.length).toBeLessThanOrEqual(60);
});
