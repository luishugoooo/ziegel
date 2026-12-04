import { describe, expect, test } from 'bun:test';
import type { NoscoCallout, SourceHighlight } from '@ziegel/shared';
import {
  buildPageCalloutTargets,
  findCalloutsInHighlight,
  hitTestCalloutTargets,
  locateSnippetRects,
  matchesSnippetText,
  noscoBBoxToNormalizedRect,
  resolveBibItem,
  resolveBibItems,
  resolveFootnote,
  type TextSpan,
} from '../src/renderer/src/components/pdf/semantic-overlay';

import { noscoDocument, noscoIndex } from './fixtures/nosco-v2';

const view = [10, 20, 110, 220] as const;
const bbox = { page: 2, x: 20, y: 60, width: 30, height: 80 };
const text = 'Café — first [7], then [7] again.';
const start = new TextEncoder().encode(
  text.slice(0, text.lastIndexOf('[7]')),
).length;
const bib = {
  schema_version: 2 as const,
  id: 'b7',
  label: '7',
  title: 'Primary source',
};
const callout: NoscoCallout = {
  kind: 'Bibr',
  text: '[7]',
  start: start,
  end: start + 3,
  target_ids: ['b7'],
  target_groups: [['b7']],
  target_match: 'single',
};
const index = noscoIndex(
  'test',
  noscoDocument(2, {
    body: [
      {
        subsections: [
          {
            elements: [
              { Paragraph: { text, callouts: [callout], bboxes: [bbox] } },
            ],
          },
        ],
      },
    ],
    references: [bib],
  }),
);

describe('Nosco coordinates', () => {
  test.each([
    [0, [0.1, 0.2, 0.3, 0.4]],
    [90, [0.4, 0.1, 0.4, 0.3]],
    [180, [0.6, 0.4, 0.3, 0.4]],
    [270, [0.2, 0.6, 0.4, 0.3]],
  ] as const)('converts %i° with an offset crop box', (rotation, expected) => {
    const { x, y, width, height } = noscoBBoxToNormalizedRect(
      bbox,
      view,
      rotation,
    );
    [x, y, width, height].forEach((value, i) => {
      expect(value).toBeCloseTo(expected[i]);
    });
  });
});

const matchRect = { x: 0.2, y: 0.3, width: 0.025, height: 0.02 };

function mockSpan(
  spanText: string,
  x: number,
  expectedRange?: number[],
): TextSpan {
  return {
    text: spanText,
    rect: { ...matchRect, x, width: 0.08 },
    rangeRects(from, to) {
      expect([from, to]).toEqual(expectedRange);
      return [{ ...matchRect, x }];
    },
  };
}

function matchSpans(spans: TextSpan[], semanticIndex = index, page = 2) {
  return buildPageCalloutTargets(
    semanticIndex,
    page,
    view,
    0,
    {} as HTMLElement,
    0,
    () => spans,
  );
}

test('selects the repeated marker at the UTF-8 byte offset and merges split spans', () => {
  const spans = [
    mockSpan('Cafe\u0301 — first [7], then [', 0.2, [24, 25]),
    mockSpan('7] again.', 0.225, [0, 2]),
  ];
  const [hit] = matchSpans(spans);
  expect(hit.callout).toEqual(callout);
  expect(hit.rects).toHaveLength(1);
  expect(hit.rects[0].width).toBeCloseTo(0.05);
  expect(matchSpans(spans, index, 1)).toEqual([]);
});

test('requires unambiguous context when a paragraph has no box', () => {
  const abstract = {
    ...index,
    document: {
      ...index.document,
      body: [{ elements: [{ Paragraph: { text, callouts: [callout] } }] }],
    },
  };
  expect(matchSpans([mockSpan(text, 0.2, [23, 26])], abstract)).toHaveLength(1);
  expect(
    matchSpans([mockSpan(text, 0.2), mockSpan(text, 0.6)], abstract),
  ).toEqual([]);
  expect(matchSpans([mockSpan('[7]', 0.2)], abstract)).toEqual([]);
});

test('hit testing checks both axes with small vertical slack', () => {
  const target = { id: 'target', page: 2, callout, rects: [matchRect] };
  expect(hitTestCalloutTargets(0.21, 0.31, [target])).toBe(target);
  expect(hitTestCalloutTargets(0.21, 0.299, [target])).toBe(target);
  expect(hitTestCalloutTargets(0.21, 0.29, [target])).toBeNull();
  expect(hitTestCalloutTargets(0.19, 0.31, [target])).toBeNull();
});

