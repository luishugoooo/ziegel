import { expect, test } from 'bun:test';
import { bookFrontMatter } from '../src/main/pdf-fallback';

test('recognizes a book after a blank page and ignores a series catalogue', () => {
  expect(
    bookFrontMatter([
      '',
      'Handbook of\nSociological\nTheory',
      'Handbooks of Sociology and Social Research\nSeries Editor: Howard Kaplan\nOther titles',
      'Handbook of Sociological Theory\nEdited by Jonathan H. Turner',
      'ISBN 0-406-46554-X\nISBN-10: 0-387-32458-5 soft cover\nFirst softcover printing, 2006\n© 2001 Springer\nAll rights reserved.',
    ]),
  ).toEqual({
    title: 'Handbook of Sociological Theory',
    isbn: '0387324585',
    year: 2001,
  });
});

test('does not classify article references or an unverified ISBN as a book', () => {
  expect(
    bookFrontMatter([
      `An Article\nAuthor\nAbstract\n${'Body\n'.repeat(10)}`,
      '© 2001 Publisher\nISBN 0-387-32458-5',
    ]),
  ).toBeUndefined();
  expect(
    bookFrontMatter(['A Book Title', '© 2001 Publisher\nISBN 0-406-46554-X']),
  ).toBeUndefined();
  expect(
    bookFrontMatter(['A Book Title', 'See ISBN 0-387-32458-5']),
  ).toBeUndefined();
  expect(bookFrontMatter(['', ''])).toBeUndefined();
});
