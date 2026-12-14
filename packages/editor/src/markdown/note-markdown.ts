import {
  authorSortKey,
  formatAuthorName,
  type NoteLinkReference,
  parseZiegelUrl,
  pdfPageLabel,
  type SourceHighlight,
  type SourceItem,
  secondaryAttachmentName,
  sourceAttachment,
} from '@ziegel/shared';
import { Marked } from 'marked';
import { resolveCitationEntries } from '../citations/apa';
import { markdownCitationMarkedExtension } from '../citations/markdown-citations';
import { type MathRenderer, noteMathExtensions } from './note-math';
import { type createNoteLinkIndex, noteLinkAtStart } from './syntax/note-links';

export const pageLinks =
  /\[[^\]\n]*\]\((ziegel:\/\/source\/[^)\s]+)\)|(?<![\w(])<?(ziegel:\/\/source\/[^\s<>)]+)>?/gi;
export const citations =
  /(?<![\p{L}\p{N}_.@])@([\p{L}\p{N}_][\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;

export const markdownArrows: Readonly<Record<string, string>> = {
  '<-->': '⟷',
  '<==>': '⟺',
  '<->': '↔',
  '<=>': '⇔',
  '-->': '⟶',
  '<--': '⟵',
  '==>': '⟹',
  '<==': '⟸',
  '|->': '↦',
  '->': '→',
  '<-': '←',
  '=>': '⇒',
};

export const markdownArrowPattern =
  /(?<!<)<-->(?!>)|(?<!<)<==>(?!>)|(?<!<)<->(?!>)|(?<!<)<=>(?!>)|(?<![-<])-->(?!>)|(?<!<)<--(?![->])|(?<![=<])==>(?!>)|(?<!<)<==(?![=>])|(?<![|<])\|->(?!>)|(?<![-<])->(?!>)|(?<!<)<-(?![->])|(?<![=<])=>(?!>)/g;

const BLOCKQUOTE_LINE_PREFIX = /^(?: {0,3}> ?)+/;
const ARROW_LIST_LINE_PREFIX =
  /^([ \t]*)(<-->|<==>|<->|<=>|-->|<--|==>|<==|\|->|->|<-|=>)([ \t])/;
const LONG_MARKDOWN_ARROWS = new Set([
  '<-->',
  '<==>',
  '-->',
  '<--',
  '==>',
  '<==',
]);

export interface ArrowListLineMatch {
  quotePrefix: string;
  indent: string;
  marker: string;
  glyph: string;
  space: string;
  markerStart: number;
  markerEnd: number;
  contentStart: number;
}

export function isLongMarkdownArrow(marker: string): boolean {
  return LONG_MARKDOWN_ARROWS.has(marker);
}

export function matchArrowListLine(
  lineText: string,
): ArrowListLineMatch | null {
  const quotePrefix = BLOCKQUOTE_LINE_PREFIX.exec(lineText)?.[0] ?? '';
  const match = ARROW_LIST_LINE_PREFIX.exec(lineText.slice(quotePrefix.length));
  if (!match) return null;
  const [, indent, marker, space] = match;
  const glyph = markdownArrows[marker];
  if (!glyph) return null;
  const markerStart = quotePrefix.length + indent.length;
  const markerEnd = markerStart + marker.length;
  return {
    quotePrefix,
    indent,
    marker,
    glyph,
    space,
    markerStart,
    markerEnd,
    contentStart: markerEnd + space.length,
  };
}

export function replaceMarkdownArrows(text: string): string {
  return text.replace(
    markdownArrowPattern,
    (match) => markdownArrows[match] ?? match,
  );
}

export function byline(source: SourceItem) {
  return [source.authors.map(formatAuthorName).join(', '), source.year]
    .filter(Boolean)
    .join(' · ');
}

export type NotePageLabels = ReadonlyMap<string, readonly string[] | null>;

interface SourceLookups {
  byId: Map<string, SourceItem>;
  byCitekey: Map<string, SourceItem>;
}

const sourceLookupCache = new WeakMap<readonly SourceItem[], SourceLookups>();

export function getSourceLookups(
  sources: readonly SourceItem[],
): SourceLookups {
  const cached = sourceLookupCache.get(sources);
  if (cached) return cached;
  const byId = new Map<string, SourceItem>();
  const byCitekey = new Map<string, SourceItem>();
  for (const source of sources) {
    byId.set(source.id, source);
    byCitekey.set(source.citekey, source);
  }
  const lookups = { byId, byCitekey };
  sourceLookupCache.set(sources, lookups);
  return lookups;
}

export function pageLabel(
  link: NonNullable<ReturnType<typeof parseZiegelUrl>>,
  sources: SourceItem[],
  pageLabels?: NotePageLabels,
  sourcesById?: ReadonlyMap<string, SourceItem>,
) {
  const source = (sourcesById ?? getSourceLookups(sources).byId).get(
    link.sourceId,
  );
  const highlight = source?.highlights.find(
    ({ id }) => id === link.highlightId,
  );
  return sourcePageLabel(
    link.page,
    pageLabels,
    source,
    highlight,
    link.attachmentSha256,
  );
}

export function sourcePageLabel(
  requestedPage: number | undefined,
  pageLabels: NotePageLabels | undefined,
  source: SourceItem | undefined,
  highlight: SourceHighlight | undefined,
  hash?: string,
) {
  const page =
    requestedPage ??
    (highlight?.anchor.kind === 'pdf' ? highlight.anchor.page : undefined);
  const attachment =
    source && sourceAttachment(source, highlight?.attachmentSha256 ?? hash);
  const labels =
    attachment?.kind === 'pdf' &&
    (!highlight || highlight.attachmentSha256 === attachment.sha256)
      ? pageLabels?.get(attachment.sha256)
      : undefined;
  const fileLabel =
    attachment && source
      ? secondaryAttachmentName(source, attachment)
      : undefined;
  const location =
    page === undefined
      ? !highlight && attachment && hash
        ? ''
        : highlight?.section ||
          (highlight?.anchor.kind === 'epub'
            ? `Chapter ${highlight.anchor.sectionIndex + 1}`
            : 'Highlight')
      : labels?.[page - 1]?.trim()
        ? `p. ${pdfPageLabel(page, labels)}`
        : `PDF page ${page}`;
  if (!source) return location;
  const name = source.authors[0];
  const reference = [authorSortKey(name) || source.title, source.year]
    .filter(Boolean)
    .join(' ');
  return [reference, fileLabel, location].filter(Boolean).join(', ');
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char,
  );

export type TableAlign = 'left' | 'center' | 'right' | null;

export interface ParsedTableCell {
  missing?: boolean;
  text: string;
  from: number;
  to: number;
}

export interface ParsedTable {
  headers: ParsedTableCell[];
  alignments: TableAlign[];
  rows: ParsedTableCell[][];
}

function splitTableRow(line: string, lineStart: number): ParsedTableCell[] {
  const cells: ParsedTableCell[] = [];
  let start = 0;
  let end = line.length;
  const leading = /^[ \t]*\|/.exec(line);
  if (leading) start = leading[0].length;
  const trailing = /(?<!\\)\|[ \t]*$/.exec(line);
  if (trailing && trailing.index >= start) end = trailing.index;

  let cellStart = start;
  for (let i = start; i <= end; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < end) {
      i++;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < end && line[i + ticks] === '`') ticks++;
      const fence = '`'.repeat(ticks);
      const close = line.indexOf(fence, i + ticks);
      if (close !== -1 && close + ticks <= end) {
        i = close + ticks - 1;
        continue;
      }
      i += ticks - 1;
      continue;
    }
    if (i === end || ch === '|') {
      const raw = line.slice(cellStart, i);
      const leadSpaces = raw.match(/^[ \t]*/)?.[0].length ?? 0;
      const trimmed = raw.trim().replace(/\\\|/g, '|');
      const from = lineStart + cellStart + Math.min(leadSpaces, raw.length);
      const to = lineStart + i - (raw.match(/[ \t]*$/)?.[0].length ?? 0);
      cells.push({
        text: trimmed,
        from,
        to: Math.max(from, to),
      });
      cellStart = i + 1;
    }
  }
  return cells;
}

