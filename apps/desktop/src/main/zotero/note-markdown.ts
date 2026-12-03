import {
  type DefaultTreeAdapterTypes,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';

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
