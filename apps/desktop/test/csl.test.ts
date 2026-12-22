import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { type SourceItem, toCslItem } from '@ziegel/shared';
import { formatReferences } from '../src/renderer/src/lib/csl/format';

const xml = (name: string) =>
  readFileSync(
    new URL(`../src/renderer/src/lib/csl/${name}`, import.meta.url),
    'utf8',
  );
const book: SourceItem = {
  type: 'book',
  id: 'a',
  citekey: 'smith',
  title: 'Design',
  authors: [{ kind: 'person', last: 'Smith', first: 'Anna' }],
  year: '2023',
  tags: [],
  collectionIds: [],
  attachments: [],
  createdAt: '',
  updatedAt: '',
  highlights: [],
};
test('offline CSL citation clusters and rich bibliographies use the selected style', () => {
  const locale = xml('en-US.xml');
  for (const [name, expected] of [
    ['apa', '(Smith, 2023)'],
    ['ieee', '[1]'],
    ['chicago-author-date', '(Smith 2023)'],
    ['modern-language-association', '(Smith)'],
  ]) {
    const style = xml(`${name}.csl`);
    expect(
      formatReferences([toCslItem(book)], style, locale, 'citation').text,
    ).toBe(expected);
    const result = formatReferences(
      [toCslItem(book)],
      style,
      locale,
      'bibliography',
    );
    expect(result.text).toContain('Design');
    expect(result.html).toContain('<i>Design');
  }
});
