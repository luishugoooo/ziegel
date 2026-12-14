import { isSafeExternalUrl } from '../core/url';
import { editorChange } from '../loro';
import {
  isInnerWrappedByMarkdownMarker,
  isWrappedByMarkdownMarker,
} from './note-formatting';

import { parseMarkdownTable, type TableAlign } from './note-markdown';

export type { TableAlign };

export interface TableData {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
}

export interface TableCellCoord {
  /** 0 = header row, 1..rows.length = body rows */
  row: number;
  col: number;
}

export type TableNavResult =
  | { kind: 'cell'; coord: TableCellCoord }
  | { kind: 'append-row'; coord: TableCellCoord }
  | { kind: 'exit-before' }
  | { kind: 'exit-after' };

export interface TableMutationResult {
  table: TableData;
  focus: TableCellCoord;
}

export interface CellEditTransform {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface TableInsertionPlan {
  from: number;
  to: number;
  insert: string;
  tableFrom: number;
  tableTo: number;
  firstCellPos: number;
}

export function createEmptyTable(rows = 2, cols = 2): TableData {
  const colCount = Math.max(1, cols);
  const bodyRows = Math.max(0, rows - 1);
  return {
    headers: Array.from({ length: colCount }, () => ''),
    alignments: Array.from({ length: colCount }, () => null),
    rows: Array.from({ length: bodyRows }, () =>
      Array.from({ length: colCount }, () => ''),
    ),
  };
}

export function parseTableData(source: string): TableData | null {
  const parsed = parseMarkdownTable(source, 0);
  if (!parsed) return null;
  return {
    headers: parsed.headers.map((cell) => cell.text),
    alignments: [...parsed.alignments],
    rows: parsed.rows.map((row) => row.map((cell) => cell.text)),
  };
}

/**
 * Convert stored Markdown cell text to plain editable textarea content:
 * replaces `<br>` / `<br/>` / `<br />` outside inline code spans with newlines.
 */
export function cellMarkdownToEditable(markdown: string): string {
  if (!/<br\s*\/?>/i.test(markdown)) return markdown;
  let out = '';
  let i = 0;
  while (i < markdown.length) {
    const ch = markdown[i];
    if (ch === '\\' && i + 1 < markdown.length) {
      out += markdown.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < markdown.length && markdown[i + ticks] === '`')
        ticks++;
      const fence = '`'.repeat(ticks);
      const close = markdown.indexOf(fence, i + ticks);
      if (close !== -1) {
        out += markdown.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }
    if (ch === '<') {
      const br = /^<br\s*\/?>/i.exec(markdown.slice(i));
      if (br) {
        out += '\n';
        i += br[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Convert editable textarea content into canonical cell text (before pipe-escaping
 * for Markdown serialization): trims outer whitespace and turns newlines into `<br>`.
 */
export function cellEditableToMarkdown(editable: string): string {
  const normalized = editable.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return normalized.replace(/\n/g, '<br>');
}

/**
 * Escape cell text for a GFM pipe table row.
 * Escapes any unescaped `|` as `\|` and collapses any remaining raw newlines to `<br>`.
 */
export function escapeTableCell(markdown: string): string {
  const singleLine = markdown
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>')
    .trim();
  if (!singleLine) return '';
  return singleLine.replace(/(\\*)\|/g, (match, slashes: string) =>
    slashes.length % 2 === 1 ? match : `${slashes}\\|`,
  );
}

// Work against the original cell offsets. Serializing the table also changes
// unrelated padding and would delete concurrent edits in those cells.
export function tableCellChange(
  source: string,
  offset: number,
  coord: TableCellCoord,
  markdown: string,
) {
  const table = parseMarkdownTable(source, offset);
  const row = coord.row === 0 ? table?.headers : table?.rows[coord.row - 1];
  const cell = row?.[coord.col];
  if (!row || !cell) return;
  let insert = escapeTableCell(markdown);
  if (cell.missing) {
    const prefix = source.slice(0, cell.from - offset);
    const gaps = coord.col - row.findIndex((c) => c.missing);
    insert =
      (/\|\s*$/.test(prefix) ? ' ' : ' | ') +
      ' | '.repeat(gaps) +
      insert +
      ' |';
  }
  return tableChange(
    source.slice(cell.from - offset, cell.to - offset),
    insert,
    cell.from,
  );
}

function tableChange(before: string, after: string, offset: number) {
  const change = editorChange(before, after);
  return {
    from: offset + change.from,
    to: offset + change.to,
    insert: change.insert,
  };
}

// Column operations and alignment changes affect individual lines. Keep
// untouched cells outside the CRDT deletion ranges even on large tables.
export function tableStructureChanges(
  before: string,
  after: string,
  offset: number,
) {
  const lines = before.split('\n');
  const next = after.split('\n');
  if (lines.length !== next.length) return [tableChange(before, after, offset)];
  const changes = [];
  for (const [i, line] of lines.entries()) {
    if (line !== next[i]) changes.push(tableChange(line, next[i], offset));
    offset += line.length + 1;
  }
  return changes;
}

function formatAlignmentDelimiter(align: TableAlign): string {
  switch (align) {
    case 'left':
      return ':---';
    case 'center':
      return ':---:';
    case 'right':
      return '---:';
    default:
      return '---';
  }
}

function formatRow(cells: readonly string[]): string {
  return `| ${cells.map((cell) => escapeTableCell(cell)).join(' | ')} |`;
}

export function serializeMarkdownTable(table: TableData, indent = ''): string {
  const cols = Math.max(1, table.headers.length);
  const headers = Array.from(
    { length: cols },
    (_, i) => table.headers[i] ?? '',
  );
  const alignments = Array.from(
    { length: cols },
    (_, i) => table.alignments[i] ?? null,
  );
  const lines = [
    formatRow(headers),
    `${indent}| ${alignments.map(formatAlignmentDelimiter).join(' | ')} |`,
    ...table.rows.map(
      (row) =>
        `${indent}${formatRow(Array.from({ length: cols }, (_, i) => row[i] ?? ''))}`,
    ),
  ];
  return lines.join('\n');
}

export function getTableCell(
  table: TableData,
  row: number,
  col: number,
): string {
  if (col < 0 || col >= table.headers.length) return '';
  if (row === 0) return table.headers[col] ?? '';
  return table.rows[row - 1]?.[col] ?? '';
}

export function tableRowCount(table: TableData): number {
  return 1 + table.rows.length;
}

export function clampTableCoord(
  table: TableData,
  coord: TableCellCoord,
): TableCellCoord {
  const maxRow = Math.max(0, table.rows.length);
  const maxCol = Math.max(0, table.headers.length - 1);
  return {
    row: Math.max(0, Math.min(maxRow, coord.row)),
    col: Math.max(0, Math.min(maxCol, coord.col)),
  };
}

export function setTableCell(
  table: TableData,
  row: number,
  col: number,
  markdownText: string,
): TableData {
  if (col < 0 || col >= table.headers.length) return table;
  if (row === 0) {
    const headers = [...table.headers];
    headers[col] = markdownText;
    return { ...table, headers };
  }
  const bodyIndex = row - 1;
  if (bodyIndex < 0 || bodyIndex >= table.rows.length) return table;
  const rows = table.rows.map((cells, index) => {
    if (index !== bodyIndex) return cells;
    const next = [...cells];
    next[col] = markdownText;
    return next;
  });
  return { ...table, rows };
}

/**
 * Insert a new empty body row at unified row index `atRow` (`1..table.rows.length + 1`).
 */
export function insertTableRow(
  table: TableData,
  atRow: number,
  focusCol = 0,
): TableMutationResult {
  const cols = table.headers.length;
  const bodyIndex = Math.max(0, Math.min(table.rows.length, atRow - 1));
  const emptyRow = Array.from({ length: cols }, () => '');
  const rows = [
    ...table.rows.slice(0, bodyIndex),
    emptyRow,
    ...table.rows.slice(bodyIndex),
  ];
  return {
    table: { ...table, rows },
    focus: {
      row: bodyIndex + 1,
      col: Math.max(0, Math.min(cols - 1, focusCol)),
    },
  };
}

/**
 * Delete a body row (`row >= 1`). Returns `null` for header row or invalid indices.
 */
export function deleteTableRow(
  table: TableData,
  row: number,
  focusCol = 0,
): TableMutationResult | null {
  const bodyIndex = row - 1;
  if (bodyIndex < 0 || bodyIndex >= table.rows.length) return null;
  const rows = [
    ...table.rows.slice(0, bodyIndex),
    ...table.rows.slice(bodyIndex + 1),
  ];
  const nextTable: TableData = { ...table, rows };
  return {
    table: nextTable,
    focus: clampTableCoord(nextTable, { row, col: focusCol }),
  };
}

/**
 * Move a body row (`row >= 1`) up (`-1`) or down (`+1`) within body rows.
 */
export function moveTableRow(
  table: TableData,
  row: number,
  delta: -1 | 1,
  focusCol = 0,
): TableMutationResult | null {
  const fromIndex = row - 1;
  const toIndex = fromIndex + delta;
  if (
    fromIndex < 0 ||
    fromIndex >= table.rows.length ||
    toIndex < 0 ||
    toIndex >= table.rows.length
  ) {
    return null;
  }
  const rows = [...table.rows];
  const [moved] = rows.splice(fromIndex, 1);
  rows.splice(toIndex, 0, moved);
  return {
    table: { ...table, rows },
    focus: {
      row: toIndex + 1,
      col: Math.max(0, Math.min(table.headers.length - 1, focusCol)),
    },
  };
}

export function insertTableColumn(
  table: TableData,
  atCol: number,
  focusRow = 0,
): TableMutationResult {
  const index = Math.max(0, Math.min(table.headers.length, atCol));
  const headers = [
    ...table.headers.slice(0, index),
    '',
    ...table.headers.slice(index),
  ];
  const alignments: TableAlign[] = [
    ...table.alignments.slice(0, index),
    null,
    ...table.alignments.slice(index),
  ];
  const rows = table.rows.map((cells) => [
    ...cells.slice(0, index),
    '',
    ...cells.slice(index),
  ]);
  const nextTable: TableData = { headers, alignments, rows };
  return {
    table: nextTable,
    focus: clampTableCoord(nextTable, { row: focusRow, col: index }),
  };
}

export function deleteTableColumn(
  table: TableData,
  col: number,
  focusRow = 0,
): TableMutationResult | null {
  if (table.headers.length <= 1 || col < 0 || col >= table.headers.length) {
    return null;
  }
  const headers = [
    ...table.headers.slice(0, col),
    ...table.headers.slice(col + 1),
  ];
  const alignments = [
    ...table.alignments.slice(0, col),
    ...table.alignments.slice(col + 1),
  ];
  const rows = table.rows.map((cells) => [
    ...cells.slice(0, col),
    ...cells.slice(col + 1),
  ]);
  const nextTable: TableData = { headers, alignments, rows };
  return {
    table: nextTable,
    focus: clampTableCoord(nextTable, { row: focusRow, col }),
  };
}

export function moveTableColumn(
  table: TableData,
  col: number,
  delta: -1 | 1,
  focusRow = 0,
): TableMutationResult | null {
  const target = col + delta;
  if (
    col < 0 ||
    col >= table.headers.length ||
    target < 0 ||
    target >= table.headers.length
  ) {
    return null;
  }
  const swap = <T>(items: readonly T[]): T[] => {
    const next = [...items];
    const [moved] = next.splice(col, 1);
    next.splice(target, 0, moved);
    return next;
  };
  const nextTable: TableData = {
    headers: swap(table.headers),
    alignments: swap(table.alignments),
    rows: table.rows.map(swap),
  };
  return {
    table: nextTable,
    focus: clampTableCoord(nextTable, { row: focusRow, col: target }),
  };
}

export function setTableColumnAlignment(
  table: TableData,
  col: number,
  align: TableAlign,
): TableData {
  if (col < 0 || col >= table.alignments.length) return table;
  const alignments = [...table.alignments];
  alignments[col] = align;
  return { ...table, alignments };
}

export function nextTableCell(
  table: TableData,
  current: TableCellCoord,
  direction: 1 | -1,
  appendOnEnd = false,
): TableNavResult {
  const totalRows = tableRowCount(table);
  const totalCols = table.headers.length;
  if (direction === 1) {
    if (current.col + 1 < totalCols) {
      return {
        kind: 'cell',
        coord: { row: current.row, col: current.col + 1 },
      };
    }
    if (current.row + 1 < totalRows) {
      return { kind: 'cell', coord: { row: current.row + 1, col: 0 } };
    }
    return appendOnEnd
      ? { kind: 'append-row', coord: { row: totalRows, col: 0 } }
      : { kind: 'exit-after' };
  }
  if (current.col > 0) {
    return { kind: 'cell', coord: { row: current.row, col: current.col - 1 } };
  }
  if (current.row > 0) {
    return {
      kind: 'cell',
      coord: { row: current.row - 1, col: Math.max(0, totalCols - 1) },
    };
  }
  return { kind: 'exit-before' };
}

export function verticalTableCell(
  table: TableData,
  current: TableCellCoord,
  direction: 1 | -1,
  appendOnBottom = false,
): TableNavResult {
  const totalRows = tableRowCount(table);
  const col = Math.max(0, Math.min(table.headers.length - 1, current.col));
  if (direction === 1) {
    if (current.row + 1 < totalRows) {
      return { kind: 'cell', coord: { row: current.row + 1, col } };
    }
    return appendOnBottom
      ? { kind: 'append-row', coord: { row: totalRows, col } }
      : { kind: 'exit-after' };
  }
  if (current.row > 0) {
    return { kind: 'cell', coord: { row: current.row - 1, col } };
  }
  return { kind: 'exit-before' };
}

function wordBoundsAt(
  value: string,
  pos: number,
): { from: number; to: number } | null {
  const wordChar = /[\p{L}\p{N}_]/u;
  let from = pos;
  let to = pos;
  while (from > 0 && wordChar.test(value[from - 1])) from--;
  while (to < value.length && wordChar.test(value[to])) to++;
  return from < to ? { from, to } : null;
}

export function applyCellInlineWrap(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  marker: string,
): CellEditTransform {
  const len = marker.length;
  const isWrapped = (start: number, end: number) =>
    isWrappedByMarkdownMarker(
      value.length,
      (a, b) => value.slice(a, b),
      start,
      end,
      marker,
    );
  let from = Math.min(selectionStart, selectionEnd);
  let to = Math.max(selectionStart, selectionEnd);
  let expandedWord = false;
  if (from === to && !isWrapped(from, to)) {
    const word = wordBoundsAt(value, from);
    if (word) {
      from = word.from;
      to = word.to;
      expandedWord = true;
    }
  }
  const selected = value.slice(from, to);

  if (isWrapped(from, to)) {
    const next = value.slice(0, from - len) + selected + value.slice(to + len);
    if (expandedWord || from === to) {
      const caret = Math.max(0, selectionStart - len);
      return { value: next, selectionStart: caret, selectionEnd: caret };
    }
    return {
      value: next,
      selectionStart: from - len,
      selectionEnd: to - len,
    };
  }
  if (!expandedWord && isInnerWrappedByMarkdownMarker(selected, marker)) {
    const inner = selected.slice(len, -len);
    const next = value.slice(0, from) + inner + value.slice(to);
    return {
      value: next,
      selectionStart: from,
      selectionEnd: from + inner.length,
    };
  }
  if (from === to) {
    const next = value.slice(0, from) + marker + marker + value.slice(to);
    const caret = from + len;
    return { value: next, selectionStart: caret, selectionEnd: caret };
  }
  const next =
    value.slice(0, from) + marker + selected + marker + value.slice(to);
  if (expandedWord) {
    const caret = selectionStart + len;
    return { value: next, selectionStart: caret, selectionEnd: caret };
  }
  return {
    value: next,
    selectionStart: from + len,
    selectionEnd: to + len,
  };
}

export function applyCellMarkdownLink(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): CellEditTransform {
  const from = Math.min(selectionStart, selectionEnd);
  const to = Math.max(selectionStart, selectionEnd);
  const selected = value.slice(from, to);
  if (selected && isSafeExternalUrl(selected)) {
    const insert = `[](${selected})`;
    return {
      value: value.slice(0, from) + insert + value.slice(to),
      selectionStart: from + 1,
      selectionEnd: from + 1,
    };
  }
  if (selected) {
    const insert = `[${selected}](https://)`;
    const urlStart = from + selected.length + 3;
    return {
      value: value.slice(0, from) + insert + value.slice(to),
      selectionStart: urlStart,
      selectionEnd: urlStart + 8,
    };
  }
  const insert = '[](https://)';
  return {
    value: value.slice(0, from) + insert + value.slice(to),
    selectionStart: from + 1,
    selectionEnd: from + 1,
  };
}

export function buildTableInsertion(
  docText: string,
  from: number,
  to: number,
  rows = 2,
  cols = 2,
): TableInsertionPlan {
  const clampedFrom = Math.max(0, Math.min(docText.length, from));
  const clampedTo = Math.max(clampedFrom, Math.min(docText.length, to));
  const prefix = docText.slice(Math.max(0, clampedFrom - 2), clampedFrom);
  const suffix = docText.slice(
    clampedTo,
    Math.min(docText.length, clampedTo + 2),
  );

  const before =
    clampedFrom === 0 || prefix.endsWith('\n\n')
      ? ''
      : prefix.endsWith('\n')
        ? '\n'
        : '\n\n';
  const after = suffix.startsWith('\n\n')
    ? ''
    : suffix.startsWith('\n')
      ? '\n'
      : '\n\n';

  const tableMarkdown = serializeMarkdownTable(createEmptyTable(rows, cols));
  const insert = `${before}${tableMarkdown}${after}`;
  const tableFrom = clampedFrom + before.length;
  const tableTo = tableFrom + tableMarkdown.length;
  // Position inside the first header cell: `| ` -> offset +2
  const firstCellPos = tableFrom + 2;

  return {
    from: clampedFrom,
    to: clampedTo,
    insert,
    tableFrom,
    tableTo,
    firstCellPos,
  };
}
