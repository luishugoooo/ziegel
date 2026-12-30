import { expect, test } from 'bun:test';
import { type SemanticPdfIndex, WorkspaceSearchIndex } from '../src/index.js';
import { pdfIndex, source } from './fixtures';

function makePdf(
  paragraphs: Array<{ text: string; section?: string; page?: number }>,
): SemanticPdfIndex {
  return pdfIndex('a'.repeat(64), 5, {
    body: [
      {
        title: paragraphs[0]?.section ?? 'Main',
        elements: paragraphs.map((p, idx) => ({
          Paragraph: {
            text: p.text,
            bboxes: [
              {
                page: p.page ?? idx + 1,
                x: 10,
                y: 10,
                width: 50,
                height: 10,
              },
            ],
          },
        })),
      },
    ],
  });
}

test('prefix search is enabled by default and ranks exact matches above prefix matches', () => {
  const index = new WorkspaceSearchIndex();
  const s1 = source('s1', { title: 'Transformers paper' });
  const s2 = source('s2', { title: 'Exact transform paper' });
  index.setSource(
    s1,
    makePdf([
      {
        text: 'Transformers and multi-head self-attention revolutionized sequence modeling.',
        page: 1,
      },
    ]),
  );
  index.setSource(
    s2,
    makePdf([
      {
        text: 'The Fourier transform maps a signal into the frequency domain.',
        page: 1,
      },
    ]),
  );

  // Partial word matches by default
  expect(index.search('transfor')).toHaveLength(2);

  // Exact word "transform" outranks prefix match "transformers"
  const exactVsPrefix = index.search('transform');
  expect(exactVsPrefix.map((h) => h.sourceId)).toEqual(['s2', 's1']);
  expect(exactVsPrefix[0].score).toBeGreaterThan(exactVsPrefix[1].score);
});

test('prefix search anchors snippets on prefix-matched rare terms and updates vocabulary on removals', () => {
  const index = new WorkspaceSearchIndex();
  const s1 = source('s1', { title: 'Quantization paper' });
  index.setSource(
    s1,
    makePdf([
      {
        text: `${'common filler words in this document '.repeat(12)}matryoshka quantization benchmark${' trailing filler words'.repeat(12)}`,
        page: 2,
      },
    ]),
  );

  const hits = index.search('matryosh quantiz');
  expect(hits).toHaveLength(1);
  expect(hits[0].snippet.toLowerCase()).toContain('matryoshka');

  // Removing source invalidates cached vocabulary
  index.removeSource('s1');
  expect(index.search('matryosh')).toHaveLength(0);
});

test('sourceIds option scopes search to target sources and supplemental PDFs while excluding notes', () => {
  const index = new WorkspaceSearchIndex();
  const sha = 'b'.repeat(64);
  const s1 = source('vaswani', { title: 'Attention Is All You Need' });
  const s1Supp = source(`vaswani:${sha}`, {
    title: 'Attention Is All You Need · appendix.pdf',
  });
  const s2 = source('other', { title: 'Other paper' });

  index.setSource(
    s1,
    makePdf([{ text: 'Scaled dot-product attention is fast.', page: 4 }]),
  );
  index.setSource(
    s1Supp,
    makePdf([{ text: 'Appendix on scaled dot-product attention.', page: 1 }]),
  );
  index.setSource(
    s2,
    makePdf([{ text: 'Scaled dot-product attention comparison.', page: 2 }]),
  );
  index.setNote({
    path: 'notes/attn.md',
    title: 'Attention notes',
    content: 'Scaled dot-product attention summary',
  });

  const scoped = index.search('scaled dot', { sourceIds: ['vaswani'] });
  expect(scoped.map((h) => h.sourceId).sort()).toEqual([
    'vaswani',
    `vaswani:${sha}`,
  ]);

  expect(index.search('scaled dot', { sourceIds: [] })).toEqual([]);
});

test('prefix expansion prefers frequent variants when more than 96 words share a prefix', () => {
  const index = new WorkspaceSearchIndex();
  const rareTokens = Array.from(
    { length: 110 },
    (_, i) => `traa${String(i).padStart(3, '0')}`,
  );
  index.setSource(
    source('noise', { title: 'Noise' }),
    makePdf([{ text: rareTokens.join(' '), page: 1 }]),
  );
  for (let i = 0; i < 3; i++) {
    index.setSource(
      source(`t${i}`, { title: `Transformer ${i}` }),
      makePdf([{ text: `Transformer architecture paper ${i}`, page: 1 }]),
    );
  }

  const hits = index.search('tra');
  const sourceIds = new Set(hits.map((h) => h.sourceId));
  expect(sourceIds.has('t0')).toBe(true);
  expect(sourceIds.has('t1')).toBe(true);
  expect(sourceIds.has('t2')).toBe(true);
});
