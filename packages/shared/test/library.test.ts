import { expect, test } from 'bun:test';
import {
  type FilterRule,
  generateBibtex,
  generateRis,
  matchesRules,
  parseBibtex,
  parseCslJson,
  parseRis,
  type SourceItem,
  toCslItem,
} from '../src/index.js';

const source: SourceItem = {
  id: 'one',
  citekey: 'fields',
  title: 'Field notes',
  type: 'book',
  authors: [{ kind: 'person', last: 'Miller', first: 'Jane' }],
  editors: [{ kind: 'person', first: 'Ada', last: 'Ng' }],
  translators: [{ kind: 'person', first: 'A', last: 'Weber' }],
  tags: ['work'],
  collectionIds: ['a'],
  highlights: [],
  createdAt: '2026',
  updatedAt: '2026',
  year: '2022',
  date: '2022-01-03',
  accessed: '2023-08-03',
  edition: '2',
  series: 'Science',
  place: 'London',
  language: 'en',
  issn: '1234-567X',
  version: '4',
};
test('bibliography formats preserve types, secondary creators, publication details and dates', () => {
  for (const type of [
    'dataset',
    'software',
    'standard',
    'patent',
    'magazine',
    'newspaper',
  ] as const) {
    const { id, createdAt, updatedAt, collectionIds, highlights, ...expected } =
      { ...source, type };
    const item = { ...source, type };
    for (const entry of [
      parseRis(generateRis([item])),
      parseBibtex(generateBibtex([item])),
      parseCslJson(JSON.stringify([toCslItem(item)])),
    ]) {
      expect(entry).toHaveLength(1);
      expect(entry[0].source).toMatchObject(expected);
    }
  }
});
test('filters match individual tags and creators, numeric years and current reader status', () => {
  const rules: FilterRule[] = [
    { field: 'tag', operator: 'is', value: 'work' },
    { field: 'year', operator: 'after', value: '2020' },
    { field: 'editor', operator: 'contains', value: 'ADA' },
    { field: 'read', operator: 'is', value: 'unread' },
    { field: 'attachment', operator: 'empty', value: '' },
  ];
  expect(matchesRules(source, { match: 'all', rules }, false)).toBe(true);
  expect(matchesRules(source, { match: 'all', rules }, true)).toBe(false);
  expect(matchesRules(source, { match: 'any', rules }, true)).toBe(true);
  expect(
    matchesRules(
      source,
      { match: 'any', rules: [{ field: 'tag', operator: 'is', value: 'wor' }] },
      false,
    ),
  ).toBe(false);
});
