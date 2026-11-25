import type { Collection, NoteSummary } from '@ziegel/shared';

/** All effective collection IDs a note appears under (mirrored + explicit). */
export function noteMembershipIds(note: NoteSummary): string[] {
  return [...new Set([...note.mirroredCollectionIds, ...note.collectionIds])];
}

/** Notes belonging to a collection via mirrored citation membership or explicit assignment. */
export function notesInCollection(
  notes: NoteSummary[],
  collectionId: string,
): NoteSummary[] {
  return notes.filter(
    (note) =>
      note.mirroredCollectionIds.includes(collectionId) ||
      note.collectionIds.includes(collectionId),
  );
}

/**
 * Citation collection IDs visible in the Notes tree: any citation collection that
 * directly contains at least one note (linked or standalone) or has a descendant that does.
 */
export function visibleMirroredCollectionIds(
  collections: Collection[],
  notes: NoteSummary[],
): Set<string> {
  const byId = new Map(
    collections.map((collection) => [collection.id, collection]),
  );
  const visible = new Set<string>();
  for (const note of notes) {
    for (const id of noteMembershipIds(note)) {
      let current = byId.get(id);
      while (current && !visible.has(current.id)) {
        visible.add(current.id);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
    }
  }
  return visible;
}

/** Notes not belonging to any existing citation collection or custom note collection. */
export function unfiledNotes(
  notes: NoteSummary[],
  collections: Collection[],
  noteCollections: Collection[],
): NoteSummary[] {
  const valid = new Set([
    ...collections.map(({ id }) => id),
    ...noteCollections.map(({ id }) => id),
  ]);
  return notes.filter(
    (note) => !noteMembershipIds(note).some((id) => valid.has(id)),
  );
}
