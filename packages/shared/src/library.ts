import { isDenseArray, sourceAttachments } from './attachments.js';
import { formatAuthorName } from './authors.js';
import type { SourceItem } from './types.js';

export const filterFields = {
  tag: 'Tag',
  collection: 'Collection',
  type: 'Source type',
  read: 'Read status',
  attachment: 'Attachment',
  year: 'Year',
  title: 'Title',
  author: 'Author',
  editor: 'Editor',
  translator: 'Translator',
  venue: 'Venue',
  publisher: 'Publisher',
  citekey: 'Citation key',
  doi: 'DOI',
  isbn: 'ISBN',
  issn: 'ISSN',
  language: 'Language',
  abstract: 'Abstract',
  series: 'Series',
  place: 'Place',
  date: 'Publication date',
  accessed: 'Access date',
};
export type FilterField = keyof typeof filterFields;
export const filterOperators = {
  is: 'is',
  isNot: 'is not',
  contains: 'contains',
  before: 'before',
  after: 'after',
  empty: 'is empty',
  present: 'is present',
};
export type FilterOperator = keyof typeof filterOperators;
export interface FilterRule {
  field: FilterField;
  operator: FilterOperator;
  value: string;
}
export interface LibraryFilter {
  query: string;
  collection: string;
  match: 'all' | 'any';
  rules: FilterRule[];
}
export interface SmartCollection extends LibraryFilter {
  id: string;
  name: string;
}
export function operatorsFor(field: FilterField): FilterOperator[] {
  if (field === 'read' || field === 'type') return ['is', 'isNot'];
  const common: FilterOperator[] = ['is', 'isNot', 'empty', 'present'];
  if (field === 'tag' || field === 'collection' || field === 'attachment')
    return common;
  if (field === 'year' || field === 'date' || field === 'accessed')
    return [...common, 'before', 'after'];
  return ['contains', ...common];
}
export function isSmartCollection(input: unknown): input is SmartCollection {
  const v = input as SmartCollection;
  return (
    !!v &&
    typeof v.id === 'string' &&
    !!v.id.trim() &&
    typeof v.name === 'string' &&
    !!v.name.trim() &&
    typeof v.query === 'string' &&
    typeof v.collection === 'string' &&
    (v.match === 'all' || v.match === 'any') &&
    isDenseArray(v.rules) &&
    v.rules.every(
      (rule) =>
        rule &&
        typeof rule.field === 'string' &&
        Object.hasOwn(filterFields, rule.field) &&
        operatorsFor(rule.field).includes(rule.operator) &&
        typeof rule.value === 'string' &&
        (['empty', 'present'].includes(rule.operator) || !!rule.value.trim()),
    )
  );
}
export function validSmartCollections(value: unknown) {
  return (
    value === undefined ||
    (isDenseArray(value) &&
      value.every(isSmartCollection) &&
      new Set(value.map((v) => v.id)).size === value.length)
  );
}

function values(
  source: SourceItem,
  field: FilterField,
  read: boolean,
): string[] {
  switch (field) {
    case 'tag':
      return source.tags;
    case 'collection':
      return source.collectionIds;
    case 'read':
      return [read ? 'read' : 'unread'];
    case 'attachment':
      return sourceAttachments(source).map((file) => file.kind);
    case 'author':
      return source.authors.map(formatAuthorName);
    case 'editor':
      return (source.editors ?? []).map(formatAuthorName);
    case 'translator':
      return (source.translators ?? []).map(formatAuthorName);
    default:
      return source[field] ? [source[field]] : [];
  }
}
export function matchesRules(
  source: SourceItem,
  filter: Pick<LibraryFilter, 'rules' | 'match'>,
  read: boolean,
) {
  const test = ({ field, operator, value }: FilterRule) => {
    const entries = values(source, field, read);
    const target = value.trim().toLowerCase();
    switch (operator) {
      case 'empty':
        return !entries.length;
      case 'present':
        return !!entries.length;
      case 'contains':
        return entries.some((v) => v.toLowerCase().includes(target));
      case 'before':
      case 'after':
        return entries.some((v) => {
          const diff =
            field === 'year'
              ? Number(v) - Number(target)
              : v.localeCompare(target);
          return operator === 'before' ? diff < 0 : diff > 0;
        });
      default: {
        const found =
          field === 'tag' || field === 'collection'
            ? entries.includes(value)
            : entries.some((v) => v.toLowerCase() === target);
        return operator === 'is' ? found : !found;
      }
    }
  };
  return (
    !filter.rules.length ||
    (filter.match === 'all'
      ? filter.rules.every(test)
      : filter.rules.some(test))
  );
}
