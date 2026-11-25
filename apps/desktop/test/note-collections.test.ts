import { expect, test } from 'bun:test';
import type { Collection, NoteSummary } from '@ziegel/shared';
import {
  noteMembershipIds,
  notesInCollection,
  unfiledNotes,
  visibleMirroredCollectionIds,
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
  mirroredCollectionIds: [],
  ...overrides,
});

const collections: Collection[] = [
  { id: 'c-root', name: 'Root' },
  { id: 'c-child', name: 'Child', parentId: 'c-root' },
  { id: 'c-empty', name: 'Empty' },
  { id: 'c-empty-child', name: 'Empty Child', parentId: 'c-empty' },
];

const noteCollections: Collection[] = [
  { id: 'n-ideas', name: 'Ideas' },
  { id: 'n-empty', name: 'Empty Note Col' },
];

test('visibleMirroredCollectionIds hides empty branches and keeps ancestors of populated descendants', () => {
  const linked = makeNote('notes/paper.md', {
    sourceId: 's1',
    mirroredCollectionIds: ['c-child'],
  });
  expect(visibleMirroredCollectionIds(collections, [linked])).toEqual(
    new Set(['c-root', 'c-child']),
  );

  // Standalone notes placed inside a citation collection also reveal its ancestor chain.
  const standalone = makeNote('notes/synthesis.md', {
    collectionIds: ['c-empty-child'],
  });
  expect(visibleMirroredCollectionIds(collections, [standalone])).toEqual(
    new Set(['c-empty', 'c-empty-child']),
  );

  // Notes only in custom note collections reveal no citation collections.
  const customOnly = makeNote('notes/idea.md', { collectionIds: ['n-ideas'] });
  expect(visibleMirroredCollectionIds(collections, [customOnly])).toEqual(
    new Set(),
  );
});

test('visibleMirroredCollectionIds terminates cleanly even on cyclic parent references', () => {
  const cyclic: Collection[] = [
    { id: 'a', name: 'A', parentId: 'b' },
    { id: 'b', name: 'B', parentId: 'a' },
  ];
  const note = makeNote('notes/a.md', { mirroredCollectionIds: ['a'] });
  expect(visibleMirroredCollectionIds(cyclic, [note])).toEqual(
    new Set(['a', 'b']),
  );
});

test('notesInCollection combines mirrored and explicit memberships without duplicating notes', () => {
  const both = makeNote('notes/both.md', {
    sourceId: 's1',
    collectionIds: ['c-root', 'n-ideas'],
    mirroredCollectionIds: ['c-root'],
  });
  const mirroredOnly = makeNote('notes/mirrored.md', {
    sourceId: 's2',
    mirroredCollectionIds: ['c-root'],
  });
  const explicitOnly = makeNote('notes/standalone.md', {
    collectionIds: ['c-root'],
  });
  const other = makeNote('notes/other.md', { collectionIds: ['n-ideas'] });

  expect(noteMembershipIds(both)).toEqual(['c-root', 'n-ideas']);
  expect(
    notesInCollection([both, mirroredOnly, explicitOnly, other], 'c-root').map(
      (n) => n.path,
    ),
  ).toEqual(['notes/both.md', 'notes/mirrored.md', 'notes/standalone.md']);
  expect(
    notesInCollection([both, mirroredOnly, explicitOnly, other], 'n-ideas').map(
      (n) => n.path,
    ),
  ).toEqual(['notes/both.md', 'notes/other.md']);
});

test('unfiledNotes returns notes with no valid citation or custom note collection membership', () => {
  const notes = [
    makeNote('notes/in-cit.md', { mirroredCollectionIds: ['c-root'] }),
    makeNote('notes/in-note-col.md', { collectionIds: ['n-ideas'] }),
    makeNote('notes/dangling.md', { collectionIds: ['deleted-col'] }),
    makeNote('notes/unfiled.md'),
  ];
  expect(
    unfiledNotes(notes, collections, noteCollections).map((n) => n.path),
  ).toEqual(['notes/dangling.md', 'notes/unfiled.md']);
});
