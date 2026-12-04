import { isFreehandHighlight } from './attachments.js';
import { formatAuthorName } from './authors.js';
import type { HighlightAnchor, SourceHighlight, SourceItem } from './types.js';
import { buildSourceLink } from './ziegel-links.js';

export function buildHighlightLink(
  sourceId: string,
  highlightId: string,
): string {
  return buildSourceLink(sourceId, { highlightId });
}

export function shouldSyncHighlightToNote(
  highlight: Pick<SourceHighlight, 'text' | 'annotation' | 'anchor'>,
): boolean {
  if (!isFreehandHighlight(highlight)) return true;
  return Boolean(highlight.text.trim() || highlight.annotation?.trim());
}

export function formatHighlightEmbed(id: string): string {
  return `![[hl:${id}]]`;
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
  const lines: string[] = [];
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
    lines.push('', annotation.trim().replace(/\r\n?/g, '\n'));
  }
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
  const authors = source.authors.map(formatAuthorName);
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

export interface HighlightEmbed extends Span {
  id: string;
}

function* unfencedLines(markdown: string) {
  let fence: string | undefined;
  for (const { 0: raw, index: start } of markdown.matchAll(
    /[^\r\n]+(?:\r\n|\n|\r)?|\r\n|\n|\r/g,
  )) {
    const line = raw.replace(/\r?\n$|\r$/, '');
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim())
        fence = undefined;
    } else if (
      delimiter &&
      (!delimiter[1].startsWith('`') || !delimiter[2].includes('`'))
    ) {
      fence = delimiter[1];
    } else {
      yield { line, start };
    }
  }
}

export function scanHighlightEmbeds(markdown: string): HighlightEmbed[] {
  const embeds: HighlightEmbed[] = [];
  for (const { line, start } of unfencedLines(markdown)) {
    const match = /^ {0,3}!\[\[hl:([^\s[\]]+)\]\][ \t]*$/.exec(line);
    if (match) embeds.push({ id: match[1], start, end: start + line.length });
  }
  return embeds;
}

export function expandHighlightEmbedsForExport(
  markdown: string,
  highlightsById: ReadonlyMap<string, SourceHighlight>,
): string {
  const eol = markdown.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const parts: string[] = [];
  let start = 0;
  for (const embed of scanHighlightEmbeds(markdown)) {
    const highlight = highlightsById.get(embed.id);
    if (!highlight) continue;
    parts.push(
      markdown.slice(start, embed.start),
      formatHighlightBlock(highlight).replace(/\n/g, eol),
    );
    start = embed.end;
  }
  return parts.join('') + markdown.slice(start);
}

function highlightInsertionRange(markdown: string): Span {
  let sectionStart: number | undefined;
  for (const { line, start } of unfencedLines(markdown)) {
    const heading = /^ {0,3}(#{1,2})(?:[ \t]+(.*?)|[ \t]*)$/.exec(line);
    if (!heading) continue;
    if (sectionStart !== undefined) return { start: sectionStart, end: start };
    const label = heading[2]?.replace(/[ \t]+#+[ \t]*$/, '').trim();
    if (heading[1] === '##' && label?.toLowerCase() === 'highlights')
      sectionStart = start;
  }
  return { start: sectionStart ?? 0, end: markdown.length };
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
  options?: HighlightUpsertOptions,
): HighlightMarkdownEdit | undefined {
  if (options?.onlyIfPresent) return undefined;
  const note = markdown || createSourceNoteTemplate(source);
  let shouldInsertBefore: ((id: string) => boolean) | undefined;
  if (options?.insertionOrder === 'source') {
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
  const embeds = scanHighlightEmbeds(note);
  if (embeds.some(({ id }) => id === highlight.id)) return undefined;
  const section = highlightInsertionRange(note);
  const insertion =
    embeds.find(
      ({ id, start }) =>
        start >= section.start &&
        start < section.end &&
        shouldInsertBefore?.(id),
    )?.start ?? section.end;
  const eol = note.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const formatted = formatHighlightEmbed(highlight.id);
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
  const block = scanHighlightEmbeds(markdown).find(
    ({ id }) => id === highlightId,
  );
  if (!block) return undefined;
  const before = markdown.slice(0, block.start);
  let start = block.start;
  let after = markdown.slice(block.end).replace(/^(?:\r\n|\n|\r)/, '');
  if (/(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r)$/.test(before)) {
    after = after.replace(/^[ \t]*(?:\r\n|\n|\r)/, '');
  }
  if (!after.trim()) {
    const blankTail = /((?:\r\n|\r|\n))(?:[ \t]*(?:\r\n|\r|\n))+[ \t]*$/.exec(
      before,
    );
    if (blankTail) start = blankTail.index + blankTail[1].length;
    after = '';
  }
  return { start, end: markdown.length - after.length, text: '' };
}
