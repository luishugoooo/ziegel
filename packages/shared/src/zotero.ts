import {
  type DefaultTreeAdapterTypes,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';
import { isValidCitekey } from './citekey.js';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
} from './metadata.js';
import type {
  FreehandPoint,
  FreehandStroke,
  HighlightColor,
  HighlightRect,
  SourceType,
} from './types.js';

const zoteroItemTypes = new Map<string, SourceType>([
  ['journalArticle', 'article'],
  ['magazineArticle', 'article'],
  ['newspaperArticle', 'article'],
  ['conferencePaper', 'inproceedings'],
  ['book', 'book'],
  ['bookSection', 'incollection'],
  ['dictionaryEntry', 'incollection'],
  ['encyclopediaArticle', 'incollection'],
  ['thesis', 'phdthesis'],
  ['report', 'techreport'],
  ['standard', 'techreport'],
  ['statute', 'techreport'],
  ['bill', 'techreport'],
  ['patent', 'techreport'],
  ['hearing', 'techreport'],
  ['preprint', 'preprint'],
  ['manuscript', 'preprint'],
  ['webpage', 'webpage'],
  ['blogPost', 'webpage'],
  ['forumPost', 'webpage'],
  ['podcast', 'webpage'],
  ['videoRecording', 'webpage'],
  ['tvBroadcast', 'webpage'],
  ['radioBroadcast', 'webpage'],
]);

const masterThesisPattern =
  /\b(?:master(?:'s)?|m\.?\s*(?:sc|s|a|phil|eng|ed|ba|fa)|diplom|magister)\b/i;

export function mapZoteroItemType(
  typeName: string,
  thesisType?: string,
): SourceType {
  if (
    typeName === 'thesis' &&
    thesisType &&
    masterThesisPattern.test(thesisType)
  )
    return 'mastersthesis';
  return zoteroItemTypes.get(typeName) ?? 'misc';
}

export function normalizeZoteroYear(
  dateValue: string | undefined,
): string | undefined {
  if (!dateValue) return undefined;
  return dateValue.match(/\b(\d{4})\b/)?.[1];
}

/**
 * Decode a `file://` URI into a local filesystem path, preserving UNC hostnames
 * (`file://server/share/a.pdf` -> `//server/share/a.pdf`) and Windows drive letters
 * (`file:///C:/My%20Papers/a.pdf` -> `C:/My Papers/a.pdf`).
 */
export function decodeFileUri(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'file:') return undefined;
    let pathname = decodeURIComponent(url.pathname);
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      return `//${url.hostname}${pathname}`;
    }
    if (/^\/[a-zA-Z]:/.test(pathname)) pathname = pathname.slice(1);
    return pathname || undefined;
  } catch {
    return undefined;
  }
}

export interface ZoteroExtraFields {
  citationKey?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
}

export function parseZoteroExtra(extra: string | undefined): ZoteroExtraFields {
  const result: ZoteroExtraFields = {};
  if (!extra?.trim()) return result;

  for (const rawLine of extra.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([A-Za-z][A-Za-z0-9 _.-]*):\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (!value) continue;

    if (
      (key === 'citation key' || key === 'citationkey' || key === 'citekey') &&
      !result.citationKey
    ) {
      const candidate = value.split(/\s+/)[0];
      if (candidate && isValidCitekey(candidate))
        result.citationKey = candidate;
    } else if (key === 'doi' && !result.doi) {
      result.doi = extractDoi(value) ?? value;
    } else if (key === 'arxiv' && !result.arxivId) {
      result.arxivId = extractArxivId(`arXiv:${value}`) ?? undefined;
    } else if (key === 'pmid' && !result.pmid) {
      result.pmid = extractPmid(value) ?? undefined;
    } else if (key === 'pmcid' && !result.pmcid) {
      result.pmcid = extractPmcid(value) ?? undefined;
    } else if (key === 'isbn' && !result.isbn) {
      result.isbn = extractIsbn(value) ?? undefined;
    }
  }

  if (!result.arxivId) result.arxivId = extractArxivId(extra) ?? undefined;
  if (!result.pmid) {
    const pmidMatch = /\bPMID\s*:?\s*(\d{1,9})\b/i.exec(extra);
    if (pmidMatch) result.pmid = pmidMatch[1];
  }
  if (!result.pmcid) result.pmcid = extractPmcid(extra) ?? undefined;

  return result;
}

