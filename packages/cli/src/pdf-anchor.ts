import { readFile } from 'node:fs/promises';
import {
  dehyphenateText,
  type HighlightColor,
  type HighlightRect,
  type NoscoBBox,
  type NoscoDocument,
  paragraphs,
  rootSections,
  type SemanticPdfIndex,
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
  if (!mapped) {
    throw new CliError(
      `Unsupported highlight color "${raw}". Use amber, ziegel, sage, or slate (aliases: yellow, red, green, blue).`,
      2,
    );
  }
  return mapped;
}

export function parseHighlightRectFlag(raw: string): HighlightRect {
  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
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
    width > 1 ||
    height > 1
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

const MEDIA_BOX_RE =
  /\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/;
const CROP_BOX_RE =
  /\/CropBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/;

function parseBoxArray(
  dict: string,
  key: 'MediaBox' | 'CropBox',
): readonly [number, number, number, number] | undefined {
  const match = (key === 'MediaBox' ? MEDIA_BOX_RE : CROP_BOX_RE).exec(dict);
  if (!match) return undefined;
  const x0 = Number(match[1]);
  const y0 = Number(match[2]);
  const x1 = Number(match[3]);
  const y1 = Number(match[4]);
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1)
  ) {
    return undefined;
  }
  return [x0, y0, x1, y1] as const;
}

function parseRotate(dict: string): number | undefined {
  const match = /\/Rotate\s+(-?\d+)/.exec(dict);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseKidsRefs(dict: string): number[] {
  const kidsMatch = /\/Kids\s*\[([^\]]*)\]/.exec(dict);
  if (!kidsMatch) return [];
  const refs: number[] = [];
  for (const match of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
    refs.push(Number(match[1]));
  }
  return refs;
}

function stripStreams(raw: string): string {
  // Replace binary stream payloads so regex scanning stays fast and never matches stream data.
  let out = '';
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf('stream', cursor);
    if (start < 0) {
      out += raw.slice(cursor);
      break;
    }
    const end = raw.indexOf('endstream', start + 6);
    if (end < 0) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, start);
    out += ' ';
    cursor = end + 9;
  }
  return out;
}

export function parsePdfPageBoxesFromBytes(
  bytes: Uint8Array,
): Map<number, PdfPageBox> {
  const pages = new Map<number, PdfPageBox>();
  const text = stripStreams(Buffer.from(bytes).toString('latin1'));
  const objects = new Map<number, string>();

  for (const match of text.matchAll(
    /(?:^|[\r\n])\s*(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g,
  )) {
    objects.set(Number(match[1]), match[2]);
  }

  let pagesRootId: number | undefined;
  for (const body of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(body)) {
      const ref = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(body);
      if (ref) {
        pagesRootId = Number(ref[1]);
        break;
      }
    }
  }
  if (pagesRootId === undefined) {
    for (const [id, body] of objects) {
      if (/\/Type\s*\/Pages\b/.test(body) && !/\/Parent\b/.test(body)) {
        pagesRootId = id;
        break;
      }
    }
  }

  let pageNumber = 0;
  const visited = new Set<number>();

  function walk(
    objId: number,
    inheritedBox?: readonly [number, number, number, number],
    inheritedRotate = 0,
  ) {
    if (visited.has(objId)) return;
    visited.add(objId);
    const body = objects.get(objId);
    if (!body) return;
    const mediaBox = parseBoxArray(body, 'MediaBox') ?? inheritedBox;
    const cropBox = parseBoxArray(body, 'CropBox');
    const rotate = parseRotate(body) ?? inheritedRotate;

    if (/\/Type\s*\/Pages\b/.test(body)) {
      for (const kid of parseKidsRefs(body)) {
        walk(kid, cropBox ?? mediaBox, rotate);
      }
      return;
    }
    if (/\/Type\s*\/Page\b/.test(body)) {
      pageNumber++;
      const view = cropBox ?? mediaBox;
      if (view) {
        pages.set(pageNumber, { view, rotate });
      }
    }
  }

  if (pagesRootId !== undefined) {
    walk(pagesRootId);
  }

  // Fallback if catalog wasn't found in plain text (e.g. partial xref/object streams).
  if (pages.size === 0) {
    let idx = 0;
    for (const body of objects.values()) {
      if (!/\/Type\s*\/Page\b/.test(body) || /\/Type\s*\/Pages\b/.test(body))
        continue;
      const view =
        parseBoxArray(body, 'CropBox') ?? parseBoxArray(body, 'MediaBox');
      if (view) {
        idx++;
        pages.set(idx, { view, rotate: parseRotate(body) ?? 0 });
      }
    }
  }

  return pages;
}

export async function readPdfPageBoxes(
  pdfPath: string,
): Promise<Map<number, PdfPageBox>> {
  try {
    const bytes = await readFile(pdfPath);
    return parsePdfPageBoxesFromBytes(bytes);
  } catch {
    return new Map();
  }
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
  semanticIndex?: SemanticPdfIndex | null;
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

    // Prefer passages matching the requested page first when --page is specified.
    const ordered = options.page
      ? [
          ...passages.filter(
            (p) =>
              p.page === options.page ||
              p.bboxes.some((box) => box.page === options.page),
          ),
          ...passages.filter(
            (p) =>
              p.page !== options.page &&
              !p.bboxes.some((box) => box.page === options.page),
          ),
        ]
      : passages;

    for (const passage of ordered) {
      const { key, offsets } = normalizeForMatch(passage.text);
      for (const needle of needles) {
        const at = key.indexOf(needle);
        if (at < 0) continue;
        const charStart = offsets[at]?.start ?? 0;
        const charEnd =
          offsets[at + needle.length - 1]?.end ?? passage.text.length;
        const totalLen = Math.max(1, passage.text.length);
        const scopedBoxes =
          options.page && passage.bboxes.some((b) => b.page === options.page)
            ? passage.bboxes.filter((b) => b.page === options.page)
            : passage.bboxes;

        if (scopedBoxes.length > 0) {
          const sliced = sliceBBoxesForSubrange(
            scopedBoxes,
            charStart / totalLen,
            charEnd / totalLen,
          );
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
          return {
            page: firstPage,
            rects: firstRects,
            ...(continuations.length ? { continuations } : {}),
            section: options.section ?? passage.section,
            matchedText: passage.text.slice(charStart, charEnd),
            anchorMethod: 'nosco-bbox',
            color,
          };
        }

        // Passage matched in Nosco text (e.g. abstract without bbox) — preserve page & section.
        return {
          page: options.page ?? passage.page ?? 1,
          rects: [{ x: 0.08, y: 0.14, width: 0.84, height: 0.04 }],
          section: options.section ?? passage.section,
          matchedText: passage.text.slice(charStart, charEnd),
          anchorMethod: 'nosco-page',
          color,
        };
      }
    }
  }

  return {
    page: options.page ?? 1,
    rects: [{ x: 0.08, y: 0.12, width: 0.84, height: 0.03 }],
    section: options.section,
    anchorMethod: 'fallback',
    color,
  };
}
