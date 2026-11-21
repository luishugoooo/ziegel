import type { PdfHighlight, SourceItem } from './types.js';

export function buildHighlightLink(
  sourceId: string,
  page: number,
  highlightId: string,
): string {
  const encode = (part: string) =>
    encodeURIComponent(part).replace(/[()]/g, (char) =>
      char === '(' ? '%28' : '%29',
    );
  return (
    'maple://source/' +
    encode(sourceId) +
    '?page=' +
    page +
    '&hl=' +
    encode(highlightId)
  );
}

export function parseMapleLink(
  url: string,
): { sourceId: string; page: number; highlightId?: string } | null {
  const match = /^maple:\/\/source\/([^/?#\s]+)\?([^#\s]*)$/i.exec(url);
  if (!match) return null;
  const query = new URLSearchParams(match[2]);
  const rawPage = query.get('page');
  const page = Number(rawPage);
  if (
    !rawPage ||
    !/^\d+$/.test(rawPage) ||
    !Number.isSafeInteger(page) ||
    page < 1
  )
    return null;
  try {
    const sourceId = decodeURIComponent(match[1]);
    const highlightId = query.get('hl');
    return highlightId ? { sourceId, page, highlightId } : { sourceId, page };
  } catch {
    return null;
  }
}

export function formatHighlightBlock(highlight: PdfHighlight): string {
  const { id, sourceId, page, text, annotation, section } = highlight;
  const quote = text
    .trim()
    .split(/\r\n?|\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  const link = `[p. ${page}](${buildHighlightLink(sourceId, page, id)})`;
  const lines = [
    `<!-- maple:hl:${id} -->`,
    quote,
    '',
    section?.trim() ? `${link} · ${inlineText(section)}` : link,
  ];
  if (annotation?.trim()) {
    const safeAnnotation = annotation
      .trim()
      .replace(/\r\n?/g, '\n')
      .replace(/^( {0,3})<(?=!-- \/?maple:hl:)/gm, '$1&lt;');
    lines.push('', safeAnnotation);
  }
  lines.push(`<!-- /maple:hl:${id} -->`);
  return lines.join('\n');
}

function inlineText(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_~[\]#<>]/g, '\\$&');
}

export function createSourceNoteTemplate(source: SourceItem): string {
  const authors = source.authors.map(
    ({ first, last, literal }) =>
      literal || [first, last].filter(Boolean).join(' '),
  );
  const byline = [authors.filter(Boolean).join(', '), source.year]
    .filter(Boolean)
    .join(' · ');
  const header = [byline && inlineText(byline), `@${source.citekey}`]
    .filter(Boolean)
    .join(' · ');
  return `# ${inlineText(source.title)}\n\n${header}\n\n## Highlights\n`;
}

interface Span {
  start: number;
  end: number;
}

function inspectMarkdown(
  markdown: string,
  highlightId: string,
): { block?: Span; insertion: number } {
  const lines = [...markdown.matchAll(/[^\r\n]+(?:\r\n|\n|\r)?|\r\n|\n|\r/g)];
  const closers = new Map<string, number>();
  const blockEnds = new Map<number, number>();
  for (let index = lines.length - 1; index >= 0; index--) {
    const marker = /^ {0,3}<!-- (\/?)maple:hl:(.*?) -->[ \t]*$/.exec(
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

    const open = /^ {0,3}<!-- maple:hl:(.*?) -->[ \t]*$/.exec(line);
    const closeIndex = blockEnds.get(index);
    if (open && typeof closeIndex === 'number' && closeIndex > index) {
      if (open[1] === highlightId) {
        const close = lines[closeIndex];
        const end = close.index + close[0].replace(/\r?\n$|\r$/, '').length;
        return { block: { start, end }, insertion: start };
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
      }
    }
  }
  return { insertion: insertion ?? markdown.length };
}

export function upsertHighlightInMarkdown(
  markdown: string,
  source: SourceItem,
  highlight: PdfHighlight,
): string {
  const note = markdown || createSourceNoteTemplate(source);
  const { block, insertion } = inspectMarkdown(note, highlight.id);
  const eol = note.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const formatted = formatHighlightBlock(highlight).replace(/\n/g, eol);
  if (block)
    return note.slice(0, block.start) + formatted + note.slice(block.end);
  const before = note.slice(0, insertion);
  const after = note.slice(insertion);
  const trailingBreaks =
    before.match(/(?:(?:\r\n|\r|\n)[ \t]*)+$/)?.[0].match(/\r\n|\r|\n/g)
      ?.length ?? 0;
  const gap = before ? eol.repeat(Math.max(0, 2 - trailingBreaks)) : '';
  return before + gap + formatted + eol + (after ? eol + after : '');
}

export function removeHighlightFromMarkdown(
  markdown: string,
  highlightId: string,
): string {
  const { block } = inspectMarkdown(markdown, highlightId);
  if (!block) return markdown;
  const before = markdown.slice(0, block.start);
  let after = markdown.slice(block.end).replace(/^(?:\r\n|\n|\r)/, '');
  if (/(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r)$/.test(before)) {
    after = after.replace(/^[ \t]*(?:\r\n|\n|\r)/, '');
  }
  return before + after;
}
