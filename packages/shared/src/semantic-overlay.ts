import type { PDFPageProxy } from 'pdfjs-dist';
import {
  createDocumentBibResolver,
  type HighlightRect,
  type NoscoBBox,
  type NoscoBibItem,
  type NoscoCallout,
  type NoscoDocument,
  type NoscoParagraph,
  type PdfHighlightAnchor,
  paragraphs,
  reconcileSelectionText,
  resolveBibItems,
  resolveCalloutTarget,
  resolveFootnote,
  rootSections,
  type SemanticPdfIndex,
  type SourceHighlight,
} from './index.js';

export function normalizedRects(
  rects: DOMRectList,
  page: DOMRect,
): HighlightRect[] {
  return Array.from(rects).flatMap((rect) => {
    const left = Math.max(page.left, rect.left);
    const top = Math.max(page.top, rect.top);
    const right = Math.min(page.right, rect.right);
    const bottom = Math.min(page.bottom, rect.bottom);
    if (right - left < 0.5 || bottom - top < 0.5) return [];
    return [
      {
        x: (left - page.left) / page.width,
        y: (top - page.top) / page.height,
        width: (right - left) / page.width,
        height: (bottom - top) / page.height,
      },
    ];
  });
}

export function rotateRect(
  rect: HighlightRect,
  rotation: number,
): HighlightRect {
  const { x, y, width, height } = rect;
  switch ((rotation + 360) % 360) {
    case 90:
      return {
        x: Math.max(0, 1 - (y + height)),
        y: x,
        width: height,
        height: width,
      };
    case 180:
      return {
        x: Math.max(0, 1 - (x + width)),
        y: Math.max(0, 1 - (y + height)),
        width,
        height,
      };
    case 270:
      return {
        x: y,
        y: Math.max(0, 1 - (x + width)),
        width: height,
        height: width,
      };
    default:
      return rect;
  }
}

export function pdfHighlightRects(anchor: PdfHighlightAnchor, page: number) {
  return anchor.page === page
    ? anchor.rects
    : (anchor.continuations?.find((part) => part.page === page)?.rects ?? []);
}

export { resolveBibItems, resolveFootnote };

type PageView = readonly [number, number, number, number];
export type PageMode = 'paper' | 'sepia' | 'night';

export interface CalloutTarget {
  id: string;
  page: number;
  callout: NoscoCallout;
  rects: HighlightRect[];
}

export interface TextSpan {
  text: string;
  rect: HighlightRect;
  rangeRects(start: number, end: number): HighlightRect[];
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

interface IndexedCalloutParagraph {
  paragraphIndex: number;
  paragraph: NoscoParagraph;
}

interface CalloutPageIndex {
  byPage: Map<number, IndexedCalloutParagraph[]>;
  unpositioned: IndexedCalloutParagraph[];
}

const calloutIndexCache = new WeakMap<NoscoDocument, CalloutPageIndex>();

function getCalloutPageIndex(doc: NoscoDocument): CalloutPageIndex {
  const cached = calloutIndexCache.get(doc);
  if (cached) return cached;
  const byPage = new Map<number, IndexedCalloutParagraph[]>();
  const unpositioned: IndexedCalloutParagraph[] = [];
  let paragraphIndex = 0;
  for (const paragraph of calloutParagraphs(doc)) {
    const index = paragraphIndex++;
    if (!paragraph.callouts?.length) continue;
    const entry: IndexedCalloutParagraph = {
      paragraphIndex: index,
      paragraph,
    };
    if (!paragraph.bboxes?.length) {
      unpositioned.push(entry);
      continue;
    }
    const pagesSeen = new Set<number>();
    for (const bbox of paragraph.bboxes) {
      if (pagesSeen.has(bbox.page)) continue;
      pagesSeen.add(bbox.page);
      let list = byPage.get(bbox.page);
      if (!list) {
        list = [];
        byPage.set(bbox.page, list);
      }
      list.push(entry);
    }
  }
  const built = { byPage, unpositioned };
  calloutIndexCache.set(doc, built);
  return built;
}

export function noscoBBoxToNormalizedRect(
  bbox: NoscoBBox,
  [x0, y0, x1, y1]: PageView,
  pageRotate: number,
): HighlightRect {
  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);
  return rotateRect(
    {
      x: clamp((bbox.x - x0) / width),
      y: clamp((bbox.y - y0) / height),
      width: clamp(bbox.width / width),
      height: clamp(bbox.height / height),
    },
    pageRotate,
  );
}

