import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripLegacyKatexFontFormats } from '../scripts/katex-woff2-plugin';
import { sanitizeSnapshotHtml } from '../src/main/publications/html-sanitizer';
import {
  collectReaderFontFaceCss,
  resolveCssUrls,
} from '../src/renderer/src/lib/reader-fonts';

const desktopDir = resolve(import.meta.dirname, '..');
const fontsDir = resolve(desktopDir, 'src/renderer/src/assets/fonts');
const tokensPath = resolve(
  desktopDir,
  '../../packages/ui/src/styles/tokens.css',
);

describe('bundled typography & font helpers', () => {
  it('bundles valid WOFF2 serif and sans symbol subsets referenced by shared tokens', () => {
    const tokens = readFileSync(tokensPath, 'utf8');
    const symbolsCss = readFileSync(resolve(fontsDir, 'symbols.css'), 'utf8');

    for (const [family, file] of [
      ['Ziegel Serif Symbols', 'ziegel-serif-symbols.woff2'],
      ['Ziegel Sans Symbols', 'ziegel-sans-symbols.woff2'],
    ] as const) {
      const bytes = readFileSync(resolve(fontsDir, file));
      expect(bytes.subarray(0, 4).toString('ascii')).toBe('wOF2');
      expect(symbolsCss).toContain(`font-family: "${family}"`);
      expect(symbolsCss).toContain(`url(./${file})`);
      expect(tokens).toContain(`"${family}"`);
    }
  });

  it('strips .woff and .ttf fallbacks from katex.min.css while keeping all .woff2 faces', () => {
    const katexCss = readFileSync(
      resolve(desktopDir, 'node_modules/katex/dist/katex.min.css'),
      'utf8',
    );
    const stripped = stripLegacyKatexFontFormats(katexCss);
    const woff2Count = stripped.match(/fonts\/[^)]+\.woff2/g)?.length ?? 0;

    expect(woff2Count).toBe(20);
    expect(stripped).not.toMatch(/fonts\/[^)]+\.woff(?=["')])/);
    expect(stripped).not.toMatch(/fonts\/[^)]+\.ttf/);
    expect(stripped).not.toContain('format("truetype")');
  });

  it('resolves relative font URLs and copies only bundled reader @font-face rules', () => {
    expect(
      resolveCssUrls(
        'src: url(./assets/inter.woff2) format("woff2"), url(data:font/woff2;base64,AA==) format("woff2")',
        'file:///app/out/renderer/assets/index.css',
      ),
    ).toBe(
      'src: url("file:///app/out/renderer/assets/assets/inter.woff2") format("woff2"), url(data:font/woff2;base64,AA==) format("woff2")',
    );

    const makeFace = (family: string, src: string) => ({
      type: 5,
      cssText: `@font-face { font-family: "${family}"; src: ${src}; }`,
      style: {
        getPropertyValue: (name: string) =>
          name === 'font-family' ? `"${family}"` : '',
      },
    });

    const unreadableSheet = {
      href: 'https://blocked.example/style.css',
      get cssRules() {
        throw new Error('SecurityError');
      },
    };
    const appSheet = {
      href: 'http://localhost:4179/assets/index.css',
      cssRules: [
        makeFace(
          'Source Serif 4 Variable',
          'url("./source-serif.woff2") format("woff2-variations")',
        ),
        makeFace(
          'Ziegel Serif Symbols',
          'url("./ziegel-serif-symbols.woff2") format("woff2")',
        ),
        makeFace('KaTeX_Main', 'url("./KaTeX_Main.woff2") format("woff2")'),
        {
          type: 1,
          cssText: 'body { color: red; }',
        },
        {
          type: 4,
          cssText: '@media all { ... }',
          cssRules: [
            makeFace(
              'Inter Variable',
              'url("/fonts/inter.woff2") format("woff2-variations")',
            ),
          ],
        },
      ],
    };

    const collected = collectReaderFontFaceCss({
      baseURI: 'http://localhost:4179/index.html',
      styleSheets: [unreadableSheet, appSheet] as unknown as StyleSheetList,
    });

    expect(collected).toContain(
      'url("http://localhost:4179/assets/source-serif.woff2")',
    );
    expect(collected).toContain(
      'url("http://localhost:4179/assets/ziegel-serif-symbols.woff2")',
    );
    expect(collected).toContain(
      'url("http://localhost:4179/fonts/inter.woff2")',
    );
    expect(collected).not.toContain('KaTeX_Main');
    expect(collected).not.toContain('color: red');
  });

  it('allows same-origin bundled fonts in sanitized reader HTML CSP while blocking external sources', () => {
    const result = sanitizeSnapshotHtml('<p>Hello → world</p>');
    expect(result.html).toContain("font-src 'self' data:;");
    expect(result.html).toContain("default-src 'none';");
  });
});