test('resolves bibliography IDs supplied by Nosco', () => {
  expect(resolveBibItem(callout, index.document)).toBe(bib);
  expect(
    resolveBibItem({ ...callout, target_ids: ['unknown'] }, index.document),
  ).toBeUndefined();
  expect(
    resolveBibItem(
      { ...callout, text: '[8]', target_ids: [], target_match: 'unmatched' },
      index.document,
    ),
  ).toBeUndefined();
  expect(
    resolveBibItem({ ...callout, kind: 'Figure' }, index.document),
  ).toBeUndefined();
});

test('deduplicates citations found through text and geometry and respects page boundaries', () => {
  const highlight = {
    anchor: {
      kind: 'pdf',
      page: 2,
      rects: [matchRect],
    },
    text: 'then [7] again.',
  } as SourceHighlight;
  const target = { id: 'target', page: 2, callout, rects: [matchRect] };
  expect(findCalloutsInHighlight(highlight, index)).toEqual([bib]);
  expect(findCalloutsInHighlight(highlight, index, [target])).toEqual([bib]);
  expect(
    findCalloutsInHighlight({ ...highlight, text: 'unmatched text' }, index, [
      target,
    ]),
  ).toEqual([bib]);
  expect(
    findCalloutsInHighlight(
      {
        ...highlight,
        anchor: { kind: 'pdf', page: 1, rects: [matchRect] },
      },
      index,
      [target],
    ),
  ).toEqual([]);
  expect(
    findCalloutsInHighlight({ ...highlight, text: 'first [7],' }, index),
  ).toEqual([]);
});

test('uses Nosco target lists for compound citations and footnotes', () => {
  const first = { schema_version: 2 as const, id: 'first' };
  const second = { schema_version: 2 as const, id: 'second' };
  const note = { id: 'note', text: 'Discursive footnote', page: 12 };
  const doc = noscoDocument(19, {
    references: [first, second],
    footnotes: [note],
  });
  expect(
    resolveBibItems(
      {
        ...callout,
        text: '(unrelated printed marker)',
        target_ids: ['second', 'first'],
        target_groups: [['second'], ['first']],
        target_match: 'multiple',
      },
      doc,
    ),
  ).toEqual([second, first]);
  expect(
    resolveFootnote(
      {
        ...callout,
        kind: 'Footnote',
        target_ids: ['note'],
        target_groups: [['note']],
      },
      doc,
    ),
  ).toEqual(note);
});

test('locates search snippets in page text spans for highlight fallback', () => {
  const spans = [
    mockSpan('Abstract: We introduce a ', 0.1, [10, 24]),
    mockSpan('unified workspace for scholars.', 0.125, [0, 17]),
  ];
  const rects = locateSnippetRects(
    '…we introduce a unified workspace…',
    {} as HTMLElement,
    0,
    () => spans,
  );
  expect(rects).toHaveLength(1);
  expect(rects[0].x).toBeCloseTo(0.1);
  expect(rects[0].width).toBeCloseTo(0.05);
  expect(
    locateSnippetRects('short', {} as HTMLElement, 0, () => spans),
  ).toEqual([]);
  expect(
    locateSnippetRects(
      'absent passage text',
      {} as HTMLElement,
      0,
      () => spans,
    ),
  ).toEqual([]);
  // Unicode characters whose lowercase expands in UTF-16 (e.g., İ -> i\u0307) must not shift subsequent offsets.
  const unicodeSpans = [
    mockSpan('İstanbul: ', 0.1),
    mockSpan('Ziegel reader highlight.', 0.2, [0, 23]),
  ];
  const unicodeRects = locateSnippetRects(
    'ziegel reader highlight',
    {} as HTMLElement,
    0,
    () => unicodeSpans,
  );
  expect(unicodeRects).toHaveLength(1);
  expect(unicodeRects[0].x).toBeCloseTo(0.2);
  expect(matchesSnippetText('…unified workspace…', 'A Unified Workspace')).toBe(
    true,
  );
  expect(matchesSnippetText('absent passage text', 'A Unified Workspace')).toBe(
    false,
  );
});
