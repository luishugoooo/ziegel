import type { SourceAuthor } from './types.js';

function words(value: string): string[] {
  return (
    value
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

export function normalizeTitle(title: string): string {
  return words(title)
    .filter((word) => !['a', 'an', 'the'].includes(word))
    .join(' ');
}

function bigrams(text: string): Map<string, number> {
  const chars = [...text];
  const counts = new Map<string, number>();
  for (let index = 1; index < chars.length; index++) {
    const pair = chars[index - 1] + chars[index];
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return counts;
}

export function titleSimilarity(a: string, b: string): number {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const leftTokens = new Set(left.split(' '));
  const rightTokens = new Set(right.split(' '));
  const intersection = [...leftTokens].filter((token) =>
    rightTokens.has(token),
  ).length;
  const jaccard =
    intersection / (leftTokens.size + rightTokens.size - intersection);
  const rightPairs = bigrams(right);
  let sharedPairs = 0;
  for (const [pair, count] of bigrams(left)) {
    sharedPairs += Math.min(count, rightPairs.get(pair) ?? 0);
  }
  const pairCount = [...left].length + [...right].length - 2;
  return (jaccard + (pairCount ? (2 * sharedPairs) / pairCount : 0)) / 2;
}

export function firstAuthorKey(
  authors: SourceAuthor[] | undefined,
): string | undefined {
  return words(authors?.[0]?.last ?? '').join('') || undefined;
}

export function firstAuthorMatches(
  a: SourceAuthor[] | undefined,
  b: SourceAuthor[] | undefined,
): boolean {
  const left = a?.[0];
  const right = b?.[0];
  if (!left || !right) return false;
  const last = firstAuthorKey(a);
  if (!last || last !== firstAuthorKey(b)) return false;
  const first = words(left.first ?? '')[0];
  const other = words(right.first ?? '')[0];
  return (
    !first ||
    !other ||
    first === other ||
    ((first.length === 1 || other.length === 1) && first[0] === other[0])
  );
}
