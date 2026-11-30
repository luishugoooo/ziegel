import {
  type HighlightColor,
  type NoteLinkReference,
  parseZiegelLink,
  type SourceItem,
} from '@ziegel/shared';
import { Marked } from 'marked';
import {
  type createNoteLinkIndex,
  noteLinkAtStart,
} from '../../../../shared/note-links';
import { pdfPageLabel, colors as swatches } from '../pdf/pdf-model';
import { editorChange } from './document-save';
import { resolveNoteImagePath } from './note-images';
import { noteMathExtensions, renderNoteMath } from './note-math';

export const pageLinks =
  /\[[^\]\n]*\]\((ziegel:\/\/source\/[^)\s]+)\)|(?<![\w(])<?(ziegel:\/\/source\/[^\s<>)]+)>?/gi;
export const citations =
  /(?<![\p{L}\p{N}_.@])@([\p{L}\p{N}_][\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;

export interface HighlightBlock {
  id: string;
  start: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
  quoteEnd: number;
  metaEnd: number;
  annotation: string;
}

export function highlightBlocks(markdown: string): HighlightBlock[] {
  const result: HighlightBlock[] = [];
  const lines = markdown.matchAll(/[^\n]*(?:\n|$)/g);
  let block: Pick<HighlightBlock, 'id' | 'start' | 'bodyStart'> | undefined;
  let fence = '';
  for (const { 0: raw, index } of lines) {
    const line = raw.replace(/\r?\n$/, '');
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    const marker = /^ {0,3}<!-- (\/?)ziegel:hl:(.*?) -->[ \t]*$/.exec(line);
    if (!marker) continue;
    if (!marker[1]) {
      block = { id: marker[2], start: index, bodyStart: index + raw.length };
    } else if (block?.id === marker[2]) {
      const body = markdown.slice(block.bodyStart, index);
      const quote = /^(?:>[^\n]*(?:\n|$))+/.exec(body)?.[0] ?? '';
      const quoteEnd = block.bodyStart + quote.replace(/\r?\n$/, '').length;
      const afterQuote = body.slice(quote.length);
      const pageLinkMatch =
        /^[ \t]*(?:\r?\n[ \t]*)*\[[^\]\n]*\]\(ziegel:\/\/source\/[^)\s]+\)(?:[ \t]*·[^\r\n]*)?[ \t]*/i.exec(
          afterQuote,
        );
      const metaEnd = pageLinkMatch
        ? block.bodyStart +
          quote.length +
          pageLinkMatch[0].replace(/[ \t]+$/, '').length
        : quoteEnd;
      const annotation = (
        pageLinkMatch ? afterQuote.slice(pageLinkMatch[0].length) : afterQuote
      ).trim();
      result.push({
        ...block,
        bodyEnd: index,
        end: index + line.length,
        quoteEnd,
        metaEnd,
        annotation,
      });
      block = undefined;
    }
  }
  return result;
}

export function highlightColors(sources: SourceItem[]) {
  return new Map<string, HighlightColor>(
    sources.flatMap((source) =>
      source.highlights.map(({ id, color }) => [id, color] as const),
    ),
  );
}

export function byline(source: SourceItem) {
  return [
    source.authors
      .map(
        ({ literal, first, last }) =>
          literal || [first, last].filter(Boolean).join(' '),
      )
      .join(', '),
    source.year,
  ]
    .filter(Boolean)
    .join(' · ');
}

export type NotePageLabels = ReadonlyMap<string, readonly string[] | null>;

export function pageLabel(
  link: NonNullable<ReturnType<typeof parseZiegelLink>>,
  sources: SourceItem[],
  linkedSourceId?: string,
  pageLabels?: NotePageLabels,
) {
  const source = sources.find((candidate) => candidate.id === link.sourceId);
  const highlight = source?.highlights.find(
    ({ id }) => id === link.highlightId,
  );
  const page =
    link.page ??
    (highlight?.anchor.kind === 'pdf' ? highlight.anchor.page : undefined);
  const attachment = source?.attachment;
  const labels =
    attachment?.kind === 'pdf' &&
    (!highlight || highlight.attachmentSha256 === attachment.sha256)
      ? pageLabels?.get(attachment.sha256)
      : undefined;
  const location =
    page === undefined
      ? highlight?.section || 'Highlight'
      : labels?.[page - 1]?.trim()
        ? `p. ${pdfPageLabel(page, labels)}`
        : `PDF page ${page}`;
  if (!source || source.id === linkedSourceId) return location;
  const name = source.authors[0];
  const reference = [name?.literal || name?.last, source.year]
    .filter(Boolean)
    .join(' ');
  return reference ? `${reference}, ${location}` : location;
}

