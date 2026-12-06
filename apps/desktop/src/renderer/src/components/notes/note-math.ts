import { renderToString } from 'katex';
import type { TokenizerAndRendererExtension } from 'marked';
import {
  displayMathAtStart,
  inlineMathAtStart,
} from '../../../../shared/note-math-syntax';

function mathExtension(
  level: 'inline' | 'block',
  render: (tex: string, raw: string, display: boolean) => string,
): TokenizerAndRendererExtension {
  const display = level === 'block';
  const name = display ? 'ziegel-display-math' : 'ziegel-inline-math';
  const match = display ? displayMathAtStart : inlineMathAtStart;
  return {
    name,
    level,
    start(source) {
      if (display) {
        for (const { 0: indent, index } of source.matchAll(
          /^ {0,3}(?=\$\$)/gm,
        )) {
          if (match(source.slice(index + indent.length))) return index;
        }
        return;
      }
      for (const { 0: delimiter, index } of source.matchAll(/\$+/g)) {
        if (delimiter === '$' && match(source.slice(index))) return index;
      }
    },
    tokenizer(source) {
      const indent = display ? (/^ {0,3}/.exec(source)?.[0].length ?? 0) : 0;
      const math = match(source.slice(indent));
      if (math) {
        return {
          type: name,
          raw: source.slice(0, indent + math.raw.length),
          tex: math.tex,
        };
      }
    },
    renderer(token) {
      return render(String(token.tex), token.raw, display);
    },
  };
}

export function noteMathExtensions(
  render: (tex: string, raw: string, display: boolean) => string,
) {
  return [mathExtension('block', render), mathExtension('inline', render)];
}

const MAX_MATH_CACHE = 512;
const mathCache = new Map<string, string | undefined>();

export function renderNoteMath(tex: string, display: boolean) {
  const key = `${display ? 'D' : 'I'}:${tex}`;
  if (mathCache.has(key)) {
    const cached = mathCache.get(key);
    mathCache.delete(key);
    mathCache.set(key, cached);
    return cached;
  }
  let result: string | undefined;
  try {
    result = renderToString(tex, { displayMode: display, trust: false });
  } catch {
    result = undefined;
  }
  mathCache.set(key, result);
  if (mathCache.size > MAX_MATH_CACHE) {
    const oldest = mathCache.keys().next();
    if (!oldest.done) mathCache.delete(oldest.value);
  }
  return result;
}