const knownZoteroColors = new Map<string, HighlightColor>([
  ['#ffd400', 'amber'],
  ['#ff6666', 'ziegel'],
  ['#f19837', 'ziegel'],
  ['#5fb236', 'sage'],
  ['#2ea8e5', 'slate'],
  ['#a28ae5', 'slate'],
  ['#e56eee', 'slate'],
  ['#aaaaaa', 'slate'],
]);

export function mapZoteroColor(hex: string | undefined): HighlightColor {
  if (!hex) return 'amber';
  const normalized = hex.trim().toLowerCase();
  const known = knownZoteroColors.get(normalized);
  if (known) return known;
  const match = /^#?([0-9a-f]{6})$/.exec(normalized);
  if (!match) return 'amber';
  const value = Number.parseInt(match[1], 16);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  if (s < 0.18) return 'slate';
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  if (h < 0) h += 360;
  if (h >= 35 && h < 75) return 'amber';
  if (h < 35 || h >= 330) return 'ziegel';
  if (h >= 75 && h < 170) return 'sage';
  return 'slate';
}

export interface PdfPageBox {
  /** PDF user-space CropBox/MediaBox `[x0, y0, x1, y1]`. */
  view: readonly [number, number, number, number];
  /** Intrinsic page rotation in degrees (0, 90, 180, 270). */
  rotate: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function roundCoord(value: number): number {
  return Math.round(clamp01(value) * 10_000) / 10_000;
}

function pdfPointToNormalized(
  px: number,
  py: number,
  page: PdfPageBox,
): FreehandPoint | undefined {
  const [vx0, vy0, vx1, vy1] = page.view;
  const w = vx1 - vx0;
  const h = vy1 - vy0;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
    return undefined;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return undefined;
  const u = (px - vx0) / w;
  const v = (vy1 - py) / h;
  const rot = ((page.rotate % 360) + 360) % 360;
  let x = u;
  let y = v;
  if (rot === 90) {
    x = 1 - v;
    y = u;
  } else if (rot === 180) {
    x = 1 - u;
    y = 1 - v;
  } else if (rot === 270) {
    x = v;
    y = 1 - u;
  }
  return { x: roundCoord(x), y: roundCoord(y) };
}

/**
 * Clip a 2D line segment against an axis-aligned box using Liang-Barsky.
 */
function clipSegmentToBox(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): [number, number, number, number] | undefined {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, x0 - minX],
    [dx, maxX - x0],
    [-dy, y0 - minY],
    [dy, maxY - y0],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return undefined;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return undefined;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return undefined;
        if (r < t1) t1 = r;
      }
    }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

/**
 * Convert Zotero PDF annotation rects (`[x1, y1, x2, y2]` in PDF user-space points,
 * bottom-left origin) into Ziegel normalized 0–1 top-left `HighlightRect`s.
 * Geometry lying wholly outside the page's visible box is skipped.
 */
