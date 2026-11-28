import { expect, test } from 'bun:test';
import {
  convertZoteroInkPaths,
  convertZoteroPdfRects,
  decodeFileUri,
  isValidCitekey,
  isValidFreehandStroke,
  isValidHighlightAnchor,
  isValidHighlightRect,
  mapZoteroColor,
  mapZoteroItemType,
  normalizeZoteroYear,
  parseBibtexFileField,
  parseBibtexImport,
  parseCslJson,
  parseRis,
  parseZoteroExtra,
  strokesBoundingBox,
  zoteroHtmlToMarkdown,
} from '@ziegel/shared';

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

test('parseBibtexImport preserves file paths, groups, and pmid/pmcid from note', () => {
  const entries = parseBibtexImport(`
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
      { first: 'Ashish', last: 'Vaswani' },
      { first: 'Jane', last: 'Smith, Jr.' },
    ],
    year: '2017',
    venue: 'Advances in Neural Information Processing Systems',
    volume: '30',
    issue: '1',
    pages: '5998--6008',
    doi: '10.48550/arXiv.1706.03762',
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

test('Zotero item type, citekey, extra, and color helpers map accurately', () => {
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
    parseZoteroExtra(
      'Citation Key: smith2024deep\nDOI: 10.1000/xyz123\narXiv: 2305.00123v2\nPMID: 987654\nPMCID: PMC123456',
    ),
  ).toEqual({
    citationKey: 'smith2024deep',
    doi: '10.1000/xyz123',
    arxivId: '2305.00123v2',
    pmid: '987654',
    pmcid: 'PMC123456',
  });

  expect(mapZoteroColor('#ffd400')).toBe('amber');
  expect(mapZoteroColor('#ff6666')).toBe('ziegel');
  expect(mapZoteroColor('#5fb236')).toBe('sage');
  expect(mapZoteroColor('#2ea8e5')).toBe('slate');
  expect(mapZoteroColor('#888888')).toBe('slate');
});

test('convertZoteroPdfRects and convertZoteroInkPaths handle non-zero CropBox, rotations, clipping, and off-page geometry', () => {
  const cropped = { view: [50, 100, 650, 900], rotate: 0 };
  const rects = convertZoteroPdfRects([[110, 700, 350, 800]], cropped);
  expect(rects).toEqual([{ x: 0.1, y: 0.125, width: 0.4, height: 0.125 }]);
  expect(rects.every(isValidHighlightRect)).toBe(true);

  // Wholly off-page rect and sticky note are skipped
  expect(convertZoteroPdfRects([[-100, -100, 10, 10]], cropped)).toEqual([]);
  expect(
    convertZoteroPdfRects([[700, 950, 700, 950]], cropped, {
      minSizeForPoint: true,
    }),
  ).toEqual([]);

  // All four intrinsic rotations produce valid normalized rects
  for (const rotate of [0, 90, 180, 270]) {
    const rotRects = convertZoteroPdfRects([[110, 700, 350, 800]], {
      view: [50, 100, 650, 900],
      rotate,
    });
    expect(rotRects).toHaveLength(1);
    expect(rotRects.every(isValidHighlightRect)).toBe(true);
  }

  // Wholly off-page ink is skipped; intersecting ink is clipped to the CropBox
  expect(convertZoteroInkPaths([[-50, -50, 0, 0]], 2, cropped)).toEqual([]);

  const clippedStrokes = convertZoteroInkPaths(
    [[-50, 500, 350, 500]],
    200, // exceeds 0.2 width cap when normalized -> clamped to 0.2
    cropped,
  );
  expect(clippedStrokes).toHaveLength(1);
  expect(clippedStrokes[0].width).toBe(0.2);
  expect(clippedStrokes[0].points).toEqual([
    { x: 0, y: 0.5 },
    { x: 0.5, y: 0.5 },
  ]);
  expect(clippedStrokes.every(isValidFreehandStroke)).toBe(true);
  const anchor = {
    kind: 'pdf',
    page: 1,
    rects: [strokesBoundingBox(clippedStrokes)],
    strokes: clippedStrokes,
  };
  expect(isValidHighlightAnchor(anchor)).toBe(true);
});

test('zoteroHtmlToMarkdown escapes markup safely and preserves nested lists, tables, and code fences', () => {
  const tricky =
    '<h1>Title</h1>' +
    '<p>Literal &lt;b&gt;tag&lt;/b&gt; and *stars* and &lt;!-- ziegel:hl:evil --&gt; and <a href="https://example.org/a (1)">a link</a> and <a href="javascript:alert(1)">unsafe</a>.<br>Line two</p>' +
    '<ul><li>One<ul><li>Two<ul><li>Three</li></ul></li></ul></li></ul>' +
    '<pre><code>  const x = `a`;\n```\n  keep indent\n</code></pre>' +
    '<table><tr><th>A | B</th><th>C</th></tr></table>';

  const md = zoteroHtmlToMarkdown(tricky, { headingOffset: 2 });
  expect(md).toContain('### Title');
  expect(md).toContain('&lt;b&gt;tag&lt;/b&gt;');
  expect(md).toContain('\\*stars\\*');
  expect(md).toContain('&lt;!-- ziegel:hl:evil --&gt;');
  expect(md).toContain('[a link](https://example.org/a%20%281%29)');
  expect(md).not.toContain('javascript:');
  expect(md).toContain('unsafe.\\\nLine two');
  expect(md).toContain('- One\n  - Two\n    - Three');
  expect(md).toContain('````\n  const x = `a`;\n```\n  keep indent\n````');
  expect(md).toContain('| A \\| B | C |\n| --- | --- |');
});
