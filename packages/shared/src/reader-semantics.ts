import type {
  NoscoCallout,
  NoscoDocument,
  NoscoParagraph,
  NoscoSection,
  NoscoTable,
} from './nosco-contract.js';
import type { HighlightRect } from './types.js';

export interface SemanticOutlineItem {
  title: string;
  number?: string;
  depth: number;
  page?: number;
  y?: number;
  children: SemanticOutlineItem[];
}

export function rootSections(doc: NoscoDocument): NoscoSection[] {
  return [...(doc.body ?? []), ...(doc.annexes ?? [])];
}

export function buildSemanticOutline(
  doc: NoscoDocument,
): SemanticOutlineItem[] {
  function outline(section: NoscoSection, depth: number): SemanticOutlineItem {
    const children = (section.subsections ?? []).map((child) =>
      outline(child, depth + 1),
    );
    const boxes = (section.elements ?? []).flatMap((element) => {
      if ('Paragraph' in element) return element.Paragraph.bboxes ?? [];
      if ('Formula' in element) return element.Formula.bboxes ?? [];
      return [];
    });
    const start =
      boxes[0] ?? children.find((child) => child.page !== undefined);
    return {
      title: section.title ?? '',
      number: section.number ?? undefined,
      depth,
      page: start?.page,
      y: start?.y,
      children,
    };
  }
  return rootSections(doc).map((section) => outline(section, 0));
}

function sectionHeading(
  section: Pick<NoscoSection, 'title' | 'number'>,
): string | undefined {
  return section.title?.trim() || section.number?.trim() || undefined;
}

export function* paragraphs(
  sections: NoscoSection[],
  parentHeading?: string,
  depth = 0,
): Generator<{ paragraph: NoscoParagraph; section?: string; depth: number }> {
  for (const section of sections) {
    const heading = sectionHeading(section) ?? parentHeading;
    for (const element of section.elements ?? []) {
      if ('Paragraph' in element)
        yield { paragraph: element.Paragraph, section: heading, depth };
    }
    yield* paragraphs(section.subsections ?? [], heading, depth + 1);
  }
}

function overlap(box: HighlightRect, rect: HighlightRect): number {
  return (
    Math.max(
      0,
      Math.min(box.x + box.width, rect.x + rect.width) -
        Math.max(box.x, rect.x),
    ) *
    Math.max(
      0,
      Math.min(box.y + box.height, rect.y + rect.height) -
        Math.max(box.y, rect.y),
    )
  );
}

function pageParagraphs(
  doc: NoscoDocument,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
) {
  const selection = pageSize
    ? (rects ?? []).map(({ x, y, width, height }) => ({
        x: x * pageSize.width,
        y: y * pageSize.height,
        width: width * pageSize.width,
        height: height * pageSize.height,
      }))
    : [];
  return [...paragraphs(rootSections(doc))]
    .flatMap((entry) => {
      const boxes = entry.paragraph.bboxes?.filter((box) => box.page === page);
      if (!boxes?.length) return [];
      const area = boxes.reduce(
        (sum, box) =>
          sum +
          selection.reduce((total, rect) => total + overlap(box, rect), 0),
        0,
      );
      return [{ ...entry, area }];
    })
    .sort((a, b) => b.area - a.area || b.depth - a.depth);
}

function precedingSection(
  doc: NoscoDocument,
  page: number,
): string | undefined {
  let bestPage = 0;
  let heading: string | undefined;
  function visit(items: SemanticOutlineItem[]) {
    for (const item of items) {
      const name = sectionHeading(item);
      if (
        name &&
        item.page !== undefined &&
        item.page <= page &&
        item.page >= bestPage
      ) {
        bestPage = item.page;
        heading = name;
      }
      visit(item.children);
    }
  }
  visit(buildSemanticOutline(doc));
  return heading;
}

export function findEnclosingSection(
  doc: NoscoDocument,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
): string | undefined {
  const hit =
    rects?.length && pageSize
      ? pageParagraphs(doc, page, rects, pageSize).find(
          (item) => item.area > 0 && item.section,
        )
      : undefined;
  return hit?.section ?? precedingSection(doc, page);
}

export function dehyphenateText(text: string): string {
  return text
    .replace(/\u00ad\s*/g, '')
    .replace(
      /(\p{L}+)-[^\S\r\n]*(?:\r?\n|\r)?[^\S\r\n]*(?<=\s)(?=\p{Ll})/gu,
      (match, word: string) =>
        /^(?:\p{Lu}{2,}|[Ss]elf|[Ww]ell)$/u.test(word)
          ? match.replace(/\s+/g, '')
          : word,
    )
    .replace(/\s+/g, ' ')
    .trim();
}

// Record the original UTF-16 boundaries of each normalized character.
function selectionKey(text: string) {
  const offsets: Array<{ start: number; end: number }> = [];
  let key = '';
  let wordBreak: number | undefined;
  for (const { 0: char, index } of text.matchAll(/./gsu)) {
    if (/\s/u.test(char)) {
      wordBreak ??= index;
      continue;
    }
    const normalized = char
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\p{M}\s\u00ad]/gu, '')
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[\p{Pd}−]/gu, '-');
    if (normalized) {
      if (
        wordBreak !== undefined &&
        /[\p{L}\p{N}]$/u.test(key) &&
        /^[\p{L}\p{N}]/u.test(normalized)
      ) {
        key += ' ';
        offsets.push({ start: wordBreak, end: index });
      }
      wordBreak = undefined;
      key += normalized;
    }
    for (let i = 0; i < normalized.length; i++)
      offsets.push({ start: index, end: index + char.length });
    if (!normalized && /\p{M}/u.test(char) && offsets.length)
      offsets[offsets.length - 1].end = index + char.length;
  }
  return { key, offsets };
}

