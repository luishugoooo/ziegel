import { expect, test } from 'bun:test';
import {
  decodeFileUri,
  isValidCitekey,
  mapZoteroItemType,
  normalizeZoteroYear,
  parseBibtex,
  parseBibtexFileField,
  parseCslJson,
  parseExtraKeyValues,
  parseRis,
} from '../src/index.js';

test('parseBibtexFileField handles Zotero, Better BibTeX, JabRef, UNC, colons, and file URIs', () => {
  expect(
    parseBibtexFileField(
      'Full Text PDF:files/42/Smith 2024.pdf:application/pdf;Snapshot:files/43/page.html:text/html',
    ),
  ).toEqual(['files/42/Smith 2024.pdf', 'files/43/page.html']);

  expect(
    parseBibtexFileField(
      'Paper:C\\:/Users/Alice/Papers/foo\\;bar\\:baz\\$1.pdf:application/pdf;:docs/book.epub:EPUB',
    ),
  ).toEqual(['C:/Users/Alice/Papers/foo;bar:baz$1.pdf', 'docs/book.epub']);

  expect(
    parseBibtexFileField('C:/Papers/local.pdf;https://example.org/skip.pdf'),
  ).toEqual(['C:/Papers/local.pdf']);

  expect(parseBibtexFileField('file:///C:/My%20Papers/report.pdf')).toEqual([
    'C:/My Papers/report.pdf',
  ]);

  expect(parseBibtexFileField('\\\\server\\share\\report.pdf')).toEqual([
    '\\\\server\\share\\report.pdf',
  ]);

  expect(parseBibtexFileField('/tmp/report:2026.pdf:PDF')).toEqual([
    '/tmp/report:2026.pdf',
  ]);
});

test('decodeFileUri preserves UNC hosts and Windows drive letters', () => {
  expect(decodeFileUri('file:///C:/My%20Papers/report.pdf')).toBe(
    'C:/My Papers/report.pdf',
  );
  expect(decodeFileUri('file://server/share/x.pdf')).toBe(
    '//server/share/x.pdf',
  );
  expect(decodeFileUri('file:///home/alice/a%20b.pdf')).toBe(
    '/home/alice/a b.pdf',
  );
});

test('parseBibtex preserves file paths, groups, and pmid/pmcid from note', () => {
  const entries = parseBibtex(`
    @article{smith2024,
      title = {Deep Learning for Citations},
      author = {Smith, Jane and Doe, John},
      year = {2024},
      journal = {Nature},
      note = {{PMID:} 12345678, PMCID: PMC9876543},
      file = {Main PDF:files/1/smith2024.pdf:application/pdf},
      groups = {Methods, Core Papers}
    }
  `);
  expect(entries).toHaveLength(1);
  expect(entries[0].source.citekey).toBe('smith2024');
  expect(entries[0].source.pmid).toBe('12345678');
  expect(entries[0].source.pmcid).toBe('PMC9876543');
  expect(entries[0].filePaths).toEqual(['files/1/smith2024.pdf']);
  expect(entries[0].collections).toEqual(['Methods', 'Core Papers']);
});

