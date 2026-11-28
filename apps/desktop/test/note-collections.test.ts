import { expect, test } from 'bun:test';
import type { Collection, NoteSummary } from '@ziegel/shared';
import {
  notesInCollection,
  unfiledNotes,
} from '../src/renderer/src/lib/note-collections';

const makeNote = (
  path: string,
  overrides: Partial<NoteSummary> = {},
): NoteSummary => ({
  path,
  name: path.replace(/^notes\/|\.md$/g, ''),
  title: path,
  updatedAt: '2026-01-01T00:00:00.000Z',
  collectionIds: [],
  ...overrides,
});

const noteCollections: Collection[] = [
  { id: 'n-ideas', name: 'Ideas', createdAt: '2026-01-01T00:00:00.000Z' },
  {
    id: 'n-drafts',
    name: 'Drafts',
    parentId: 'n-ideas',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'n-empty',
    name: 'Empty Note Col',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

test('notesInCollection returns notes explicitly assigned to the given note collection', () => {
  const inBoth = makeNote('notes/both.md', {
    collectionIds: ['n-ideas', 'n-drafts'],
  });
  const inIdeas = makeNote('notes/ideas.md', { collectionIds: ['n-ideas'] });
  const unfiled = makeNote('notes/unfiled.md');

  expect(
    notesInCollection([inBoth, inIdeas, unfiled], 'n-ideas').map((n) => n.path),
  ).toEqual(['notes/both.md', 'notes/ideas.md']);
  expect(
    notesInCollection([inBoth, inIdeas, unfiled], 'n-drafts').map(
      (n) => n.path,
    ),
  ).toEqual(['notes/both.md']);
  expect(notesInCollection([inBoth, inIdeas, unfiled], 'n-empty')).toEqual([]);
});

test('unfiledNotes returns notes with no valid note collection membership', () => {
  const notes = [
    makeNote('notes/in-note-col.md', { collectionIds: ['n-ideas'] }),
    makeNote('notes/dangling.md', { collectionIds: ['deleted-col'] }),
    makeNote('notes/citation-col.md', { collectionIds: ['c-root'] }),
    makeNote('notes/unfiled.md'),
  ];
  expect(unfiledNotes(notes, noteCollections).map((n) => n.path)).toEqual([
    'notes/dangling.md',
    'notes/citation-col.md',
    'notes/unfiled.md',
  ]);
});
