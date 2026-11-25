import { expect, test } from 'bun:test';
import { bookFrontMatter, usablePdfTitle } from '../src/main/pdf-fallback';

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
    isbn: '9780387324586',
    year: 2001,
    authors: [{ first_name: 'Jonathan H.', last_name: 'Turner' }],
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

test('extracts contributor names and a book DOI from German front matter', () => {
  expect(
    bookFrontMatter([
      'Forschungsmethoden\nHerausgegeben von Ada Bell und Mina Lee',
      'Bibliografische Information der Deutschen Nationalbibliothek\n© Ziegel Verlag 2022\nISBN 978–0–14–032872–1\nDOI: 10.1234/ziegel',
    ]),
  ).toEqual({
    title: 'Forschungsmethoden',
    isbn: '9780140328721',
    year: 2022,
    doi: '10.1234/ziegel',
    authors: [
      { first_name: 'Ada', last_name: 'Bell' },
      { first_name: 'Mina', last_name: 'Lee' },
    ],
  });
});

test.each([
  '2. Background',
  '2.1 Methods',
  '4 Related Work',
  'DISCUSSION PAPER SERIES',
  'WORKING PAPER SERIES',
  'Working Paper Number 17',
  'This page intentionally left blank',
  "1HROLEHUDOLVP DV&UHDWLYH 'HVWUXFWLRQ",
])('skips a PDF heading or garbled title %s', (title) => {
  expect(usablePdfTitle(title, 'Example')).toBeUndefined();
});

test('parses personal contributors and retains institutional names', () => {
  expect(
    bookFrontMatter([
      'Political Economy\nBy Jeffry A. Frieden; Branko Milanovic; Charles Tilly; World Bank',
      'Copyright 2018\n2018008676\nISBN 0691076766',
    ]),
  ).toMatchObject({
    isbn: '9780691076768',
    authors: [
      { first_name: 'Jeffry A.', last_name: 'Frieden' },
      { first_name: 'Branko', last_name: 'Milanovic' },
      { first_name: 'Charles', last_name: 'Tilly' },
      { raw_name: 'World Bank' },
    ],
  });
  expect(
    bookFrontMatter(['Political Economy', 'Copyright 2018\n2018008676']),
  ).toBeUndefined();
});