test('parseRis handles continuations, L1/L2/L4 attachments, PM: prefix, in-press PY fallback, and author dedup', () => {
  const ris = [
    '\uFEFFTY  - JOUR',
    'ID  - vaswani2017',
    'TI  - Attention Is All',
    'You Need',
    'AU  - Vaswani, Ashish',
    'A1  - Vaswani, Ashish',
    'AU  - Smith, Jane, Jr.',
    'PY  - in press',
    'DA  - 2017/06/12',
    'JF  - Advances in Neural Information Processing Systems',
    'VL  - 30',
    'IS  - 1',
    'SP  - 5998',
    'EP  - 6008',
    'DO  - not-a-doi',
    'UR  - https://doi.org/10.48550/arXiv.1706.03762',
    'UR  - PM:29999999',
    'SN  - 1049-5258',
    'KW  - transformers',
    'KW  - attention',
    'KW  - transformers',
    'AB  - First line of abstract.',
    'Second line of abstract.',
    'L1  - file://server/share/vaswani.pdf',
    'L2  - files/43/snapshot.html',
    'L4  - files/44/book.epub',
    'ER  - ',
    '',
    'TY  - THES',
    'T1  - Designing Academic Workspaces',
    'A1  - Abeler, Luis',
    'M3  - Master thesis',
    'PY  - 2025',
    'SN  - 978-0-13-110362-7',
    'ER  - ',
  ].join('\r\n');

  const entries = parseRis(ris);
  expect(entries).toHaveLength(2);
  expect(entries[0].source).toEqual({
    citekey: 'vaswani2017',
    type: 'article',
    title: 'Attention Is All You Need',
    authors: [
      { kind: 'person', first: 'Ashish', last: 'Vaswani' },
      { kind: 'person', first: 'Jane', last: 'Smith, Jr.' },
    ],
    year: '2017',
    date: '2017-06-12',
    issn: '1049-5258',
    venue: 'Advances in Neural Information Processing Systems',
    volume: '30',
    issue: '1',
    pages: '5998--6008',
    doi: '10.48550/arxiv.1706.03762',
    arxivId: '1706.03762',
    pmid: '29999999',
    url: 'https://doi.org/10.48550/arXiv.1706.03762',
    abstract: 'First line of abstract.\nSecond line of abstract.',
    tags: ['transformers', 'attention'],
  });
  expect(entries[0].filePaths).toEqual([
    '//server/share/vaswani.pdf',
    'files/43/snapshot.html',
    'files/44/book.epub',
  ]);

  expect(entries[1].source.type).toBe('mastersthesis');
  expect(entries[1].source.isbn).toBe('9780131103627');
});

test('parseCslJson rejects URI ids as citekeys, decodes entities, handles BCE/short years, and guards prototype keys', () => {
  const json = JSON.stringify([
    {
      id: 'http://zotero.org/users/12345/items/ABCDEF12',
      type: 'book',
      title: 'The Structure of <i>Scientific</i> &amp; Technical Revolutions',
      author: [
        { family: 'Kuhn', given: 'Thomas S.' },
        {
          family: 'Beethoven',
          'non-dropping-particle': 'van',
          given: 'Ludwig',
        },
        { literal: 'World Health Organization' },
      ],
      issued: { 'date-parts': [[-44]] },
      publisher: 'University of Chicago Press',
      ISBN: '978-0-226-45812-0',
      extra: 'arXiv: 2401.12345\nPMID: 33445566',
      keyword: 'philosophy, science; history',
    },
    {
      id: 'plato_republic',
      type: 'constructor',
      title: 'Republic',
      issued: { 'date-parts': [[380]] },
    },
  ]);

  const entries = parseCslJson(json);
  expect(entries).toHaveLength(2);
  expect(entries[0].source.citekey).toBeUndefined();
  expect(entries[0].source.title).toBe(
    'The Structure of Scientific & Technical Revolutions',
  );
  expect(entries[0].source.year).toBe('-44');
  expect(entries[0].source.arxivId).toBe('2401.12345');
  expect(entries[0].source.pmid).toBe('33445566');

  expect(entries[1].source.citekey).toBe('plato_republic');
  expect(entries[1].source.type).toBe('misc');
  expect(entries[1].source.year).toBe('380');
});

test('Zotero item type, citekey, extra and helpers map accurately', () => {
  expect(mapZoteroItemType('journalArticle')).toBe('article');
  expect(mapZoteroItemType('conferencePaper')).toBe('inproceedings');
  expect(mapZoteroItemType('thesis', 'PhD dissertation')).toBe('phdthesis');
  expect(mapZoteroItemType('thesis', "Master's Thesis")).toBe('mastersthesis');
  expect(mapZoteroItemType('preprint')).toBe('preprint');
  expect(mapZoteroItemType('constructor')).toBe('misc');
  expect(normalizeZoteroYear('2023-05-14')).toBe('2023');

  expect(isValidCitekey('smith2024:a_b-1')).toBe(true);
  expect(isValidCitekey('http://zotero.org/users/1/items/ABC')).toBe(false);
  expect(isValidCitekey('urn:isbn:12345')).toBe(false);

  expect(
    parseExtraKeyValues(
      'Citation Key: smith2024deep\nDOI: 10.1000/xyz123\narXiv: 2305.00123v2\nPMID: 987654\nPMCID: PMC123456',
    ),
  ).toEqual({
    citationKey: 'smith2024deep',
    doi: '10.1000/xyz123',
    arxivId: '2305.00123v2',
    pmid: '987654',
    pmcid: 'PMC123456',
  });
});
