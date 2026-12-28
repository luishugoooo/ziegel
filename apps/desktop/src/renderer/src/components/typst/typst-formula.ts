import { renderNoteMath } from '@ziegel/editor/katex';
import type { LatexConversionResult } from '@ziegel/ui/formula';
import { tex2typst, typst2tex } from 'tex2typst';

/**
 * Rewrites balanced `name(...)` calls in Typst math for preview-only conversion
 * when `typst2tex` emits non-KaTeX macros (e.g. `abs(x)` -> `\abs(x)` or
 * `norm(x)` dropping delimiter bars).
 */
function rewriteTypstCallForPreview(
  source: string,
  name: string,
  format: (inner: string) => string,
): string {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_.])${name}\\(`, 'gu');
  let result = '';
  let lastIndex = 0;

  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const start = match.index;
    const openParen = start + name.length;
    let depth = 0;
    let closeParen = -1;
    let inString = false;

    for (let i = openParen; i < source.length; i++) {
      const ch = source[i];
      if (ch === '\\' && inString) {
        i++;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          closeParen = i;
          break;
        }
      }
    }

    if (closeParen === -1) break;
    result += source.slice(lastIndex, start);
    const inner = rewriteTypstCallForPreview(
      source.slice(openParen + 1, closeParen),
      name,
      format,
    );
    result += format(inner);
    lastIndex = closeParen + 1;
    pattern.lastIndex = lastIndex;
  }

  return lastIndex === 0 ? source : result + source.slice(lastIndex);
}

const PREVIEW_SYMBOL_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\p{N}_.])times\.o(?![\p{L}\p{N}_.])/gu, 'times.circle'],
  [/(?<![\p{L}\p{N}_.])dot\.o(?![\p{L}\p{N}_.])/gu, 'dot.circle'],
  [/(?<![\p{L}\p{N}_.])minus\.o(?![\p{L}\p{N}_.])/gu, 'minus.circle'],
];

const OUTDATED_TYPST_SYMBOLS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\p{N}_.])alef(?![\p{L}\p{N}_.])/gu, 'aleph'],
  [/(?<![\p{L}\p{N}_.])times\.circle(?![\p{L}\p{N}_.])/gu, 'times.o'],
  [/(?<![\p{L}\p{N}_.])dot\.circle(?![\p{L}\p{N}_.])/gu, 'dot.o'],
  [/(?<![\p{L}\p{N}_.])minus\.circle(?![\p{L}\p{N}_.])/gu, 'minus.o'],
  [/(?<![\p{L}\p{N}_.])lt\.tri\.not(?![\p{L}\p{N}_.])/gu, 'lt.closed.not'],
  [/(?<![\p{L}\p{N}_.])gt\.tri\.not(?![\p{L}\p{N}_.])/gu, 'gt.closed.not'],
];

function applySymbolReplacements(
  source: string,
  replacements: ReadonlyArray<readonly [RegExp, string]>,
): string {
  let result = source;
  for (const [pattern, replacement] of replacements) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function prepareTypstForPreview(source: string): string {
  let prepared = applySymbolReplacements(source, PREVIEW_SYMBOL_ALIASES);
  prepared = rewriteTypstCallForPreview(
    prepared,
    'abs',
    (inner) => `lr(|${inner}|)`,
  );
  prepared = rewriteTypstCallForPreview(
    prepared,
    'norm',
    (inner) => `bar.v.double ${inner} bar.v.double`,
  );
  return prepared;
}

/**
 * Renders Typst math synchronously via `typst2tex` + KaTeX for instant preview.
 * Returns `undefined` when the expression is incomplete or uses unsupported
 * custom Typst syntax.
 */
export function renderTypstFormula(
  typst: string,
  display: boolean,
): string | undefined {
  const trimmed = typst.trim();
  if (!trimmed) return undefined;
  try {
    const tex = typst2tex(prepareTypstForPreview(trimmed));
    return renderNoteMath(tex, display);
  } catch {
    return undefined;
  }
}

const LATEX_COMMAND = /\\[a-zA-Z]{2,}|\\[,;:! ]/;
const LATEX_BRACED_SCRIPT = /[_^]\{[^}]+\}/;

function unwrapMathDelimiters(raw: string): {
  inner: string;
  hadDelimiters: boolean;
  display?: boolean;
} {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('$$') &&
    trimmed.endsWith('$$') &&
    trimmed.length > 4
  ) {
    return {
      inner: trimmed.slice(2, -2).trim(),
      hadDelimiters: true,
      display: true,
    };
  }
  if (
    trimmed.startsWith('\\[') &&
    trimmed.endsWith('\\]') &&
    trimmed.length > 4
  ) {
    return {
      inner: trimmed.slice(2, -2).trim(),
      hadDelimiters: true,
      display: true,
    };
  }
  if (
    trimmed.startsWith('\\(') &&
    trimmed.endsWith('\\)') &&
    trimmed.length > 4
  ) {
    return {
      inner: trimmed.slice(2, -2).trim(),
      hadDelimiters: true,
      display: false,
    };
  }
  if (
    trimmed.startsWith('$') &&
    trimmed.endsWith('$') &&
    trimmed.length > 2 &&
    !trimmed.slice(1, -1).includes('$')
  ) {
    return {
      inner: trimmed.slice(1, -1).trim(),
      hadDelimiters: true,
      display: false,
    };
  }
  return { inner: trimmed, hadDelimiters: false };
}

/**
 * Detects LaTeX math on paste and converts it to Typst math via `tex2typst`.
 * Returns `undefined` when the text does not look like LaTeX or fails to convert.
 */
export function convertPastedLatexToTypst(
  raw: string,
): LatexConversionResult | undefined {
  const { inner, hadDelimiters, display } = unwrapMathDelimiters(raw);
  if (!inner) return undefined;
  const looksLatex =
    LATEX_COMMAND.test(inner) || LATEX_BRACED_SCRIPT.test(inner);
  if (!looksLatex && !hadDelimiters) return undefined;

  try {
    const converted = applySymbolReplacements(
      tex2typst(inner, { nonStrict: false }).trim(),
      OUTDATED_TYPST_SYMBOLS,
    );
    if (!converted || converted === raw.trim()) return undefined;
    return { source: converted, display };
  } catch {
    try {
      const converted = applySymbolReplacements(
        tex2typst(inner, { nonStrict: true }).trim(),
        OUTDATED_TYPST_SYMBOLS,
      );
      if (!converted || converted === raw.trim()) return undefined;
      return { source: converted, display };
    } catch {
      return undefined;
    }
  }
}
