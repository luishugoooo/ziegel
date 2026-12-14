import { describe, expect, it } from 'bun:test';
import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  EditorState,
  type Transaction,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { applyChangesToLoroText } from '@ziegel/editor/loro';
import {
  applyCellInlineWrap,
  applyCellMarkdownLink,
  buildTableInsertion,
  cellEditableToMarkdown,
  cellMarkdownToEditable,
  configureNote,
  createEmptyTable,
  deleteTableColumn,
  deleteTableRow,
  enterAdjacentTable,
  escapeTableCell,
  focusTableCell,
  insertSimpleTable,
  insertTableColumn,
  insertTableRow,
  markdownPreview,
  moveTableColumn,
  moveTableRow,
  nextTableCell,
  noteBlocks,
  parseMarkdownTable,
  parseTableData,
  renderInlineNote,
  serializeMarkdownTable,
  setTableCell,
  setTableColumnAlignment,
  type TableFocusTarget,
  TableWidget,
  tableCellChange,
  verticalTableCell,
} from '@ziegel/editor/markdown';
import {
  noteIdentityHeader,
  noteMarkdown,
  withNoteIdentity,
} from '@ziegel/editor/markdown/syntax';
import { formatHighlightEmbed } from '@ziegel/shared';
import { LoroDoc } from 'loro-crdt';

function createFakeNoteView(
  doc: string,
  selection: { anchor: number; head?: number } = { anchor: 0 },
  options: { livePreview?: boolean; readOnly?: boolean } = {},
) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.range(
      selection.anchor,
      selection.head ?? selection.anchor,
    ),
    extensions: [
      noteMarkdown,
      markdownPreview(),
      ...(options.readOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  syntaxTree(state);
  state = state.update({
    effects: configureNote.of({
      sources: [],
      livePreview: options.livePreview ?? true,
      jump: () => {},
      openReader: () => {},
      openExternal: () => {},
    }),
  }).state;

  const transactions: Transaction[] = [];
  let focused = false;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      const tr = state.update(spec);
      transactions.push(tr);
      state = tr.state;
      syntaxTree(state);
    },
    focus() {
      focused = true;
    },
  } as unknown as EditorView;

  return {
    view,
    getState: () => state,
    getTransactions: () => transactions,
    wasFocused: () => focused,
    getFocusEffects: () =>
      transactions.flatMap((tr) =>
        tr.effects
          .filter((effect) => effect.is(focusTableCell))
          .map((effect) => effect.value as TableFocusTarget),
      ),
  };
}

