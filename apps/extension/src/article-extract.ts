import { Readability } from '@mozilla/readability';

export interface SrcsetCandidate {
  url: string;
  width?: number;
  density?: number;
}

export interface ExtractedArticle {
  html: string;
  title?: string;
  lang?: string;
  dir?: string;
  isArticle: boolean;
}

interface ExtractedMetadata {
  title?: string;
  kicker?: string;
  dek?: string;
  byline?: string;
  siteName?: string;
  publishedTime?: string;
  lang?: string;
  dir?: string;
}

const HARD_STRIP_SELECTOR = [
  'script',
  'noscript',
  'style',
  'link',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'template',
  'select',
  'button',
  'textarea',
  'input',
  'form',
  'dialog',
  'audio',
  'video',
  'track',
  'animate',
  'set',
  'animatemotion',
  'animatetransform',
  'foreignobject',
].join(',');

const CHROME_SELECTOR = [
  'nav',
  'footer',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="search"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menubar"]',
  '[role="menu"]',
  '[role="toolbar"]',
  '[aria-modal="true"]',
  '#onetrust-consent-sdk',
  '#CybotCookiebotDialog',
  '#comments',
  '#disqus_thread',
  '.sr-only',
  '.visually-hidden',
].join(',');

const CHROME_CLASS_OR_ID_PATTERN =
  /(?:cookie-(?:banner|consent)|consent-banner|newsletter|social-share|share-bar|share-buttons|share-tools|article-actions|comment-count|comments-section|related-articles|recommended-articles|read-more|promo-box|google-preferred|google-showcase|paywall-banner|subscription-banner|skip-link|screen-reader-text)/i;

const MEDIAWIKI_STRIP_SELECTOR = [
  '.mw-editsection',
  '.mw-jump-link',
  '.mw-indicators',
  '.mw-empty-elt',
  '.mw-authority-control',
  '.mw-cite-backlink',
  '.mw-references-wrap .mw-cite-backlink',
  '.vector-header-container',
  '.vector-column-start',
  '.vector-column-end',
  '.vector-page-toolbar',
  '.vector-page-titlebar-toc',
  '.vector-dropdown',
  '.mw-footer-container',
  '#mw-navigation',
  '#mw-panel',
  '#mw-head',
  '#footer',
  '#siteSub',
  '#contentSub',
  '#catlinks',
  '#toc',
  '.toc',
  '.navbox',
  '.vertical-navbox',
  '.sistersitebox',
  '.catlinks',
  '.noprint',
  '.ambox',
  '.tmbox',
  '.ombox',
  '.cmbox',
  '.imbox',
  '.fmbox',
  '.mbox-small',
  '.metadata',
  '.printfooter',
  '.portal',
  '.stub',
  '.shortdescription',
  '.hatnote',
  '.dablink',
  '.rellink',
  '.magnify',
  'span.Z3988',
].join(',');

const MATH_CONTAINER_SELECTOR =
  'math, .mwe-math-element, .mwe-math-mathml-inline, .mwe-math-mathml-display, .mwe-math-mathml-a11y, .katex, .katex-mathml, mjx-container, mjx-assistive-mml';

const LAZY_SRC_ATTRS = [
  'data-hi-res-src',
  'data-src',
  'data-original',
  'data-lazy-src',
  'data-actualsrc',
  'data-url',
  'data-image',
];

const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset'];

const ALLOWED_HTML_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title']),
  img: new Set(['src', 'alt', 'width', 'height', 'title']),
  td: new Set(['colspan', 'rowspan', 'headers']),
  th: new Set(['colspan', 'rowspan', 'scope', 'headers']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'reversed', 'type']),
  li: new Set(['value']),
  details: new Set(['open']),
  time: new Set(['datetime']),
  abbr: new Set(['title']),
  q: new Set(['cite']),
  blockquote: new Set(['cite']),
  code: new Set(['class']),
  pre: new Set(['class']),
};

const SVG_KEEP_ATTRS = new Set(
  'viewBox preserveAspectRatio width height x y x1 x2 y1 y2 cx cy r rx ry d points transform fill stroke color fill-rule clip-rule stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset opacity fill-opacity stroke-opacity offset stop-color stop-opacity gradientUnits gradientTransform patternUnits patternContentUnits patternTransform clip-path mask text-anchor font-size font-family xmlns'.split(
    ' ',
  ),
);

const MATH_KEEP_ATTRS = new Set(
  'display mathvariant mathsize mathcolor mathbackground stretchy symmetric fence separator form lspace rspace accent accentunder linethickness columnalign rowalign columnspan rowspan notation xmlns'.split(
    ' ',
  ),
);