export function* calloutParagraphs(
  doc: NoscoDocument,
): Generator<NoscoParagraph> {
  for (const { paragraph } of paragraphs(rootSections(doc))) yield paragraph;
}

function intersects(a: HighlightRect, b: HighlightRect, margin = 0) {
  return (
    a.x < b.x + b.width + margin &&
    b.x < a.x + a.width + margin &&
    a.y < b.y + b.height + margin &&
    b.y < a.y + a.height + margin
  );
}

function domSpans(layer: HTMLElement, rotation: number): TextSpan[] {
  const page = (layer.closest('.pdf-page') ?? layer).getBoundingClientRect();
  if (!page.width || !page.height) return [];
  return Array.from(layer.querySelectorAll('span')).flatMap((span) => {
    const node = span.firstChild;
    if (!(node instanceof Text) || !node.length) return [];
    const rect = normalizedRects(span.getClientRects(), page)[0];
    if (!rect) return [];
    return [
      {
        text: node.data,
        rect: rotateRect(rect, -rotation),
        rangeRects(start: number, end: number) {
          const range = layer.ownerDocument.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          return normalizedRects(range.getClientRects(), page).map((rect) =>
            rotateRect(rect, -rotation),
          );
        },
      },
    ];
  });
}

function compact(text: string) {
  return text.normalize('NFKC').replace(/[\s\u00ad]/gu, '');
}

function textStream(spans: TextSpan[], foldCase = false) {
  const offsets: Array<{ span: TextSpan; start: number; end: number }> = [];
  let text = '';
  for (const span of spans) {
    for (const { 0: char, index } of span.text.matchAll(
      /\P{M}\p{M}*|\p{M}+/gu,
    )) {
      const normalized = foldCase ? compact(char).toLowerCase() : compact(char);
      text += normalized;
      for (let i = 0; i < normalized.length; i++) {
        offsets.push({ span, start: index, end: index + char.length });
      }
    }
  }
  return { text, offsets };
}

function calloutSlice(text: string, callout: NoscoCallout) {
  const bytes = utf8Encoder.encode(text);
  return {
    marker: compact(
      utf8Decoder.decode(bytes.subarray(callout.start, callout.end)),
    ),
    before: compact(utf8Decoder.decode(bytes.subarray(0, callout.start))).slice(
      -32,
    ),
    after: compact(utf8Decoder.decode(bytes.subarray(callout.end))).slice(
      0,
      32,
    ),
  };
}

function locate(
  text: string,
  { marker, before, after }: ReturnType<typeof calloutSlice>,
  requireContext: boolean,
) {
  if (!marker) return -1;
  let best = -1;
  let bestScore = -1;
  for (
    let at = text.indexOf(marker);
    at >= 0;
    at = text.indexOf(marker, at + marker.length)
  ) {
    let left = 0;
    let right = 0;
    while (
      left < before.length &&
      at > left &&
      text[at - left - 1] === before[before.length - left - 1]
    )
      left++;
    while (
      right < after.length &&
      text[at + marker.length + right] === after[right]
    )
      right++;
    const score = left + right;
    if (
      requireContext &&
      score < Math.min(8, before.length + after.length || 8)
    )
      continue;
    if (score > bestScore) {
      bestScore = score;
      best = at;
    } else if (score === bestScore) best = -1;
  }
  return best;
}

function mergeRects(rects: HighlightRect[], rotation: number) {
  const merged: HighlightRect[] = [];
  for (const stored of rects) {
    const rect = rotateRect(stored, -rotation);
    const previous = merged.at(-1);
    if (
      previous &&
      Math.abs(previous.y - rect.y) <
        Math.min(previous.height, rect.height) * 0.35 &&
      rect.x <= previous.x + previous.width + 0.008 &&
      rect.x + rect.width >= previous.x - 0.008
    ) {
      const x = Math.min(previous.x, rect.x);
      const y = Math.min(previous.y, rect.y);
      previous.width =
        Math.max(previous.x + previous.width, rect.x + rect.width) - x;
      previous.height =
        Math.max(previous.y + previous.height, rect.y + rect.height) - y;
      previous.x = x;
      previous.y = y;
    } else merged.push({ ...rect });
  }
  return merged.map((rect) => rotateRect(rect, rotation));
}