export function convertZoteroPdfRects(
  rawRects: unknown,
  page: PdfPageBox,
  options?: { minSizeForPoint?: boolean },
): HighlightRect[] {
  if (!Array.isArray(rawRects)) return [];
  const [vx0, vy0, vx1, vy1] = page.view;
  if (
    !Number.isFinite(vx0) ||
    !Number.isFinite(vy0) ||
    !Number.isFinite(vx1) ||
    !Number.isFinite(vy1) ||
    vx1 <= vx0 ||
    vy1 <= vy0
  ) {
    return [];
  }
  const rects: HighlightRect[] = [];
  for (const item of rawRects) {
    if (!Array.isArray(item) || item.length < 4) continue;
    const [rx1, ry1, rx2, ry2] = item;
    if (
      typeof rx1 !== 'number' ||
      typeof ry1 !== 'number' ||
      typeof rx2 !== 'number' ||
      typeof ry2 !== 'number' ||
      !Number.isFinite(rx1) ||
      !Number.isFinite(ry1) ||
      !Number.isFinite(rx2) ||
      !Number.isFinite(ry2)
    )
      continue;

    const rMinX = Math.min(rx1, rx2);
    const rMaxX = Math.max(rx1, rx2);
    const rMinY = Math.min(ry1, ry2);
    const rMaxY = Math.max(ry1, ry2);

    // Skip geometry wholly outside the page CropBox/MediaBox.
    if (options?.minSizeForPoint && rMinX === rMaxX && rMinY === rMaxY) {
      if (rMinX < vx0 || rMinX > vx1 || rMinY < vy0 || rMinY > vy1) continue;
    } else if (rMaxX <= vx0 || rMinX >= vx1 || rMaxY <= vy0 || rMinY >= vy1) {
      continue;
    }

    const cx1 = Math.max(vx0, Math.min(vx1, rMinX));
    const cx2 = Math.max(vx0, Math.min(vx1, rMaxX));
    const cy1 = Math.max(vy0, Math.min(vy1, rMinY));
    const cy2 = Math.max(vy0, Math.min(vy1, rMaxY));

    const a = pdfPointToNormalized(cx1, cy1, page);
    const b = pdfPointToNormalized(cx2, cy2, page);
    if (!a || !b) continue;
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    let width = roundCoord(maxX - minX);
    let height = roundCoord(maxY - minY);
    if (options?.minSizeForPoint && (width === 0 || height === 0)) {
      width = Math.max(width, 0.015);
      height = Math.max(height, 0.015);
    }
    if (width <= 0 || height <= 0) continue;
    rects.push({
      x: roundCoord(Math.min(minX, 1 - width)),
      y: roundCoord(Math.min(minY, 1 - height)),
      width,
      height,
    });
  }
  return rects;
}

/**
 * Convert Zotero PDF ink annotation `paths` + `width` into Ziegel `FreehandStroke`s
 * (normalized 0–1 coordinates, width normalized to the page's short edge, `<= 0.2`).
 * Segments are clipped against the page's CropBox/MediaBox; wholly off-page strokes are skipped.
 */
