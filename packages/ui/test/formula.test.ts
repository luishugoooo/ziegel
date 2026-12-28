import { describe, expect, test } from 'bun:test';
import {
  applyFormulaTemplate,
  FORMULA_CATEGORIES,
  FORMULA_ITEMS,
  filterFormulaItems,
  shiftTabStops,
  templateSyntaxHint,
} from '../src/formula';

describe('formula catalog and snippet engine', () => {
  test('every catalog item belongs to a known category and defines both syntaxes', () => {
    const categories = new Set(FORMULA_CATEGORIES.map((cat) => cat.id));
    for (const item of FORMULA_ITEMS) {
      expect(categories.has(item.category)).toBe(true);
      expect(item.typst.trim().length).toBeGreaterThan(0);
      expect(item.latex.trim().length).toBeGreaterThan(0);
    }
  });

  test('inserts templates with placeholder selection and ordered tab stops', () => {
    const result = applyFormulaTemplate('', 0, 0, `(\${1:a})/(\${2:b})$0`);
    expect(result.value).toBe('(a)/(b)');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe(
      'a',
    );
    expect(result.tabStops).toEqual([
      { start: 5, end: 6 },
      { start: 7, end: 7 },
    ]);
  });

  test('wraps selected text into stop 1 and advances selection to stop 2', () => {
    const result = applyFormulaTemplate('x + 1', 0, 5, `(\${1:a})/(\${2:b})$0`);
    expect(result.value).toBe('(x + 1)/(b)');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe(
      'b',
    );
    expect(result.tabStops).toEqual([{ start: 11, end: 11 }]);
  });

  test('separates adjacent identifiers with spaces when inserting bare symbols', () => {
    const result = applyFormulaTemplate('x', 1, 1, 'alpha');
    expect(result.value).toBe('x alpha');
    expect(result.selectionStart).toBe(7);
    expect(result.selectionEnd).toBe(7);

    const between = applyFormulaTemplate('xy', 1, 1, 'times');
    expect(between.value).toBe('x times y');
  });

  test('shifts queued tab stops when editing inside an earlier stop', () => {
    const shifted = shiftTabStops(
      [
        { start: 5, end: 6 },
        { start: 7, end: 7 },
      ],
      1,
      2,
      3,
    );
    expect(shifted).toEqual([
      { start: 8, end: 9 },
      { start: 10, end: 10 },
    ]);
  });

  test('strips snippet syntax for hints and filters across label, syntax, and keywords', () => {
    expect(templateSyntaxHint(`(\${1:a})/(\${2:b})$0`)).toBe('(a)/(b)');
    expect(
      filterFormulaItems('frac', 'typst').some(
        (item) => item.id === 'fraction',
      ),
    ).toBe(true);
    expect(
      filterFormulaItems('infty', 'typst').some(
        (item) => item.id === 'infinity',
      ),
    ).toBe(true);
    expect(
      filterFormulaItems('piecewise', 'latex').some(
        (item) => item.id === 'cases',
      ),
    ).toBe(true);
  });
});
