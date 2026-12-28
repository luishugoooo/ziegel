import { describe, expect, test } from 'bun:test';
import { FORMULA_ITEMS, templateSyntaxHint } from '@ziegel/ui/formula';
import {
  convertPastedLatexToTypst,
  renderTypstFormula,
} from '../src/renderer/src/components/typst/typst-formula';

describe('typst formula preview and LaTeX paste conversion', () => {
  test('renders every catalog Typst template via typst2tex and KaTeX', () => {
    for (const item of FORMULA_ITEMS) {
      const sample = templateSyntaxHint(item.typst);
      const html = renderTypstFormula(sample, true);
      expect(html, `failed to preview ${item.id}: ${sample}`).toBeDefined();
      expect(html).toContain('katex');
    }
  });

  test('renders abs(), norm(), and nested expressions accurately in preview', () => {
    const absHtml = renderTypstFormula('abs(x + 1)', false);
    expect(absHtml).toContain('katex');
    const normHtml = renderTypstFormula('norm(v - w)^2', true);
    expect(normHtml).toContain('katex');
    expect(renderTypstFormula('   ', false)).toBeUndefined();
  });

  test('detects and converts pasted LaTeX formulas into Typst', () => {
    const frac = convertPastedLatexToTypst('\\frac{1}{n} \\sum_{i=1}^n x_i');
    expect(frac?.source).toContain('sum_');
    expect(frac?.display).toBeUndefined();

    const display = convertPastedLatexToTypst(
      '$$\\int_0^\\infty e^{-x^2} dx$$',
    );
    expect(display?.display).toBe(true);
    expect(display?.source).toContain('integral_');

    const bracket = convertPastedLatexToTypst('\\[ E = mc^2 \\]');
    expect(bracket?.display).toBe(true);
    expect(bracket?.source).toBe('E = m c^2');

    const braced = convertPastedLatexToTypst('x_{i+1}^{2}');
    expect(braced?.source).toBe('x_(i + 1)^2');
  });

  test('leaves plain Typst expressions untouched on paste', () => {
    expect(convertPastedLatexToTypst('sum_(i=1)^n x_i')).toBeUndefined();
    expect(convertPastedLatexToTypst('a &= b \\\nc &= d')).toBeUndefined();
    expect(convertPastedLatexToTypst('x + y = z')).toBeUndefined();
  });
});
