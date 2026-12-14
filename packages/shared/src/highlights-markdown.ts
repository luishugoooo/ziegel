import type { SourceHighlight, SourceItem } from './types.js';
import { buildSourceLink } from './ziegel-links.js';

export function buildHighlightLink(
  sourceId: string,
  highlightId: string,
): string {
  return buildSourceLink(sourceId, { highlightId });
}

export function formatHighlightEmbed(id: string): string {
  return `![[hl:${id}]]`;
}

export function formatHighlightBlock(
  highlight: SourceHighlight,
  attribution?: string,
): string {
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
  if (attribution) meta = `${inlineText(attribution)}, ${meta}`;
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

export function canEmbedHighlight(highlight: SourceHighlight) {
  return Boolean(highlight.text.trim() || highlight.annotation?.trim());
}

/** Sync stores highlights by ID, so derive reading order from their anchors. */
export function highlightsInReadingOrder(
  highlights: readonly SourceHighlight[],
) {
  return highlights
    .map((highlight) => {
      const { anchor } = highlight;
      if (anchor.kind !== 'pdf')
        return {
          highlight,
          page: anchor.sectionIndex,
          y: anchor.quote.start,
          x: 0,
        };
      let x = 1;
      let y = 1;
      const points = anchor.rects.length
        ? anchor.rects
        : (anchor.strokes?.flatMap((stroke) => stroke.points) ?? []);
      for (const point of points) {
        if (point.y < y || (point.y === y && point.x < x)) ({ x, y } = point);
      }
      return { highlight, page: anchor.page, y, x };
    })
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x)
    .map((entry) => entry.highlight);
}

export function noteFromSourceMarkdown(
  source: SourceItem,
  options: { title?: string; citation: boolean; highlights: boolean },
) {
  const blocks = [`# ${inlineText(options.title ?? source.title)}`];
  if (options.citation) blocks.push(`[@${source.citekey}]`);
  if (options.highlights) {
    for (const highlight of highlightsInReadingOrder(
      source.highlights.filter(canEmbedHighlight),
    ))
      blocks.push(formatHighlightEmbed(highlight.id));
  }
  return `${blocks.join('\n\n')}\n\n`;
}

interface Span {
  start: number;
  end: number;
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
  attribution?: (highlight: SourceHighlight) => string | undefined,
): string {
  const eol = markdown.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const parts: string[] = [];
  let start = 0;
  for (const embed of scanHighlightEmbeds(markdown)) {
    const highlight = highlightsById.get(embed.id);
    if (!highlight) continue;
    parts.push(
      markdown.slice(start, embed.start),
      formatHighlightBlock(highlight, attribution?.(highlight)).replace(
        /\n/g,
        eol,
      ),
    );
    start = embed.end;
  }
  return parts.join('') + markdown.slice(start);
}
