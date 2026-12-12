import type { SourceAuthor } from './types.js';

export function authorSortKey(author?: SourceAuthor): string {
  return author?.kind === 'org' ? author.name : (author?.last ?? '');
}

export function formatAuthorName(author: SourceAuthor): string {
  return author.kind === 'org'
    ? author.name
    : [author.first, author.last].filter(Boolean).join(' ');
}

// Publishers sometimes export the typography of the printed byline.
// Leave mixed-case spellings and ambiguous single names (e.g. acronyms) alone.
export function normalizeMetadataAuthor(author: SourceAuthor): SourceAuthor {
  if (
    author.kind !== 'person' ||
    !author.first ||
    /\p{Ll}/u.test(author.first + author.last)
  )
    return author;

  const nameCase = (name: string) =>
    name.replace(
      /(\p{Lu})([\p{Lu}\p{M}]+)/gu,
      (_, head, tail) => head + tail.toLowerCase(),
    );
  return {
    ...author,
    first: nameCase(author.first),
    last: nameCase(author.last),
  };
}

export function isSourceAuthor(raw: unknown): raw is SourceAuthor {
  if (!raw || typeof raw !== 'object' || !('kind' in raw)) return false;
  return raw.kind === 'org'
    ? 'name' in raw && typeof raw.name === 'string'
    : raw.kind === 'person' &&
        'last' in raw &&
        typeof raw.last === 'string' &&
        (!('first' in raw) ||
          raw.first === undefined ||
          typeof raw.first === 'string');
}

export function parseSourceAuthor(raw: unknown): SourceAuthor | undefined {
  if (isSourceAuthor(raw)) return raw;
  if (raw && typeof raw === 'object') {
    // Migrate author records from projects written before the discriminant.
    if (
      'literal' in raw &&
      typeof raw.literal === 'string' &&
      raw.literal.trim()
    ) {
      return { kind: 'org', name: raw.literal.trim() };
    }
    if ('last' in raw && typeof raw.last === 'string' && raw.last.trim()) {
      const first =
        'first' in raw && typeof raw.first === 'string'
          ? raw.first.trim()
          : undefined;
      return {
        kind: 'person',
        last: raw.last.trim(),
        ...(first ? { first } : {}),
      };
    }
  }
  if (typeof raw !== 'string') return;
  const name = stripAuthorAffiliations(raw).replace(/\s+/g, ' ').trim();
  if (!name) return;
  if (isOrganizationAuthor(name)) return { kind: 'org', name };
  const [last, given, ...suffix] = name.split(',').map((part) => part.trim());
  if (last && given) {
    return {
      kind: 'person',
      last: [last, ...suffix.filter(Boolean)].join(', '),
      first: given,
    };
  }
  const space = name.lastIndexOf(' ');
  return space < 0
    ? { kind: 'person', last: name }
    : {
        kind: 'person',
        first: name.slice(0, space),
        last: name.slice(space + 1),
      };
}
export function stripAuthorAffiliations(name: string): string {
  return name
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹*†‡§¶#⁎]/g, '')
    .replace(/[\s,\d]+$/, '')
    .trim();
}

function isOrganizationAuthor(name: string): boolean {
  return /\b(?:collaboration|consortium|group|committee|university|institute|cent(?:er|re)|team|association|commission|department|foundation|librar(?:y|ies)|ministry|OECD|WHO|World Bank|United Nations)\b/i.test(
    name,
  );
}
