import { describe, expect, test } from 'bun:test';
import type {
  NoscoCallout,
  SemanticPdfIndex,
  SourceHighlight,
} from '@ziegel/shared';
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

const view = [10, 20, 110, 220] as const;
const bbox = { page: 2, x: 20, y: 60, width: 30, height: 80 };
const text = 'Café — first [7], then [7] again.';
const start = new TextEncoder().encode(
  text.slice(0, text.lastIndexOf('[7]')),
).length;
const bib = { id: 'b7', label: '7', title: 'Primary source' };
const callout: NoscoCallout = {
  kind: 'Bibr',
  text: '[7]',
  char_start: start,
  char_end: start + 3,
  target_id: '#b7',
};
const index: SemanticPdfIndex = {
  version: 1,
  sha256: 'test',
  extractedAt: '2026-11-21',
  engine: 'nosco',
  document: {
    header: {},
    page_count: 2,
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
  },
};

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
      body: [],
      header: { abstract_text: text },
      abstract_callouts: [callout],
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

test('resolves bibliography IDs and falls back to the printed marker', () => {
  expect(resolveBibItem(callout, index.document)).toBe(bib);
  expect(
    resolveBibItem({ ...callout, target_id: 'unknown' }, index.document),
  ).toBe(bib);
  expect(
    resolveBibItem(
      { ...callout, text: '[8]', target_id: undefined },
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

test('resolves author-year, multi-citation, shared-label footnote, and discursive footnote callouts', () => {
  const britt = {
    id: 'ref-1',
    authors: [
      { first_name: 'L', last_name: 'Britt' },
      { first_name: 'DR', last_name: 'Heise' },
    ],
    title: 'From shame to pride in identity politics',
    date: { year: 2000, raw: '2000' },
  };
  const kemper = {
    id: 'ref-2',
    authors: [{ first_name: 'TD', last_name: 'Kemper' }],
    title: 'A structural approach to social movement emotions',
    date: { year: 2001, raw: '2001' },
  };
  const elsterA = {
    id: 'ref-3',
    authors: [{ first_name: 'J', last_name: 'Elster' }],
    title: 'Alchemies of the Mind',
    date: { year: 1999, raw: '1999a' },
  };
  const elsterB = {
    id: 'ref-4',
    authors: [{ first_name: 'J', last_name: 'Elster' }],
    title: 'Strong Feelings',
    date: { year: 1999, raw: '1999b' },
  };
  const fn28a = {
    id: 'fn-28-0',
    label: '28',
    authors: [{ first_name: 'Herbert A.', last_name: 'Simon' }],
    title: 'On a Class of Skew Distribution Functions',
    date: { year: 1955, raw: '1955' },
  };
  const fn28b = {
    id: 'fn-28-1',
    label: '28',
    authors: [{ last_name: 'Barabási' }, { last_name: 'Albert' }],
    title: 'Emergence of Scaling in Random Networks',
    date: { year: 1999, raw: '1999' },
  };
  const note35 = {
    id: 'fn-35',
    label: '35',
    text: 'For the purposes of this argument, we treat networks as structural.',
    page: 12,
  };
  const doc = {
    header: {},
    page_count: 19,
    references: [britt, kemper, elsterA, elsterB, fn28a, fn28b],
    footnotes: [note35],
  };

  expect(
    resolveBibItems(
      {
        kind: 'Bibr',
        text: 'Britt & Heise (2000)',
        char_start: 0,
        char_end: 20,
      },
      doc,
    ),
  ).toEqual([britt]);

  expect(
    resolveBibItems(
      {
        kind: 'Bibr',
        text: '(cf. Britt & Heise 2000, Kemper 2001)',
        char_start: 0,
        char_end: 37,
      },
      doc,
    ),
  ).toEqual([britt, kemper]);

  expect(
    resolveBibItems(
      { kind: 'Bibr', text: '(Elster 1999b)', char_start: 0, char_end: 14 },
      doc,
    ),
  ).toEqual([elsterB]);

  expect(
    resolveBibItems(
      { kind: 'Bibr', text: '28', char_start: 0, char_end: 2 },
      doc,
    ),
  ).toEqual([fn28a, fn28b]);

  expect(
    resolveFootnote(
      { kind: 'Bibr', text: '35', char_start: 0, char_end: 2 },
      doc,
    ),
  ).toEqual(note35);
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
