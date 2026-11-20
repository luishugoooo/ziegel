import {
  type HighlightColor,
  parseMapleLink,
  type SourceItem,
} from '@maple/shared';
import { Marked } from 'marked';
import { colors as swatches } from '../pdf/pdf-model';
import { editorChange } from './document-save';

export const pageLinks =
  /\[[^\]\n]*\]\((maple:\/\/source\/[^)\s]+)\)|(?<![\w(])<?(maple:\/\/source\/[^\s<>)]+)>?/gi;
export const citations =
  /(?<![\p{L}\p{N}_.@])@([\p{L}\p{N}_][\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;

export interface HighlightBlock {
  id: string;
  start: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
  quoteEnd: number;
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
    const marker = /^ {0,3}<!-- (\/?)maple:hl:(.*?) -->[ \t]*$/.exec(line);
    if (!marker) continue;
    if (!marker[1]) {
      block = { id: marker[2], start: index, bodyStart: index + raw.length };
    } else if (block?.id === marker[2]) {
      const body = markdown.slice(block.bodyStart, index);
      const quote = /^(?:>[^\n]*(?:\n|$))+/.exec(body)?.[0] ?? '';
      const annotation = body
        .slice(quote.length)
        .replace(/^\s*\[p\. \d+\]\(maple:\/\/source\/[^)]+\)/i, '')
        .trim();
      result.push({
        ...block,
        bodyEnd: index,
        end: index + line.length,
        quoteEnd: block.bodyStart + quote.replace(/\r?\n$/, '').length,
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

export function pageLabel(
  link: NonNullable<ReturnType<typeof parseMapleLink>>,
  sources: SourceItem[],
  linkedSourceId?: string,
) {
  const source = sources.find((candidate) => candidate.id === link.sourceId);
  if (!source || source.id === linkedSourceId) return `p. ${link.page}`;
  const name = source.authors[0];
  const reference = [name?.literal || name?.last, source.year]
    .filter(Boolean)
    .join(' ');
  return reference ? `${reference}, p. ${link.page}` : `p. ${link.page}`;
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

export function highlightActions(id: string) {
  const block = escapeHtml(id);
  const swatchButtons = swatches
    .map(
      (name) =>
        `<button type="button" data-action="${name}" data-block="${block}" aria-label="Change to ${name}" style="background:var(--hl-${name})"></button>`,
    )
    .join('');
  return `<details class="note-block-actions"><summary aria-label="Highlight options">⋯</summary><div>Change color<span>${swatchButtons}</span><button type="button" data-action="unlink" data-block="${block}">Unlink</button><button type="button" data-action="delete" data-block="${block}">Delete highlight</button></div></details>`;
}

function sourceChip(source: SourceItem) {
  return `<span class="note-citation-wrap"><button type="button" class="note-citation" aria-label="Citation: ${escapeHtml(source.citekey)}">@${escapeHtml(source.citekey)}</button><span class="note-citation-card"><strong>${escapeHtml(source.title)}</strong><span>${escapeHtml(byline(source))}</span><button type="button" data-source="${escapeHtml(source.id)}">Open PDF</button></span></span>`;
}

export function renderNote(
  markdown: string,
  sources: SourceItem[],
  linkedSourceId?: string,
) {
  const index = new Map(sources.map((source) => [source.citekey, source]));
  const colors = highlightColors(sources);
  function pageButton(url: string) {
    const link = parseMapleLink(url);
    return link
      ? `<button type="button" class="page-link" data-maple="${escapeHtml(url)}">${escapeHtml(pageLabel(link, sources, linkedSourceId))}</button>`
      : '';
  }
  const parser = new Marked({
    renderer: {
      html: () => '',
      link({ href, tokens }) {
        const maple = pageButton(href);
        if (maple) return maple;
        const label = this.parser.parseInline(tokens);
        return /^(?:https?:\/\/|mailto:)/i.test(href)
          ? `<a href="${escapeHtml(href)}" data-external>${label}</a>`
          : label;
      },
      image({ text }) {
        return escapeHtml(text);
      },
    },
    extensions: [
      {
        name: 'maple-page',
        level: 'inline',
        start: (src) => src.matchAll(pageLinks).next().value?.index,
        tokenizer(src) {
          const link = src.matchAll(pageLinks).next().value;
          const url = link?.[2];
          if (link?.index === 0 && url && parseMapleLink(url)) {
            return { type: 'maple-page', raw: link[0], url };
          }
        },
        renderer: (token) => pageButton(String(token.url)),
      },
      {
        name: 'maple-citation',
        level: 'inline',
        start: (src) =>
          Array.from(src.matchAll(citations)).find((match) =>
            index.has(match[1]),
          )?.index,
        tokenizer(src) {
          const match = src.matchAll(citations).next().value;
          if (match?.index === 0 && index.has(match[1])) {
            return { type: 'maple-citation', raw: match[0], citekey: match[1] };
          }
        },
        renderer(token) {
          const source = index.get(String(token.citekey));
          return source ? sourceChip(source) : escapeHtml(token.raw);
        },
      },
    ],
  });
  const parse = (text: string) => parser.parse(text, { async: false });
  let html = '';
  let offset = 0;
  for (const block of highlightBlocks(markdown)) {
    const color = colors.get(block.id);
    let body = markdown.slice(block.bodyStart, block.bodyEnd);
    if (!color) body = body.replace(pageLinks, '<!-- removed -->');
    html += parse(markdown.slice(offset, block.start));
    html += `<section class="hl-block" ${color ? `data-color="${escapeHtml(color)}"` : 'data-orphan'}>${color ? highlightActions(block.id) : ''}${parse(body)}${color ? '' : '<span class="note-orphan-label">Highlight removed</span>'}</section>`;
    offset = block.end;
  }
  return html + parse(markdown.slice(offset));
}
