import {
  dehyphenateText,
  type HighlightColor,
  type HighlightRect,
  type NoscoBBox,
  type NoscoDocument,
  paragraphs,
  rootSections,
} from '@ziegel/shared/cli';
import { CliError, type HighlightAnchorComputation } from './types';

export interface PdfPageBox {
  view: readonly [number, number, number, number];
  rotate: number;
}

const COLOR_ALIASES: Record<string, HighlightColor> = {
  amber: 'amber',
  yellow: 'amber',
  gold: 'amber',
  orange: 'amber',
  ziegel: 'ziegel',
  red: 'ziegel',
  terracotta: 'ziegel',
  pink: 'ziegel',
  sage: 'sage',
  green: 'sage',
  slate: 'slate',
  blue: 'slate',
  purple: 'slate',
};

export function normalizeHighlightColor(
  raw: string | undefined,
): HighlightColor {
  if (!raw) return 'amber';
  const key = raw.trim().toLowerCase();
  const mapped = COLOR_ALIASES[key];
  if (!Object.hasOwn(COLOR_ALIASES, key)) {
    throw new CliError(
      `Unsupported highlight color "${raw}". Use amber, ziegel, sage, or slate (aliases: yellow, red, green, blue).`,
      2,
    );
  }
  return mapped;
}

export function parseHighlightRectFlag(raw: string): HighlightRect {
  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (
    raw.split(',').some((s) => !s.trim()) ||
    parts.length !== 4 ||
    parts.some((n) => !Number.isFinite(n))
  ) {
    throw new CliError(
      `Invalid --rect "${raw}". Expected "x,y,width,height" in normalized 0..1 coordinates.`,
      2,
    );
  }
  const [x, y, width, height] = parts;
  if (
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x > 1 ||
    y > 1 ||
    x + width > 1 ||
    y + height > 1
  ) {
    throw new CliError(`Rect "${raw}" is out of normalized 0..1 bounds.`, 2);
  }
  return { x, y, width, height };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function rotateRect(rect: HighlightRect, degrees: number): HighlightRect {
  const normalized = ((degrees % 360) + 360) % 360;
  switch (normalized) {
    case 90:
      return {
        x: 1 - rect.y - rect.height,
        y: rect.x,
        width: rect.height,
        height: rect.width,
      };
    case 180:
      return {
        x: 1 - rect.x - rect.width,
        y: 1 - rect.y - rect.height,
        width: rect.width,
        height: rect.height,
      };
    case 270:
      return {
        x: rect.y,
        y: 1 - rect.x - rect.width,
        width: rect.height,
        height: rect.width,
      };
    default:
      return rect;
  }
}

export function noscoBBoxToNormalizedRect(
  bbox: NoscoBBox,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
  pageRotate = 0,
): HighlightRect {
  const pageWidth = Math.max(1e-6, x1 - x0);
  const pageHeight = Math.max(1e-6, y1 - y0);
  const x = clamp01((bbox.x - x0) / pageWidth);
  const y = clamp01((bbox.y - y0) / pageHeight);
  const width = clamp01(Math.min(bbox.width / pageWidth, 1 - x));
  const height = clamp01(Math.min(bbox.height / pageHeight, 1 - y));
  const rotated = rotateRect(
    {
      x,
      y,
      width: Math.max(0.002, width),
      height: Math.max(0.002, height),
    },
    pageRotate,
  );
  return {
    x: clamp01(rotated.x),
    y: clamp01(rotated.y),
    width: clamp01(
      Math.min(Math.max(0.002, rotated.width), 1 - clamp01(rotated.x)),
    ),
    height: clamp01(
      Math.min(Math.max(0.002, rotated.height), 1 - clamp01(rotated.y)),
    ),
  };
}

export interface DocumentPassage {
  index: number;
  kind: 'paragraph' | 'figure' | 'table' | 'abstract';
  section?: string;
  page?: number;
  text: string;
  bboxes: NoscoBBox[];
}

export function extractDocumentPassages(doc: NoscoDocument): DocumentPassage[] {
  const passages: DocumentPassage[] = [];
  let index = 0;

  if (doc.header.abstract_text?.trim()) {
    passages.push({
      index: index++,
      kind: 'abstract',
      section: 'Abstract',
      page: doc.physical_page_count > 0 ? 1 : undefined,
      text: doc.header.abstract_text.trim(),
      bboxes: [],
    });
  }

  for (const { paragraph, section } of paragraphs(rootSections(doc))) {
    const text = paragraph.text?.trim();
    if (!text) continue;
    const bboxes = (paragraph.bboxes ?? []).filter(
      (box) =>
        Number.isFinite(box.page) &&
        box.page >= 1 &&
        Number.isFinite(box.x) &&
        Number.isFinite(box.y) &&
        Number.isFinite(box.width) &&
        Number.isFinite(box.height) &&
        box.width > 0 &&
        box.height > 0,
    );
    passages.push({
      index: index++,
      kind: 'paragraph',
      section,
      page: bboxes[0]?.page,
      text,
      bboxes,
    });
  }

  for (const figure of doc.figures ?? []) {
    const text = figure.caption?.trim();
    if (!text) continue;
    const bboxes = (figure.bboxes ?? []).filter(
      (box) => box.page >= 1 && box.width > 0 && box.height > 0,
    );
    passages.push({
      index: index++,
      kind: 'figure',
      section: figure.label ? `Figure ${figure.label}` : 'Figure',
      page: bboxes[0]?.page,
      text,
      bboxes,
    });
  }

  for (const table of doc.tables ?? []) {
    const text = table.caption?.trim();
    if (!text) continue;
    const bboxes = (table.bboxes ?? []).filter(
      (box) => box.page >= 1 && box.width > 0 && box.height > 0,
    );
    passages.push({
      index: index++,
      kind: 'table',
      section: table.label ? `Table ${table.label}` : 'Table',
      page: bboxes[0]?.page,
      text,
      bboxes,
    });
  }

  return passages;
}

function normalizeForMatch(text: string): {
  key: string;
  offsets: Array<{ start: number; end: number }>;
} {
  const offsets: Array<{ start: number; end: number }> = [];
  let key = '';
  let wordBreak: number | undefined;
  for (const { 0: char, index } of text.matchAll(/./gsu)) {
    if (/\s/u.test(char)) {
      wordBreak ??= index;
      continue;
    }
    const normalized = char
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\p{M}\s\u00ad]/gu, '')
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[\p{Pd}−]/gu, '-');
    if (normalized) {
      if (
        wordBreak !== undefined &&
        /[\p{L}\p{N}]$/u.test(key) &&
        /^[\p{L}\p{N}]/u.test(normalized)
      ) {
        key += ' ';
        offsets.push({ start: wordBreak, end: index });
      }
      wordBreak = undefined;
      key += normalized;
    }
    for (let i = 0; i < normalized.length; i++) {
      offsets.push({ start: index, end: index + char.length });
    }
    if (!normalized && /\p{M}/u.test(char) && offsets.length) {
      offsets[offsets.length - 1].end = index + char.length;
    }
  }
  return { key, offsets };
}

