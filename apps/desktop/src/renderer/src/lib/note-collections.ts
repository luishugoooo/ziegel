import type { Collection, NoteSummary } from '@ziegel/shared';

/** Notes explicitly assigned to a note collection. */
export function notesInCollection(
  notes: NoteSummary[],
  collectionId: string,
): NoteSummary[] {
  return notes.filter((note) => note.collectionIds.includes(collectionId));
}

/** Notes not belonging to any existing note collection. */
export function unfiledNotes(
  notes: NoteSummary[],
  noteCollections: Collection[],
): NoteSummary[] {
  const valid = new Set(noteCollections.map(({ id }) => id));
  return notes.filter(
    (note) => !note.collectionIds.some((id) => valid.has(id)),
  );
}
