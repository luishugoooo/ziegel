import { isolateHistory, redo, undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import {
  type EditorState,
  Prec,
  StateEffect,
  type TransactionSpec,
} from '@codemirror/state';
import {
  type EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { type SourceItem, scanHighlightEmbeds } from '@ziegel/shared';
import { isPlainTabEvent } from '../core/editor-tab';
import { isMac } from '../core/platform';
import { fitTextarea } from '../core/textarea';
import { type NoteContext, noteContext, previewOptions } from './note-context';
import { type NotePageLabels, renderInlineNote } from './note-markdown';
import type { MathRenderer } from './note-math';
import {
  applyCellInlineWrap,
  applyCellMarkdownLink,
  buildTableInsertion,
  cellEditableToMarkdown,
  cellMarkdownToEditable,
  clampTableCoord,
  deleteTableColumn,
  deleteTableRow,
  getTableCell,
  insertTableColumn,
  insertTableRow,
  moveTableColumn,
  moveTableRow,
  nextTableCell,
  parseTableData,
  serializeMarkdownTable,
  setTableColumnAlignment,
  type TableAlign,
  type TableCellCoord,
  type TableData,
  tableCellChange,
  tableRowCount,
  tableStructureChanges,
  verticalTableCell,
} from './note-table-model';
import { noteIdentityHeader } from './syntax/note-links';
import { displayMathNode } from './syntax/note-math-syntax';

export type TableCaretPosition = 'start' | 'end' | 'all';

export interface TableFocusTarget {
  pos: number;
  row: number;
  col: number;
  caret?: TableCaretPosition;
}

export const focusTableCell = StateEffect.define<TableFocusTarget>();

const MAX_MEASURED_TABLE_HEIGHTS = 256;
const measuredTableHeights = new Map<string, number>();

function rememberTableHeight(key: string, height: number) {
  if (height <= 0) return;
  measuredTableHeights.delete(key);
  measuredTableHeights.set(key, height);
  if (measuredTableHeights.size > MAX_MEASURED_TABLE_HEIGHTS) {
    const oldest = measuredTableHeights.keys().next();
    if (!oldest.done) measuredTableHeights.delete(oldest.value);
  }
}

export function findTableNodeRange(
  state: EditorState,
  pos: number,
): { from: number; to: number } | null {
  const clamped = Math.max(0, Math.min(state.doc.length, pos));
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (
      let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(
        clamped,
        side,
      );
      node;
      node = node.parent
    ) {
      if (node.name === 'Table') {
        return { from: node.from, to: node.to };
      }
    }
  }
  return null;
}

function findEnclosingBlockRange(
  state: EditorState,
  pos: number,
): { from: number; to: number } | null {
  const clamped = Math.max(0, Math.min(state.doc.length, pos));
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (
      let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(
        clamped,
        side,
      );
      node;
      node = node.parent
    ) {
      if (node.name === 'Table' || node.name === displayMathNode) {
        return { from: node.from, to: node.to };
      }
    }
  }
  const embeds = scanHighlightEmbeds(state.doc.toString());
  for (const embed of embeds) {
    if (embed.start <= clamped && clamped <= embed.end) {
      return { from: embed.start, to: embed.end };
    }
  }
  return null;
}

export function canInsertTable(state: EditorState) {
  return (
    !state.readOnly &&
    (!state.field(noteContext).livePreview ||
      state.facet(previewOptions).tables !== 'rendered')
  );
}

/**
 * Insert a simple 2×2 Markdown table at the current selection (or replace range)
 * and focus the first header cell.
 */
