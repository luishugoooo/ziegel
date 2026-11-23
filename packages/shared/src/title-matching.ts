import type { SourceAuthor } from './types.js';

function words(value: string): string[] {
  return (
    value
      .normalize('NFKD')
      .replace(/[ßẞ]/g, 'ss')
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

export function subtitleAwareTitleSimilarity(a: string, b: string): number {
  const main = (title: string) => title.split(/[:：]|\s+[–—]\s+/)[0];
  return Math.max(
    titleSimilarity(a, b),
    titleSimilarity(main(a), b),
    titleSimilarity(a, main(b)),
  );
}

export const supplementaryTitle =
  /^(?:online\s+appendix|supplementary\s+(?:materials?|information|data|appendix|file)|supporting\s+information|appendix)$/i;

export function isCorruptedOrPlaceholderTitle(title: string): boolean {
  const text = title.trim();
  if (
    /\uFFFD/.test(text) ||
    /^(?:this page intentionally left blank|(?:NBER )?working paper series|discussion paper series|working paper number \d+|MIT Architecture|university of copenhagen)[.\s]*$/i.test(
      text,
    ) ||
    /^\d+(?:\.\d+)*\.?\s+(?:introduction|background|methods?|related work|conclusion|abstract)\b/i.test(
      text,
    ) ||
    supplementaryTitle.test(text)
  )
    return true;
  const tokens = text.split(/\s+/);
  const cmapTokens = tokens.filter(
    (token) =>
      /^[\d'`][A-Z]{2,}|^[A-Z]{2,}(?:[&\d][A-Z]{2,})+$/u.test(token) ||
      /(?:[a-z][A-Z]){3}/u.test(token),
  );
  return (
    (cmapTokens.length >= 2 && cmapTokens.length / tokens.length >= 0.4) ||
    (tokens.length >= 5 &&
      tokens.every((token) => /^[\p{Lu}]{1,2}$/u.test(token)) &&
      tokens.filter((token) => token.length === 1).length >= tokens.length / 2)
  );
}

export function stripAuthorAffiliations(name: string): string {
  return name
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹*†‡§¶#⁎]/g, '')
    .replace(/[\s,\d]+$/, '')
    .trim();
}

export function isOrganizationAuthor(name: string): boolean {
  return /\b(?:collaboration|consortium|group|committee|university|institute|cent(?:er|re)|team|association|commission|department|foundation|librar(?:y|ies)|ministry|OECD|WHO|World Bank|United Nations)\b/i.test(
    name,
  );
}

export function firstAuthorKey(
  authors: SourceAuthor[] | undefined,
): string | undefined {
  return (
    words(stripAuthorAffiliations(authors?.[0]?.last ?? '')).join('') ||
    undefined
  );
}

function givenInitialsMatch(rawA: string, rawB: string): boolean {
  const wordsA = words(rawA);
  const wordsB = words(rawB);
  const first = wordsA[0];
  const other = wordsB[0];
  if (!first || !other) return true;
  if (first === other) return true;
  if ((first.length === 1 || other.length === 1) && first[0] === other[0])
    return true;
  const isCompactInitials = (raw: string, tokens: string[]) =>
    tokens.length === 1 &&
    tokens[0].length >= 2 &&
    tokens[0].length <= 3 &&
    !/\p{Ll}/u.test(raw);
  const matchCompact = (initials: string, targetWords: string[]) => {
    if (initials[0] !== targetWords[0]?.[0]) return false;
    if (targetWords.length === 1) return true;
    const targetInitials = targetWords.map((w) => w[0]).join('');
    return (
      targetInitials.startsWith(initials) || initials.startsWith(targetInitials)
    );
  };
  if (isCompactInitials(rawA, wordsA) && matchCompact(first, wordsB))
    return true;
  if (isCompactInitials(rawB, wordsB) && matchCompact(other, wordsA))
    return true;
  return false;
}

export function firstAuthorMatches(
  a: SourceAuthor[] | undefined,
  b: SourceAuthor[] | undefined,
): boolean {
  const left = a?.[0];
  const right = b?.[0];
  if (!left || !right) return false;
  const surnames = (author: SourceAuthor) => {
    const tokens = words(stripAuthorAffiliations(author.last));
    return author.literal && isOrganizationAuthor(author.literal)
      ? [tokens.join('')]
      : [tokens.join(''), tokens.at(-1)];
  };
  const rightNames = surnames(right);
  if (!surnames(left).some((name) => name && rightNames.includes(name)))
    return false;
  return givenInitialsMatch(left.first ?? '', right.first ?? '');
}
