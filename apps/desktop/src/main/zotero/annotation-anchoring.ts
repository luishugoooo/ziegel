import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  type AttachmentKind,
  type EpubHighlightAnchor,
  type HighlightAnchor,
  isValidSourceHighlight,
  type PdfHighlightAnchor,
  type SnapshotHighlightAnchor,
  type SourceHighlight,
  type TextQuoteAnchor,
} from '@ziegel/shared';
import { forEachEpubSectionText } from '../publications/epub-parser';
import {
  convertZoteroInkPaths,
  convertZoteroPdfRects,
  mapZoteroColor,
  type PdfPageBox,
  strokesBoundingBox,
} from './annotation-geometry';
import type { ZoteroRawAnnotation } from './zotero-reader';

interface ParsedAnnotationPosition {
  pageIndex?: number;
  rects?: unknown;
  nextPageRects?: unknown;
  paths?: unknown;
  width?: unknown;
  offset?: number;
  startOffset?: number;
  textPosition?: { start?: number; end?: number };
  pathsCfi?: string;
}

function parsePosition(
  raw: string | undefined,
): ParsedAnnotationPosition | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return undefined;
    return parsed as ParsedAnnotationPosition;
  } catch {
    return undefined;
  }
}

function extractSortIndexHints(sortIndex: string | undefined): {
  sectionHint?: number;
  offsetHint?: number;
} {
  if (!sortIndex?.trim()) return {};
  const parts = sortIndex.split('|').map((part) => Number.parseInt(part, 10));
  const sectionHint =
    parts.length >= 1 && Number.isSafeInteger(parts[0]) && parts[0] >= 0
      ? parts[0]
      : undefined;
  const offsetHint =
    parts.length >= 2 && Number.isSafeInteger(parts[1]) && parts[1] >= 0
      ? parts[1]
      : undefined;
  return { sectionHint, offsetHint };
}

function extractTextOffsetHint(
  pos: ParsedAnnotationPosition | undefined,
  sortIndex: string | undefined,
): number | undefined {
  if (typeof pos?.textPosition?.start === 'number')
    return pos.textPosition.start;
  if (typeof pos?.startOffset === 'number') return pos.startOffset;
  if (typeof pos?.offset === 'number') return pos.offset;
  return extractSortIndexHints(sortIndex).offsetHint;
}

/**
 * Read PDF page view boxes (`[x0, y0, x1, y1]`) and intrinsic rotations for the
 * requested 1-indexed page numbers only.
 */
export async function readPdfPageBoxes(
  pdfPath: string,
  neededPages: ReadonlySet<number>,
): Promise<Map<number, PdfPageBox>> {
  const boxes = new Map<number, PdfPageBox>();
  if (neededPages.size === 0) return boxes;
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const options = {
    data: new Uint8Array(await readFile(pdfPath)),
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
    enableXfa: false,
  };
  const task = getDocument(options);
  try {
    const pdf = await task.promise;
    for (const pageNum of neededPages) {
      if (pageNum < 1 || pageNum > pdf.numPages) continue;
      const page = await pdf.getPage(pageNum).catch(() => undefined);
      if (!page) continue;
      const [x0, y0, x1, y1] = page.view;
      boxes.set(pageNum, {
        view: [x0, y0, x1, y1],
        rotate: page.rotate ?? 0,
      });
    }
  } finally {
    await task.destroy().catch(() => undefined);
  }
  return boxes;
}

export interface CollapsedTextIndex {
  canonicalText: string;
  collapsed: string;
  starts: number[];
  ends: number[];
}

/**
 * Pre-index canonical section text once for fast, allocation-light quote anchoring.
 */
export function buildCollapsedTextIndex(
  canonicalText: string,
): CollapsedTextIndex {
  let collapsed = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let inSpace = true;
  for (let i = 0; i < canonicalText.length; i++) {
    const ch = canonicalText[i];
    if (/\s/.test(ch)) {
      if (!inSpace) {
        collapsed += ' ';
        starts.push(i);
        ends.push(i + 1);
        inSpace = true;
      } else if (ends.length > 0 && collapsed[collapsed.length - 1] === ' ') {
        ends[ends.length - 1] = i + 1;
      }
    } else {
      collapsed += ch;
      starts.push(i);
      ends.push(i + 1);
      inSpace = false;
    }
  }
  if (collapsed.endsWith(' ')) {
    collapsed = collapsed.slice(0, -1);
    starts.pop();
    ends.pop();
  }
  return { canonicalText, collapsed, starts, ends };
}