describe('note-table-model', () => {
  it('creates and serializes a clean 2x2 Markdown table', () => {
    const table = createEmptyTable(2, 2);
    expect(table).toEqual({
      headers: ['', ''],
      alignments: [null, null],
      rows: [['', '']],
    });
    const md = serializeMarkdownTable(table);
    expect(md).toBe('|  |  |\n| --- | --- |\n|  |  |');
    expect(parseTableData(md)).toEqual(table);
  });

  it('escapes pipes, preserves code spans, and round-trips multiline <br> cells', () => {
    expect(escapeTableCell('a | b')).toBe('a \\| b');
    expect(escapeTableCell('a \\| b')).toBe('a \\| b');
    expect(escapeTableCell('`x | y`')).toBe('`x \\| y`');

    expect(cellMarkdownToEditable('line 1<br>line 2<br />`<br>`')).toBe(
      'line 1\nline 2\n`<br>`',
    );
    expect(cellEditableToMarkdown('  line 1\nline 2  ')).toBe(
      'line 1<br>line 2',
    );

    const table = {
      headers: ['Expr', 'Notes'],
      alignments: ['left' as const, 'right' as const],
      rows: [['`a | b` and c|d', 'first<br>second']],
    };
    const serialized = serializeMarkdownTable(table);
    expect(serialized).toBe(
      [
        '| Expr | Notes |',
        '| :--- | ---: |',
        '| `a \\| b` and c\\|d | first<br>second |',
      ].join('\n'),
    );
    expect(parseTableData(serialized)).toEqual(table);
  });

  it('does not collapse columns when a cell contains an unmatched backtick while typing', () => {
    const partial = '| `code | B |\n| --- | --- |\n| 1 | 2 |';
    const parsed = parseMarkdownTable(partial);
    expect(parsed?.headers.map((h) => h.text)).toEqual(['`code', 'B']);
    expect(parsed?.rows[0].map((c) => c.text)).toEqual(['1', '2']);
  });

  it('supports cell updates, row/column insert, delete, move, and alignment', () => {
    let table = createEmptyTable(2, 2);
    table = setTableCell(table, 0, 0, 'Metric');
    table = setTableCell(table, 0, 1, 'Value');
    table = setTableCell(table, 1, 0, 'Accuracy');
    table = setTableCell(table, 1, 1, '94%');

    // Insert row below row 1
    const addedRow = insertTableRow(table, 2, 0);
    expect(addedRow.focus).toEqual({ row: 2, col: 0 });
    table = setTableCell(addedRow.table, 2, 0, 'Recall');
    table = setTableCell(table, 2, 1, '91%');

    // Move row 2 up above row 1
    const movedUp = moveTableRow(table, 2, -1, 1);
    if (!movedUp) throw new Error('expected movedUp');
    expect(movedUp.focus).toEqual({ row: 1, col: 1 });
    expect(movedUp.table.rows).toEqual([
      ['Recall', '91%'],
      ['Accuracy', '94%'],
    ]);
    // Moving first body row further up is a no-op
    expect(moveTableRow(movedUp.table, 1, -1)).toBeNull();

    // Insert column right of col 0
    const addedCol = insertTableColumn(movedUp.table, 1, 0);
    expect(addedCol.focus).toEqual({ row: 0, col: 1 });
    expect(addedCol.table.headers).toEqual(['Metric', '', 'Value']);
    expect(addedCol.table.rows[0]).toEqual(['Recall', '', '91%']);

    // Set column alignment
    const aligned = setTableColumnAlignment(addedCol.table, 2, 'right');
    expect(aligned.alignments).toEqual([null, null, 'right']);

    // Move column 2 left to index 1
    const movedCol = moveTableColumn(aligned, 2, -1, 1);
    if (!movedCol) throw new Error('expected movedCol');
    expect(movedCol.focus).toEqual({ row: 1, col: 1 });
    expect(movedCol.table.headers).toEqual(['Metric', 'Value', '']);
    expect(movedCol.table.alignments).toEqual([null, 'right', null]);

    // Delete empty column 2
    const deletedCol = deleteTableColumn(movedCol.table, 2, 0);
    if (!deletedCol) throw new Error('expected deletedCol');
    expect(deletedCol.table.headers).toEqual(['Metric', 'Value']);
    expect(deletedCol.focus).toEqual({ row: 0, col: 1 });

    // Cannot delete the last remaining column
    const oneColResult = deleteTableColumn(deletedCol.table, 1, 0);
    if (!oneColResult) throw new Error('expected oneColResult');
    expect(deleteTableColumn(oneColResult.table, 0, 0)).toBeNull();

    // Delete body row 1 (header row 0 cannot be deleted)
    expect(deleteTableRow(deletedCol.table, 0, 0)).toBeNull();
    const deletedRow = deleteTableRow(deletedCol.table, 1, 0);
    expect(deletedRow?.table.rows).toEqual([['Accuracy', '94%']]);
    expect(deletedRow?.focus).toEqual({ row: 1, col: 0 });
  });

  it('computes Tab, Shift-Tab, Enter, and Arrow navigation across cells', () => {
    const table = createEmptyTable(2, 2);

    // Tab forward through all 4 cells, then append row on bottom-right
    expect(nextTableCell(table, { row: 0, col: 0 }, 1, true)).toEqual({
      kind: 'cell',
      coord: { row: 0, col: 1 },
    });
    expect(nextTableCell(table, { row: 0, col: 1 }, 1, true)).toEqual({
      kind: 'cell',
      coord: { row: 1, col: 0 },
    });
    expect(nextTableCell(table, { row: 1, col: 0 }, 1, true)).toEqual({
      kind: 'cell',
      coord: { row: 1, col: 1 },
    });
    expect(nextTableCell(table, { row: 1, col: 1 }, 1, true)).toEqual({
      kind: 'append-row',
      coord: { row: 2, col: 0 },
    });
    expect(nextTableCell(table, { row: 1, col: 1 }, 1, false)).toEqual({
      kind: 'exit-after',
    });

    // Shift-Tab backward
    expect(nextTableCell(table, { row: 1, col: 0 }, -1, false)).toEqual({
      kind: 'cell',
      coord: { row: 0, col: 1 },
    });
    expect(nextTableCell(table, { row: 0, col: 0 }, -1, false)).toEqual({
      kind: 'exit-before',
    });

    // Vertical navigation
    expect(verticalTableCell(table, { row: 0, col: 1 }, 1, true)).toEqual({
      kind: 'cell',
      coord: { row: 1, col: 1 },
    });
    expect(verticalTableCell(table, { row: 1, col: 1 }, 1, true)).toEqual({
      kind: 'append-row',
      coord: { row: 2, col: 1 },
    });
    expect(verticalTableCell(table, { row: 1, col: 1 }, 1, false)).toEqual({
      kind: 'exit-after',
    });
    expect(verticalTableCell(table, { row: 0, col: 1 }, -1, false)).toEqual({
      kind: 'exit-before',
    });
  });

  it('applies inline formatting wraps and Markdown links inside cell text', () => {
    expect(applyCellInlineWrap('hello world', 2, 2, '**')).toEqual({
      value: '**hello** world',
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(applyCellInlineWrap('**hello** world', 4, 4, '**')).toEqual({
      value: 'hello world',
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(applyCellInlineWrap('hello world', 6, 11, '`')).toEqual({
      value: 'hello `world`',
      selectionStart: 7,
      selectionEnd: 12,
    });
    expect(applyCellMarkdownLink('see docs', 4, 8)).toEqual({
      value: 'see [docs](https://)',
      selectionStart: 11,
      selectionEnd: 19,
    });
    expect(applyCellMarkdownLink('https://example.com', 0, 19)).toEqual({
      value: '[](https://example.com)',
      selectionStart: 1,
      selectionEnd: 1,
    });
    // Empty wrapper toggles cleanly back to empty cell text.
    const emptyWrapped = applyCellInlineWrap('', 0, 0, '**');
    expect(emptyWrapped).toEqual({
      value: '****',
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(
      applyCellInlineWrap(
        emptyWrapped.value,
        emptyWrapped.selectionStart,
        emptyWrapped.selectionEnd,
        '**',
      ),
    ).toEqual({
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
    });
    // Nested emphasis preserves bold when toggling italic and vice versa.
    expect(applyCellInlineWrap('**hello**', 4, 4, '*')).toEqual({
      value: '***hello***',
      selectionStart: 5,
      selectionEnd: 5,
    });
    expect(applyCellInlineWrap('***hello***', 5, 5, '*')).toEqual({
      value: '**hello**',
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(applyCellInlineWrap('***hello***', 5, 5, '**')).toEqual({
      value: '*hello*',
      selectionStart: 3,
      selectionEnd: 3,
    });
    expect(applyCellInlineWrap('**hello**', 0, 9, '*')).toEqual({
      value: '***hello***',
      selectionStart: 1,
      selectionEnd: 10,
    });
  });

  it('plans blank-line-safe 2x2 table insertions at any document offset', () => {
    const emptyPlan = buildTableInsertion('', 0, 0);
    expect(emptyPlan.insert).toBe('|  |  |\n| --- | --- |\n|  |  |\n\n');
    expect(emptyPlan.tableFrom).toBe(0);
    expect(emptyPlan.firstCellPos).toBe(2);

    const midPara = buildTableInsertion('Intro text', 10, 10);
    expect(midPara.insert).toBe('\n\n|  |  |\n| --- | --- |\n|  |  |\n\n');
    expect(midPara.tableFrom).toBe(12);

    const slashDoc = 'Intro\n\n/table';
    const slashPlan = buildTableInsertion(slashDoc, 7, 13);
    expect(slashPlan.insert).toBe('|  |  |\n| --- | --- |\n|  |  |\n\n');
    expect(slashPlan.tableFrom).toBe(7);
  });
});

describe('note-table inline rendering and CM6 commands', () => {
  it('renders <br> line breaks inside table cells while stripping arbitrary HTML', () => {
    const html = renderInlineNote(
      'First line<br>Second **bold**<br />Third <script>alert(1)</script><span>x</span>',
      [],
    );
    expect(html).toBe(
      'First line<br>Second <strong>bold</strong><br>Third alert(1)x',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<span');
  });

  it('inserts a 2x2 table in Live Preview and focuses cell (0, 0) as a TableWidget', () => {
    const harness = createFakeNoteView('# Notes\n\nParagraph', { anchor: 18 });
    expect(insertSimpleTable(harness.view)).toBe(true);

    const state = harness.getState();
    const text = state.doc.toString();
    expect(text).toBe(
      '# Notes\n\nParagraph\n\n|  |  |\n| --- | --- |\n|  |  |\n\n',
    );

    const focusEffects = harness.getFocusEffects();
    expect(focusEffects).toEqual([
      {
        pos: text.indexOf('|  |  |'),
        row: 0,
        col: 0,
        caret: 'start',
      },
    ]);

    const blocks = state.field(noteBlocks);
    expect(blocks.candidates.some((c) => c.kind === 'table')).toBe(true);
    let foundWidget = false;
    blocks.decorations.between(0, state.doc.length, (_from, _to, value) => {
      if (value.spec.widget instanceof TableWidget) foundWidget = true;
    });
    expect(foundWidget).toBe(true);
  });

  it('inserts a 2x2 table in Source mode and places caret in the first header cell', () => {
    const harness = createFakeNoteView(
      'Intro',
      { anchor: 5 },
      { livePreview: false },
    );
    expect(insertSimpleTable(harness.view)).toBe(true);

    const state = harness.getState();
    const text = state.doc.toString();
    expect(text).toBe('Intro\n\n|  |  |\n| --- | --- |\n|  |  |\n\n');
    expect(state.selection.main.head).toBe(text.indexOf('|  |  |') + 2);
    expect(harness.getFocusEffects()).toHaveLength(0);
    expect(harness.wasFocused()).toBe(true);
  });

  it('preserves hidden note identity header and avoids corrupting existing tables or embeds', () => {
    const withId = withNoteIdentity('# Title\n\nBody', 'note-1');
    const identity = noteIdentityHeader(withId);
    const idHarness = createFakeNoteView(withId, { anchor: 0 });
    expect(insertSimpleTable(idHarness.view)).toBe(true);
    expect(idHarness.getState().doc.toString().startsWith(identity)).toBe(true);

    const existingTable = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    const tableHarness = createFakeNoteView(existingTable, { anchor: 4 });
    expect(insertSimpleTable(tableHarness.view)).toBe(true);
    expect(tableHarness.getState().doc.toString()).toBe(
      `${existingTable}\n\n|  |  |\n| --- | --- |\n|  |  |\n\n`,
    );

    const embedDoc = `${formatHighlightEmbed('hl-1')}\n\nAfter`;
    const embedHarness = createFakeNoteView(embedDoc, { anchor: 3 });
    expect(insertSimpleTable(embedHarness.view)).toBe(true);
    expect(embedHarness.getState().doc.toString()).toContain(
      `${formatHighlightEmbed('hl-1')}\n\n|  |  |\n| --- | --- |\n|  |  |\n\nAfter`,
    );

    const readOnlyHarness = createFakeNoteView(
      'Read only',
      { anchor: 0 },
      { readOnly: true },
    );
    expect(insertSimpleTable(readOnlyHarness.view)).toBe(false);
  });

  it('enters adjacent tables via ArrowDown from above and ArrowUp from below in Live Preview', () => {
    const doc =
      'Above\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\nBelow';
    const tableStart = doc.indexOf('| A | B |');
    const blankAbove = doc.indexOf('\n\n| A | B |') + 1;
    const blankBelow = doc.indexOf('\n\nBelow') + 1;

    const above = createFakeNoteView(doc, { anchor: blankAbove });
    expect(enterAdjacentTable(above.view, 'down')).toBe(true);
    expect(above.getFocusEffects()).toEqual([
      { pos: tableStart, row: 0, col: 0, caret: 'start' },
    ]);

    const below = createFakeNoteView(doc, { anchor: blankBelow });
    expect(enterAdjacentTable(below.view, 'up')).toBe(true);
    expect(below.getFocusEffects()).toEqual([
      { pos: tableStart, row: 2, col: 0, caret: 'start' },
    ]);

    // Does not intercept in Source mode or with non-empty selection
    const sourceAbove = createFakeNoteView(
      doc,
      { anchor: blankAbove },
      { livePreview: false },
    );
    expect(enterAdjacentTable(sourceAbove.view, 'down')).toBe(false);

    const selected = createFakeNoteView(doc, { anchor: 0, head: 5 });
    expect(enterAdjacentTable(selected.view, 'down')).toBe(false);
  });

  it('tracks readOnly in TableWidget.eq()', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    const editable = new TableWidget(source, [], undefined, undefined, false);
    const editableCopy = new TableWidget(
      source,
      [],
      undefined,
      undefined,
      false,
    );
    const readOnly = new TableWidget(source, [], undefined, undefined, true);
    expect(editable.eq(editableCopy)).toBe(true);
    expect(editable.eq(readOnly)).toBe(false);
  });
});

it('merges concurrent edits to distinct cells without replacing separators, padding or adjacent prose', () => {
  const header = 'Intro 😀\n\n';
  const table = 'Name | Value\n:---|--:\n left   | right ';
  const state = EditorState.create({ doc: header + table });
  const first = new LoroDoc();
  first.getText('text').insert(0, state.doc.toString());
  const second = first.fork();
  try {
    for (const [col, doc] of [first, second].entries()) {
      const change = tableCellChange(
        table,
        header.length,
        { row: 1, col },
        col ? '2' : 'A|B',
      );
      if (!change) throw new Error('Missing cell edit');
      applyChangesToLoroText(state.changes(change), doc.getText('text'));
    }
    const a = first.export({ mode: 'snapshot' }),
      b = second.export({ mode: 'snapshot' });
    first.import(b);
    second.import(a);
    for (const doc of [first, second])
      expect(doc.getText('text').toString()).toBe(
        `${header}Name | Value\n:---|--:\n A\\|B   | 2 `,
      );
  } finally {
    first.free();
    second.free();
  }
});

it('materializes a short row only up to the edited cell', () => {
  const source = '| a | b | c |\n| --- | --- | --- |\n| short |';
  const change = tableCellChange(source, 0, { row: 1, col: 2 }, 'new');
  const updated = EditorState.create({ doc: source })
    .update({ changes: change })
    .state.doc.toString();
  expect(parseTableData(updated)?.rows).toEqual([['short', '', 'new']]);
});