export function buildPageCalloutTargets(
  index: SemanticPdfIndex,
  page: number,
  pageView: PageView,
  pageRotate: number,
  layer: HTMLElement,
  rotation = 0,
  readSpans = domSpans,
): CalloutTarget[] {
  const pageIndex = getCalloutPageIndex(index.document);
  const positioned = pageIndex.byPage.get(page);
  if (!positioned?.length && !pageIndex.unpositioned.length) return [];
  const candidates =
    positioned?.length && pageIndex.unpositioned.length
      ? [...positioned, ...pageIndex.unpositioned].sort(
          (a, b) => a.paragraphIndex - b.paragraphIndex,
        )
      : (positioned ?? pageIndex.unpositioned);
  const spans = readSpans(layer, rotation);
  if (!spans.length) return [];
  const all = textStream(spans);
  const targets: CalloutTarget[] = [];
  for (const { paragraphIndex, paragraph } of candidates) {
    if (!paragraph.callouts?.length) continue;
    const boxes = (paragraph.bboxes ?? [])
      .filter((bbox) => bbox.page === page)
      .map((bbox) => noscoBBoxToNormalizedRect(bbox, pageView, pageRotate));
    if (paragraph.bboxes?.length && !boxes.length) continue;
    const local = boxes.length
      ? textStream(
          spans.filter((span) =>
            boxes.some((box) => intersects(box, span.rect, 0.015)),
          ),
        )
      : all;
    for (const [calloutIndex, callout] of paragraph.callouts.entries()) {
      const slice = calloutSlice(paragraph.text ?? '', callout);
      let stream = local;
      let at = locate(local.text, slice, !boxes.length);
      if (at < 0 && local !== all) {
        stream = all;
        at = locate(all.text, slice, true);
      }
      if (at < 0) continue;
      const ranges = new Map<TextSpan, { start: number; end: number }>();
      for (const { span, start, end } of stream.offsets.slice(
        at,
        at + slice.marker.length,
      )) {
        const range = ranges.get(span);
        if (range) range.end = end;
        else ranges.set(span, { start, end });
      }
      const rects = mergeRects(
        Array.from(ranges, ([span, { start, end }]) =>
          span.rangeRects(start, end),
        ).flat(),
        pageRotate + rotation,
      );
      if (rects.length)
        targets.push({
          id: `${page}:${paragraphIndex}:${calloutIndex}`,
          page,
          callout,
          rects,
        });
    }
  }
  return targets;
}

export function buildResolvedCalloutTargets(
  index: SemanticPdfIndex,
  page: number,
  view: readonly number[],
  pageRotate: number,
  layer: HTMLElement,
  rotation = 0,
) {
  const [x0, y0, x1, y1] = view;
  const targets = buildPageCalloutTargets(
    index,
    page,
    [x0, y0, x1, y1],
    pageRotate,
    layer,
    rotation,
  );
  if (!targets.length) return targets;
  const resolve = createDocumentBibResolver(index.document);
  return targets.filter(
    ({ callout }) =>
      resolve(callout).length ||
      resolveFigureOrTable(callout, index.document) ||
      resolveFootnote(callout, index.document),
  );
}

function findSnippetSpan(
  snippet: string,
  haystack: string,
): { start: number; length: number } | null {
  const cleaned = compact(snippet.replace(/^…+|…+$/gu, '')).toLowerCase();
  if (cleaned.length < 6) return null;
  const direct = haystack.indexOf(cleaned);
  if (direct >= 0) return { start: direct, length: cleaned.length };
  if (cleaned.length > 24) {
    // Try shorter interior/prefix probes in case PDF text extraction splits a word or hyphen differently.
    const probeLen = Math.min(48, Math.floor(cleaned.length * 0.6));
    const mid = Math.max(0, Math.floor((cleaned.length - probeLen) / 2));
    for (const offset of [0, mid, Math.max(0, cleaned.length - probeLen)]) {
      const probe = cleaned.slice(offset, offset + probeLen);
      const found = haystack.indexOf(probe);
      if (found >= 0) return { start: found, length: probe.length };
    }
  }
  return null;
}

export function matchesSnippetText(snippet: string, text: string): boolean {
  return findSnippetSpan(snippet, compact(text).toLowerCase()) !== null;
}

export function locateSnippetRects(
  snippet: string,
  layer: HTMLElement,
  rotation = 0,
  readSpans = domSpans,
): HighlightRect[] {
  const spans = readSpans(layer, rotation);
  if (!spans.length) return [];
  const stream = textStream(spans, true);
  const match = findSnippetSpan(snippet, stream.text);
  if (!match) return [];
  const ranges = new Map<TextSpan, { start: number; end: number }>();
  for (const { span, start: s, end: e } of stream.offsets.slice(
    match.start,
    match.start + match.length,
  )) {
    const range = ranges.get(span);
    if (range) range.end = e;
    else ranges.set(span, { start: s, end: e });
  }
  return mergeRects(
    Array.from(ranges, ([span, { start: s, end: e }]) =>
      span.rangeRects(s, e),
    ).flat(),
    0,
  );
}