function cleanSpace(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function isPlaceholderImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'about:blank' || trimmed === 'data:,')
    return true;
  if (/^data:image\/svg\+xml/i.test(trimmed)) return true;
  if (
    /^data:image\/gif;base64,R0lGODlhAQAB/i.test(trimmed) ||
    /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Parse an HTML `srcset` attribute according to the image candidate string
 * grammar, preserving commas that appear inside image CDN URLs (e.g.
 * `/f_auto,q_80,w_1200/image.jpg 1200w`).
 */
export function parseSrcset(srcset: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  const input = srcset.trim();
  let index = 0;

  while (index < input.length) {
    while (index < input.length && /[\s,]/.test(input[index])) index++;
    if (index >= input.length) break;

    const urlStart = index;
    while (index < input.length && !/\s/.test(input[index])) index++;
    let url = input.slice(urlStart, index);

    // A URL ending with a trailing comma has no descriptor and ends the candidate.
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
      if (url) candidates.push({ url });
      continue;
    }

    while (index < input.length && /\s/.test(input[index])) index++;
    const descStart = index;
    let inParens = false;
    while (index < input.length) {
      const ch = input[index];
      if (ch === '(') inParens = true;
      else if (ch === ')') inParens = false;
      else if (ch === ',' && !inParens) {
        index++;
        break;
      }
      index++;
    }
    const descriptor = input.slice(descStart, index).replace(/,$/, '').trim();

    if (!url) continue;
    const widthMatch = /^(\d+)w$/i.exec(descriptor);
    const densityMatch = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor);
    candidates.push({
      url,
      ...(widthMatch ? { width: Number(widthMatch[1]) } : {}),
      ...(densityMatch ? { density: Number(densityMatch[1]) } : {}),
    });
  }

  return candidates;
}

export function pickBestSrcsetUrl(
  srcset: string | null | undefined,
): string | null {
  if (!srcset) return null;
  const candidates = parseSrcset(srcset).filter(
    (candidate) => !isPlaceholderImageUrl(candidate.url),
  );
  if (!candidates.length) return null;

  const withWidth = candidates.filter(
    (candidate): candidate is SrcsetCandidate & { width: number } =>
      candidate.width !== undefined && candidate.width > 0,
  );
  if (withWidth.length) {
    withWidth.sort((a, b) => a.width - b.width);
    // Prefer a crisp high-res image around 1000-1800px without pulling 6000px raw scans.
    const ideal = withWidth.find(
      (candidate) => candidate.width >= 960 && candidate.width <= 1920,
    );
    if (ideal) return ideal.url;
    const belowCap = [...withWidth]
      .reverse()
      .find((candidate) => candidate.width <= 2400);
    return (belowCap ?? withWidth[0]).url;
  }

  const withDensity = candidates.filter(
    (candidate): candidate is SrcsetCandidate & { density: number } =>
      candidate.density !== undefined && candidate.density > 0,
  );
  if (withDensity.length) {
    withDensity.sort((a, b) => a.density - b.density);
    const preferred =
      withDensity.find(
        (candidate) => candidate.density >= 1.5 && candidate.density <= 2.5,
      ) ?? withDensity.at(-1);
    return preferred?.url ?? null;
  }

  return candidates[0].url;
}

function isRasterSourceType(type: string | null): boolean {
  if (!type) return true;
  return /^image\/(?:png|jpe?g|gif|webp|avif)$/i.test(type.trim());
}

export function resolveImageSource(
  original: HTMLImageElement,
  clone: Element,
): string | null {
  // 1. Check <picture><source srcset> for raster formats first.
  const picture =
    original.parentElement?.localName.toLowerCase() === 'picture'
      ? original.parentElement
      : clone.parentElement?.localName.toLowerCase() === 'picture'
        ? clone.parentElement
        : null;
  if (picture) {
    for (const source of Array.from(picture.querySelectorAll('source'))) {
      if (!isRasterSourceType(source.getAttribute('type'))) continue;
      const fromPicture = pickBestSrcsetUrl(
        source.getAttribute('srcset') ?? source.getAttribute('data-srcset'),
      );
      if (fromPicture) return fromPicture;
    }
  }

  // 2. Check srcset / lazy srcset on the image itself.
  for (const attr of ['srcset', ...LAZY_SRCSET_ATTRS]) {
    const candidate = pickBestSrcsetUrl(
      original.getAttribute(attr) ?? clone.getAttribute(attr),
    );
    if (candidate) return candidate;
  }

  // 3. Check lazy-loading data-* attributes (especially when src is a placeholder).
  for (const attr of LAZY_SRC_ATTRS) {
    const candidate = original.getAttribute(attr) ?? clone.getAttribute(attr);
    if (candidate && !isPlaceholderImageUrl(candidate)) return candidate.trim();
  }

  // 4. Check live browser currentSrc, then src attribute.
  const current = original.currentSrc;
  if (current && !isPlaceholderImageUrl(current)) return current.trim();
  const src = original.getAttribute('src') ?? clone.getAttribute('src');
  if (src && !isPlaceholderImageUrl(src)) return src.trim();
  return null;
}

function isTinyTrackingImage(
  original: HTMLImageElement,
  clone: Element,
): boolean {
  const naturalW = original.naturalWidth;
  const naturalH = original.naturalHeight;
  if (naturalW > 0 && naturalH > 0 && naturalW <= 3 && naturalH <= 3) {
    return true;
  }
  const attrW = Number(clone.getAttribute('width'));
  const attrH = Number(clone.getAttribute('height'));
  return (
    Number.isFinite(attrW) &&
    Number.isFinite(attrH) &&
    attrW > 0 &&
    attrH > 0 &&
    attrW <= 3 &&
    attrH <= 3
  );
}

