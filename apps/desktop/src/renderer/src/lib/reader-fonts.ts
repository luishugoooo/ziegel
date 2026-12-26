const READER_FONT_FAMILIES = new Set([
  'Inter Variable',
  'Source Serif 4 Variable',
  'JetBrains Mono Variable',
  'Ziegel Sans Symbols',
  'Ziegel Serif Symbols',
]);

const CSS_URL_PATTERN = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/g;
const FONT_FACE_RULE_TYPE = 5;

function normalizeFontFamily(raw: string): string {
  return raw.trim().replace(/^['"]|['"]$/g, '');
}

/**
 * Resolve relative CSS `url(...)` references against `baseUrl` so `@font-face`
 * rules copied from the renderer work inside `about:srcdoc` reader iframes.
 */
export function resolveCssUrls(cssText: string, baseUrl: string): string {
  return cssText.replace(
    CSS_URL_PATTERN,
    (match, dq?: string, sq?: string, bare?: string) => {
      const raw = dq ?? sq ?? bare ?? '';
      if (!raw || /^(?:data:|blob:|https?:|file:)/i.test(raw)) return match;
      try {
        const resolved = new URL(raw, baseUrl).href;
        return `url("${resolved.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`;
      } catch {
        return match;
      }
    },
  );
}

interface RuleLike {
  type?: number;
  cssText: string;
  style?: { getPropertyValue(name: string): string };
  cssRules?: ArrayLike<RuleLike>;
}

interface StyleSheetLike {
  href?: string | null;
  cssRules?: ArrayLike<RuleLike>;
}

function collectFromRuleList(
  rules: ArrayLike<RuleLike>,
  baseUrl: string,
  out: string[],
) {
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule) continue;
    if (rule.type === FONT_FACE_RULE_TYPE) {
      const family = normalizeFontFamily(
        rule.style?.getPropertyValue('font-family') ?? '',
      );
      if (READER_FONT_FAMILIES.has(family)) {
        out.push(resolveCssUrls(rule.cssText, baseUrl));
      }
    } else if (rule.cssRules) {
      collectFromRuleList(rule.cssRules, baseUrl, out);
    }
  }
}

const fontFaceCache = new WeakMap<
  Pick<Document, 'styleSheets' | 'baseURI'>,
  { sheets: StyleSheetLike[]; ruleCounts: number[]; css: string }
>();

/**
 * Collect `@font-face` declarations for Ziegel's bundled reader fonts from the
 * parent document stylesheets with absolute URLs suitable for `srcdoc` iframes.
 */
export function collectReaderFontFaceCss(
  doc: Pick<Document, 'styleSheets' | 'baseURI'>,
): string {
  const sheets = doc.styleSheets as unknown as ArrayLike<StyleSheetLike>;
  const cached = fontFaceCache.get(doc);
  if (cached && cached.sheets.length === sheets.length) {
    let matches = true;
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i];
      if (sheet !== cached.sheets[i]) {
        matches = false;
        break;
      }
      let ruleCount = -1;
      try {
        ruleCount = sheet?.cssRules?.length ?? 0;
      } catch {
        ruleCount = -1;
      }
      if (ruleCount !== cached.ruleCounts[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return cached.css;
  }
  const out: string[] = [];
  const sheetRefs: StyleSheetLike[] = [];
  const ruleCounts: number[] = [];
  let hadError = false;
  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i];
    sheetRefs.push(sheet);
    if (!sheet) {
      ruleCounts.push(0);
      continue;
    }
    let rules: ArrayLike<RuleLike> | undefined;
    try {
      rules = sheet.cssRules;
    } catch {
      hadError = true;
      ruleCounts.push(-1);
      continue;
    }
    ruleCounts.push(rules?.length ?? 0);
    if (!rules) continue;
    collectFromRuleList(rules, sheet.href || doc.baseURI, out);
  }
  const css = out.join('\n');
  if (css || !hadError) {
    fontFaceCache.set(doc, { sheets: sheetRefs, ruleCounts, css });
  }
  return css;
}
