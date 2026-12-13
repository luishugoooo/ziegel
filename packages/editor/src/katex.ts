import { renderToString } from 'katex';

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
