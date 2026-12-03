import { isFreehandHighlight } from './attachments.js';
import type { HighlightAnchor, SourceHighlight, SourceItem } from './types.js';

function encodeLinkPart(part: string): string {
  return encodeURIComponent(part).replace(/[()]/g, (char) =>
    char === '(' ? '%28' : '%29',
  );
}

export function buildSourceLink(
  sourceId: string,
  options?: { projectId?: string; page?: number; highlightId?: string },
): string {
  const params: string[] = [];
  if (options?.projectId) {
    params.push(`project=${encodeLinkPart(options.projectId)}`);
  }
  if (
    options?.page !== undefined &&
    Number.isSafeInteger(options.page) &&
    options.page >= 1
  ) {
    params.push(`page=${options.page}`);
  }
  if (options?.highlightId) {
    params.push(`hl=${encodeLinkPart(options.highlightId)}`);
  }
  const base = `ziegel://source/${encodeLinkPart(sourceId)}`;
  return params.length ? `${base}?${params.join('&')}` : base;
}

export function buildHighlightLink(
  sourceId: string,
  highlightId: string,
): string {
  return buildSourceLink(sourceId, { highlightId });
}

export function buildPageLink(sourceId: string, page: number): string {
  return buildSourceLink(sourceId, { page });
}

export function parseZiegelLink(
  url: string,
): { sourceId: string; page?: number; highlightId?: string } | null {
  const match = /^ziegel:\/\/source\/([^/?#\s]+)\?([^#\s]*)$/i.exec(url);
  if (!match) return null;
  const query = new URLSearchParams(match[2]);
  const rawPage = query.get('page');
  const rawHighlightId = query.get('hl');
  let page: number | undefined;
  if (rawPage !== null) {
    const parsed = Number(rawPage);
    if (
      !rawPage ||
      !/^\d+$/.test(rawPage) ||
      !Number.isSafeInteger(parsed) ||
      parsed < 1
    ) {
      return null;
    }
    page = parsed;
  }
  const highlightId = rawHighlightId || undefined;
  if (page === undefined && !highlightId) return null;
  try {
    const sourceId = decodeURIComponent(match[1]);
    if (!sourceId) return null;
    return {
      sourceId,
      ...(page !== undefined ? { page } : {}),
      ...(highlightId ? { highlightId } : {}),
    };
  } catch {
    return null;
  }
}

export function shouldSyncHighlightToNote(
  highlight: Pick<SourceHighlight, 'text' | 'annotation' | 'anchor'>,
): boolean {
  if (!isFreehandHighlight(highlight)) return true;
  return Boolean(highlight.text.trim() || highlight.annotation?.trim());
}

export function formatHighlightBlock(highlight: SourceHighlight): string {
  const { id, sourceId, anchor, text, annotation, section } = highlight;
  const trimmedText = text.trim();
  const href = buildHighlightLink(sourceId, id);
  const trimmedSection = section?.trim();
  let meta: string;
  if (anchor.kind === 'pdf') {
    const link = `[p. ${anchor.page}](${href})`;
    meta = trimmedSection ? `${link} · ${inlineText(trimmedSection)}` : link;
  } else if (anchor.kind === 'epub') {
    const label = trimmedSection
      ? inlineText(trimmedSection)
      : `Chapter ${anchor.sectionIndex + 1}`;
    meta = `[${label}](${href})`;
  } else {
    const label = trimmedSection ? inlineText(trimmedSection) : 'Webpage';
    meta = `[${label}](${href})`;
  }
  const lines = [`<!-- ziegel:hl:${id} -->`];
  if (trimmedText) {
    const quote = trimmedText
      .split(/\r\n?|\n/)
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    lines.push(quote, '', meta);
  } else {
    lines.push(meta);
  }
  if (annotation?.trim()) {
    const safeAnnotation = annotation
      .trim()
      .replace(/\r\n?/g, '\n')
      .replace(/^( {0,3})<(?=!-- \/?ziegel:hl:)/gm, '$1&lt;');
    lines.push('', safeAnnotation);
  }
  lines.push(`<!-- /ziegel:hl:${id} -->`);
  return lines.join('\n');
}

function inlineText(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_~[\]#<>]/g, '\\$&');
}

type NoteMetadata = Pick<SourceItem, 'title' | 'authors' | 'year' | 'citekey'>;

function sourceNoteByline(source: NoteMetadata): string {
  const authors = source.authors.map(
    ({ first, last, literal }) =>
      literal || [first, last].filter(Boolean).join(' '),
  );
  const byline = [authors.filter(Boolean).join(', '), source.year]
    .filter(Boolean)
    .join(' · ');
  return [byline && inlineText(byline), `@${source.citekey}`]
    .filter(Boolean)
    .join(' · ');
}

export function createSourceNoteTemplate(source: SourceItem): string {
  return `# ${inlineText(source.title)}\n\n${sourceNoteByline(source)}\n\n## Highlights\n`;
}

export function syncSourceNoteMetadata(
  markdown: string,
  previous: NoteMetadata,
  next: NoteMetadata,
): string {
  const lines = markdown.split(/(\r\n|\n|\r)/);
  const oldHeading = `# ${inlineText(previous.title)}`;
  const oldByline = sourceNoteByline(previous);
  const oldReference = `@${previous.citekey}`;
  const escaped = oldReference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reference =
    previous.citekey !== next.citekey && previous.citekey
      ? new RegExp(
          `(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_:-]|\\.[A-Za-z0-9._:-])`,
          'gu',
        )
      : undefined;

  let header: 'heading' | 'byline' | 'done' = 'heading';
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim())
        fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      header = 'done';
      continue;
    }
    if (!line.trim()) continue;
    if (header === 'heading') {
      header = /^#\s/.test(line) ? 'byline' : 'done';
      if (line === oldHeading) {
        lines[i] = `# ${inlineText(next.title)}`;
        continue;
      }
    } else if (header === 'byline') {
      header = 'done';
      if (
        line === oldByline ||
        line === oldReference ||
        line.endsWith(` · ${oldReference}`)
      ) {
        lines[i] = sourceNoteByline(next);
        continue;
      }
    }
    if (reference) lines[i] = line.replace(reference, () => `@${next.citekey}`);
  }
  return lines.join('');
}

