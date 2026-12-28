import { authorSortKey, stripAuthorAffiliations } from './authors.js';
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

export function prepareTitle(title: string) {
  return prepareNormalizedTitle(normalizeTitle(title));
}

function prepareNormalizedTitle(text: string) {
  const tokens = new Set(text ? text.split(' ') : []);
  const chars = [...text];
  const pairs = new Map<string, number>();
  for (let index = 1; index < chars.length; index++) {
    const pair = chars[index - 1] + chars[index];
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return { text, tokens, pairs, pairCount: chars.length - 1 };
}

export function preparedTitleSimilarity(
  left: ReturnType<typeof prepareTitle>,
  right: ReturnType<typeof prepareTitle>,
  minimum = 0,
): number {
  if (!left.text || !right.text) return 0;
  if (left.text === right.text) return 1;
  let intersection = 0;
  for (const token of left.tokens) if (right.tokens.has(token)) intersection++;
  const jaccard =
    intersection / (left.tokens.size + right.tokens.size - intersection);
  // Even perfect bigram overlap cannot raise the mean past this bound.
  if ((jaccard + 1) / 2 < minimum) return 0;
  let sharedPairs = 0;
  for (const [pair, count] of left.pairs) {
    sharedPairs += Math.min(count, right.pairs.get(pair) ?? 0);
  }
  const pairCount = left.pairCount + right.pairCount;
  return (jaccard + (pairCount ? (2 * sharedPairs) / pairCount : 0)) / 2;
}

export function titleSimilarity(a: string, b: string): number {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  return preparedTitleSimilarity(
    prepareNormalizedTitle(left),
    prepareNormalizedTitle(right),
  );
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
    /^(?:this page intentionally left blank|(?:NBER )?working paper series|discussion paper series|working paper number \d+)[.\s]*$/i.test(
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

function normalizedSurname(author?: SourceAuthor): string {
  const name = authorSortKey(author);
  return stripAuthorAffiliations(
    author?.kind === 'person' ? name.split(',')[0] : name,
  );
}

export function firstAuthorKey(
  authors: SourceAuthor[] | undefined,
): string | undefined {
  return words(normalizedSurname(authors?.[0])).join('') || undefined;
}

function givenInitialsMatch(
  rawA: string,
  wordsA: string[],
  rawB: string,
  wordsB: string[],
): boolean {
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

export function prepareFirstAuthor(authors?: SourceAuthor[]) {
  const author = authors?.[0];
  if (!author) return;
  const tokens = words(normalizedSurname(author));
  const names = tokens.length ? [tokens.join('')] : [];
  if (author.kind === 'person' && tokens.length > 1)
    names.push(tokens[tokens.length - 1]);
  const first = author.kind === 'person' ? (author.first ?? '') : '';
  return { kind: author.kind, names, first, initials: words(first) };
}

export function preparedAuthorsMatch(
  left: ReturnType<typeof prepareFirstAuthor>,
  right: ReturnType<typeof prepareFirstAuthor>,
): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  if (!left.names.some((name) => right.names.includes(name))) return false;
  return givenInitialsMatch(
    left.first,
    left.initials,
    right.first,
    right.initials,
  );
}

export function firstAuthorMatches(
  a: SourceAuthor[] | undefined,
  b: SourceAuthor[] | undefined,
): boolean {
  return preparedAuthorsMatch(prepareFirstAuthor(a), prepareFirstAuthor(b));
}