export function convertZoteroInkPaths(
  rawPaths: unknown,
  rawWidth: unknown,
  page: PdfPageBox,
): FreehandStroke[] {
  if (!Array.isArray(rawPaths)) return [];
  const [vx0, vy0, vx1, vy1] = page.view;
  const shortEdge = Math.min(vx1 - vx0, vy1 - vy0);
  if (
    !Number.isFinite(vx0) ||
    !Number.isFinite(vy0) ||
    !Number.isFinite(vx1) ||
    !Number.isFinite(vy1) ||
    shortEdge <= 0
  ) {
    return [];
  }
  const ptWidth =
    typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth > 0
      ? rawWidth
      : 2;
  const normalizedWidth = Math.max(
    0.0005,
    Math.min(0.2, Math.round((ptWidth / shortEdge) * 10_000) / 10_000),
  );

  const strokes: FreehandStroke[] = [];
  for (const path of rawPaths) {
    if (!Array.isArray(path) || path.length === 0) continue;
    const rawPoints: Array<[number, number]> = [];
    if (typeof path[0] === 'number') {
      for (let i = 0; i + 1 < path.length; i += 2) {
        const px = path[i];
        const py = path[i + 1];
        if (
          typeof px === 'number' &&
          typeof py === 'number' &&
          Number.isFinite(px) &&
          Number.isFinite(py)
        ) {
          rawPoints.push([px, py]);
        }
      }
    } else if (Array.isArray(path[0])) {
      for (const pair of path) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === 'number' &&
          typeof pair[1] === 'number' &&
          Number.isFinite(pair[0]) &&
          Number.isFinite(pair[1])
        ) {
          rawPoints.push([pair[0], pair[1]]);
        }
      }
    }

    if (rawPoints.length === 0) continue;
    if (rawPoints.length === 1) {
      const [px, py] = rawPoints[0];
      if (px >= vx0 && px <= vx1 && py >= vy0 && py <= vy1) {
        const pt = pdfPointToNormalized(px, py, page);
        if (pt) {
          strokes.push({ points: [pt], width: normalizedWidth, style: 'pen' });
        }
      }
      continue;
    }

    let current: FreehandPoint[] = [];
    const flushStroke = () => {
      if (current.length > 0) {
        strokes.push({
          points: current,
          width: normalizedWidth,
          style: 'pen',
        });
        current = [];
      }
    };

    for (let i = 0; i + 1 < rawPoints.length; i++) {
      const [ax, ay] = rawPoints[i];
      const [bx, by] = rawPoints[i + 1];
      const clipped = clipSegmentToBox(ax, ay, bx, by, vx0, vy0, vx1, vy1);
      if (!clipped) {
        flushStroke();
        continue;
      }
      const [cx0, cy0, cx1, cy1] = clipped;
      const startPt = pdfPointToNormalized(cx0, cy0, page);
      const endPt = pdfPointToNormalized(cx1, cy1, page);
      if (!startPt || !endPt) continue;

      const last = current[current.length - 1];
      if (last && (last.x !== startPt.x || last.y !== startPt.y)) {
        flushStroke();
      }
      if (current.length === 0) current.push(startPt);
      if (endPt.x !== startPt.x || endPt.y !== startPt.y) current.push(endPt);
    }
    flushStroke();
  }
  return strokes;
}

export function strokesBoundingBox(
  strokes: FreehandStroke[],
): HighlightRect | undefined {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let hasPoint = false;
  for (const stroke of strokes) {
    for (const point of stroke.points) {
      hasPoint = true;
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }
  }
  if (!hasPoint) return undefined;
  const width = Math.max(0.005, roundCoord(maxX - minX));
  const height = Math.max(0.005, roundCoord(maxY - minY));
  return {
    x: roundCoord(Math.min(minX, 1 - width)),
    y: roundCoord(Math.min(minY, 1 - height)),
    width,
    height,
  };
}

function getAttr(
  node: DefaultTreeAdapterTypes.Element,
  name: string,
): string | undefined {
  return node.attrs.find((attr) => attr.name === name)?.value;
}

function isSafeLinkUrl(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    );
  } catch {
    return false;
  }
}

function escapeMarkdownText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([`*_~[\]])/g, '\\$1')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeLinkDestination(href: string): string {
  return href
    .trim()
    .replace(/\s/g, (ch) => encodeURIComponent(ch))
    .replace(
      /[()<>]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

function longestBacktickRun(value: string): number {
  let max = 0;
  for (const match of value.matchAll(/`+/g)) {
    if (match[0].length > max) max = match[0].length;
  }
  return max;
}

function formatInlineCode(raw: string): string {
  const trimmed = raw.replace(/\r\n?|\n/g, ' ').trim();
  if (!trimmed) return '';
  const ticks = '`'.repeat(longestBacktickRun(trimmed) + 1);
  const needsSpace =
    trimmed.startsWith('`') ||
    trimmed.endsWith('`') ||
    (trimmed.startsWith(' ') && trimmed.endsWith(' '));
  return needsSpace
    ? `${ticks} ${trimmed} ${ticks}`
    : `${ticks}${trimmed}${ticks}`;
}