function inferDefaultPageBox(passages: readonly DocumentPassage[]): PdfPageBox {
  let maxRight = 0;
  let maxBottom = 0;
  for (const passage of passages) {
    for (const box of passage.bboxes) {
      maxRight = Math.max(maxRight, box.x + box.width);
      maxBottom = Math.max(maxBottom, box.y + box.height);
    }
  }
  if (maxRight > 0 && maxRight <= 1.01 && maxBottom > 0 && maxBottom <= 1.01) {
    return { view: [0, 0, 1, 1], rotate: 0 };
  }
  // A4 is 595.28 x 841.89 pt; US Letter is 612 x 792 pt.
  if (maxBottom > 792) {
    return {
      view: [
        0,
        0,
        Math.max(595.28, maxRight + 24),
        Math.max(841.89, maxBottom + 24),
      ],
      rotate: 0,
    };
  }
  return {
    view: [0, 0, Math.max(612, maxRight + 24), Math.max(792, maxBottom + 24)],
    rotate: 0,
  };
}

function sliceBBoxesForSubrange(
  bboxes: readonly NoscoBBox[],
  startRatio: number,
  endRatio: number,
): NoscoBBox[] {
  if (bboxes.length === 0) return [];
  const start = clamp01(startRatio);
  const end = clamp01(Math.max(start + 0.01, endRatio));
  if (start <= 0.02 && end >= 0.98) {
    return [...bboxes];
  }
  if (bboxes.length === 1) {
    const box = bboxes[0];
    // For a tall single bounding box representing multiple lines, narrow vertically proportionally.
    if (box.height > box.width * 0.08 && end - start < 0.85) {
      const y = box.y + box.height * start;
      const height = Math.max(box.height * 0.12, box.height * (end - start));
      return [{ ...box, y, height: Math.min(height, box.y + box.height - y) }];
    }
    // Single-line box: narrow horizontally proportionally.
    const x = box.x + box.width * start;
    const width = Math.max(box.width * 0.08, box.width * (end - start));
    return [{ ...box, x, width: Math.min(width, box.x + box.width - x) }];
  }

  // Multi-box paragraph (typically one box per line): distribute text proportionally by box width.
  const weights = bboxes.map((box) => Math.max(1e-4, box.width));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const selected: NoscoBBox[] = [];
  let cursor = 0;

  for (let i = 0; i < bboxes.length; i++) {
    const box = bboxes[i];
    const boxStart = cursor / totalWeight;
    const boxEnd = (cursor + weights[i]) / totalWeight;
    cursor += weights[i];
    if (boxEnd <= start || boxStart >= end) continue;
    const localStart = clamp01((start - boxStart) / (boxEnd - boxStart));
    const localEnd = clamp01((end - boxStart) / (boxEnd - boxStart));
    const x = box.x + box.width * localStart;
    const width = Math.max(
      box.width * 0.05,
      box.width * Math.max(0.05, localEnd - localStart),
    );
    selected.push({
      ...box,
      x,
      width: Math.min(width, box.x + box.width - x),
    });
  }

  return selected.length ? selected : [bboxes[0]];
}

