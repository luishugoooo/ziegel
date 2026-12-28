import { expect, test } from 'bun:test';
import {
  generateBibtex,
  type SourceHighlight,
  WorkspaceSearchIndex,
} from '../src/index.js';
import { source } from './fixtures';

test('indexes embedded passages once per note, tracks edits and drops stale references', () => {
  const index = new WorkspaceSearchIndex();
  const note = {
    path: 'notes/test.md',
    title: 'Test',
    content: 'Prose\n![[hl:secretid]]\n![[hl:secretid]]',
  };
  const highlight: SourceHighlight = {
    id: 'secretid',
    sourceId: 'src',
    text: 'Fossils',
    annotation: 'Jurassic',
    anchor: { kind: 'pdf', page: 2, rects: [] },
    attachmentSha256: 'a'.repeat(64),
    color: 'amber',
    createdAt: '',
    updatedAt: '',
  };
  const search = (q: string) => index.search(q, { zones: ['note'] });
  index.setNote(note);
  expect(search('secretid')).toHaveLength(0);
  index.setSource(source('src', { highlights: [highlight] }));
  expect(search('Fossils')).toHaveLength(1);
  expect(search('Jurassic')[0]).toMatchObject({
    notePath: note.path,
    highlightId: highlight.id,
    snippet: 'Fossils Jurassic',
  });
  index.setNote({ ...note, path: 'notes/second.md' });
  index.setSourceMetadata(
    source('src', { highlights: [{ ...highlight, annotation: 'Triassic' }] }),
  );
  expect(search('Jurassic')).toHaveLength(0);
  expect(search('Triassic')).toHaveLength(2);
  index.setNote({ ...note, content: 'Prose' });
  expect(search('Triassic')).toHaveLength(1);
  index.removeSource('src');
  expect(search('Fossils')).toHaveLength(0);
  expect(search('Prose')).toHaveLength(2);
  index.removeNote('notes/second.md');
  index.setSource(source('src', { highlights: [highlight] }));
  expect(search('Fossils')).toHaveLength(0);
});

test('handles 1,000 sources and 5,000 highlights across BibTeX generation and search indexing', () => {
  const sha = 'a'.repeat(64);
  const topics = [
    'transformers',
    'attention',
    'bayesian',
    'causality',
    'optimization',
  ];
  const sources = Array.from({ length: 1000 }, (_, i) => {
    const topic = topics[i % topics.length];
    return source(`src-${i}`, {
      citekey: `author${i}2026`,
      title: `Scaling ${topic} study ${i}`,
      authors: [{ kind: 'person', first: 'Ada', last: `Lovelace${i}` }],
      year: String(2016 + (i % 10)),
      abstract: `Empirical ${topic} benchmark across workspace scale.`,
      highlights: Array.from({ length: 5 }, (_, h) => ({
        id: `hl-${i}-${h}`,
        sourceId: `src-${i}`,
        attachmentSha256: sha,
        anchor:
          h === 4
            ? {
                kind: 'pdf' as const,
                page: 1,
                rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }],
                strokes: [
                  {
                    width: 0.004,
                    style: 'pen' as const,
                    points: Array.from({ length: 24 }, (_, p) => ({
                      x: 0.1 + p * 0.01,
                      y: 0.2,
                    })),
                  },
                ],
              }
            : {
                kind: 'pdf' as const,
                page: h + 1,
                rects: [{ x: 0.1, y: 0.2, width: 0.6, height: 0.02 }],
              },
        text:
          h === 4
            ? ''
            : `Finding ${i}-${h} on ${topic} convergence and throughput.`,
        color: 'amber' as const,
        createdAt: '',
        updatedAt: '',
      })),
    });
  });

  const bibtex = generateBibtex(sources);
  expect(bibtex.match(/^@article\{/gm)).toHaveLength(sources.length);
  expect(bibtex).toContain('@article{author02026,');
  expect(bibtex).toContain('@article{author9992026,');

  const index = new WorkspaceSearchIndex();
  for (const item of sources) index.setSourceMetadata(item);
  const hits = index.search('transformers convergence benchmark', {
    limit: 20,
  });
  expect(hits).toHaveLength(20);
  expect(hits.every((hit) => hit.title.includes('transformers'))).toBe(true);
  const passages = index.search('convergence', {
    zones: ['highlight'],
    limit: 5000,
  });
  // Each source has four text highlights and one ink-only annotation.
  expect(new Set(passages.map((hit) => hit.highlightId)).size).toBe(4000);
  expect(new Set(passages.map((hit) => hit.sourceId)).size).toBe(
    sources.length,
  );
});
