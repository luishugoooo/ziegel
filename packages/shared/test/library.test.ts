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
  attachments: [],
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
    const {
      id,
      createdAt,
      updatedAt,
      collectionIds,
      attachments: _attachments,
      highlights,
      ...expected
    } = { ...source, type };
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
test('Typst bibliography retains the known precision of zero-filled dates', () => {
  for (const [date, expected] of [
    ['2016.00.00', '2016'],
    ['2016-00-00', '2016'],
    ['2016-05-00', '2016-05'],
    ['2016-05-03', '2016-05-03'],
    ['2016/2017', '2016/2017'],
  ]) {
    const bib = generateBibtex([{ ...source, year: '2016', date }]);
    expect(bib).toContain(`date = {${expected}}`);
  }
  expect(
    parseBibtex('@book{tilly, title={Social Movements}, date={2016.00.00}}')[0]
      .source,
  ).toMatchObject({ year: '2016', date: '2016' });
  expect(
    generateBibtex([{ ...source, year: '2016.00.00', date: undefined }]),
  ).toContain('year = {2016}');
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

test('distinct numbers, issue fields and hyphenated page identifiers round trip', () => {
  for (const type of ['article', 'techreport', 'patent'] as const) {
    const item = { ...source, type, number: 'R-11', issue: '4', pages: 'A-1' };
    for (const [result] of [
      parseBibtex(generateBibtex([item])),
      parseRis(generateRis([item])),
      parseCslJson(JSON.stringify([toCslItem(item)])),
    ]) {
      expect(result.source).toMatchObject({
        number: 'R-11',
        issue: '4',
        pages: 'A-1',
      });
    }
    expect(generateRis([item])).not.toContain('EP  -');
  }
  expect(
    parseBibtex(
      generateBibtex([{ ...source, type: 'techreport', issue: 'special' }]),
    )[0].source,
  ).toMatchObject({ issue: 'special' });
  const city = parseRis('TY  - BOOK\nTI  - Example\nC1  - Paris\nER  -\n')[0]
    .source;
  expect(city.place).toBe('Paris');
  expect(city.version).toBeUndefined();
});

test('CSL exports an institution once and stops at missing date parts', () => {
  const item = toCslItem({
    ...source,
    type: 'phdthesis',
    venue: 'University of Berlin',
  });
  expect(item['container-title']).toBeUndefined();
  expect(item.publisher).toBe('University of Berlin');
  const [parsed] = parseCslJson(
    JSON.stringify([
      {
        ...item,
        issued: { 'date-parts': [[2023, null, 9]] },
        accessed: { 'date-parts': [[2024, 5, null]] },
      },
    ]),
  );
  expect(parsed.source).toMatchObject({
    venue: 'University of Berlin',
    year: '2023',
    accessed: '2024-05',
  });
  expect(parsed.source.date).toBeUndefined();
});