export function computePdfHighlightAnchor(options: {
  text: string;
  color?: string;
  page?: number;
  section?: string;
  explicitRects?: HighlightRect[];
  semanticIndex?: { document: NoscoDocument } | null;
  passageIndex?: number;
  pageBoxes?: Map<number, PdfPageBox>;
}): HighlightAnchorComputation {
  const color = normalizeHighlightColor(options.color);
  const trimmedText = options.text.trim();

  if (options.explicitRects?.length) {
    return {
      page: options.page ?? 1,
      rects: options.explicitRects,
      section: options.section,
      matchedText: trimmedText,
      anchorMethod: 'explicit-rects',
      color,
    };
  }

  const doc = options.semanticIndex?.document;
  if (doc && trimmedText) {
    const passages = extractDocumentPassages(doc);
    const defaultBox = inferDefaultPageBox(passages);
    const needles = [
      ...new Set(
        [
          normalizeForMatch(trimmedText).key,
          normalizeForMatch(dehyphenateText(trimmedText)).key,
        ].filter(Boolean),
      ),
    ];

    let match: HighlightAnchorComputation | undefined;
    for (const passage of passages) {
      if (
        options.passageIndex !== undefined &&
        passage.index !== options.passageIndex
      )
        continue;
      if (options.page && !passage.bboxes.some((b) => b.page === options.page))
        continue;
      if (!passage.bboxes.length) continue;
      const { key, offsets } = normalizeForMatch(passage.text);
      for (const needle of needles) {
        const at = key.indexOf(needle);
        if (at < 0) continue;
        if (match || key.indexOf(needle, at + 1) >= 0)
          throw new CliError(
            'Multiple matches. Specify --page, --passage or a longer quote.',
            1,
            'AMBIGUOUS_QUOTE',
          );
        const charStart = offsets[at]?.start ?? 0;
        const charEnd =
          offsets[at + needle.length - 1]?.end ?? passage.text.length;
        const totalLen = Math.max(1, passage.text.length);
        const sliced = sliceBBoxesForSubrange(
          passage.bboxes,
          charStart / totalLen,
          charEnd / totalLen,
        );
        if (options.page && !sliced.some((b) => b.page === options.page))
          continue;
        const byPage = new Map<number, HighlightRect[]>();
        for (const box of sliced) {
          const pageBox = options.pageBoxes?.get(box.page) ?? defaultBox;
          const rect = noscoBBoxToNormalizedRect(
            box,
            pageBox.view,
            pageBox.rotate,
          );
          const list = byPage.get(box.page) ?? [];
          list.push(rect);
          byPage.set(box.page, list);
        }
        const sortedPages = [...byPage.keys()].sort((a, b) => a - b);
        const firstPage = sortedPages[0];
        const firstRects = byPage.get(firstPage) ?? [];
        const continuations = sortedPages.slice(1).map((pageNum) => ({
          page: pageNum,
          rects: byPage.get(pageNum) ?? [],
        }));
        match = {
          passageIndex: passage.index,
          page: firstPage,
          rects: firstRects,
          ...(continuations.length ? { continuations } : {}),
          section: options.section ?? passage.section,
          matchedText: passage.text.slice(charStart, charEnd),
          anchorMethod: 'nosco-bbox',
          color,
        };
        break;
      }
    }
    if (match) return match;
  }
  throw new CliError(
    'No matching passage with coordinates. Check "ziegel sources text", specify --passage, or supply --page and --rect.',
    1,
    'QUOTE_NOT_FOUND',
  );
}