export function parseMarkdownTable(
  source: string,
  baseOffset = 0,
): ParsedTable | null {
  const lineMatches = [...source.matchAll(/[^\n]*(?:\n|$)/g)].filter(
    (m, i, arr) => i < arr.length - 1 || m[0].length > 0,
  );
  if (lineMatches.length < 2) return null;
  const headerRaw = lineMatches[0][0].replace(/\r?\n$/, '');
  const sepRaw = lineMatches[1][0].replace(/\r?\n$/, '');
  if (!/\|/.test(headerRaw) || !/^[ \t|:-]+$/.test(sepRaw)) return null;

  const headers = splitTableRow(
    headerRaw,
    baseOffset + (lineMatches[0].index ?? 0),
  );
  const sepCells = splitTableRow(
    sepRaw,
    baseOffset + (lineMatches[1].index ?? 0),
  );
  if (!headers.length || sepCells.length !== headers.length) return null;

  const alignments: TableAlign[] = [];
  for (const sep of sepCells) {
    if (!/^:?-{1,}:?$/.test(sep.text)) return null;
    const left = sep.text.startsWith(':');
    const right = sep.text.endsWith(':');
    alignments.push(
      left && right ? 'center' : right ? 'right' : left ? 'left' : null,
    );
  }

  const rows: ParsedTableCell[][] = [];
  for (let i = 2; i < lineMatches.length; i++) {
    const raw = lineMatches[i][0].replace(/\r?\n$/, '');
    if (!raw.trim()) continue;
    const lineStart = baseOffset + (lineMatches[i].index ?? 0);
    const cells = splitTableRow(raw, lineStart);
    while (cells.length < headers.length) {
      cells.push({
        text: '',
        missing: true,
        from: lineStart + raw.length,
        to: lineStart + raw.length,
      });
    }
    rows.push(cells.slice(0, headers.length));
  }

  return { headers, alignments, rows };
}