export interface HighlightMarkdownEdit extends Span {
  text: string;
}

export type HighlightInsertionOrder = 'end' | 'source';

export interface HighlightUpsertOptions {
  onlyIfPresent?: boolean;
  insertionOrder?: HighlightInsertionOrder;
}

interface Span {
  start: number;
  end: number;
}

function anchorPosition(anchor: HighlightAnchor): [number, number, number] {
  if (anchor.kind !== 'pdf') {
    return [anchor.sectionIndex, anchor.quote.start, 0];
  }
  const points = anchor.rects.length
    ? anchor.rects
    : (anchor.strokes?.flatMap((stroke) => stroke.points) ?? []);
  let x = 1;
  let y = 1;
  for (const point of points) {
    if (point.y < y || (point.y === y && point.x < x)) {
      ({ x, y } = point);
    }
  }
  return [anchor.page, y, x];
}

function inspectMarkdown(
  markdown: string,
  highlightId: string,
  shouldInsertBefore?: (id: string) => boolean,
): { block?: Span; insertion: number } {
  const lines = [...markdown.matchAll(/[^\r\n]+(?:\r\n|\n|\r)?|\r\n|\n|\r/g)];
  const closers = new Map<string, number>();
  const blockEnds = new Map<number, number>();
  for (let index = lines.length - 1; index >= 0; index--) {
    const marker = /^ {0,3}<!-- (\/?)ziegel:hl:(.*?) -->[ \t]*$/.exec(
      lines[index][0].replace(/\r?\n$|\r$/, ''),
    );
    if (!marker) continue;
    const [, isClose, id] = marker;
    if (isClose) closers.set(id, index);
    else {
      const close = closers.get(id);
      if (close !== undefined) {
        blockEnds.set(index, close);
        closers.delete(id);
      }
    }
  }

  let fence: string | undefined;
  let inHighlights = false;
  let insertion: number | undefined;
  let orderedInsertion: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    const { 0: raw, index: start } = lines[index];
    const line = raw.replace(/\r?\n$|\r$/, '');
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim())
        fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }

    const open = /^ {0,3}<!-- ziegel:hl:(.*?) -->[ \t]*$/.exec(line);
    const closeIndex = blockEnds.get(index);
    if (open && typeof closeIndex === 'number' && closeIndex > index) {
      if (open[1] === highlightId) {
        const close = lines[closeIndex];
        const end = close.index + close[0].replace(/\r?\n$|\r$/, '').length;
        return { block: { start, end }, insertion: start };
      }
      if (
        insertion === undefined &&
        orderedInsertion === undefined &&
        shouldInsertBefore?.(open[1])
      ) {
        orderedInsertion = start;
      }
      index = closeIndex;
      continue;
    }

    const heading = /^ {0,3}(#{1,2})(?:[ \t]+(.*?)|[ \t]*)$/.exec(line);
    if (heading) {
      if (inHighlights) {
        insertion = start;
        inHighlights = false;
      }
      const label = heading[2]?.replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (
        insertion === undefined &&
        heading[1] === '##' &&
        label?.toLowerCase() === 'highlights'
      ) {
        inHighlights = true;
        // Prefer the dedicated section over any matching block before it.
        orderedInsertion = undefined;
      }
    }
  }
  return { insertion: orderedInsertion ?? insertion ?? markdown.length };
}

