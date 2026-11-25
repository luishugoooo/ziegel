import type {
  Collection,
  SourceAuthor,
  SourceItem,
  SourceType,
} from '@ziegel/shared';

export const sourceTypes: { value: SourceType; label: string }[] = [
  { value: 'article', label: 'Journal article' },
  { value: 'inproceedings', label: 'Conference paper' },
  { value: 'book', label: 'Book' },
  { value: 'incollection', label: 'Book chapter' },
  { value: 'phdthesis', label: 'Doctoral thesis' },
  { value: 'mastersthesis', label: 'Master’s thesis' },
  { value: 'techreport', label: 'Technical report' },
  { value: 'preprint', label: 'Preprint' },
  { value: 'webpage', label: 'Webpage' },
  { value: 'misc', label: 'Other' },
];

export function collectionPath(collections: Collection[], id: string) {
  const names: string[] = [];
  const seen = new Set<string>();
  let item = collections.find((collection) => collection.id === id);
  while (item && !seen.has(item.id)) {
    names.unshift(item.name);
    seen.add(item.id);
    item = collections.find((collection) => collection.id === item?.parentId);
  }
  return names.join(' / ');
}

export function collectionOptions(
  collections: Collection[],
  rootLabel: string,
) {
  return [
    { value: '', label: rootLabel },
    ...collections
      .map(({ id }) => ({ value: id, label: collectionPath(collections, id) }))
      .sort((first, second) => first.label.localeCompare(second.label)),
  ];
}

export function authorName(author: SourceAuthor) {
  return (
    author.literal ?? [author.last, author.first].filter(Boolean).join(', ')
  );
}

export function authorYear(source: Pick<SourceItem, 'authors' | 'year'>) {
  const first = source.authors[0];
  return [first?.literal ?? first?.last, source.year].filter(Boolean).join(' ');
}

export function matchesSource(source: SourceItem, query: string) {
  const searchable = [
    source.title,
    source.citekey,
    source.year,
    ...source.authors.map(authorName),
  ]
    .join(' ')
    .toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((part) => searchable.includes(part));
}