function formatCodeFence(raw: string): string {
  const body = raw.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!body) return '';
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  return `${fence}\n${body}\n${fence}`;
}

interface RenderContext {
  headingOffset: number;
  inPre: boolean;
}

function renderInlineChildren(
  nodes: DefaultTreeAdapterTypes.ChildNode[],
  context: RenderContext,
): string {
  return nodes
    .map((node) => renderNode(node, context))
    .join('')
    .replace(/[ \t]+\n/g, '\n');
}

function extractRawText(nodes: DefaultTreeAdapterTypes.ChildNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (tree.isTextNode(node)) {
      out += tree.getTextNodeContent(node);
    } else if (tree.isElementNode(node)) {
      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style') continue;
      if (tag === 'br') out += '\n';
      else out += extractRawText(node.childNodes);
    }
  }
  return out;
}

function renderList(
  node: DefaultTreeAdapterTypes.Element,
  context: RenderContext,
): string {
  const ordered = node.tagName.toLowerCase() === 'ol';
  const items: string[] = [];
  let index = 1;
  for (const child of node.childNodes) {
    if (!tree.isElementNode(child) || child.tagName.toLowerCase() !== 'li')
      continue;
    const marker = ordered ? `${index++}. ` : '- ';
    const continuationIndent = ' '.repeat(marker.length);
    const segments: string[] = [];
    let inlineBuffer = '';

    const flushInline = () => {
      const text = inlineBuffer.trim();
      inlineBuffer = '';
      if (text) segments.push(text);
    };

    for (const grand of child.childNodes) {
      if (
        tree.isElementNode(grand) &&
        (grand.tagName.toLowerCase() === 'ul' ||
          grand.tagName.toLowerCase() === 'ol')
      ) {
        flushInline();
        const nested = renderList(grand, context);
        if (nested) segments.push(nested);
      } else {
        inlineBuffer += renderNode(grand, context);
      }
    }
    flushInline();
    if (!segments.length) continue;

    const combined = segments.join('\n');
    const lines = combined.split('\n');
    const formatted = [
      `${marker}${lines[0]}`,
      ...lines
        .slice(1)
        .map((line) => (line ? `${continuationIndent}${line}` : '')),
    ].join('\n');
    items.push(formatted);
  }
  return items.join('\n');
}

function collectTableRows(
  node: DefaultTreeAdapterTypes.Element,
  context: RenderContext,
): string[][] {
  const rows: string[][] = [];
  const visit = (current: DefaultTreeAdapterTypes.Element) => {
    for (const child of current.childNodes) {
      if (!tree.isElementNode(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === 'tr') {
        const cells = child.childNodes
          .filter(
            (cell): cell is DefaultTreeAdapterTypes.Element =>
              tree.isElementNode(cell) &&
              (cell.tagName.toLowerCase() === 'td' ||
                cell.tagName.toLowerCase() === 'th'),
          )
          .map((cell) =>
            renderInlineChildren(cell.childNodes, context)
              .replace(/\n+/g, ' ')
              .replace(/\|/g, '\\|')
              .trim(),
          );
        if (cells.length) rows.push(cells);
      } else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
        visit(child);
      }
    }
  };
  visit(node);
  return rows;
}