export function upsertHighlightInMarkdown(
  markdown: string,
  source: SourceItem,
  highlight: SourceHighlight,
  options?: HighlightUpsertOptions,
): string {
  const edit = highlightUpsertEdit(markdown, source, highlight, options);
  if (!edit) return markdown;
  return markdown.slice(0, edit.start) + edit.text + markdown.slice(edit.end);
}

export function highlightUpsertEdit(
  markdown: string,
  source: SourceItem,
  highlight: SourceHighlight,
): HighlightMarkdownEdit;
export function highlightUpsertEdit(
  markdown: string,
  source: SourceItem,
  highlight: SourceHighlight,
  options?: HighlightUpsertOptions,
): HighlightMarkdownEdit | undefined;
export function highlightUpsertEdit(
  markdown: string,
  source: SourceItem,
  highlight: SourceHighlight,
  options?: HighlightUpsertOptions,
): HighlightMarkdownEdit | undefined {
  const note = markdown || createSourceNoteTemplate(source);
  let shouldInsertBefore: ((id: string) => boolean) | undefined;
  if (options?.insertionOrder === 'source' && !options.onlyIfPresent) {
    const highlights = new Map(
      source.highlights.map((entry) => [entry.id, entry]),
    );
    const [page, top, left] = anchorPosition(highlight.anchor);
    shouldInsertBefore = (id) => {
      const existing = highlights.get(id);
      if (
        !existing ||
        existing.anchor.kind !== highlight.anchor.kind ||
        existing.attachmentSha256 !== highlight.attachmentSha256
      ) {
        return false;
      }
      const [otherPage, otherTop, otherLeft] = anchorPosition(existing.anchor);
      return (otherPage - page || otherTop - top || otherLeft - left) > 0;
    };
  }
  const { block, insertion } = inspectMarkdown(
    note,
    highlight.id,
    shouldInsertBefore,
  );
  const eol = note.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const formatted = formatHighlightBlock(highlight).replace(/\n/g, eol);
  if (block) return { ...block, text: formatted };
  if (options?.onlyIfPresent) return undefined;
  const before = note.slice(0, insertion);
  const after = note.slice(insertion);
  const trailingBreaks =
    before.match(/(?:(?:\r\n|\r|\n)[ \t]*)+$/)?.[0].match(/\r\n|\r|\n/g)
      ?.length ?? 0;
  const gap = before ? eol.repeat(Math.max(0, 2 - trailingBreaks)) : '';
  return markdown
    ? {
        start: insertion,
        end: insertion,
        text: gap + formatted + eol + (after ? eol : ''),
      }
    : {
        start: 0,
        end: 0,
        text: before + gap + formatted + eol + (after ? eol + after : ''),
      };
}

export function removeHighlightFromMarkdown(
  markdown: string,
  highlightId: string,
): string {
  const edit = highlightRemovalEdit(markdown, highlightId);
  return edit
    ? markdown.slice(0, edit.start) + markdown.slice(edit.end)
    : markdown;
}

export function highlightRemovalEdit(
  markdown: string,
  highlightId: string,
): HighlightMarkdownEdit | undefined {
  const { block } = inspectMarkdown(markdown, highlightId);
  if (!block) return undefined;
  const before = markdown.slice(0, block.start);
  let after = markdown.slice(block.end).replace(/^(?:\r\n|\n|\r)/, '');
  if (/(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r)$/.test(before)) {
    after = after.replace(/^[ \t]*(?:\r\n|\n|\r)/, '');
  }
  return { start: block.start, end: markdown.length - after.length, text: '' };
}
