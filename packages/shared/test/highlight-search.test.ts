import { expect, test } from 'bun:test';
import { type SourceHighlight, WorkspaceSearchIndex } from '../src/index.js';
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