export function mergeNote(base: string, draft: string, incoming: string) {
  if (draft === base || draft === incoming) return incoming;
  if (incoming === base) return draft;
  const before = highlightBlocks(base);
  const after = highlightBlocks(incoming);
  const blocks = new Map(after.map((block) => [block.id, block]));
  const originals = new Map(before.map((block) => [block.id, block]));
  const dropBlocks = (text: string, entries: HighlightBlock[]) => {
    let start = 0;
    return (
      entries
        .map((block) => {
          const segment = text.slice(start, block.start);
          start = block.end;
          return segment;
        })
        .join('') + text.slice(start)
    );
  };

  // A non-overlapping external prose edit can be applied directly to the draft.
  const proseChanged =
    dropBlocks(base, before).replace(/\n{2,}/g, '\n') !==
    dropBlocks(incoming, after).replace(/\n{2,}/g, '\n');
  if (proseChanged) {
    const local = editorChange(base, draft);
    const remote = editorChange(base, incoming);
    if (local.to <= remote.from) {
      const shift = local.insert.length - (local.to - local.from);
      return (
        draft.slice(0, remote.from + shift) +
        remote.insert +
        draft.slice(remote.to + shift)
      );
    }
    if (remote.to <= local.from)
      return (
        draft.slice(0, remote.from) + remote.insert + draft.slice(remote.to)
      );
    if (!before.length && !after.length) return draft;
  }

  let result = draft;
  const localBlocks = highlightBlocks(draft);
  const known = new Set(localBlocks.map((block) => block.id));
  for (const local of [...localBlocks].reverse()) {
    const original = originals.get(local.id);
    const remote = blocks.get(local.id);
    if (!original) continue;
    if (!remote) {
      // Keep a comment written locally while the PDF copy was being removed.
      const retained =
        local.annotation === original.annotation ? '' : local.annotation;
      result =
        result.slice(0, local.start) + retained + result.slice(local.end);
      continue;
    }
    const oldText = base.slice(original.start, original.end);
    const remoteText = incoming.slice(remote.start, remote.end);
    if (oldText === remoteText) continue;
    const replacement =
      local.annotation !== original.annotation &&
      local.annotation !== remote.annotation
        ? draft.slice(local.start, local.end)
        : remoteText;
    result =
      result.slice(0, local.start) + replacement + result.slice(local.end);
  }

  for (const remote of after) {
    if (known.has(remote.id) || originals.has(remote.id)) continue;
    const adjacent = highlightBlocks(result);
    const following = adjacent.find(
      (block) => (blocks.get(block.id)?.start ?? 0) > remote.start,
    );
    const section = /^ {0,3}##[ \t]+Highlights[ \t]*#*[ \t]*$/im.exec(result);
    const sectionEnd =
      section &&
      /^ {0,3}#{1,2}(?:\s|$)/m.exec(
        result.slice(section.index + section[0].length + 1),
      );
    const position =
      following?.start ??
      (section && sectionEnd
        ? section.index + section[0].length + 1 + sectionEnd.index
        : result.length);
    const separator = result.slice(0, position).endsWith('\n\n') ? '' : '\n\n';
    result =
      result.slice(0, position) +
      separator +
      incoming.slice(remote.start, remote.end) +
      '\n\n' +
      result.slice(position);
  }
  return result;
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

export function canonicalizeHighlightComments(
  markdown: string,
  blockIds?: ReadonlySet<string>,
): string {
  const blocks = highlightBlocks(markdown);
  if (!blocks.length) return markdown;
  let result = markdown;
  for (const block of [...blocks].reverse()) {
    const hasEmptyPadding =
      block.annotation.length === 0 && block.bodyEnd > block.metaEnd + 1;
    const shouldNormalize =
      hasEmptyPadding || (blockIds ? blockIds.has(block.id) : true);
    if (!shouldNormalize) continue;
    const canonical = block.annotation ? `\n\n${block.annotation}\n` : '\n';
    if (result.slice(block.metaEnd, block.bodyEnd) === canonical) continue;
    result =
      result.slice(0, block.metaEnd) + canonical + result.slice(block.bodyEnd);
  }
  return result;
}

