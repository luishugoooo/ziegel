import { authorSortKey } from './authors.js';
import type { SourceAuthor } from './types.js';

const stopwords = new Set(['the', 'a', 'an', 'on', 'of', 'in', 'for', 'to']);
const transliterations: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
};

function fold(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæœøłđðþı]/g, (letter) => transliterations[letter]);
}

export function sanitizeCitekey(raw: string): string {
  return fold(raw).replace(/[^a-z0-9]/g, '');
}

const validCitekeyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const uriSchemePrefix = /^(?:https?|ftp|file|urn|doi|mailto):/i;

/**
 * Validate a citation key against Ziegel's accepted citekey syntax while
 * rejecting URI-shaped identifiers (e.g. Zotero item URIs).
 */
export function isValidCitekey(raw: string): boolean {
  const trimmed = raw.trim();
  return validCitekeyPattern.test(trimmed) && !uriSchemePrefix.test(trimmed);
}

function collisionSuffix(index: number): string {
  let suffix = '';
  for (; index > 0; index = Math.floor((index - 1) / 26)) {
    suffix = String.fromCharCode(97 + ((index - 1) % 26)) + suffix;
  }
  return suffix;
}

export function generateCitekey(
  source: {
    authors?: SourceAuthor[];
    editors?: SourceAuthor[];
    year?: string;
    title?: string;
  },
  existingKeys?: Iterable<string>,
): string {
  const author = source.authors?.[0] ?? source.editors?.[0];
  const surname = sanitizeCitekey(authorSortKey(author)) || 'anon';
  const year = source.year?.match(/\b\d{4}\b/)?.[0] ?? '';
  const words = fold(source.title ?? '').match(/[a-z0-9]+/g) ?? [];
  const titleWord =
    words.find((word) => !stopwords.has(word)) ?? words[0] ?? 'untitled';
  const base = surname + year + titleWord;
  const used = new Set(existingKeys);
  let key = base;
  for (let index = 1; used.has(key); index++)
    key = base + collisionSuffix(index);
  return key;
}