function tryRasterizeSvgImage(
  original: HTMLImageElement,
  doc: Document,
): string | null {
  if (
    !original.complete ||
    original.naturalWidth < 32 ||
    original.naturalHeight < 32
  ) {
    return null;
  }
  try {
    const maxDim = 1600;
    const scale = Math.min(
      2,
      maxDim / Math.max(original.naturalWidth, original.naturalHeight),
    );
    const width = Math.max(1, Math.round(original.naturalWidth * scale));
    const height = Math.max(1, Math.round(original.naturalHeight * scale));
    const canvas = doc.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(original, 0, 0, width, height);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

function isVisuallyHidden(el: Element, win: Window | null): boolean {
  if (el.hasAttribute('hidden')) return true;
  const styleAttr = el.getAttribute('style') ?? '';
  if (
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(
      styleAttr,
    )
  ) {
    return true;
  }
  if (!win || typeof win.getComputedStyle !== 'function') return false;
  try {
    const computed = win.getComputedStyle(el);
    if (computed.display === 'none' || computed.visibility === 'hidden') {
      return true;
    }
  } catch {
    // Ignore detached or non-stylable nodes.
  }
  return false;
}

function isInsideMath(el: Element): boolean {
  return Boolean(el.closest(MATH_CONTAINER_SELECTOR));
}

function promoteMathElements(root: Element): void {
  // Wikipedia / MediaWiki math: promote <math> out of hidden wrapper, drop SVG fallback.
  for (const wrapper of Array.from(
    root.querySelectorAll('.mwe-math-element'),
  )) {
    const math = wrapper.querySelector('math');
    if (!math) continue;
    const isDisplay =
      Boolean(wrapper.querySelector('.mwe-math-mathml-display')) ||
      math.getAttribute('display') === 'block';
    for (const annotation of Array.from(
      math.querySelectorAll('annotation, annotation-xml'),
    )) {
      annotation.remove();
    }
    if (isDisplay) math.setAttribute('display', 'block');
    math.removeAttribute('style');
    math.removeAttribute('aria-hidden');
    wrapper.replaceChildren(math);
  }

  // KaTeX: promote <math> from .katex-mathml, drop .katex-html spans.
  for (const katex of Array.from(
    root.querySelectorAll('.katex-display, .katex'),
  )) {
    if (!root.contains(katex)) continue;
    const math = katex.querySelector('math');
    if (!math) continue;
    const isDisplay = katex.classList.contains('katex-display');
    for (const annotation of Array.from(
      math.querySelectorAll('annotation, annotation-xml'),
    )) {
      annotation.remove();
    }
    if (isDisplay) math.setAttribute('display', 'block');
    math.removeAttribute('style');
    math.removeAttribute('aria-hidden');
    katex.replaceWith(math);
  }

  // MathJax v3: promote <math> from mjx-assistive-mml if present.
  for (const mjx of Array.from(root.querySelectorAll('mjx-container'))) {
    const math = mjx.querySelector('mjx-assistive-mml math, math');
    if (!math) continue;
    const isDisplay = mjx.getAttribute('display') === 'true';
    for (const annotation of Array.from(
      math.querySelectorAll('annotation, annotation-xml'),
    )) {
      annotation.remove();
    }
    if (isDisplay) math.setAttribute('display', 'block');
    math.removeAttribute('style');
    math.removeAttribute('aria-hidden');
    mjx.replaceWith(math);
  }

  // Strip stray <annotation> elements from any standalone MathML.
  for (const annotation of Array.from(
    root.querySelectorAll('math annotation, math annotation-xml'),
  )) {
    annotation.remove();
  }
}

function readMeta(doc: Document, names: string[]): string | undefined {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const metas = Array.from(doc.querySelectorAll('meta[content]'));
  for (const name of wanted) {
    for (const el of metas) {
      const prop = el.getAttribute('property')?.toLowerCase();
      const attrName = el.getAttribute('name')?.toLowerCase();
      if (prop === name || attrName === name) {
        const content = cleanSpace(el.getAttribute('content'));
        if (content) return content;
      }
    }
  }
  return undefined;
}

function readJsonLdArticle(doc: Document): Record<string, unknown> | undefined {
  for (const script of Array.from(
    doc.querySelectorAll('script[type="application/ld+json"]'),
  )) {
    try {
      const parsed = JSON.parse(script.textContent ?? '');
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length) {
        const item = queue.shift();
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        if (Array.isArray(record['@graph'])) queue.push(...record['@graph']);
        const rawType = record['@type'];
        const types = Array.isArray(rawType) ? rawType : [rawType];
        if (
          types.some(
            (type) =>
              typeof type === 'string' &&
              /(?:Article|BlogPosting|NewsArticle|ScholarlyArticle|Report|WebPage)$/i.test(
                type,
              ),
          )
        ) {
          return record;
        }
      }
    } catch {
      // Ignore malformed JSON-LD.
    }
  }
  return undefined;
}

function extractAuthorNames(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return cleanSpace(value) || undefined;
  if (Array.isArray(value)) {
    const names = value
      .map((entry) => extractAuthorNames(entry))
      .filter((name): name is string => Boolean(name));
    return names.length ? [...new Set(names)].join(', ') : undefined;
  }
  if (typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name;
    return typeof name === 'string' ? cleanSpace(name) || undefined : undefined;
  }
  return undefined;
}

function cleanTitle(
  raw: string | undefined,
  siteName?: string,
): string | undefined {
  const value = cleanSpace(raw);
  if (!value) return undefined;
  if (siteName) {
    const escaped = siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = value
      .replace(new RegExp(`\\s*[|–—·:-]\\s*${escaped}\\s*$`, 'i'), '')
      .trim();
    if (stripped.length >= 4) return stripped;
  }
  return value;
}

function formatPublishedDate(
  raw: string | undefined,
  lang?: string,
): string | undefined {
  const value = cleanSpace(raw);
  if (!value) return undefined;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value.length <= 48 ? value : undefined;
  try {
    return new Intl.DateTimeFormat(lang || 'en', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(new Date(parsed));
  } catch {
    return new Date(parsed).toISOString().slice(0, 10);
  }
}

function extractPageMetadata(
  doc: Document,
  baseUrl: string,
): ExtractedMetadata {
  const ld = readJsonLdArticle(doc);
  const lang =
    cleanSpace(
      doc.documentElement.getAttribute('lang') ??
        readMeta(doc, ['og:locale'])?.replace('_', '-'),
    ) || undefined;
  const dir = cleanSpace(doc.documentElement.getAttribute('dir')) || undefined;
  const hostname = URL.parse(baseUrl)?.hostname.replace(/^www\./, '');
  const siteName =
    readMeta(doc, ['og:site_name', 'application-name']) ??
    (typeof ld?.publisher === 'object' &&
    ld.publisher &&
    'name' in ld.publisher &&
    typeof (ld.publisher as { name?: unknown }).name === 'string'
      ? cleanSpace((ld.publisher as { name: string }).name)
      : undefined) ??
    hostname;

  const firstHeadingEl =
    doc.querySelector('#firstHeading') ??
    doc.querySelector('article h1, main h1, h1');
  const kickerEl = Array.from(
    doc.querySelectorAll('article [class], header [class]'),
  ).find((el) =>
    /(?:kicker|eyebrow|overline|rubric)/i.test(el.getAttribute('class') ?? ''),
  );
  const rawKicker = cleanSpace(kickerEl?.textContent);
  let firstHeading = cleanSpace(firstHeadingEl?.textContent);
  if (
    firstHeading &&
    rawKicker &&
    kickerEl &&
    firstHeadingEl?.contains(kickerEl) &&
    firstHeading.startsWith(rawKicker)
  ) {
    const remainder = firstHeading.slice(rawKicker.length).trim();
    if (remainder.length >= 4) firstHeading = remainder;
  }
  const ldHeadline =
    typeof ld?.headline === 'string' ? cleanSpace(ld.headline) : undefined;
  const title =
    firstHeading ||
    ldHeadline ||
    cleanTitle(readMeta(doc, ['og:title', 'twitter:title']), siteName) ||
    cleanTitle(doc.title, siteName);

  const kicker =
    rawKicker &&
    rawKicker.length <= 60 &&
    rawKicker.toLowerCase() !== title?.toLowerCase()
      ? rawKicker
      : undefined;

  const dekEl = Array.from(
    doc.querySelectorAll('article [class], header [class]'),
  ).find((el) =>
    /(?:summary|standfirst|subtitle|dek)/i.test(el.getAttribute('class') ?? ''),
  );
  const rawDek = cleanSpace(dekEl?.textContent);
  const dek =
    rawDek && rawDek.length >= 20 && rawDek.length <= 450 ? rawDek : undefined;

  const bylineEl =
    doc.querySelector('[rel="author"], [itemprop="author"]') ??
    Array.from(doc.querySelectorAll('[class]')).find((el) =>
      /\bbyline\b/i.test(el.getAttribute('class') ?? ''),
    );
  const byline =
    extractAuthorNames(ld?.author) ??
    readMeta(doc, ['author', 'article:author', 'dc.creator', 'byl']) ??
    cleanSpace(bylineEl?.textContent) ??
    undefined;

  const timeEl = doc.querySelector(
    'article time[datetime], main time[datetime], time[datetime]',
  );
  const publishedRaw =
    (typeof ld?.datePublished === 'string' ? ld.datePublished : undefined) ??
    readMeta(doc, [
      'article:published_time',
      'datePublished',
      'pubdate',
      'publishdate',
      'dc.date.issued',
      'dc.date',
    ]) ??
    timeEl?.getAttribute('datetime') ??
    undefined;

  return {
    title,
    kicker,
    dek,
    byline: byline && byline.length <= 160 ? byline : undefined,
    siteName: siteName || undefined,
    publishedTime: formatPublishedDate(publishedRaw, lang),
    lang,
    dir,
  };
}

function isMediaWikiPage(doc: Document): boolean {
  if (doc.querySelector('#mw-content-text .mw-parser-output')) return true;
  const generator = readMeta(doc, ['generator']);
  return Boolean(generator && /MediaWiki/i.test(generator));
}

function isSmallIconSvg(svg: Element): boolean {
  if (svg.closest('figure, .figure, .chart, .diagram, .equation')) return false;
  const w = Number.parseFloat(svg.getAttribute('width') ?? '');
  const h = Number.parseFloat(svg.getAttribute('height') ?? '');
  if (Number.isFinite(w) && Number.isFinite(h) && w <= 36 && h <= 36) {
    return true;
  }
  const viewBox = svg
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    viewBox &&
    viewBox.length === 4 &&
    viewBox.every(Number.isFinite) &&
    viewBox[2] <= 36 &&
    viewBox[3] <= 36
  ) {
    return true;
  }
  // Small SVGs with only 1-2 paths and no dimensions are almost always UI icons.
  if (!Number.isFinite(w) && !Number.isFinite(h) && !viewBox) {
    const shapes = svg.querySelectorAll(
      'path, circle, rect, line, polygon, polyline',
    );
    if (shapes.length <= 3 && !svg.querySelector('text')) return true;
  }
  return false;
}

function isPromoOrNoiseBlock(el: Element): boolean {
  const text = cleanSpace(el.textContent);
  if (!text) return false;
  if (text.length > 320) return false;
  // Detect newsletter / Google Discover / app-install / social CTA boxes embedded in articles.
  if (
    /\b(?:google-suche|jetzt aktivieren|newsletter abonnieren|subscribe to our newsletter|sign up for our newsletter|follow us on|share this article|read more:|mehr erfahren)\b/i.test(
      text,
    )
  ) {
    const paragraphs = el.querySelectorAll('p').length;
    if (paragraphs <= 2) return true;
  }
  return false;
}

function sanitizeExtractedSubtree(
  container: Element,
  baseUrl: string,
  registerResource: (value: string) => string | null,
): void {
  // Remove any remaining unsafe elements.
  for (const el of Array.from(
    container.querySelectorAll(HARD_STRIP_SELECTOR),
  )) {
    el.remove();
  }

  // Unwrap <picture> elements so clean <img> remains.
  for (const picture of Array.from(container.querySelectorAll('picture'))) {
    const img = picture.querySelector('img');
    if (img) picture.replaceWith(img);
    else picture.remove();
  }
  for (const source of Array.from(container.querySelectorAll('source'))) {
    source.remove();
  }

  // Remove UI icon SVGs and promo blocks.
  for (const svg of Array.from(container.querySelectorAll('svg'))) {
    if (isSmallIconSvg(svg)) svg.remove();
  }
  for (const block of Array.from(
    container.querySelectorAll('aside, section, div, p'),
  )) {
    if (!container.contains(block)) continue;
    if (
      block.tagName.toLowerCase() === 'aside' &&
      !block.classList.contains('infobox') &&
      !block.querySelector('figure, table') &&
      cleanSpace(block.textContent).length < 280
    ) {
      if (isPromoOrNoiseBlock(block)) {
        block.remove();
        continue;
      }
    }
    if (
      block.children.length <= 4 &&
      !block.querySelector('figure, table, pre, math') &&
      isPromoOrNoiseBlock(block)
    ) {
      block.remove();
    }
  }

  // Clean attributes on every remaining element.
  for (const el of Array.from(container.querySelectorAll('*'))) {
    if (!container.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    const ns = el.namespaceURI;
    const isSvg =
      ns === 'http://www.w3.org/2000/svg' ||
      tag === 'svg' ||
      Boolean(el.closest('svg'));
    const isMath =
      ns === 'http://www.w3.org/1998/Math/MathML' ||
      tag === 'math' ||
      Boolean(el.closest('math'));

    if (tag === 'img') {
      const rawSrc = el.getAttribute('src')?.trim() ?? '';
      const alt = cleanSpace(el.getAttribute('alt'));
      if (!rawSrc || isPlaceholderImageUrl(rawSrc)) {
        // Keep alt-only images only when they came from a tainted canvas fallback.
        if (el.getAttribute('data-ziegel-canvas-fallback') === '1' && alt) {
          el.removeAttribute('src');
        } else {
          el.remove();
          continue;
        }
      } else {
        const resolved = registerResource(rawSrc);
        if (resolved) el.setAttribute('src', resolved);
        else {
          el.remove();
          continue;
        }
      }
    }

    const allowedHtml = ALLOWED_HTML_ATTRS[tag];
    for (const { name, value } of Array.from(el.attributes)) {
      const lower = name.toLowerCase();
      if (isSvg) {
        if (!SVG_KEEP_ATTRS.has(name) && !SVG_KEEP_ATTRS.has(lower)) {
          el.removeAttribute(name);
        }
        continue;
      }
      if (isMath) {
        if (!MATH_KEEP_ATTRS.has(name) && !MATH_KEEP_ATTRS.has(lower)) {
          el.removeAttribute(name);
        }
        continue;
      }
      if (lower === 'id') {
        if (!value.trim()) el.removeAttribute(name);
        continue;
      }
      if (lower === 'lang' || lower === 'dir') continue;
      if (lower === 'class') {
        // Keep only Ziegel helper classes or code language classes.
        const kept = value
          .split(/\s+/)
          .filter(
            (token) =>
              token.startsWith('ziegel-') ||
              token === 'infobox' ||
              ((tag === 'code' || tag === 'pre') &&
                token.startsWith('language-')),
          );
        if (kept.length) el.setAttribute('class', kept.join(' '));
        else el.removeAttribute('class');
        continue;
      }
      if (tag === 'a' && lower === 'href') {
        const trimmed = value.trim();
        if (trimmed.startsWith('#')) {
          el.setAttribute('href', trimmed);
        } else {
          const url = URL.parse(trimmed, baseUrl);
          if (url && ['http:', 'https:', 'mailto:'].includes(url.protocol)) {
            el.setAttribute('href', url.href);
          } else {
            el.removeAttribute(name);
          }
        }
        continue;
      }
      if (!allowedHtml?.has(lower)) {
        el.removeAttribute(name);
      }
    }

    // Strip empty <a> tags wrapping nothing.
    if (
      tag === 'a' &&
      !cleanSpace(el.textContent) &&
      !el.querySelector('img, svg, math')
    ) {
      el.remove();
    }
  }

  // Prune empty non-void container blocks from bottom up.
  const voidOrMedia = new Set([
    'img',
    'br',
    'hr',
    'wbr',
    'col',
    'td',
    'th',
    'svg',
    'math',
  ]);
  const all = Array.from(
    container.querySelectorAll('div, section, aside, figure, p, ul, ol, span'),
  ).reverse();
  for (const el of all) {
    if (!container.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    if (voidOrMedia.has(tag)) continue;
    if (
      !cleanSpace(el.textContent) &&
      !el.querySelector('img, svg, math, hr, table, pre')
    ) {
      el.remove();
    }
  }
}

function findLeadFigure(
  root: Element,
  extractedBody: Element,
  baseUrl: string,
): Element | null {
  const existingSrcs = new Set(
    Array.from(extractedBody.querySelectorAll('img'))
      .map((img) => img.getAttribute('src')?.trim())
      .filter((src): src is string => Boolean(src)),
  );
  const candidates = [
    ...Array.from(
      root.querySelectorAll(
        'article header figure, main header figure, article > figure',
      ),
    ),
    ...Array.from(root.querySelectorAll('figure')).filter((fig) =>
      /(?:article__media|hero|lead-image|featured-image)/i.test(
        `${fig.getAttribute('class') ?? ''} ${fig.parentElement?.getAttribute('class') ?? ''}`,
      ),
    ),
  ];
  for (const figure of candidates) {
    const img = figure.querySelector('img');
    const src = img?.getAttribute('src')?.trim();
    if (!src || isPlaceholderImageUrl(src)) continue;
    const abs = URL.parse(src, baseUrl)?.href ?? src;
    if (existingSrcs.has(src) || existingSrcs.has(abs)) return null;
    const clone = figure.cloneNode(true) as Element;
    return clone;
  }
  return null;
}

function normalizeTextForCompare(value: string): string {
  return cleanSpace(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function removeDuplicateOpeningHeading(
  body: Element,
  title: string | undefined,
): void {
  if (!title) return;
  const normalizedTitle = normalizeTextForCompare(title);
  if (!normalizedTitle) return;
  const heading = body.querySelector('h1, h2');
  if (!heading) return;
  // Only remove if it appears near the very start of the body.
  const firstTextBefore = cleanSpace(
    (() => {
      let text = '';
      let cursor: Node | null = heading;
      while (cursor && cursor !== body) {
        let prev = cursor.previousSibling;
        while (prev) {
          text += prev.textContent ?? '';
          prev = prev.previousSibling;
        }
        cursor = cursor.parentNode;
      }
      return text;
    })(),
  );
  if (firstTextBefore.length > 80) return;
  if (normalizeTextForCompare(heading.textContent ?? '') === normalizedTitle) {
    heading.remove();
  }
}

function createEmptyDocument(doc: Document, title = ''): Document {
  if (doc.implementation?.createHTMLDocument) {
    return doc.implementation.createHTMLDocument(title);
  }
  const copy = doc.cloneNode(true) as Document;
  const root = copy.documentElement;
  for (const attr of Array.from(root.attributes)) {
    root.removeAttribute(attr.name);
  }
  const head = copy.querySelector('head') ?? copy.createElement('head');
  const body = copy.querySelector('body') ?? copy.createElement('body');
  head.replaceChildren();
  body.replaceChildren();
  for (const attr of Array.from(body.attributes)) {
    body.removeAttribute(attr.name);
  }
  if (title) {
    const titleEl = copy.createElement('title');
    titleEl.textContent = title;
    head.append(titleEl);
  }
  root.replaceChildren(head, body);
  return copy;
}

function createWorkingDocument(doc: Document): {
  cloneDoc: Document;
  cloneRoot: HTMLElement;
} {
  if (doc.implementation?.createHTMLDocument) {
    const cloneDoc = doc.implementation.createHTMLDocument(doc.title || '');
    const cloneRoot = doc.documentElement.cloneNode(true) as HTMLElement;
    cloneDoc.documentElement.replaceWith(cloneRoot);
    return { cloneDoc, cloneRoot };
  }
  const cloneDoc = doc.cloneNode(true) as Document;
  return { cloneDoc, cloneRoot: cloneDoc.documentElement };
}

export function extractCleanSnapshotDocument(
  doc: Document,
  baseUrl: string,
  registerResource: (value: string) => string | null,
): ExtractedArticle {
  const meta = extractPageMetadata(doc, baseUrl);
  const mediaWiki = isMediaWikiPage(doc);
  const { cloneDoc, cloneRoot } = createWorkingDocument(doc);
  const win = doc.defaultView;

  // Walk live DOM and cloned DOM in lockstep to transfer live-only info
  // (computed visibility, loaded images, canvases, SVG diagrams) before any mutation.
  const originals = [
    doc.documentElement,
    ...Array.from(doc.documentElement.querySelectorAll('*')),
  ];
  const clones = [cloneRoot, ...Array.from(cloneRoot.querySelectorAll('*'))];
  const toRemove: Element[] = [];

  for (let i = 0; i < clones.length; i++) {
    const original = originals[i];
    const clone = clones[i];
    if (!original || !clone) continue;
    const tag = clone.localName.toLowerCase();

    if (
      tag !== 'html' &&
      tag !== 'head' &&
      tag !== 'body' &&
      !isInsideMath(original) &&
      !original.closest('details') &&
      isVisuallyHidden(original, win)
    ) {
      toRemove.push(clone);
      continue;
    }

    if (tag === 'img') {
      const origImg = original as HTMLImageElement;
      if (isTinyTrackingImage(origImg, clone)) {
        toRemove.push(clone);
        continue;
      }
      const resolved = resolveImageSource(origImg, clone);
      if (resolved) {
        // Rasterize loaded content SVG images (e.g. Wikipedia diagrams) to PNG so
        // they survive desktop raster sanitization cleanly.
        if (
          /\.svg(?:[?#]|$)/i.test(resolved) ||
          /^data:image\/svg\+xml/i.test(resolved)
        ) {
          const rasterized = tryRasterizeSvgImage(origImg, doc);
          if (rasterized) clone.setAttribute('src', rasterized);
          else clone.setAttribute('src', resolved);
        } else {
          clone.setAttribute('src', resolved);
        }
      } else {
        clone.removeAttribute('src');
      }
    } else if (tag === 'canvas') {
      const img = cloneDoc.createElement('img');
      img.setAttribute(
        'alt',
        cleanSpace(
          clone.getAttribute('alt') ??
            clone.getAttribute('aria-label') ??
            clone.textContent,
        ),
      );
      try {
        const dataUrl = (original as HTMLCanvasElement).toDataURL('image/png');
        if (dataUrl && !isPlaceholderImageUrl(dataUrl)) {
          img.setAttribute('src', dataUrl);
        } else {
          img.setAttribute('data-ziegel-canvas-fallback', '1');
        }
      } catch {
        img.setAttribute('data-ziegel-canvas-fallback', '1');
      }
      clone.replaceWith(img);
    }
  }

  for (const hidden of toRemove) hidden.remove();

  // Promote MathML across Wikipedia, KaTeX, MathJax before stripping chrome.
  promoteMathElements(cloneRoot);

  // Strip active/form elements and unambiguous page chrome.
  for (const el of Array.from(
    cloneRoot.querySelectorAll(HARD_STRIP_SELECTOR),
  )) {
    el.remove();
  }
  for (const el of Array.from(cloneRoot.querySelectorAll(CHROME_SELECTOR))) {
    if (
      el.localName.toLowerCase() === 'body' ||
      el.localName.toLowerCase() === 'html'
    )
      continue;
    el.remove();
  }
  for (const el of Array.from(cloneRoot.querySelectorAll('[class], [id]'))) {
    if (!cloneRoot.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    if (tag === 'body' || tag === 'html' || tag === 'article' || tag === 'main')
      continue;
    const tokens = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`;
    if (CHROME_CLASS_OR_ID_PATTERN.test(tokens)) {
      el.remove();
    }
  }
  if (mediaWiki) {
    for (const el of Array.from(
      cloneRoot.querySelectorAll(MEDIAWIKI_STRIP_SELECTOR),
    )) {
      el.remove();
    }
  }

  // Keep a backup of the pre-Readability body for hero-image rescue and fallback.
  const preReadabilityBody = cloneDoc.body?.cloneNode(true) as
    | HTMLElement
    | undefined;

  let articleBody: HTMLElement | null = null;
  let readabilityTitle: string | undefined;
  let readabilityByline: string | undefined;
  let readabilityExcerpt: string | undefined;
  let readabilitySiteName: string | undefined;
  let readabilityPublished: string | undefined;
  let readabilityDir: string | undefined;
  let isArticle = false;

  if (mediaWiki) {
    const parserOutput = cloneDoc.querySelector(
      '#mw-content-text .mw-parser-output',
    );
    if (parserOutput) {
      articleBody = cloneDoc.createElement('div');
      articleBody.append(...Array.from(parserOutput.childNodes));
      isArticle = true;
    }
  }

  if (!articleBody) {
    try {
      // Ensure Readability resolves relative URLs against the original page base.
      const base = cloneDoc.createElement('base');
      base.setAttribute('href', baseUrl);
      cloneDoc.head?.prepend(base);
      const parsed = new Readability<Node>(cloneDoc, {
        charThreshold: 120,
        keepClasses: false,
        serializer: (node) => node,
      }).parse();

      if (parsed?.content) {
        const candidate = cloneDoc.createElement('div');
        candidate.append(parsed.content);
        const extractedLen = cleanSpace(candidate.textContent).length;
        const originalLen = cleanSpace(preReadabilityBody?.textContent).length;
        if (
          extractedLen >= 180 ||
          (extractedLen >= 80 &&
            originalLen > 0 &&
            extractedLen >= originalLen * 0.5)
        ) {
          articleBody = candidate;
          readabilityTitle = cleanSpace(parsed.title) || undefined;
          readabilityByline = cleanSpace(parsed.byline) || undefined;
          readabilityExcerpt = cleanSpace(parsed.excerpt) || undefined;
          readabilitySiteName = cleanSpace(parsed.siteName) || undefined;
          readabilityPublished = formatPublishedDate(
            parsed.publishedTime ?? undefined,
            meta.lang,
          );
          readabilityDir = cleanSpace(parsed.dir) || undefined;
          isArticle = true;
        }
      }
    } catch {
      // Fall back to cleaned semantic container below.
    }
  }

  // Graceful fallback for short or non-article pages (e.g. minimal HTML, canvases, tables).
  if (!articleBody) {
    const container =
      preReadabilityBody?.querySelector('article, main, [role="main"]') ??
      preReadabilityBody;
    articleBody = cloneDoc.createElement('div');
    if (container) {
      articleBody.append(
        ...Array.from(container.childNodes, (child) => child.cloneNode(true)),
      );
    }
  }

  // Rescue hero/lead figure if Readability stripped it from an article header.
  if (isArticle && !mediaWiki && preReadabilityBody) {
    const hero = findLeadFigure(preReadabilityBody, articleBody, baseUrl);
    if (hero) articleBody.prepend(hero);
  }

  const finalSiteName = meta.siteName ?? readabilitySiteName;
  const finalTitle = meta.title ?? cleanTitle(readabilityTitle, finalSiteName);
  const finalByline = meta.byline ?? readabilityByline;
  const finalPublished = meta.publishedTime ?? readabilityPublished;
  const finalDir = meta.dir ?? readabilityDir;

  // Sanitize extracted body and register image resources.
  sanitizeExtractedSubtree(articleBody, baseUrl, registerResource);

  // Deduplicate opening heading when we render a structured article header.
  if (isArticle && finalTitle) {
    removeDuplicateOpeningHeading(articleBody, finalTitle);
  }

  // Promote an explicit standfirst/dek into the article header and remove any duplicate opening paragraph.
  const candidateDek = meta.dek ?? (isArticle ? readabilityExcerpt : undefined);
  const firstParagraphEl = articleBody.querySelector('p');
  const firstParagraph = cleanSpace(firstParagraphEl?.textContent);
  const dekMatchesOpening = Boolean(
    candidateDek &&
      firstParagraph &&
      normalizeTextForCompare(firstParagraph).startsWith(
        normalizeTextForCompare(candidateDek).slice(0, 60),
      ),
  );
  if (
    isArticle &&
    meta.dek &&
    dekMatchesOpening &&
    firstParagraphEl &&
    normalizeTextForCompare(firstParagraph) ===
      normalizeTextForCompare(meta.dek)
  ) {
    firstParagraphEl.remove();
  }
  const showDek = Boolean(
    isArticle &&
      candidateDek &&
      candidateDek.length >= 24 &&
      normalizeTextForCompare(candidateDek) !==
        normalizeTextForCompare(finalTitle ?? '') &&
      (Boolean(meta.dek) || !dekMatchesOpening),
  );

  // Assemble the clean, self-contained semantic reader HTML document.
  const outDoc = createEmptyDocument(doc, finalTitle ?? '');
  if (meta.lang) outDoc.documentElement.setAttribute('lang', meta.lang);
  if (finalDir) outDoc.documentElement.setAttribute('dir', finalDir);

  const charset = outDoc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const policy = outDoc.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute(
    'content',
    "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  );
  outDoc.head.prepend(charset, policy);

  outDoc.body.setAttribute('class', 'ziegel-article');

  if (isArticle && finalTitle) {
    const header = outDoc.createElement('header');
    header.setAttribute('class', 'ziegel-article-header');

    const kickerParts = [
      finalSiteName,
      meta.kicker && meta.kicker.toLowerCase() !== finalSiteName?.toLowerCase()
        ? meta.kicker
        : undefined,
    ].filter((part): part is string => Boolean(part));
    if (kickerParts.length) {
      const kickerEl = outDoc.createElement('p');
      kickerEl.setAttribute('class', 'ziegel-article-kicker');
      kickerEl.textContent = kickerParts.join(' · ');
      header.append(kickerEl);
    }

    const h1 = outDoc.createElement('h1');
    h1.textContent = finalTitle;
    header.append(h1);

    if (showDek && candidateDek) {
      const dekEl = outDoc.createElement('p');
      dekEl.setAttribute('class', 'ziegel-article-dek');
      dekEl.textContent = candidateDek;
      header.append(dekEl);
    }

    const metaParts = [finalByline, finalPublished].filter(
      (part): part is string => Boolean(part),
    );
    if (metaParts.length) {
      const metaEl = outDoc.createElement('p');
      metaEl.setAttribute('class', 'ziegel-article-meta');
      metaEl.textContent = metaParts.join(' · ');
      header.append(metaEl);
    }

    outDoc.body.append(header);
  }

  const main = outDoc.createElement('main');
  main.setAttribute('class', 'ziegel-article-body');
  main.append(...Array.from(articleBody.childNodes));
  outDoc.body.append(main);

  return {
    html: `<!doctype html>\n${outDoc.documentElement.outerHTML}`,
    title: finalTitle,
    lang: meta.lang,
    dir: finalDir,
    isArticle,
  };
}