interface InlineNoteContext {
  renderMath?: MathRenderer;
  sources: SourceItem[];
  byId: ReadonlyMap<string, SourceItem>;
  byCitekey: ReadonlyMap<string, SourceItem>;
  noteLinks?: ReturnType<typeof createNoteLinkIndex>;
  pageLabels?: NotePageLabels;
}

let currentInlineCtx: InlineNoteContext | undefined;

function renderPageButton(url: string) {
  const ctx = currentInlineCtx;
  const link = parseZiegelUrl(url);
  if (!link || !ctx) return '';
  return `<button type="button" class="page-link" data-ziegel="${escapeHtml(url)}">${escapeHtml(pageLabel(link, ctx.sources, ctx.pageLabels, ctx.byId))}</button>`;
}

const inlineParser = new Marked({
  gfm: true,
  renderer: {
    html: ({ raw }) => (/^<br\s*\/?>$/i.test(raw.trim()) ? '<br>' : ''),
    text(token) {
      if ('tokens' in token && token.tokens) {
        return this.parser.parseInline(token.tokens);
      }
      if (token.type === 'text' && !token.escaped) {
        token.text = replaceMarkdownArrows(token.text);
      }
      return false;
    },
    link({ href, raw, text, tokens }) {
      const ziegel = renderPageButton(href);
      if (ziegel) return ziegel;
      const isAutolink =
        raw === href || raw === `<${href}>` || raw === `<${text}>`;
      const label = isAutolink
        ? escapeHtml(text)
        : this.parser.parseInline(tokens);
      return /^(?:https?:\/\/|mailto:)/i.test(href)
        ? `<a href="${escapeHtml(href)}" data-external>${label}</a>`
        : label;
    },
    image({ text }) {
      return escapeHtml(text);
    },
  },
  extensions: [
    ...noteMathExtensions((tex, raw, display) => {
      const html = currentInlineCtx?.renderMath?.(tex, display);
      if (display)
        return `<div class="note-math-display">${html ?? escapeHtml(raw)}</div>`;
      return html ?? escapeHtml(raw);
    }),
    {
      name: 'ziegel-note-link',
      level: 'inline',
      start: (src) => {
        const index = src.indexOf('[[');
        return index < 0 ? undefined : index;
      },
      tokenizer(src) {
        if (this.lexer.state.inLink) return;
        const token = noteLinkAtStart(src);
        if (token) return { type: 'ziegel-note-link', ...token };
      },
      renderer(token) {
        const link = token.link as Pick<NoteLinkReference, 'id' | 'title'>;
        const target = currentInlineCtx?.noteLinks?.resolve(link);
        return target
          ? `<button type="button" class="wiki-link" data-note-path="${escapeHtml(target.path)}">${escapeHtml(target.title)}</button>`
          : `<span class="wiki-link-missing" title="Note link unresolved">[[${escapeHtml(link.title)}]]</span>`;
      },
    },
    {
      name: 'ziegel-page',
      level: 'inline',
      start: (src) => src.matchAll(pageLinks).next().value?.index,
      tokenizer(src) {
        const link = src.matchAll(pageLinks).next().value;
        const url = link?.[2];
        if (link?.index === 0 && url && parseZiegelUrl(url)) {
          return { type: 'ziegel-page', raw: link[0], url };
        }
      },
      renderer: (token) => renderPageButton(String(token.url)),
    },
    markdownCitationMarkedExtension({
      name: 'ziegel-citation',
      getKnownCitekeys: () => currentInlineCtx?.byCitekey,
      render(citation, raw) {
        const ctx = currentInlineCtx;
        if (!ctx) return escapeHtml(raw);
        const entries = resolveCitationEntries(
          citation.form,
          citation.items,
          ctx.byCitekey,
          ctx.pageLabels,
        );
        if (!entries) return escapeHtml(raw);
        const renderButton = (entry: (typeof entries)[number]) =>
          `<button type="button" class="note-citation" data-source="${escapeHtml(entry.sourceId)}"${entry.page !== undefined ? ` data-page="${entry.page}"` : ''}>${escapeHtml(entry.label)}</button>`;
        if (entries.length === 1) return renderButton(entries[0]);
        return `<span class="note-citation-group">(${entries.map(renderButton).join('; ')})</span>`;
      },
    }),
  ],
});

export function renderInlineNote(
  text: string,
  sources: SourceItem[],
  noteLinks?: ReturnType<typeof createNoteLinkIndex>,
  pageLabels?: NotePageLabels,
  sourcesById?: ReadonlyMap<string, SourceItem>,
  renderMath?: MathRenderer,
) {
  const lookups = getSourceLookups(sources);
  const previous = currentInlineCtx;
  currentInlineCtx = {
    renderMath,
    sources,
    byId: sourcesById ?? lookups.byId,
    byCitekey: lookups.byCitekey,
    noteLinks,
    pageLabels,
  };
  try {
    return inlineParser.parseInline(text, { async: false });
  } finally {
    currentInlineCtx = previous;
  }
}
