import { expect, test } from 'bun:test';
import {
  buildSourceEmbeddingPassages,
  formatEmbeddingPassage,
  formatEmbeddingQuery,
  truncateAndNormalizeEmbedding,
} from '@maple/shared';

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
  const source = { id: 's', title: 'long'.repeat(200), abstract: 'fallback' };
  const doc = {
    header: { abstract_text: 'abc '.repeat(100) },
    page_count: 3,
    body: [
      {
        title: 'Intro',
        elements: [
          { Paragraph: { text: 'xyz'.repeat(200), bboxes: [{ page: 2 }] } },
        ],
      },
    ],
    figures: [{ caption: 'caption', bboxes: [{ page: 3 }] }],
    references: [{ raw_citation: 'ignored' }],
  };
  const p = await buildSourceEmbeddingPassages(
    source,
    { document: doc },
    { maxTokens: 90, countTokens: async (s) => s.length },
  );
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