export function hitTestCalloutTargets(
  x: number,
  y: number,
  targets: CalloutTarget[],
  verticalSlack = 0.002,
  horizontalSlack = 0,
) {
  return (
    targets.find(({ rects }) =>
      rects.some(
        (rect) =>
          x >= rect.x - horizontalSlack &&
          x <= rect.x + rect.width + horizontalSlack &&
          y >= rect.y - verticalSlack &&
          y <= rect.y + rect.height + verticalSlack,
      ),
    ) ?? null
  );
}

export function resolveBibItem(
  callout: NoscoCallout,
  document: NoscoDocument,
): NoscoBibItem | undefined {
  return resolveBibItems(callout, document)[0];
}

export function resolveFigureOrTable(
  callout: NoscoCallout,
  document: NoscoDocument,
) {
  const kind = callout.kind;
  if (kind === 'Figure') {
    const item = resolveCalloutTarget(callout, document.figures ?? []);
    if (item) return { kind, item };
  }
  if (kind === 'Table') {
    const item = resolveCalloutTarget(callout, document.tables ?? []);
    if (item) return { kind, item };
  }
}

export function findCalloutsInHighlight(
  highlight: SourceHighlight,
  index: SemanticPdfIndex,
  targets: CalloutTarget[] = [],
): NoscoBibItem[] {
  const { anchor } = highlight;
  if (anchor.kind !== 'pdf' || anchor.strokes?.length) return [];
  const document = index.document;
  const callouts = targets
    .filter((target) =>
      pdfHighlightRects(anchor, target.page).some((selection) =>
        target.rects.some((rect) => intersects(rect, selection)),
      ),
    )
    .map((target) => target.callout);
  callouts.push(
    ...reconcileSelectionText(highlight.text, document, anchor.page).callouts,
  );
  return Array.from(
    new Set(callouts.flatMap((callout) => resolveBibItems(callout, document))),
  );
}

export const pageModeFilters = {
  paper: 'none',
  sepia: 'sepia(0.22) brightness(0.97)',
  night: 'invert(0.88) hue-rotate(180deg) contrast(0.95)',
};

interface Crop {
  dataUrl: string;
  base64: string;
  width: number;
  height: number;
}

const cropCache = new Map<string, Promise<Crop>>();

export function renderBBoxCropToPng(
  page: PDFPageProxy,
  bbox: NoscoBBox,
  mode: PageMode,
  scale = 2,
  cacheKey?: string,
): Promise<Crop> {
  const key = cacheKey && `${cacheKey}:${mode}:${scale}`;
  const cached = key && cropCache.get(key);
  if (cached) return cached;
  const crop = render();
  if (key) {
    cropCache.set(key, crop);
    if (cropCache.size > 12) {
      const oldest = cropCache.keys().next();
      if (!oldest.done) cropCache.delete(oldest.value);
    }
    void crop.catch(() => {
      if (cropCache.get(key) === crop) cropCache.delete(key);
    });
  }
  return crop;

  async function render() {
    const viewport = page.getViewport({ scale });
    const [x0, y0, x1, y1] = page.view;
    const box = noscoBBoxToNormalizedRect(bbox, [x0, y0, x1, y1], page.rotate);
    const padding = 4 * scale * page.userUnit;
    const x = Math.max(0, Math.floor(box.x * viewport.width - padding));
    const y = Math.max(0, Math.floor(box.y * viewport.height - padding));
    const width =
      Math.min(
        Math.ceil(viewport.width),
        Math.ceil((box.x + box.width) * viewport.width + padding),
      ) - x;
    const height =
      Math.min(
        Math.ceil(viewport.height),
        Math.ceil((box.y + box.height) * viewport.height + padding),
      ) - y;
    if (width <= 0 || height <= 0)
      throw new Error('The crop is outside the page.');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    await page.render({ canvas, viewport, transform: [1, 0, 0, 1, -x, -y] })
      .promise;
    const output = mode === 'paper' ? canvas : document.createElement('canvas');
    if (output !== canvas) {
      output.width = width;
      output.height = height;
      const context = output.getContext('2d');
      if (!context) throw new Error('Could not create the crop canvas.');
      context.filter = pageModeFilters[mode];
      context.drawImage(canvas, 0, 0);
    }
    const dataUrl = output.toDataURL('image/png');
    return {
      dataUrl,
      base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
      width,
      height,
    };
  }
}