/**
 * Anchor a quote string inside a pre-indexed canonical section text.
 * - Scans all occurrences without an arbitrary match cap when a hint offset is supplied.
 * - Returns `undefined` when multiple occurrences exist and no disambiguating hint is available,
 *   so callers can preserve the quote in an imported note instead of anchoring the wrong passage.
 */
export function anchorTextQuoteFromIndex(
  index: CollapsedTextIndex,
  quoteText: string,
  hintOffset?: number,
): TextQuoteAnchor | undefined {
  const needle = quoteText.replace(/\s+/g, ' ').trim();
  if (!needle || !index.collapsed) return undefined;

  const { canonicalText, collapsed, starts, ends } = index;
  const first = collapsed.indexOf(needle);
  if (first < 0) return undefined;

  const second = collapsed.indexOf(needle, first + 1);
  let chosen = first;
  if (second >= 0) {
    if (typeof hintOffset !== 'number' || !Number.isFinite(hintOffset)) {
      // Ambiguous quote with no offset hint — let caller fall back to note quote.
      return undefined;
    }
    let bestDist = Math.abs(starts[first] - hintOffset);
    let pos = second;
    while (pos >= 0) {
      const dist = Math.abs(starts[pos] - hintOffset);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = pos;
      }
      pos = collapsed.indexOf(needle, pos + 1);
    }
  }

  const start = starts[chosen];
  const end = ends[chosen + needle.length - 1];
  if (start === undefined || end === undefined || end <= start)
    return undefined;
  const exact = canonicalText.slice(start, end);
  if (!exact) return undefined;
  return {
    exact,
    prefix: canonicalText.slice(Math.max(0, start - 32), start),
    suffix: canonicalText.slice(end, Math.min(canonicalText.length, end + 32)),
    start,
    end,
  };
}

export function anchorTextQuote(
  canonicalText: string,
  quoteText: string,
  hintOffset?: number,
): TextQuoteAnchor | undefined {
  return anchorTextQuoteFromIndex(
    buildCollapsedTextIndex(canonicalText),
    quoteText,
    hintOffset,
  );
}

export interface ConvertedAnnotationsResult {
  highlights: SourceHighlight[];
  /** Quotes/comments from annotations whose geometry or anchor could not be converted cleanly. */
  fallbackNoteQuotes: Array<{ text?: string; comment?: string; page?: number }>;
}

function pushFallback(
  target: ConvertedAnnotationsResult['fallbackNoteQuotes'],
  ann: ZoteroRawAnnotation,
  page?: number,
) {
  const text = ann.text?.trim() || undefined;
  const comment = ann.comment?.trim() || undefined;
  if (text || comment) target.push({ text, comment, page });
}

/**
 * Convert raw Zotero `itemAnnotations` into validated Ziegel `SourceHighlight`s
 * for PDF (including cross-page `nextPageRects` and freehand ink), EPUB, or HTML
 * snapshot attachments. Any annotation with unconvertible geometry or ambiguous
 * DOM anchor preserves its quote/comment in `fallbackNoteQuotes`.
 */
