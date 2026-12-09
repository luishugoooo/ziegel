import type { Plugin } from 'vite';

const KATEX_CSS_ID =
  /(?:^|[/\\])katex[/\\]dist[/\\]katex(?:\.min)?\.css(?:$|\?)/;
const LEGACY_KATEX_FONT_SOURCE =
  /,\s*url\(\s*['"]?fonts\/[^)'"]+\.(?:woff|ttf)['"]?\s*\)\s*format\(\s*['"](?:woff|truetype)['"]\s*\)/g;

/**
 * Remove `.woff` and `.ttf` fallbacks from KaTeX's `@font-face` rules so Vite
 * only bundles `.woff2` math fonts for Electron/Chromium (~296 KB vs ~1.2 MB).
 */
export function stripLegacyKatexFontFormats(css: string): string {
  return css.replace(LEGACY_KATEX_FONT_SOURCE, '');
}

export function katexWoff2OnlyPlugin(): Plugin {
  return {
    name: 'ziegel-katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!KATEX_CSS_ID.test(id)) return null;
      const transformed = stripLegacyKatexFontFormats(code);
      return transformed === code ? null : { code: transformed, map: null };
    },
  };
}
