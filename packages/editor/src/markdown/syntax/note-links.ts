import {
  type NoteLinkReference,
  type NoteSummary,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';

import {
  displayMathNode,
  inlineMathNode,
  noteMarkdown,
} from './note-math-syntax';

const wikiLink = /\[\[([^[\]\r\n]+)\]\]/g;
const identityHeader =
  /^\uFEFF?<!-- ziegel:note-id:([^\r\n ]+) -->\r?\n(?:\r?\n)?/;
const literalContainers =
  /^(?:FencedCode|CodeBlock|InlineCode|HTMLBlock|CommentBlock|Comment|HTMLTag|Link|Image|URL|Autolink|LinkReference)$/;
const wrappableInlineLiterals = new Set([
  'InlineCode',
  inlineMathNode,
  'Link',
  'Image',
  'URL',
  'Autolink',
]);
const blockLiterals = new Set([
  'FencedCode',
  'CodeBlock',
  displayMathNode,
  'HTMLBlock',
  'CommentBlock',
  'LinkReference',
]);
const encodedTitleCharacters: Record<string, string> = {
  '&': '&amp;',
  '[': '&#91;',
  ']': '&#93;',
  '|': '&#124;',
};
const decodedTitleCharacters = Object.fromEntries(
  Object.entries(encodedTitleCharacters).map(([character, entity]) => [
    entity,
    character,
  ]),
);

export function noteIdentityHeader(markdown: string) {
  return identityHeader.exec(markdown)?.[0] ?? '';
}

function decodeIdentity(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

export function withNoteIdentity(markdown: string, id: string) {
  if (noteIdentityHeader(markdown)) return markdown;
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const bom = markdown.startsWith('\uFEFF') ? '\uFEFF' : '';
  return `${bom}<!-- ziegel:note-id:${encodeURIComponent(id)} -->${eol}${eol}${markdown.slice(bom.length)}`;
}

export function formatNoteLink(note: NoteSummary, label = note.title) {
  const title = label
    .replace(/[\r\n]+/g, ' ')
    .replace(/[&[\]|]/g, (character) => encodedTitleCharacters[character]);
  return `[[${title}#note:${encodeURIComponent(note.linkId ?? note.path)}]]`;
}

export function parseNoteLink(
  raw: string,
): Omit<NoteLinkReference, 'excerpt'> | undefined {
  const text = raw.slice(2, -2).trim();
  if (!text) return undefined;
  const separator = text.lastIndexOf('#note:');
  if (separator === -1) return { title: text };
  const id = decodeIdentity(text.slice(separator + '#note:'.length));
  const title = text
    .slice(0, separator)
    .replace(
      /&amp;|&#91;|&#93;|&#124;/g,
      (entity) => decodedTitleCharacters[entity],
    );
  return id && title ? { id, title } : undefined;
}

export function noteLinkAtStart(text: string) {
  if (!text.startsWith('[[')) return undefined;
  const match = text.matchAll(wikiLink).next().value;
  if (match?.index !== 0) return undefined;
  const link = parseNoteLink(match[0]);
  return link && { raw: match[0], link };
}

export function inLiteralMarkdown(
  tree: ReturnType<typeof noteMarkdown.language.parser.parse>,
  position: number,
  side: 1 | -1 = 1,
  selectionEnd?: number,
) {
  const check = (pos: number, bias: 1 | -1) => {
    for (
      let node = tree.resolveInner(pos, bias);
      node.parent;
      node = node.parent
    ) {
      if (
        selectionEnd !== undefined &&
        wrappableInlineLiterals.has(node.name) &&
        node.from >= position &&
        node.to <= selectionEnd
      )
        continue;
      if (
        literalContainers.test(node.name) ||
        node.name === inlineMathNode ||
        node.name === displayMathNode
      )
        return true;
    }
    return false;
  };
  if (check(position, side)) return true;
  if (selectionEnd === undefined) return false;
  if (check(selectionEnd, -1)) return true;
  let hasBlockLiteral = false;
  tree.iterate({
    from: position,
    to: selectionEnd,
    enter(node) {
      if (
        blockLiterals.has(node.name) &&
        node.from < selectionEnd &&
        node.to > position
      ) {
        hasBlockLiteral = true;
        return false;
      }
    },
  });
  return hasBlockLiteral;
}

function isEscaped(text: string, position: number) {
  let start = position;
  while (start > 0 && text[start - 1] === '\\') start--;
  return (position - start) % 2 !== 0;
}

export function findNoteLinks(
  markdown: string,
  tree?: ReturnType<typeof noteMarkdown.language.parser.parse>,
) {
  if (!markdown.includes('[[')) return [];
  const syntax = tree ?? noteMarkdown.language.parser.parse(markdown);
  return Array.from(markdown.matchAll(wikiLink)).flatMap((match) => {
    const from = match.index;
    const link = parseNoteLink(match[0]);
    if (!link || isEscaped(markdown, from) || inLiteralMarkdown(syntax, from))
      return [];
    return [{ from, to: from + match[0].length, link }];
  });
}

export function noteLinkQuery(line: string) {
  const match = /\[\[([^[\]]*)$/.exec(line);
  if (!match || isEscaped(line, match.index)) return undefined;
  return { from: match.index, query: match[1] };
}

function excerpt(markdown: string, from: number, to: number, title: string) {
  const start = Math.max(markdown.lastIndexOf('\n', from - 1) + 1, from - 56);
  const newline = markdown.indexOf('\n', to);
  const end = Math.min(newline === -1 ? markdown.length : newline, to + 56);
  return (markdown.slice(start, from) + title + markdown.slice(to, end))
    .replace(wikiLink, (raw) => parseNoteLink(raw)?.title ?? raw)
    .replace(/\s+/g, ' ')
    .trim();
}

export function noteHeading(markdown: string) {
  return /^#[ \t]+(.+)$/m.exec(markdown)?.[1].trim();
}

export function noteLinkId(markdown: string) {
  const header = identityHeader.exec(markdown);
  return header ? decodeIdentity(header[1]) : undefined;
}

export function noteLinkSummary(
  markdown: string,
): Pick<NoteSummary, 'linkId' | 'links' | 'highlightIds'> {
  const embeds = scanHighlightEmbeds(markdown);
  if (embeds.length) {
    // Preserve offsets and keep highlight identifiers out of note backlinks.
    const segments: string[] = [];
    let start = 0;
    for (const embed of embeds) {
      segments.push(
        markdown.slice(start, embed.start),
        ' '.repeat(embed.end - embed.start),
      );
      start = embed.end;
    }
    markdown = segments.join('') + markdown.slice(start);
  }
  return {
    ...(embeds.length ? { highlightIds: embeds.map(({ id }) => id) } : {}),
    linkId: noteLinkId(markdown),
    links: findNoteLinks(markdown).map(({ from, to, link }) => ({
      ...link,
      excerpt: excerpt(markdown, from, to, link.title),
    })),
  };
}

export function noteTitleKey(title: string) {
  return title.trim().normalize('NFC').toLowerCase();
}

export function createNoteLinkIndex(notes: NoteSummary[]) {
  const byId = new Map<string, NoteSummary | null>();
  const byTitle = new Map<string, NoteSummary | null>();
  for (const note of notes) {
    const id = note.linkId ?? note.path;
    const title = noteTitleKey(note.title);
    byId.set(id, byId.has(id) ? null : note);
    byTitle.set(title, byTitle.has(title) ? null : note);
  }
  function resolve(link: Pick<NoteLinkReference, 'id' | 'title'>) {
    return link.id ? byId.get(link.id) : byTitle.get(noteTitleKey(link.title));
  }

  const backlinks = new Map<string, { note: NoteSummary; excerpt: string }[]>();
  for (const note of notes) {
    const seen = new Set<string>();
    for (const link of note.links ?? []) {
      const path = resolve(link)?.path;
      if (!path || path === note.path || seen.has(path)) continue;
      seen.add(path);
      const row = { note, excerpt: link.excerpt };
      const incoming = backlinks.get(path);
      if (incoming) incoming.push(row);
      else backlinks.set(path, [row]);
    }
  }
  return { resolve, backlinks };
}

export function highlightUses(notes: readonly NoteSummary[]) {
  const uses = new Map<string, Map<NoteSummary, number>>();
  for (const note of notes) {
    for (const id of note.highlightIds ?? []) {
      let counts = uses.get(id);
      if (!counts) {
        counts = new Map();
        uses.set(id, counts);
      }
      counts.set(note, (counts.get(note) ?? 0) + 1);
    }
  }
  return uses;
}

export function annotationLinks(
  text: string,
  tree?: ReturnType<typeof noteMarkdown.language.parser.parse>,
) {
  return findNoteLinks(text, tree).filter(({ from }) => text[from - 1] !== '!');
}

export function annotationBacklinks(
  sources: readonly SourceItem[],
  index: ReturnType<typeof createNoteLinkIndex>,
) {
  const incoming = new Map<
    string,
    { source: SourceItem; highlight: SourceHighlight; excerpt: string }[]
  >();
  for (const source of sources) {
    for (const highlight of source.highlights) {
      const text = highlight.annotation;
      if (!text?.includes('[[')) continue;
      const seen = new Set<string>();
      for (const { from, to, link } of annotationLinks(text)) {
        const target = index.resolve(link);
        if (!target || seen.has(target.path)) continue;
        seen.add(target.path);
        const row = {
          source,
          highlight,
          excerpt: excerpt(text, from, to, target.title),
        };
        const rows = incoming.get(target.path);
        if (rows) rows.push(row);
        else incoming.set(target.path, [row]);
      }
    }
  }
  return incoming;
}
