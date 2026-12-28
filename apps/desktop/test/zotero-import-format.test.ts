import { expect, test } from 'bun:test';
import {
  isValidFreehandStroke,
  isValidHighlightAnchor,
  isValidHighlightRect,
} from '@ziegel/shared';
import {
  convertZoteroInkPaths,
  convertZoteroPdfRects,
  mapZoteroColor,
  strokesBoundingBox,
} from '../src/main/zotero/annotation-geometry';
import { zoteroHtmlToMarkdown } from '../src/main/zotero/note-markdown';

test('Zotero color mapping uses the workspace highlight palette', () => {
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