export function preserveActiveHighlight(
  draft: string,
  activeBlockId: string | null,
  incoming: string,
): string {
  if (!activeBlockId || draft === incoming) return incoming;
  const local = highlightBlocks(draft).find((b) => b.id === activeBlockId);
  if (!local) return incoming;
  const remote = highlightBlocks(incoming).find((b) => b.id === activeBlockId);
  if (!remote) return incoming;
  if (
    draft.slice(local.start, local.metaEnd) !==
      incoming.slice(remote.start, remote.metaEnd) ||
    local.annotation !== remote.annotation
  ) {
    return incoming;
  }
  const localText = draft.slice(local.start, local.end);
  if (incoming.slice(remote.start, remote.end) === localText) return incoming;
  return (
    incoming.slice(0, remote.start) + localText + incoming.slice(remote.end)
  );
}

export function highlightActions(id: string, color?: HighlightColor) {
  const block = escapeHtml(id);
  if (!color) {
    return `<details class="note-block-actions"><summary aria-label="Highlight options">⋯</summary><div><button type="button" data-action="unlink" data-block="${block}">Unlink</button><button type="button" class="note-block-action-destructive" data-action="remove" data-block="${block}">Remove block</button></div></details>`;
  }
  const swatchButtons = swatches
    .map(
      (name) =>
        `<button type="button" data-action="${name}" data-block="${block}" aria-label="Change to ${name}" aria-pressed="${color === name}"${color === name ? ' data-active' : ''} style="--dot:var(--hl-${name});background:var(--hl-${name})"></button>`,
    )
    .join('');
  return `<details class="note-block-actions"><summary aria-label="Highlight options">⋯</summary><div>Change color<span>${swatchButtons}</span><button type="button" data-action="unlink" data-block="${block}">Unlink</button><button type="button" class="note-block-action-destructive" data-action="delete" data-block="${block}">Delete highlight</button></div></details>`;
}

function sourceChip(source: SourceItem) {
  return `<span class="note-citation-wrap"><button type="button" class="note-citation" data-source="${escapeHtml(source.id)}" aria-label="Citation: ${escapeHtml(source.citekey)}">@${escapeHtml(source.citekey)}</button><span class="note-citation-card"><strong>${escapeHtml(source.title)}</strong><span>${escapeHtml(byline(source))}</span><button type="button" data-source="${escapeHtml(source.id)}">Open PDF</button></span></span>`;
}

export type TableAlign = 'left' | 'center' | 'right' | null;

export interface ParsedTableCell {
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
  let inCode = false;
  for (let i = start; i <= end; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < end) {
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (i === end || (ch === '|' && !inCode)) {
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
        from: lineStart + raw.length,
        to: lineStart + raw.length,
      });
    }
    rows.push(cells.slice(0, headers.length));
  }

  return { headers, alignments, rows };
}

export function toggleTaskInMarkdown(
  markdown: string,
  taskIndex: number,
): string | null {
  let current = 0;
  let fence = '';
  for (const match of markdown.matchAll(/[^\n]*(?:\n|$)/g)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const line = raw.replace(/\r?\n$/, '');
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    const task =
      /^([ \t]*(?:>[ \t]*)*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\](?:[ \t]|$))/.exec(
        line,
      );
    if (!task) continue;
    if (current === taskIndex) {
      const boxPos = index + task[1].length;
      const nextChar = task[2] === ' ' ? 'x' : ' ';
      return markdown.slice(0, boxPos) + nextChar + markdown.slice(boxPos + 1);
    }
    current++;
  }
  return null;
}