export function insertSimpleTable(
  view: EditorView,
  replaceFrom?: number,
  replaceTo?: number,
): boolean {
  const { state } = view;
  if (!canInsertTable(state)) return false;
  const markdown = state.doc.toString();
  const identity = noteIdentityHeader(markdown);

  let from = replaceFrom ?? state.selection.main.from;
  let to = replaceTo ?? state.selection.main.to;

  if (from < identity.length) {
    from = identity.length;
    to = Math.max(to, identity.length);
  }

  // If invoked inside an existing table, display math block, or highlight embed
  // without an explicit slash-command range, insert cleanly right after that block.
  if (replaceFrom === undefined && replaceTo === undefined) {
    const enclosing = findEnclosingBlockRange(state, from);
    if (enclosing) {
      from = enclosing.to;
      to = enclosing.to;
    }
  }

  const plan = buildTableInsertion(markdown, from, to, 2, 2);
  const mode = state.field(noteContext).livePreview
    ? (state.facet(previewOptions).tables ?? 'interactive')
    : 'source';
  const livePreview = mode === 'interactive';

  view.dispatch({
    changes: { from: plan.from, to: plan.to, insert: plan.insert },
    selection: {
      anchor: mode === 'source' ? plan.firstCellPos : plan.tableFrom,
    },
    effects: livePreview
      ? [
          focusTableCell.of({
            pos: plan.tableFrom,
            row: 0,
            col: 0,
            caret: 'start',
          }),
        ]
      : [],
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
    userEvent: 'input',
  });
  if (!livePreview) {
    view.focus();
  }
  return true;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(paths: readonly string[], size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const ICONS = {
  dotsHorizontal: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  dotsVertical: ['M12 5h.01', 'M12 12h.01', 'M12 19h.01'],
  plus: ['M5 12h14', 'M12 5v14'],
  alignLeft: ['M21 6H3', 'M15 12H3', 'M17 18H3'],
  alignCenter: ['M21 6H3', 'M17 12H7', 'M19 18H5'],
  alignRight: ['M21 6H3', 'M21 12H9', 'M21 18H7'],
  arrowUp: ['M12 19V5', 'm5 12 7-7 7 7'],
  arrowDown: ['M12 5v14', 'm19 12-7 7-7-7'],
  arrowLeft: ['M19 12H5', 'm12 19-7-7 7-7'],
  arrowRight: ['M5 12h14', 'm12 5 7 7-7 7'],
  trash: [
    'M3 6h18',
    'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6',
    'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
  ],
} as const;

interface TableMenuAction {
  kind: 'item' | 'separator' | 'align';
  label?: string;
  icon?: readonly string[];
  danger?: boolean;
  disabled?: boolean;
  align?: TableAlign;
  onAlign?: (align: TableAlign) => void;
  run?: () => void;
}

interface TableController {
  dom: HTMLElement;
  update(widget: TableWidget): void;
  focusCell(row: number, col: number, caret?: TableCaretPosition): boolean;
  matchesPos(pos: number): boolean;
  destroy(): void;
}

const controllersByDom = new WeakMap<HTMLElement, TableController>();
const controllersByView = new WeakMap<EditorView, Set<TableController>>();

function registerController(view: EditorView, controller: TableController) {
  let set = controllersByView.get(view);
  if (!set) {
    set = new Set();
    controllersByView.set(view, set);
  }
  set.add(controller);
}

function unregisterController(view: EditorView, controller: TableController) {
  controllersByView.get(view)?.delete(controller);
}

function isTextareaVisuallySingleLine(textarea: HTMLTextAreaElement): boolean {
  const computed = window.getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(computed.lineHeight);
  const fontSize = Number.parseFloat(computed.fontSize) || 14;
  const effectiveLineHeight = Number.isFinite(lineHeight)
    ? lineHeight
    : fontSize * 1.5;
  return textarea.clientHeight <= effectiveLineHeight * 1.75;
}

function createTableController(
  view: EditorView,
  initialWidget: TableWidget,
): TableController {
  const outer = document.createElement('div');
  outer.className = 'note-table-widget';

  const shell = document.createElement('div');
  shell.className = 'note-table-shell';

  const wrap = document.createElement('div');
  wrap.className = 'note-table-wrap';

  const colHandle = document.createElement('button');
  colHandle.type = 'button';
  colHandle.className = 'note-table-handle note-table-col-handle';
  colHandle.setAttribute('aria-label', 'Column options');
  colHandle.title = 'Column options';
  colHandle.hidden = true;
  colHandle.append(svgIcon(ICONS.dotsHorizontal, 12));

  const rowHandle = document.createElement('button');
  rowHandle.type = 'button';
  rowHandle.className = 'note-table-handle note-table-row-handle';
  rowHandle.setAttribute('aria-label', 'Row options');
  rowHandle.title = 'Row options';
  rowHandle.hidden = true;
  rowHandle.append(svgIcon(ICONS.dotsVertical, 12));

  const addColButton = document.createElement('button');
  addColButton.type = 'button';
  addColButton.className = 'note-table-edge-add note-table-add-col';
  addColButton.setAttribute('aria-label', 'Add column');
  addColButton.title = 'Add column';
  addColButton.append(svgIcon(ICONS.plus, 12));

  const addRowButton = document.createElement('button');
  addRowButton.type = 'button';
  addRowButton.className = 'note-table-edge-add note-table-add-row';
  addRowButton.setAttribute('aria-label', 'Add row');
  addRowButton.title = 'Add row';
  addRowButton.append(svgIcon(ICONS.plus, 12));

  shell.append(wrap, colHandle, rowHandle, addColButton, addRowButton);
  outer.append(shell);

  let widget = initialWidget;
  let tableData: TableData | null = parseTableData(widget.source);
  let cellElements: HTMLElement[][] = [];
  let activeCell: TableCellCoord | null = null;
  let hoveredCell: TableCellCoord | null = null;
  let activeTextarea: HTMLTextAreaElement | null = null;
  let writingLocalInput = false;
  let pendingFocus: {
    coord: TableCellCoord;
    caret: TableCaretPosition;
  } | null = null;
  let lastHeight = 0;
  let openMenu: {
    kind: 'col' | 'row' | 'cell';
    row: number;
    col: number;
    dom: HTMLElement;
    cleanup: () => void;
  } | null = null;

  function currentRange(): { from: number; to: number } | null {
    if (!outer.isConnected) return null;
    try {
      const pos = view.posAtDOM(outer);
      return findTableNodeRange(view.state, pos);
    } catch {
      return null;
    }
  }

  function currentIndent(from: number): string {
    const line = view.state.doc.lineAt(from);
    const prefix = view.state.sliceDoc(line.from, from);
    return /^[ \t]*$/.test(prefix) ? prefix : '';
  }

  function requestMeasureIfResized() {
    if (activeTextarea) fitTextarea(activeTextarea);
    const nextHeight = outer.offsetHeight;
    if (nextHeight > 0 && nextHeight !== lastHeight) {
      lastHeight = nextHeight;
      rememberTableHeight(`table:${widget.source}`, nextHeight);
      view.requestMeasure();
    }
  }

  function clearMenuHighlight() {
    for (const row of cellElements) {
      for (const cell of row) {
        cell.classList.remove('is-menu-target');
      }
    }
    colHandle.classList.remove('is-open');
    rowHandle.classList.remove('is-open');
  }

  function closeMenu() {
    if (!openMenu) return;
    const menu = openMenu;
    openMenu = null;
    menu.cleanup();
    menu.dom.remove();
    clearMenuHighlight();
  }

  function updateHandlePositions() {
    if (widget.readOnly || !tableData) {
      colHandle.hidden = true;
      rowHandle.hidden = true;
      return;
    }
    const ref = openMenu
      ? { row: openMenu.row, col: openMenu.col }
      : (hoveredCell ?? activeCell);
    if (!ref) {
      colHandle.hidden = true;
      rowHandle.hidden = true;
      return;
    }
    const headerCell = cellElements[0]?.[ref.col];
    const rowFirstCell = cellElements[ref.row]?.[0];
    if (!headerCell || !rowFirstCell) {
      colHandle.hidden = true;
      rowHandle.hidden = true;
      return;
    }
    const shellRect = shell.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    if (shellRect.width === 0 || shellRect.height === 0) return;

    const headerRect = headerCell.getBoundingClientRect();
    const minColX = wrapRect.left - shellRect.left + 12;
    const maxColX = wrapRect.right - shellRect.left - 12;
    const colCenterX = Math.max(
      minColX,
      Math.min(
        maxColX,
        headerRect.left + headerRect.width / 2 - shellRect.left,
      ),
    );
    colHandle.style.left = `${colCenterX}px`;
    colHandle.hidden = false;

    const rowRect = rowFirstCell.getBoundingClientRect();
    const rowCenterY = rowRect.top + rowRect.height / 2 - shellRect.top;
    rowHandle.style.top = `${rowCenterY}px`;
    rowHandle.hidden = false;
  }

  function renderCellContent(cellEl: HTMLElement, text: string) {
    let viewEl = cellEl.querySelector<HTMLElement>(
      ':scope > .note-table-cell-view',
    );
    if (!viewEl) {
      viewEl = document.createElement('div');
      viewEl.className = 'note-table-cell-view';
      cellEl.append(viewEl);
    }
    viewEl.innerHTML = text
      ? renderInlineNote(
          text,
          widget.sources,
          widget.noteLinks,
          widget.pageLabels,
          undefined,
          widget.renderMath,
        )
      : '';
  }

  function buildTableDOM() {
    outer.dataset.readonly = String(widget.readOnly);
    addColButton.hidden = widget.readOnly;
    addRowButton.hidden = widget.readOnly;

    if (!tableData) {
      cellElements = [];
      wrap.textContent = widget.source;
      colHandle.hidden = true;
      rowHandle.hidden = true;
      return;
    }

    const tableEl = document.createElement('table');
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    const nextCells: HTMLElement[][] = [];

    const headerEls: HTMLElement[] = [];
    tableData.headers.forEach((cellText, colIndex) => {
      const th = document.createElement('th');
      const align = tableData?.alignments[colIndex];
      if (align) th.style.textAlign = align;
      th.dataset.row = '0';
      th.dataset.col = String(colIndex);
      renderCellContent(th, cellText);
      headerRow.append(th);
      headerEls.push(th);
    });
    nextCells.push(headerEls);
    thead.append(headerRow);
    tableEl.append(thead);

    const tbody = document.createElement('tbody');
    tableData.rows.forEach((row, bodyIndex) => {
      const rowIndex = bodyIndex + 1;
      const tr = document.createElement('tr');
      const rowEls: HTMLElement[] = [];
      row.forEach((cellText, colIndex) => {
        const td = document.createElement('td');
        const align = tableData?.alignments[colIndex];
        if (align) td.style.textAlign = align;
        td.dataset.row = String(rowIndex);
        td.dataset.col = String(colIndex);
        renderCellContent(td, cellText);
        tr.append(td);
        rowEls.push(td);
      });
      nextCells.push(rowEls);
      tbody.append(tr);
    });
    tableEl.append(tbody);

    cellElements = nextCells;
    wrap.replaceChildren(tableEl);
  }

  function applyTableUpdate(
    nextTable: TableData,
    options?: {
      isolate?: boolean;
      nextFocus?: { coord: TableCellCoord; caret: TableCaretPosition } | null;
      userEvent?: string;
    },
  ): boolean {
    const range = currentRange();
    if (!range || widget.readOnly) return false;
    const indent = currentIndent(range.from);
    const nextSource = serializeMarkdownTable(nextTable, indent);
    const currentSource = view.state.sliceDoc(range.from, range.to);
    if (nextSource === currentSource) {
      if (options?.nextFocus) {
        startEditing(
          options.nextFocus.coord.row,
          options.nextFocus.coord.col,
          options.nextFocus.caret,
        );
      }
      return false;
    }

    const spec: TransactionSpec = {
      changes: tableStructureChanges(currentSource, nextSource, range.from),
      userEvent: options?.userEvent ?? 'input',
    };
    if (options?.isolate) {
      spec.annotations = isolateHistory.of('full');
    }

    if (options?.nextFocus) {
      pendingFocus = options.nextFocus;
    }

    view.dispatch(spec);

    // If pendingFocus wasn't consumed synchronously by updateDOM, apply it now.
    if (pendingFocus) {
      const target = pendingFocus;
      pendingFocus = null;
      startEditing(target.coord.row, target.coord.col, target.caret);
    }
    return true;
  }

  function deleteWholeTable() {
    closeMenu();
    const range = currentRange();
    if (!range || widget.readOnly) return;
    stopEditing(false);
    const doc = view.state.doc;
    let from = range.from;
    let to = range.to;
    // Remove a single trailing newline if present so deleting a table doesn't leave excess gaps
    if (to < doc.length && doc.sliceString(to, to + 1) === '\n') {
      to += 1;
    } else if (from > 0 && doc.sliceString(from - 1, from) === '\n') {
      from -= 1;
    }
    view.dispatch({
      changes: { from, to, insert: '' },
      selection: { anchor: from },
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
      userEvent: 'delete',
    });
    view.focus();
  }

  function commitActiveCell(): boolean {
    if (!activeCell || !activeTextarea || !tableData || widget.readOnly) {
      return false;
    }
    const nextMarkdown = cellEditableToMarkdown(activeTextarea.value);
    const currentMarkdown = getTableCell(
      tableData,
      activeCell.row,
      activeCell.col,
    );
    if (nextMarkdown === currentMarkdown) return false;
    const range = currentRange();
    if (!range) return false;
    const changes = tableCellChange(
      view.state.sliceDoc(range.from, range.to),
      range.from,
      activeCell,
      nextMarkdown,
    );
    if (!changes) return false;
    writingLocalInput = true;
    try {
      view.dispatch({ changes, userEvent: 'input.type' });
    } finally {
      writingLocalInput = false;
    }
    return true;
  }

  function stopEditing(commit = true) {
    if (commit) commitActiveCell();
    if (!activeCell) return;
    const { row, col } = activeCell;
    const cellEl = cellElements[row]?.[col];
    activeCell = null;
    const textarea = activeTextarea;
    activeTextarea = null;
    if (textarea) textarea.remove();
    if (cellEl) {
      cellEl.classList.remove('is-editing');
      const viewEl = cellEl.querySelector<HTMLElement>(
        ':scope > .note-table-cell-view',
      );
      if (viewEl) viewEl.hidden = false;
      if (tableData) {
        renderCellContent(cellEl, getTableCell(tableData, row, col));
      }
    }
    outer.classList.remove('is-active');
    updateHandlePositions();
    requestMeasureIfResized();
  }

  function exitTable(side: 'before' | 'after', ensureNewlineAfter = false) {
    closeMenu();
    const range = currentRange();
    stopEditing(true);
    if (!range) {
      view.focus();
      return;
    }
    const doc = view.state.doc;
    if (side === 'before') {
      const anchor =
        range.from > 0 && doc.sliceString(range.from - 1, range.from) === '\n'
          ? range.from - 1
          : range.from;
      view.dispatch({
        selection: { anchor },
        scrollIntoView: true,
      });
      view.focus();
      return;
    }
    if (ensureNewlineAfter && range.to >= doc.length) {
      view.dispatch({
        changes: { from: range.to, to: range.to, insert: '\n\n' },
        selection: { anchor: range.to + 2 },
        scrollIntoView: true,
        userEvent: 'input',
      });
      view.focus();
      return;
    }
    const anchor =
      range.to < doc.length && doc.sliceString(range.to, range.to + 1) === '\n'
        ? range.to + 1
        : range.to;
    view.dispatch({
      selection: { anchor },
      scrollIntoView: true,
    });
    view.focus();
  }

  function applyTextareaTransform(
    textarea: HTMLTextAreaElement,
    transform: (
      value: string,
      start: number,
      end: number,
    ) => { value: string; selectionStart: number; selectionEnd: number },
  ) {
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    const next = transform(textarea.value, start, end);
    textarea.value = next.value;
    textarea.setSelectionRange(next.selectionStart, next.selectionEnd);
    commitActiveCell();
    requestMeasureIfResized();
  }

  function handleCellKeyDown(event: KeyboardEvent) {
    if (event.isComposing || !activeCell || !activeTextarea || !tableData) {
      return;
    }
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const key = event.key.toLowerCase();

    // Undo / Redo delegate cleanly to CodeMirror's unified history stack
    if (mod && !event.altKey) {
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        undo(view);
        return;
      }
      if (
        (key === 'z' && event.shiftKey) ||
        (!isMac && key === 'y' && !event.shiftKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        redo(view);
        return;
      }
      // Inline Markdown formatting shortcuts matching note-formatting.ts
      if (key === 'b' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyTextareaTransform(activeTextarea, (v, s, e) =>
          applyCellInlineWrap(v, s, e, '**'),
        );
        return;
      }
      if (key === 'i' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyTextareaTransform(activeTextarea, (v, s, e) =>
          applyCellInlineWrap(v, s, e, '*'),
        );
        return;
      }
      if (key === 'x' && event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyTextareaTransform(activeTextarea, (v, s, e) =>
          applyCellInlineWrap(v, s, e, '~~'),
        );
        return;
      }
      if ((key === 'e' || event.key === '`') && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyTextareaTransform(activeTextarea, (v, s, e) =>
          applyCellInlineWrap(v, s, e, '`'),
        );
        return;
      }
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyTextareaTransform(activeTextarea, applyCellMarkdownLink);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        exitTable('after', true);
        return;
      }
      // Allow Mod+S, Mod+Shift+E, Mod+Shift+B, Mod+P, Mod+Shift+P, Mod+F, Mod+A/C/V/X etc. to work natively
      return;
    }

    if (event.altKey) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (openMenu) {
        closeMenu();
        activeTextarea.focus();
      } else {
        exitTable('after', false);
      }
      return;
    }

    if (
      event.key === 'ContextMenu' ||
      (event.shiftKey && event.key === 'F10')
    ) {
      event.preventDefault();
      event.stopPropagation();
      const rect = activeTextarea.getBoundingClientRect();
      hoveredCell = activeCell;
      openCellContextMenu(activeCell.row, activeCell.col, {
        x: rect.left,
        y: rect.bottom,
      });
      return;
    }
    if (isPlainTabEvent(event)) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = nextTableCell(
        tableData,
        activeCell,
        event.shiftKey ? -1 : 1,
        !event.shiftKey,
      );
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'end');
      } else if (nav.kind === 'append-row') {
        const result = insertTableRow(tableData, nav.coord.row, nav.coord.col);
        applyTableUpdate(result.table, {
          isolate: true,
          nextFocus: { coord: result.focus, caret: 'start' },
        });
      } else if (nav.kind === 'exit-before') {
        exitTable('before');
      } else {
        exitTable('after');
      }
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = verticalTableCell(tableData, activeCell, 1, true);
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'end');
      } else if (nav.kind === 'append-row') {
        const result = insertTableRow(tableData, nav.coord.row, nav.coord.col);
        applyTableUpdate(result.table, {
          isolate: true,
          nextFocus: { coord: result.focus, caret: 'start' },
        });
      }
      return;
    }

    if (event.shiftKey) return;

    const selStart = activeTextarea.selectionStart ?? 0;
    const selEnd = activeTextarea.selectionEnd ?? selStart;
    const collapsed = selStart === selEnd;

    if (event.key === 'ArrowLeft' && collapsed && selStart === 0) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = nextTableCell(tableData, activeCell, -1, false);
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'end');
      } else {
        exitTable('before');
      }
      return;
    }

    if (
      event.key === 'ArrowRight' &&
      collapsed &&
      selEnd === activeTextarea.value.length
    ) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = nextTableCell(tableData, activeCell, 1, false);
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'start');
      } else {
        exitTable('after');
      }
      return;
    }

    if (
      event.key === 'ArrowUp' &&
      collapsed &&
      (selStart === 0 ||
        (!activeTextarea.value.slice(0, selStart).includes('\n') &&
          isTextareaVisuallySingleLine(activeTextarea)))
    ) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = verticalTableCell(tableData, activeCell, -1, false);
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'end');
      } else {
        exitTable('before');
      }
      return;
    }

    if (
      event.key === 'ArrowDown' &&
      collapsed &&
      (selEnd === activeTextarea.value.length ||
        (!activeTextarea.value.slice(selEnd).includes('\n') &&
          isTextareaVisuallySingleLine(activeTextarea)))
    ) {
      event.preventDefault();
      event.stopPropagation();
      commitActiveCell();
      const nav = verticalTableCell(tableData, activeCell, 1, false);
      if (nav.kind === 'cell') {
        startEditing(nav.coord.row, nav.coord.col, 'start');
      } else {
        exitTable('after');
      }
    }
  }

  function startEditing(
    row: number,
    col: number,
    caret: TableCaretPosition = 'end',
  ): boolean {
    if (widget.readOnly || !tableData) return false;
    const clamped = clampTableCoord(tableData, { row, col });
    const cellEl = cellElements[clamped.row]?.[clamped.col];
    if (!cellEl) return false;

    closeMenu();

    if (
      activeCell &&
      activeCell.row === clamped.row &&
      activeCell.col === clamped.col &&
      activeTextarea
    ) {
      activeTextarea.focus({ preventScroll: true });
      const len = activeTextarea.value.length;
      if (caret === 'start') activeTextarea.setSelectionRange(0, 0);
      else if (caret === 'all') activeTextarea.setSelectionRange(0, len);
      else activeTextarea.setSelectionRange(len, len);
      return true;
    }

    if (activeCell) stopEditing(true);

    activeCell = clamped;
    hoveredCell = clamped;
    outer.classList.add('is-active');
    cellEl.classList.add('is-editing');
    const viewEl = cellEl.querySelector<HTMLElement>(
      ':scope > .note-table-cell-view',
    );
    if (viewEl) viewEl.hidden = true;

    const textarea = document.createElement('textarea');
    textarea.className = 'note-table-cell-input';
    textarea.rows = 1;
    textarea.spellcheck = true;
    textarea.setAttribute(
      'aria-label',
      clamped.row === 0
        ? `Header column ${clamped.col + 1}`
        : `Row ${clamped.row}, column ${clamped.col + 1}`,
    );
    textarea.value = cellMarkdownToEditable(
      getTableCell(tableData, clamped.row, clamped.col),
    );
    textarea.addEventListener('input', () => {
      commitActiveCell();
      requestMeasureIfResized();
    });
    textarea.addEventListener('keydown', handleCellKeyDown);
    textarea.addEventListener('blur', () => {
      if (activeTextarea !== textarea) return;
      stopEditing(true);
    });

    activeTextarea = textarea;
    cellEl.append(textarea);
    textarea.focus({ preventScroll: true });
    const len = textarea.value.length;
    if (caret === 'start') textarea.setSelectionRange(0, 0);
    else if (caret === 'all') textarea.setSelectionRange(0, len);
    else textarea.setSelectionRange(len, len);
    cellEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateHandlePositions();
    requestMeasureIfResized();
    return true;
  }

  function showMenu(
    kind: 'col' | 'row' | 'cell',
    row: number,
    col: number,
    anchor: { x: number; y: number },
    items: readonly TableMenuAction[],
  ) {
    closeMenu();
    if (widget.readOnly || !tableData) return;

    const menuDom = document.createElement('div');
    menuDom.className = 'note-table-menu ziegel-pop-in';
    menuDom.setAttribute('role', 'menu');
    menuDom.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    for (const item of items) {
      if (item.kind === 'separator') {
        const sep = document.createElement('div');
        sep.className = 'note-table-menu-sep';
        menuDom.append(sep);
        continue;
      }
      if (item.kind === 'align') {
        const bar = document.createElement('div');
        bar.className = 'note-table-align-row';
        const choices: {
          value: Exclude<TableAlign, null>;
          label: string;
          icon: readonly string[];
        }[] = [
          { value: 'left', label: 'Align left', icon: ICONS.alignLeft },
          { value: 'center', label: 'Align center', icon: ICONS.alignCenter },
          { value: 'right', label: 'Align right', icon: ICONS.alignRight },
        ];
        for (const choice of choices) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'note-table-align-btn';
          const isActive =
            item.align === choice.value ||
            (choice.value === 'left' && item.align === null);
          if (isActive) btn.dataset.active = 'true';
          btn.setAttribute('aria-label', choice.label);
          btn.setAttribute('role', 'menuitemradio');
          btn.setAttribute('aria-checked', String(isActive));
          btn.title = choice.label;
          btn.append(svgIcon(choice.icon, 14));
          btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const nextAlign: TableAlign =
              item.align === choice.value ? null : choice.value;
            closeMenu();
            item.onAlign?.(nextAlign);
          });
          bar.append(btn);
        }
        menuDom.append(bar);
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.className = item.danger
        ? 'note-table-menu-item is-danger'
        : 'note-table-menu-item';
      if (item.disabled) btn.disabled = true;
      if (item.icon) btn.append(svgIcon(item.icon, 14));
      const label = document.createElement('span');
      label.textContent = item.label ?? '';
      btn.append(label);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (item.disabled) return;
        closeMenu();
        item.run?.();
      });
      menuDom.append(btn);
    }

    document.body.append(menuDom);
    const rect = menuDom.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(window.innerWidth - rect.width - margin, anchor.x),
    );
    const top = Math.max(
      margin,
      Math.min(window.innerHeight - rect.height - margin, anchor.y),
    );
    menuDom.style.left = `${left}px`;
    menuDom.style.top = `${top}px`;

    // Highlight targeted column or row
    if (kind === 'col') {
      colHandle.classList.add('is-open');
      for (const r of cellElements) {
        r[col]?.classList.add('is-menu-target');
      }
    } else if (kind === 'row') {
      rowHandle.classList.add('is-open');
      for (const cell of cellElements[row] ?? []) {
        cell.classList.add('is-menu-target');
      }
    }

    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        (menuDom.contains(event.target) ||
          colHandle.contains(event.target) ||
          rowHandle.contains(event.target))
      ) {
        return;
      }
      closeMenu();
    };
    const buttons = Array.from(
      menuDom.querySelectorAll<HTMLButtonElement>('button:enabled'),
    );
    for (const button of buttons) button.tabIndex = -1;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        event.stopPropagation();
        closeMenu();
        if (kind === 'cell') startEditing(row, col, 'end');
        else (kind === 'col' ? colHandle : rowHandle).focus();
        return;
      }
      const index =
        document.activeElement instanceof HTMLButtonElement
          ? buttons.indexOf(document.activeElement)
          : -1;
      const next = {
        ArrowDown: index + 1,
        ArrowRight: index + 1,
        ArrowUp: index - 1,
        ArrowLeft: index - 1,
        Home: 0,
        End: buttons.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      buttons[(next + buttons.length) % buttons.length]?.focus();
    };
    const onDismiss = () => closeMenu();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    view.scrollDOM.addEventListener('scroll', onDismiss, { passive: true });
    window.addEventListener('resize', onDismiss, { passive: true });
    window.addEventListener('blur', onDismiss);

    openMenu = {
      kind,
      row,
      col,
      dom: menuDom,
      cleanup: () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        view.scrollDOM.removeEventListener('scroll', onDismiss);
        window.removeEventListener('resize', onDismiss);
        window.removeEventListener('blur', onDismiss);
      },
    };
    buttons[0]?.focus({ preventScroll: true });
    updateHandlePositions();
  }

  function runStructural(
    mutate: (
      current: TableData,
    ) => { table: TableData; focus: TableCellCoord } | null,
  ) {
    if (!tableData || widget.readOnly) return;
    commitActiveCell();
    const result = mutate(tableData);
    if (!result) return;
    applyTableUpdate(result.table, {
      isolate: true,
      nextFocus: { coord: result.focus, caret: 'start' },
    });
  }

  function openColumnMenu(col: number, anchor: { x: number; y: number }) {
    if (!tableData) return;
    const cols = tableData.headers.length;
    const targetRow = activeCell?.row ?? 0;
    const currentAlign = tableData.alignments[col] ?? null;
    showMenu('col', targetRow, col, anchor, [
      {
        kind: 'align',
        align: currentAlign,
        onAlign: (align) => {
          if (!tableData) return;
          commitActiveCell();
          const next = setTableColumnAlignment(tableData, col, align);
          applyTableUpdate(next, {
            isolate: true,
            nextFocus: activeCell ? { coord: activeCell, caret: 'end' } : null,
          });
        },
      },
      { kind: 'separator' },
      {
        kind: 'item',
        label: 'Insert column left',
        icon: ICONS.plus,
        run: () => runStructural((t) => insertTableColumn(t, col, targetRow)),
      },
      {
        kind: 'item',
        label: 'Insert column right',
        icon: ICONS.plus,
        run: () =>
          runStructural((t) => insertTableColumn(t, col + 1, targetRow)),
      },
      {
        kind: 'item',
        label: 'Move column left',
        icon: ICONS.arrowLeft,
        disabled: col <= 0,
        run: () => runStructural((t) => moveTableColumn(t, col, -1, targetRow)),
      },
      {
        kind: 'item',
        label: 'Move column right',
        icon: ICONS.arrowRight,
        disabled: col >= cols - 1,
        run: () => runStructural((t) => moveTableColumn(t, col, 1, targetRow)),
      },
      { kind: 'separator' },
      {
        kind: 'item',
        label: 'Delete column',
        icon: ICONS.trash,
        danger: true,
        disabled: cols <= 1,
        run: () => runStructural((t) => deleteTableColumn(t, col, targetRow)),
      },
    ]);
  }

  function openRowMenu(row: number, anchor: { x: number; y: number }) {
    if (!tableData) return;
    const totalRows = tableRowCount(tableData);
    const targetCol = activeCell?.col ?? 0;
    const isHeader = row === 0;
    const items: TableMenuAction[] = [];
    if (!isHeader) {
      items.push({
        kind: 'item',
        label: 'Insert row above',
        icon: ICONS.plus,
        run: () => runStructural((t) => insertTableRow(t, row, targetCol)),
      });
    }
    items.push({
      kind: 'item',
      label: 'Insert row below',
      icon: ICONS.plus,
      run: () => runStructural((t) => insertTableRow(t, row + 1, targetCol)),
    });
    if (!isHeader) {
      items.push(
        {
          kind: 'item',
          label: 'Move row up',
          icon: ICONS.arrowUp,
          disabled: row <= 1,
          run: () => runStructural((t) => moveTableRow(t, row, -1, targetCol)),
        },
        {
          kind: 'item',
          label: 'Move row down',
          icon: ICONS.arrowDown,
          disabled: row >= totalRows - 1,
          run: () => runStructural((t) => moveTableRow(t, row, 1, targetCol)),
        },
      );
    }
    items.push({ kind: 'separator' });
    if (!isHeader) {
      items.push({
        kind: 'item',
        label: 'Delete row',
        icon: ICONS.trash,
        danger: true,
        run: () => runStructural((t) => deleteTableRow(t, row, targetCol)),
      });
    }
    items.push({
      kind: 'item',
      label: 'Delete table',
      icon: ICONS.trash,
      danger: true,
      run: deleteWholeTable,
    });
    showMenu('row', row, targetCol, anchor, items);
  }

  function openCellContextMenu(
    row: number,
    col: number,
    anchor: { x: number; y: number },
  ) {
    if (!tableData) return;
    const cols = tableData.headers.length;
    const isHeader = row === 0;
    const currentAlign = tableData.alignments[col] ?? null;
    const items: TableMenuAction[] = [
      {
        kind: 'align',
        align: currentAlign,
        onAlign: (align) => {
          if (!tableData) return;
          commitActiveCell();
          const next = setTableColumnAlignment(tableData, col, align);
          applyTableUpdate(next, {
            isolate: true,
            nextFocus: { coord: { row, col }, caret: 'end' },
          });
        },
      },
      { kind: 'separator' },
      ...(!isHeader
        ? [
            {
              kind: 'item' as const,
              label: 'Insert row above',
              icon: ICONS.plus,
              run: () => runStructural((t) => insertTableRow(t, row, col)),
            },
          ]
        : []),
      {
        kind: 'item',
        label: 'Insert row below',
        icon: ICONS.plus,
        run: () => runStructural((t) => insertTableRow(t, row + 1, col)),
      },
      {
        kind: 'item',
        label: 'Insert column left',
        icon: ICONS.plus,
        run: () => runStructural((t) => insertTableColumn(t, col, row)),
      },
      {
        kind: 'item',
        label: 'Insert column right',
        icon: ICONS.plus,
        run: () => runStructural((t) => insertTableColumn(t, col + 1, row)),
      },
      { kind: 'separator' },
      ...(!isHeader
        ? [
            {
              kind: 'item' as const,
              label: 'Delete row',
              icon: ICONS.trash,
              danger: true,
              run: () => runStructural((t) => deleteTableRow(t, row, col)),
            },
          ]
        : []),
      {
        kind: 'item',
        label: 'Delete column',
        icon: ICONS.trash,
        danger: true,
        disabled: cols <= 1,
        run: () => runStructural((t) => deleteTableColumn(t, col, row)),
      },
      {
        kind: 'item',
        label: 'Delete table',
        icon: ICONS.trash,
        danger: true,
        run: deleteWholeTable,
      },
    ];
    showMenu('cell', row, col, anchor, items);
  }

  // Event listeners on the table shell
  wrap.addEventListener('pointermove', (event) => {
    if (widget.readOnly || !(event.target instanceof Element)) return;
    const cell = event.target.closest<HTMLElement>(
      'th[data-row], td[data-row]',
    );
    if (!cell) return;
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    if (
      !Number.isFinite(row) ||
      !Number.isFinite(col) ||
      (hoveredCell?.row === row && hoveredCell?.col === col)
    ) {
      return;
    }
    hoveredCell = { row, col };
    updateHandlePositions();
  });

  shell.addEventListener('pointerleave', () => {
    if (openMenu) return;
    hoveredCell = null;
    updateHandlePositions();
  });

  wrap.addEventListener(
    'scroll',
    () => {
      updateHandlePositions();
    },
    { passive: true },
  );

  function editCellAt(event: MouseEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('.note-table-cell-input')) return;
    if (
      event.target.closest(
        'a, button, [data-ziegel], [data-source], [data-external], [data-note-path]',
      )
    ) {
      return;
    }
    const cell = event.target.closest<HTMLElement>(
      'th[data-row], td[data-row]',
    );
    if (!cell || widget.readOnly) return;
    event.preventDefault();
    event.stopPropagation();
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    if (Number.isFinite(row) && Number.isFinite(col)) {
      startEditing(row, col, 'end');
    }
  }
  wrap.addEventListener('mousedown', editCellAt);
  wrap.addEventListener('click', (event) => {
    if (event.detail === 0) editCellAt(event);
  });

  wrap.addEventListener('contextmenu', (event) => {
    if (widget.readOnly || !(event.target instanceof Element)) return;
    const cell = event.target.closest<HTMLElement>(
      'th[data-row], td[data-row]',
    );
    if (!cell) return;
    event.preventDefault();
    event.stopPropagation();
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    if (Number.isFinite(row) && Number.isFinite(col)) {
      hoveredCell = { row, col };
      openCellContextMenu(row, col, { x: event.clientX, y: event.clientY });
    }
  });

  for (const btn of [colHandle, rowHandle, addColButton, addRowButton]) {
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  }

  colHandle.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const targetCol =
      openMenu?.kind === 'col'
        ? openMenu.col
        : (hoveredCell ?? activeCell)?.col;
    if (targetCol === undefined) return;
    if (openMenu?.kind === 'col' && openMenu.col === targetCol) {
      closeMenu();
      return;
    }
    const rect = colHandle.getBoundingClientRect();
    openColumnMenu(targetCol, { x: rect.left, y: rect.bottom + 4 });
  });

  rowHandle.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const targetRow =
      openMenu?.kind === 'row'
        ? openMenu.row
        : (hoveredCell ?? activeCell)?.row;
    if (targetRow === undefined) return;
    if (openMenu?.kind === 'row' && openMenu.row === targetRow) {
      closeMenu();
      return;
    }
    const rect = rowHandle.getBoundingClientRect();
    openRowMenu(targetRow, { x: rect.right + 4, y: rect.top });
  });

  addColButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!tableData || widget.readOnly) return;
    const colCount = tableData.headers.length;
    const targetRow = activeCell?.row ?? 0;
    runStructural((t) => insertTableColumn(t, colCount, targetRow));
  });

  addRowButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!tableData || widget.readOnly) return;
    const totalRows = tableRowCount(tableData);
    runStructural((t) => insertTableRow(t, totalRows, 0));
  });

  buildTableDOM();

  const controller: TableController = {
    dom: outer,
    update(nextWidget: TableWidget) {
      widget = nextWidget;
      const nextParsed = parseTableData(widget.source);
      tableData = nextParsed;

      if (writingLocalInput && activeCell && activeTextarea && nextParsed) {
        // Keep the active textarea DOM intact so local typing never drops focus or spaces
        requestMeasureIfResized();
        return;
      }

      const prevActive = activeCell;
      const prevCaret = activeTextarea
        ? {
            start: activeTextarea.selectionStart ?? 0,
            end: activeTextarea.selectionEnd ?? 0,
          }
        : null;
      const focusTarget = pendingFocus;
      pendingFocus = null;

      // Detach active editor cleanly before rebuilding cells
      activeCell = null;
      activeTextarea?.remove();
      activeTextarea = null;
      outer.classList.remove('is-active');

      buildTableDOM();

      if (widget.readOnly) {
        closeMenu();
      } else if (focusTarget && nextParsed) {
        startEditing(
          focusTarget.coord.row,
          focusTarget.coord.col,
          focusTarget.caret,
        );
      } else if (prevActive && nextParsed) {
        const clamped = clampTableCoord(nextParsed, prevActive);
        if (
          startEditing(clamped.row, clamped.col, 'end') &&
          prevCaret &&
          activeTextarea
        ) {
          const ta: HTMLTextAreaElement = activeTextarea;
          const len = ta.value.length;
          ta.setSelectionRange(
            Math.min(len, prevCaret.start),
            Math.min(len, prevCaret.end),
          );
        }
      }

      updateHandlePositions();
      requestMeasureIfResized();
    },
    focusCell(row: number, col: number, caret: TableCaretPosition = 'start') {
      return startEditing(row, col, caret);
    },
    matchesPos(pos: number) {
      const range = currentRange();
      return Boolean(range && range.from <= pos && pos <= range.to);
    },
    destroy() {
      const wasFocused = Boolean(
        activeTextarea && document.activeElement === activeTextarea,
      );
      closeMenu();
      rememberTableHeight(`table:${widget.source}`, outer.offsetHeight);
      unregisterController(view, controller);
      if (wasFocused && view.dom.isConnected) {
        queueMicrotask(() => {
          if (
            view.dom.isConnected &&
            (!document.activeElement ||
              document.activeElement === document.body)
          ) {
            view.focus();
          }
        });
      }
    },
  };

  controllersByDom.set(outer, controller);
  registerController(view, controller);
  return controller;
}

