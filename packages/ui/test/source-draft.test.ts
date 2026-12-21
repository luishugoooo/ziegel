import { expect, test } from 'bun:test';
import { setSourceField, sourceDraft, sourceInput } from '../src/source-draft';

test('editing a title preserves structured authors, contributors and tags', () => {
  const source = {
    authors: [{ kind: 'org' as const, name: 'Acme Research' }],
    editors: [{ kind: 'person' as const, first: 'Ada', last: 'de Silva' }],
    tags: ['Smith, Ada'],
  };
  const draft = sourceDraft(source);
  draft.title = '  Revised  ';
  const input = sourceInput(draft, source);
  expect(input.title).toBe('Revised');
  expect(input.authors).toBe(source.authors);
  expect(input.editors).toBe(source.editors);
  expect(input.tags).toBe(source.tags);
});

test('parses edited contributors and keeps the publication date and year in sync', () => {
  const draft = sourceDraft();
  draft.authorText = 'Smith, Ada; ; World Bank';
  draft.tagsText = 'one, two, one';
  setSourceField(draft, 'date', '2020-05-01');
  expect(draft.year).toBe('2020');
  setSourceField(draft, 'year', '2021');
  expect(sourceInput(draft)).toMatchObject({
    authors: [
      { kind: 'person', first: 'Ada', last: 'Smith' },
      { kind: 'org', name: 'World Bank' },
    ],
    tags: ['one', 'two'],
    date: '2021-05-01',
    year: '2021',
  });
});