function containedCallouts(
  paragraph: NoscoParagraph,
  text: string,
  start: number,
  end: number,
): NoscoCallout[] {
  if (!paragraph.callouts?.length) return [];
  const encoder = new TextEncoder();
  const byteStart = encoder.encode(text.slice(0, start)).length;
  const byteEnd = byteStart + encoder.encode(text.slice(start, end)).length;
  return paragraph.callouts.filter(
    ({ start, end }) => start >= byteStart && end <= byteEnd,
  );
}

export function reconcileSelectionText(
  rawSelection: string,
  doc: NoscoDocument | null | undefined,
  page: number,
  rects?: HighlightRect[],
  pageSize?: { width: number; height: number },
): { text: string; section?: string; callouts: NoscoCallout[] } {
  const cleaned = dehyphenateText(rawSelection);
  if (!doc) return { text: cleaned, callouts: [] };
  const keys = new Set([
    selectionKey(rawSelection).key,
    selectionKey(cleaned).key,
  ]);
  keys.delete('');
  for (const { paragraph, section } of keys.size
    ? pageParagraphs(doc, page, rects, pageSize)
    : []) {
    const text = paragraph.text ?? '';
    const { key, offsets } = selectionKey(text);
    for (const needle of keys) {
      const index = key.indexOf(needle);
      if (index < 0) continue;
      const start = offsets[index].start;
      const end = offsets[index + needle.length - 1].end;
      return {
        text: text.slice(start, end),
        section: section ?? precedingSection(doc, page),
        callouts: containedCallouts(paragraph, text, start, end),
      };
    }
  }
  return {
    text: cleaned,
    section: findEnclosingSection(doc, page, rects, pageSize),
    callouts: [],
  };
}

function tableLayout(table: NoscoTable) {
  const occupied: number[] = [];
  const rows = (table.rows ?? []).map((row, y) => {
    const covered = occupied.map((end) => end > y);
    let x = 0;
    const cells = (row.cells ?? []).map((cell) => {
      const cols = Math.max(1, cell.cols);
      const rows = Math.max(1, cell.rows);
      while (occupied.slice(x, x + cols).some((end) => end > y)) x++;
      const start = x;
      for (let col = start; col < start + cols; col++) occupied[col] = y + rows;
      x += cols;
      return { ...cell, x: start, cols, rows };
    });
    return { cells, covered };
  });
  return { rows, columns: occupied.length };
}

export function formatTableAsMarkdown(table: NoscoTable): string {
  const { rows, columns } = tableLayout(table);
  if (!columns) return table.content ?? '';
  const lines = rows.map(({ cells: row }) => {
    const cells = Array<string>(columns).fill('');
    for (const cell of row) {
      cells[cell.x] = (cell.text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[\\|]/g, '\\$&');
    }
    return `| ${cells.join(' | ')} |`;
  });
  if (!rows[0].cells.some((cell) => cell.is_header))
    lines.unshift(`| ${Array(columns).fill('').join(' | ')} |`);
  lines.splice(1, 0, `| ${Array(columns).fill('---').join(' | ')} |`);
  return lines.join('\n');
}

export function formatTableAsTypst(table: NoscoTable): string {
  const { rows, columns } = tableLayout(table);
  if (!columns) return table.content ? typstContent(table.content) : '';
  let headerRows = 0;
  const cells = rows.map(({ cells, covered }, index) => {
    if (index === headerRows && cells.some((cell) => cell.is_header))
      headerRows++;
    const slots: string[] = Array.from({ length: columns }, (_, x) =>
      covered[x] ? '' : '[]',
    );
    for (const cell of cells) {
      const content = `[${typstContent(cell.text ?? '')}]`;
      const span = [
        cell.cols > 1 && `colspan: ${cell.cols}`,
        cell.rows > 1 && `rowspan: ${cell.rows}`,
      ].filter(Boolean);
      slots[cell.x] = span.length
        ? `table.cell(${span.join(', ')}, ${content})`
        : content;
      slots.fill('', cell.x + 1, cell.x + cell.cols);
    }
    return slots.filter(Boolean);
  });
  const header = headerRows
    ? [`table.header(${cells.slice(0, headerRows).flat().join(', ')})`]
    : [];
  return `#table(columns: ${columns},\n  ${[...header, ...cells.slice(headerRows).flat()].join(',\n  ')},\n)`;
}

function typstContent(text: string): string {
  // A string expression keeps all cell text out of Typst markup parsing.
  const escaped = [...text]
    .map((char) => {
      if (char === '"' || char === '\\') return `\\${char}`;
      const code = char.codePointAt(0) ?? 0;
      return code < 32 ? `\\u{${code.toString(16)}}` : char;
    })
    .join('');
  return `#text("${escaped}")`;
}
