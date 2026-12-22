import type {
  Collection,
  SourceAttachment,
  SourceItem,
  SourceType,
} from '@ziegel/shared';
import {
  authorSortKey,
  formatAuthorName,
  sourceTypeLabels,
} from '@ziegel/shared';

export const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export const sourceTypes = Object.entries(sourceTypeLabels).map(
  ([value, label]) => ({ value: value as SourceType, label }),
);

export function attachmentTooltip(file: SourceAttachment) {
  return file.name ? `${file.name} — ${file.path}` : file.path;
}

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

export function authorYear(source: Pick<SourceItem, 'authors' | 'year'>) {
  return [authorSortKey(source.authors[0]), source.year]
    .filter(Boolean)
    .join(' ');
}

export function matchesSource(source: SourceItem, query: string) {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const parts = trimmed.toLowerCase().split(/\s+/);
  const searchable = [
    source.title,
    source.citekey,
    source.year,
    source.venue,
    source.doi,
    source.isbn,
    source.issn,
    source.publisher,
    sourceTypeLabels[source.type],
    ...source.tags,
    ...(source.editors ?? []).map(formatAuthorName),
    ...(source.translators ?? []).map(formatAuthorName),
    ...source.authors.map(formatAuthorName),
  ]
    .join(' ')
    .toLowerCase();
  return parts.every((part) => searchable.includes(part));
}
