import { firstAuthorKey, normalizeTitle } from './title-matching.js';
import type { SourceAuthor } from './types.js';
export function authorSurnameOverlap(
  left: SourceAuthor[] | undefined,
  right: SourceAuthor[] | undefined,
): number {
  if (!left?.length || !right?.length) return 0;
  const surnameSet = (authors: SourceAuthor[]) =>
    new Set(
      authors
        .map((a) => firstAuthorKey([a]))
        .filter((k): k is string => Boolean(k && k.length >= 2)),
    );
  const rightSet = surnameSet(right);
  let count = 0;
  for (const name of surnameSet(left)) {
    if (rightSet.has(name)) count++;
  }
  return count;
}

export function meaningfulWords(title: string): string[] {
  return normalizeTitle(title)
    .split(' ')
    .filter(
      (word) =>
        word.length > 1 &&
        !/^(?:and|or|of|in|on|for|to|by|with|from|at|as|is|be)$/.test(word),
    );
}
