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

const collectionPathCache = new WeakMap<Collection[], Map<string, string>>();

export function collectionPath(collections: Collection[], id: string) {
  let cached = collectionPathCache.get(collections);
  if (!cached) {
    cached = new Map<string, string>();
    const byId = new Map(
      collections.map((collection) => [collection.id, collection]),
    );
    for (const collection of collections) {
      const names: string[] = [];
      const seen = new Set<string>();
      let item: Collection | undefined = collection;
      while (item && !seen.has(item.id)) {
        names.unshift(item.name);
        seen.add(item.id);
        item = item.parentId ? byId.get(item.parentId) : undefined;
      }
      cached.set(collection.id, names.join(' / '));
    }
    collectionPathCache.set(collections, cached);
  }
  return cached.get(id) ?? '';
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

const sourceHaystackCache = new WeakMap<SourceItem, string>();

function sourceHaystack(source: SourceItem): string {
  let cached = sourceHaystackCache.get(source);
  if (cached === undefined) {
    cached = [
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
    sourceHaystackCache.set(source, cached);
  }
  return cached;
}

export function matchesSource(source: SourceItem, query: string) {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const parts = trimmed.toLowerCase().split(/\s+/);
  const searchable = sourceHaystack(source);
  return parts.every((part) => searchable.includes(part));
}
