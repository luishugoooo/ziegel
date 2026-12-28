import { describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { formatTypstMath } from '@ziegel/editor/typst';
import { FORMULA_ITEMS, templateSyntaxHint } from '@ziegel/ui/formula';
import { resolveTinymistBinary } from '../src/main/tinymist-binary';
import {
  convertPastedLatexToTypst,
  renderTypstFormula,
} from '../src/renderer/src/components/typst/typst-formula';

const exec = promisify(execFile);

describe('typst formula preview and LaTeX paste conversion', () => {
  test('renders every catalog Typst template via typst2tex and KaTeX', () => {
    for (const item of FORMULA_ITEMS) {
      const sample = templateSyntaxHint(item.typst);
      const html = renderTypstFormula(sample, true);
      expect(html, `failed to preview ${item.id}: ${sample}`).toBeDefined();
      expect(html).toContain('katex');
    }
  });

  test('renders abs(), norm(), times.o, and nested expressions accurately in preview', () => {
    const absHtml = renderTypstFormula('abs(x + 1)', false);
    expect(absHtml).toContain('katex');
    const normHtml = renderTypstFormula('norm(v - w)^2', true);
    expect(normHtml).toContain('katex');
    const otimesHtml = renderTypstFormula('A times.o B', false);
    expect(otimesHtml).toContain('⊗');
    expect(renderTypstFormula('   ', false)).toBeUndefined();
  });

  test('detects and converts pasted LaTeX formulas into valid Typst', () => {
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

    expect(convertPastedLatexToTypst('\\otimes')?.source).toBe('times.o');
    expect(convertPastedLatexToTypst('\\odot')?.source).toBe('dot.o');
    expect(convertPastedLatexToTypst('\\ominus')?.source).toBe('minus.o');
    expect(convertPastedLatexToTypst('\\aleph')?.source).toBe('aleph');
  });

  test('leaves plain Typst expressions untouched on paste', () => {
    expect(convertPastedLatexToTypst('sum_(i=1)^n x_i')).toBeUndefined();
    expect(convertPastedLatexToTypst('a &= b \\\nc &= d')).toBeUndefined();
    expect(convertPastedLatexToTypst('x + y = z')).toBeUndefined();
  });

  test('every catalog template and LaTeX conversion compiles cleanly with bundled Tinymist', async () => {
    const binary = await resolveTinymistBinary();
    const dir = await mkdtemp(join(tmpdir(), 'ziegel-formula-tinymist-'));
    try {
      const blocks: string[] = [];
      for (const item of FORMULA_ITEMS) {
        const typstSample = templateSyntaxHint(item.typst);
        blocks.push(
          `// ${item.id} (typst)`,
          formatTypstMath(typstSample, false),
          formatTypstMath(typstSample, true),
        );
        const latexConverted = convertPastedLatexToTypst(
          templateSyntaxHint(item.latex),
        );
        if (latexConverted) {
          blocks.push(
            `// ${item.id} (from latex)`,
            formatTypstMath(
              latexConverted.source,
              item.id === 'aligned' || item.id === 'cases',
            ),
          );
        }
      }
      blocks.push('$sum_(i=1)^(n) (partial x_i)/(partial (x)/(b))$');

      const input = join(dir, 'formulas.typ');
      const output = join(dir, 'formulas.pdf');
      await writeFile(input, `${blocks.join('\n\n')}\n`);
      const { stderr } = await exec(binary, [
        'compile',
        '--root',
        dir,
        input,
        output,
      ]);
      expect(stderr.trim()).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