export async function convertZoteroAnnotations(params: {
  sourceId: string;
  attachmentKind: AttachmentKind;
  attachmentPath: string;
  attachmentSha256: string;
  annotations: ZoteroRawAnnotation[];
  snapshotCanonicalText?: string;
  fallbackTimestamp: string;
}): Promise<ConvertedAnnotationsResult> {
  const {
    sourceId,
    attachmentKind,
    attachmentPath,
    attachmentSha256,
    annotations,
    snapshotCanonicalText,
    fallbackTimestamp,
  } = params;
  const highlights: SourceHighlight[] = [];
  const fallbackNoteQuotes: ConvertedAnnotationsResult['fallbackNoteQuotes'] =
    [];
  if (!annotations.length) return { highlights, fallbackNoteQuotes };

  if (attachmentKind === 'pdf') {
    const parsedList = annotations.map((ann) => ({
      ann,
      pos: parsePosition(ann.positionJson),
    }));
    const neededPages = new Set<number>();
    for (const { pos } of parsedList) {
      if (
        typeof pos?.pageIndex === 'number' &&
        Number.isSafeInteger(pos.pageIndex) &&
        pos.pageIndex >= 0
      ) {
        neededPages.add(pos.pageIndex + 1);
        if (Array.isArray(pos.nextPageRects) && pos.nextPageRects.length > 0) {
          neededPages.add(pos.pageIndex + 2);
        }
      }
    }
    const pageBoxes = await readPdfPageBoxes(attachmentPath, neededPages).catch(
      () => new Map<number, PdfPageBox>(),
    );

    for (const { ann, pos } of parsedList) {
      const pageNum =
        typeof pos?.pageIndex === 'number' &&
        Number.isSafeInteger(pos.pageIndex) &&
        pos.pageIndex >= 0
          ? pos.pageIndex + 1
          : undefined;
      if (!pageNum) {
        pushFallback(fallbackNoteQuotes, ann);
        continue;
      }
      const box = pageBoxes.get(pageNum);
      if (!box) {
        pushFallback(fallbackNoteQuotes, ann, pageNum);
        continue;
      }

      const createdAt = ann.dateAdded ?? fallbackTimestamp;
      const updatedAt = ann.dateModified ?? createdAt;
      const color = mapZoteroColor(ann.color);
      const text = (ann.text ?? '').trim();
      const comment = ann.comment?.trim() || undefined;

      if (ann.type === 4) {
        const strokes = convertZoteroInkPaths(pos?.paths, pos?.width, box);
        if (!strokes.length) {
          pushFallback(fallbackNoteQuotes, ann, pageNum);
          continue;
        }
        const bbox = strokesBoundingBox(strokes);
        const anchor: PdfHighlightAnchor = {
          kind: 'pdf',
          page: pageNum,
          rects: bbox ? [bbox] : [],
          strokes,
        };
        const candidate: SourceHighlight = {
          id: randomUUID(),
          sourceId,
          attachmentSha256,
          anchor,
          text,
          ...(comment ? { annotation: comment } : {}),
          color,
          createdAt,
          updatedAt,
        };
        if (isValidSourceHighlight(candidate, sourceId)) {
          highlights.push(candidate);
        } else {
          pushFallback(fallbackNoteQuotes, ann, pageNum);
        }
        continue;
      }

      if (ann.type === 3 && !text && !comment) continue;

      const primaryRects = convertZoteroPdfRects(pos?.rects, box, {
        minSizeForPoint: ann.type === 2,
      });
      const nextBox = pageBoxes.get(pageNum + 1);
      const nextRects =
        nextBox && Array.isArray(pos?.nextPageRects)
          ? convertZoteroPdfRects(pos.nextPageRects, nextBox)
          : [];

      if (!primaryRects.length && !nextRects.length) {
        pushFallback(fallbackNoteQuotes, ann, pageNum);
        continue;
      }

      let emittedAny = false;
      if (primaryRects.length) {
        const candidate: SourceHighlight = {
          id: randomUUID(),
          sourceId,
          attachmentSha256,
          anchor: { kind: 'pdf', page: pageNum, rects: primaryRects },
          text,
          ...(comment ? { annotation: comment } : {}),
          color,
          createdAt,
          updatedAt,
        };
        if (isValidSourceHighlight(candidate, sourceId)) {
          highlights.push(candidate);
          emittedAny = true;
        }
      }
      if (nextRects.length) {
        // Continuation highlight on page `pageNum + 1` for Zotero cross-page selections.
        const candidate: SourceHighlight = {
          id: randomUUID(),
          sourceId,
          attachmentSha256,
          anchor: { kind: 'pdf', page: pageNum + 1, rects: nextRects },
          text: emittedAny ? '' : text,
          ...(!emittedAny && comment ? { annotation: comment } : {}),
          color,
          createdAt,
          updatedAt,
        };
        if (isValidSourceHighlight(candidate, sourceId)) {
          highlights.push(candidate);
          emittedAny = true;
        }
      }
      if (!emittedAny) pushFallback(fallbackNoteQuotes, ann, pageNum);
    }
    return { highlights, fallbackNoteQuotes };
  }

  if (attachmentKind === 'snapshot') {
    const canonical = snapshotCanonicalText ?? '';
    const textIndex = buildCollapsedTextIndex(canonical);
    for (const ann of annotations) {
      const text = (ann.text ?? '').trim();
      const comment = ann.comment?.trim() || undefined;
      if (!text) {
        if (comment) fallbackNoteQuotes.push({ comment });
        continue;
      }
      const pos = parsePosition(ann.positionJson);
      const hintOffset = extractTextOffsetHint(pos, ann.sortIndex);
      const quote = anchorTextQuoteFromIndex(textIndex, text, hintOffset);
      if (!quote) {
        fallbackNoteQuotes.push({ text, comment });
        continue;
      }
      const anchor: SnapshotHighlightAnchor = {
        kind: 'snapshot',
        sectionIndex: 0,
        quote,
      };
      const createdAt = ann.dateAdded ?? fallbackTimestamp;
      const updatedAt = ann.dateModified ?? createdAt;
      const candidate: SourceHighlight = {
        id: randomUUID(),
        sourceId,
        attachmentSha256,
        anchor,
        text,
        ...(comment ? { annotation: comment } : {}),
        color: mapZoteroColor(ann.color),
        createdAt,
        updatedAt,
      };
      if (isValidSourceHighlight(candidate, sourceId)) {
        highlights.push(candidate);
      } else {
        fallbackNoteQuotes.push({ text, comment });
      }
    }
    return { highlights, fallbackNoteQuotes };
  }

  // EPUB annotations: stream spine sections on demand (bounded memory, CRC-checked).
  interface PendingEpubAnnotation {
    ann: ZoteroRawAnnotation;
    text: string;
    comment?: string;
    sectionHint?: number;
    offsetHint?: number;
    resolved?: { anchor: EpubHighlightAnchor; sectionTitle?: string };
    ambiguous: boolean;
  }

  const pending: PendingEpubAnnotation[] = [];
  const preferredSections = new Set<number>();
  for (const ann of annotations) {
    const text = (ann.text ?? '').trim();
    const comment = ann.comment?.trim() || undefined;
    if (!text) {
      if (comment) fallbackNoteQuotes.push({ comment });
      continue;
    }
    const pos = parsePosition(ann.positionJson);
    const { sectionHint } = extractSortIndexHints(ann.sortIndex);
    const offsetHint = extractTextOffsetHint(pos, ann.sortIndex);
    if (sectionHint !== undefined) preferredSections.add(sectionHint);
    pending.push({
      ann,
      text,
      comment,
      sectionHint,
      offsetHint,
      ambiguous: false,
    });
  }

  if (pending.length) {
    await forEachEpubSectionText(
      attachmentPath,
      (section) => {
        const unresolved = pending.filter(
          (entry) =>
            !entry.ambiguous &&
            (!entry.resolved || entry.sectionHint === undefined),
        );
        if (!unresolved.length) return false;
        const sectionIndex = buildCollapsedTextIndex(section.canonicalText);
        for (const entry of unresolved) {
          // If an explicit section hint matches this section, lock onto it directly.
          if (
            entry.sectionHint !== undefined &&
            entry.sectionHint !== section.index
          ) {
            continue;
          }
          const quote = anchorTextQuoteFromIndex(
            sectionIndex,
            entry.text,
            entry.offsetHint,
          );
          if (!quote) continue;
          if (entry.resolved && entry.sectionHint === undefined) {
            // Matched in multiple spine sections without a section hint -> ambiguous.
            entry.resolved = undefined;
            entry.ambiguous = true;
            continue;
          }
          entry.resolved = {
            anchor: {
              kind: 'epub',
              sectionIndex: section.index,
              spineHref: section.href,
              quote,
            },
            sectionTitle: section.title,
          };
        }
        return undefined;
      },
      { preferredSectionIndices: preferredSections },
    ).catch(() => undefined);

    for (const entry of pending) {
      if (!entry.resolved || entry.ambiguous) {
        fallbackNoteQuotes.push({ text: entry.text, comment: entry.comment });
        continue;
      }
      const createdAt = entry.ann.dateAdded ?? fallbackTimestamp;
      const updatedAt = entry.ann.dateModified ?? createdAt;
      const candidate: SourceHighlight = {
        id: randomUUID(),
        sourceId,
        attachmentSha256,
        anchor: entry.resolved.anchor as HighlightAnchor,
        text: entry.text,
        ...(entry.comment ? { annotation: entry.comment } : {}),
        ...(entry.resolved.sectionTitle
          ? { section: entry.resolved.sectionTitle }
          : {}),
        color: mapZoteroColor(entry.ann.color),
        createdAt,
        updatedAt,
      };
      if (isValidSourceHighlight(candidate, sourceId)) {
        highlights.push(candidate);
      } else {
        fallbackNoteQuotes.push({ text: entry.text, comment: entry.comment });
      }
    }
  }

  return { highlights, fallbackNoteQuotes };
}