export class TableWidget extends WidgetType {
  readonly hasNoteLinks: boolean;
  readonly hasSourceRefs: boolean;

  constructor(
    readonly source: string,
    readonly sources: SourceItem[],
    readonly noteLinks: NoteContext['noteLinks'],
    readonly pageLabels: NotePageLabels | undefined,
    readonly readOnly = false,
    readonly renderMath?: MathRenderer,
  ) {
    super();
    this.hasNoteLinks = source.includes('[[');
    this.hasSourceRefs = source.includes('@') || source.includes('ziegel://');
  }

  override get estimatedHeight(): number {
    return measuredTableHeights.get(`table:${this.source}`) ?? -1;
  }

  eq(widget: TableWidget) {
    if (widget.source !== this.source) return false;
    if (
      widget.readOnly !== this.readOnly ||
      widget.renderMath !== this.renderMath
    )
      return false;
    if (this.hasNoteLinks && widget.noteLinks !== this.noteLinks) return false;
    if (
      this.hasSourceRefs &&
      (widget.sources !== this.sources || widget.pageLabels !== this.pageLabels)
    ) {
      return false;
    }
    return true;
  }

  ignoreEvent() {
    return true;
  }

  updateDOM(dom: HTMLElement, _view: EditorView) {
    const controller = controllersByDom.get(dom);
    if (!controller) return false;
    controller.update(this);
    return true;
  }

