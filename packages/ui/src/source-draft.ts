import {
  formatAuthorName,
  parseSourceAuthor,
  type SourceItem,
} from '@ziegel/shared';

export const basicFields = [
  { key: 'year', label: 'Year' },
  { key: 'venue', label: 'Venue' },
  { key: 'doi', label: 'DOI' },
  { key: 'url', label: 'URL' },
] as const;
export const extendedFields = [
  { key: 'date', label: 'Publication date' },
  { key: 'accessed', label: 'Access date' },
  { key: 'edition', label: 'Edition' },
  { key: 'place', label: 'Place' },
  { key: 'series', label: 'Series' },
  { key: 'language', label: 'Language' },
  { key: 'issn', label: 'ISSN' },
  { key: 'number', label: 'Number' },
  { key: 'version', label: 'Version' },
  { key: 'volume', label: 'Volume' },
  { key: 'issue', label: 'Issue' },
  { key: 'pages', label: 'Pages' },
  { key: 'publisher', label: 'Publisher' },
  { key: 'arxivId', label: 'arXiv' },
  { key: 'isbn', label: 'ISBN' },
] as const;

export function sourceDraft(source?: Partial<SourceItem>) {
  return {
    title: source?.title ?? '',
    type: source?.type ?? 'misc',
    editors: (source?.editors ?? []).map(formatAuthorName).join('; '),
    translators: (source?.translators ?? []).map(formatAuthorName).join('; '),
    date: source?.date ?? '',
    accessed: source?.accessed ?? '',
    edition: source?.edition ?? '',
    place: source?.place ?? '',
    series: source?.series ?? '',
    language: source?.language ?? '',
    issn: source?.issn ?? '',
    number: source?.number ?? '',
    version: source?.version ?? '',
    authorText: (source?.authors ?? []).map(formatAuthorName).join('; '),
    year: source?.year ?? '',
    venue: source?.venue ?? '',
    doi: source?.doi ?? '',
    url: source?.url ?? '',
    volume: source?.volume ?? '',
    issue: source?.issue ?? '',
    pages: source?.pages ?? '',
    publisher: source?.publisher ?? '',
    arxivId: source?.arxivId ?? '',
    isbn: source?.isbn ?? '',
    abstract: source?.abstract ?? '',
    tagsText: (source?.tags ?? []).join(', '),
    citekey: source?.citekey ?? '',
  };
}

export type SourceDraft = ReturnType<typeof sourceDraft>;

type SourceField = (typeof basicFields | typeof extendedFields)[number]['key'];

export function setSourceField(
  draft: SourceDraft,
  key: SourceField,
  value: string,
) {
  draft[key] = value;
  if (key === 'date' && /^\d{4}/.test(value)) draft.year = value.slice(0, 4);
  if (key === 'year' && /^\d{4}$/.test(value) && draft.date)
    draft.date = draft.date.replace(/^\d{4}/, value);
}

function parsePeople(text: string) {
  return text
    .split(';')
    .map(parseSourceAuthor)
    .filter((author) => author !== undefined);
}

function parseTags(value: string): string[] {
  return [
    ...new Set(
      value
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

export function sourceInput(
  draft: SourceDraft,
  original?: Partial<SourceItem>,
) {
  const initial = original && sourceDraft(original);
  const authors =
    original && draft.authorText === initial?.authorText
      ? (original.authors ?? [])
      : parsePeople(draft.authorText);
  const tags =
    original && draft.tagsText === initial?.tagsText
      ? (original.tags ?? [])
      : parseTags(draft.tagsText);
  const fields = Object.fromEntries(
    [...basicFields, ...extendedFields, { key: 'abstract' as const }].map(
      ({ key }) => [key, draft[key].trim() || undefined],
    ),
  );
  function people(key: 'editors' | 'translators') {
    if (original && draft[key] === initial?.[key]) return original[key];
    const values = parsePeople(draft[key]);
    return values.length ? values : undefined;
  }
  const year = draft.year.trim() || draft.date.match(/^\d{4}/)?.[0];
  return {
    ...fields,
    year,
    title: draft.title.trim(),
    type: draft.type,
    authors,
    editors: people('editors'),
    translators: people('translators'),
    tags,
  };
}