function createNoteParser(
  sources: SourceItem[],
  linkedSourceId?: string,
  nextTaskIndex?: () => number,
  onOrphanLink?: () => boolean,
  noteLinks?: ReturnType<typeof createNoteLinkIndex>,
  pageLabels?: NotePageLabels,
  notePath?: string,
) {
  const index = new Map(sources.map((source) => [source.citekey, source]));
  function pageButton(url: string) {
    const link = parseZiegelLink(url);
    if (!link) return '';
    if (onOrphanLink?.()) {
      return '<span class="note-orphan-label">Highlight removed</span>';
    }
    return `<button type="button" class="page-link" data-ziegel="${escapeHtml(url)}">${escapeHtml(pageLabel(link, sources, linkedSourceId, pageLabels))}</button>`;
  }
  return new Marked({
    gfm: true,
    renderer: {
      html: () => '',
      link({ href, tokens }) {
        const ziegel = pageButton(href);
        if (ziegel) return ziegel;
        const label = this.parser.parseInline(tokens);
        return /^(?:https?:\/\/|mailto:)/i.test(href)
          ? `<a href="${escapeHtml(href)}" data-external>${label}</a>`
          : label;
      },
      image({ text, href }) {
        const path = resolveNoteImagePath(notePath, href);
        if (path)
          return `<img class="note-image" data-note-image="${escapeHtml(path)}" alt="${escapeHtml(text)}" draggable="false">`;
        return escapeHtml(text);
      },
      checkbox({ checked }) {
        const idx = nextTaskIndex ? nextTaskIndex() : -1;
        return idx >= 0
          ? `<input type="checkbox" class="note-preview-checkbox" data-task-index="${idx}"${checked ? ' checked' : ''} />`
          : `<input type="checkbox" disabled${checked ? ' checked' : ''} />`;
      },
      table(token) {
        let header = '';
        for (let i = 0; i < token.header.length; i++) {
          const cell = token.header[i];
          const align = token.align[i];
          const style = align ? ` style="text-align:${align}"` : '';
          header += `<th${style}>${this.parser.parseInline(cell.tokens)}</th>`;
        }
        let body = '';
        for (const row of token.rows) {
          let cells = '';
          for (let i = 0; i < row.length; i++) {
            const cell = row[i];
            const align = token.align[i];
            const style = align ? ` style="text-align:${align}"` : '';
            cells += `<td${style}>${this.parser.parseInline(cell.tokens)}</td>`;
          }
          body += `<tr>${cells}</tr>`;
        }
        return `<div class="note-table-wrap"><table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
      },
    },
    extensions: [
      ...noteMathExtensions((tex, raw, display) => {
        const html = renderNoteMath(tex, display);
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
          const target = noteLinks?.resolve(link);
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
          if (link?.index === 0 && url && parseZiegelLink(url)) {
            return { type: 'ziegel-page', raw: link[0], url };
          }
        },
        renderer: (token) => pageButton(String(token.url)),
      },
      {
        name: 'ziegel-citation',
        level: 'inline',
        start: (src) =>
          Array.from(src.matchAll(citations)).find((match) =>
            index.has(match[1]),
          )?.index,
        tokenizer(src) {
          const match = src.matchAll(citations).next().value;
          if (match?.index === 0 && index.has(match[1])) {
            return {
              type: 'ziegel-citation',
              raw: match[0],
              citekey: match[1],
            };
          }
        },
        renderer(token) {
          const source = index.get(String(token.citekey));
          return source ? sourceChip(source) : escapeHtml(token.raw);
        },
      },
    ],
  });
}

export function renderInlineNote(
  text: string,
  sources: SourceItem[],
  linkedSourceId?: string,
  noteLinks?: ReturnType<typeof createNoteLinkIndex>,
  pageLabels?: NotePageLabels,
) {
  const parser = createNoteParser(
    sources,
    linkedSourceId,
    undefined,
    undefined,
    noteLinks,
    pageLabels,
  );
  return parser.parseInline(text, { async: false });
}

export function renderNote(
  markdown: string,
  sources: SourceItem[],
  linkedSourceId?: string,
  noteLinks?: ReturnType<typeof createNoteLinkIndex>,
  pageLabels?: NotePageLabels,
  notePath?: string,
) {
  let taskCounter = 0;
  let inOrphan = false;
  let orphanLinkRendered = false;
  const parser = createNoteParser(
    sources,
    linkedSourceId,
    () => taskCounter++,
    () => {
      if (!inOrphan) return false;
      orphanLinkRendered = true;
      return true;
    },
    noteLinks,
    pageLabels,
    notePath,
  );
  const colors = highlightColors(sources);
  const parse = (text: string) => parser.parse(text, { async: false });
  let html = '';
  let offset = 0;
  for (const block of highlightBlocks(markdown)) {
    const color = colors.get(block.id);
    const body = markdown.slice(block.bodyStart, block.bodyEnd);
    html += parse(markdown.slice(offset, block.start));
    inOrphan = !color;
    orphanLinkRendered = false;
    const renderedBody = parse(body);
    inOrphan = false;
    const fallbackLabel =
      !color && !orphanLinkRendered
        ? '<span class="note-orphan-label">Highlight removed</span>'
        : '';
    html += `<section class="hl-block" ${color ? `data-color="${escapeHtml(color)}"` : 'data-orphan'}>${highlightActions(block.id, color)}${renderedBody}${fallbackLabel}</section>`;
    offset = block.end;
  }
  return html + parse(markdown.slice(offset));
}