function renderNode(
  node: DefaultTreeAdapterTypes.ChildNode,
  context: RenderContext,
): string {
  if (tree.isTextNode(node)) {
    const text = tree.getTextNodeContent(node);
    if (context.inPre) return text;
    const collapsed = text.replace(/[ \t\r\n]+/g, ' ');
    return escapeMarkdownText(collapsed);
  }
  if (!tree.isElementNode(node)) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'script' || tag === 'style') return '';
  if (tag === 'br') return '\\\n';
  if (tag === 'hr') return '\n\n---\n\n';

  if (tag === 'pre') {
    const fenced = formatCodeFence(extractRawText(node.childNodes));
    return fenced ? `\n\n${fenced}\n\n` : '';
  }

  if (tag === 'code') {
    const raw = extractRawText(node.childNodes);
    if (context.inPre) return raw;
    return formatInlineCode(raw);
  }

  const headingMatch = /^h([1-6])$/.exec(tag);
  if (headingMatch) {
    const level = Math.min(6, Number(headingMatch[1]) + context.headingOffset);
    const content = renderInlineChildren(node.childNodes, context).trim();
    return content ? `\n\n${'#'.repeat(level)} ${content}\n\n` : '';
  }

  if (tag === 'strong' || tag === 'b') {
    const content = renderInlineChildren(node.childNodes, context).trim();
    return content ? `**${content}**` : '';
  }

  if (tag === 'em' || tag === 'i') {
    const content = renderInlineChildren(node.childNodes, context).trim();
    return content ? `*${content}*` : '';
  }

  if (tag === 's' || tag === 'del' || tag === 'strike') {
    const content = renderInlineChildren(node.childNodes, context).trim();
    return content ? `~~${content}~~` : '';
  }

  if (tag === 'a') {
    const content = renderInlineChildren(node.childNodes, context).trim();
    const href = getAttr(node, 'href')?.trim();
    if (!content && !href) return '';
    if (href && isSafeLinkUrl(href)) {
      const label = content || escapeMarkdownText(href);
      return `[${label}](${escapeLinkDestination(href)})`;
    }
    return content;
  }

  if (tag === 'blockquote') {
    const content = renderBlockChildren(node.childNodes, context);
    if (!content) return '';
    const quoted = content
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'ul' || tag === 'ol') {
    const list = renderList(node, context);
    return list ? `\n\n${list}\n\n` : '';
  }

  if (tag === 'table') {
    const rows = collectTableRows(node, context);
    if (!rows.length) return '';
    const colCount = Math.max(...rows.map((row) => row.length));
    const padRow = (row: string[]) =>
      row.length < colCount
        ? [...row, ...Array(colCount - row.length).fill('')]
        : row;
    const header = `| ${padRow(rows[0]).join(' | ')} |`;
    const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
    const body = rows.slice(1).map((row) => `| ${padRow(row).join(' | ')} |`);
    return `\n\n${[header, sep, ...body].join('\n')}\n\n`;
  }

  if (tag === 'p' || tag === 'div') {
    const content = renderBlockChildren(node.childNodes, context);
    return content ? `\n\n${content}\n\n` : '';
  }

  return renderInlineChildren(node.childNodes, context);
}

const blockTags = new Set([
  'p',
  'div',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'table',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

function renderBlockChildren(
  nodes: DefaultTreeAdapterTypes.ChildNode[],
  context: RenderContext,
): string {
  const blocks: string[] = [];
  let inline = '';

  const flushInline = () => {
    const cleaned = inline
      .split('\n')
      .map((line) => line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, ''))
      .join('\n')
      .trim();
    inline = '';
    if (cleaned) blocks.push(cleaned);
  };

  for (const node of nodes) {
    if (tree.isElementNode(node) && blockTags.has(node.tagName.toLowerCase())) {
      flushInline();
      const rendered = renderNode(node, context).replace(/^\n+|\n+$/g, '');
      if (rendered) blocks.push(rendered);
    } else {
      inline += renderNode(node, context);
    }
  }
  flushInline();
  return blocks.join('\n\n');
}

/**
 * Convert a Zotero HTML note (`itemNotes.note`) into clean, safe Markdown.
 */
export function zoteroHtmlToMarkdown(
  html: string,
  options?: { headingOffset?: number },
): string {
  if (!html.trim()) return '';
  const fragment = parseFragment(html);
  return renderBlockChildren(fragment.childNodes, {
    headingOffset: options?.headingOffset ?? 0,
    inPre: false,
  });
}