  destroy(dom: HTMLElement) {
    controllersByDom.get(dom)?.destroy();
    controllersByDom.delete(dom);
  }

  toDOM(view: EditorView) {
    return createTableController(view, this).dom;
  }
}

const tableFocusPlugin = ViewPlugin.fromClass(
  class {
    private rafId: number | undefined;

    constructor(private readonly view: EditorView) {}

    update(update: ViewUpdate) {
      let target: TableFocusTarget | undefined;
      for (const tr of update.transactions) {
        for (const effect of tr.effects) {
          if (effect.is(focusTableCell)) target = effect.value;
        }
      }
      if (!target) return;
      const focusTarget = target;
      const tryFocus = () => {
        const controllers = controllersByView.get(this.view);
        if (!controllers) return false;
        for (const controller of controllers) {
          if (controller.matchesPos(focusTarget.pos)) {
            return controller.focusCell(
              focusTarget.row,
              focusTarget.col,
              focusTarget.caret ?? 'start',
            );
          }
        }
        return false;
      };
      // Focus immediately if mounted, and once more on the next animation frame
      // if focus was stolen back (e.g. by a closing Command Palette dialog).
      const focused = tryFocus();
      if (typeof requestAnimationFrame === 'function') {
        if (this.rafId !== undefined) cancelAnimationFrame(this.rafId);
        this.rafId = requestAnimationFrame(() => {
          this.rafId = undefined;
          if (!focused || !this.view.dom.contains(document.activeElement)) {
            tryFocus();
          }
        });
      }
    }

    destroy() {
      if (
        this.rafId !== undefined &&
        typeof cancelAnimationFrame === 'function'
      ) {
        cancelAnimationFrame(this.rafId);
      }
    }
  },
);

export function enterAdjacentTable(
  view: EditorView,
  direction: 'down' | 'up',
): boolean {
  const { state } = view;
  if (
    state.readOnly ||
    (state.facet(previewOptions).tables ?? 'interactive') !== 'interactive' ||
    !state.field(noteContext).livePreview
  )
    return false;
  const sel = state.selection.main;
  if (!sel.empty) return false;

  const line = state.doc.lineAt(sel.head);

  // If the current logical line is wrapped across multiple visual lines and the
  // vertical move stays on the same logical line, let CodeMirror handle it.
  if (typeof view.moveVertically === 'function') {
    const moved = view.moveVertically(sel, direction === 'down');
    if (
      moved.head !== sel.head &&
      state.doc.lineAt(moved.head).number === line.number
    ) {
      return false;
    }
  }

  let range: { from: number; to: number } | null = null;
  if (direction === 'down') {
    const atBoundary = findTableNodeRange(state, sel.head);
    if (atBoundary && sel.head === atBoundary.from) {
      range = atBoundary;
    } else if (line.number < state.doc.lines) {
      const nextLine = state.doc.line(line.number + 1);
      const nextTable = findTableNodeRange(state, nextLine.from);
      if (
        nextTable &&
        state.doc.lineAt(nextTable.from).number === nextLine.number
      ) {
        range = nextTable;
      }
    }
    if (!range || !parseTableData(state.sliceDoc(range.from, range.to))) {
      return false;
    }
    view.dispatch({
      effects: focusTableCell.of({
        pos: range.from,
        row: 0,
        col: 0,
        caret: 'start',
      }),
    });
    return true;
  }

  // direction === 'up'
  const atBoundary = findTableNodeRange(state, sel.head);
  if (atBoundary && sel.head === atBoundary.to) {
    range = atBoundary;
  } else if (line.number > 1) {
    const prevLine = state.doc.line(line.number - 1);
    const prevTable = findTableNodeRange(state, prevLine.to);
    if (
      prevTable &&
      state.doc.lineAt(prevTable.to).number === prevLine.number
    ) {
      range = prevTable;
    }
  }
  if (!range) return false;
  const parsed = parseTableData(state.sliceDoc(range.from, range.to));
  if (!parsed) return false;
  const lastRow = Math.max(0, tableRowCount(parsed) - 1);
  view.dispatch({
    effects: focusTableCell.of({
      pos: range.from,
      row: lastRow,
      col: 0,
      caret: 'start',
    }),
  });
  return true;
}

export const tableEntryKeymap = Prec.high(
  keymap.of([
    { key: 'ArrowDown', run: (view) => enterAdjacentTable(view, 'down') },
    { key: 'ArrowUp', run: (view) => enterAdjacentTable(view, 'up') },
  ]),
);

export function noteTableExtensions(keyboardShortcuts: boolean) {
  return [tableFocusPlugin, keyboardShortcuts ? tableEntryKeymap : []];
}
