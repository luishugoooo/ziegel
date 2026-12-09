import {
  type DefaultTreeAdapterTypes,
  html,
  parse,
  serialize,
  defaultTreeAdapter as tree,
} from 'parse5';
import type { ReaderTocItem } from '../../shared/ipc.js';
import {
  isRasterDataUrl,
  sanitizeInlineStyle,
  sanitizeMediaAttribute,
  sanitizeStylesheet,
} from './css-sanitizer.js';

type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;

export interface SanitizedHtmlResult {
  html: string;
  title?: string;
  toc: ReaderTocItem[];
  canonicalText: string;
}

interface SanitizeOptions {
  title?: string;
  sourceUrl?: string;
  inlineStylesheets?: string[];
  resolveResource?: (href: string) => string | undefined;
}

interface EpubLink {
  sectionIndex: number;
  fragment?: string;
}

const csp =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
const tags = (names: string) => new Set(names.split(' '));
const semantic = tags(
  'article section main header footer nav aside address div span p h1 h2 h3 h4 h5 h6 blockquote pre code kbd samp var em strong b i u s del ins mark small sub sup abbr cite q dfn time br wbr hr ul ol li dl dt dd table thead tbody tfoot tr th td caption colgroup col figure figcaption img picture source a details summary ruby rt rp bdi bdo',
);
const discarded = tags(
  'script noscript iframe frame frameset object embed applet base meta link form input button select textarea option optgroup fieldset audio video track template title plaintext xmp',
);
const math = tags(
  'math mrow mi mn mo mtext mspace ms mfrac msqrt mroot mstyle merror mpadded mphantom mfenced menclose msub msup msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd semantics',
);
const svg = tags(
  'svg g defs symbol use image path rect circle ellipse line polyline polygon text tspan title desc clipPath mask pattern linearGradient radialGradient stop',
);
const commonAttributes = tags(
  'class title lang dir role aria-label aria-hidden hidden',
);
const htmlAttributes: Record<string, Set<string>> = {
  img: tags('alt width height'),
  source: tags('media type width height'),
  td: tags('colspan rowspan headers'),
  th: tags('colspan rowspan scope headers'),
  col: tags('span'),
  colgroup: tags('span'),
  ol: tags('start reversed type'),
  li: tags('value'),
  details: tags('open'),
  time: tags('datetime'),
};
const svgAttributes = tags(
  'viewBox preserveAspectRatio width height x y x1 x2 y1 y2 cx cy r rx ry d points transform fill stroke color fill-rule clip-rule stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset opacity fill-opacity stroke-opacity offset stop-color stop-opacity gradientUnits gradientTransform patternUnits patternContentUnits patternTransform clip-path mask text-anchor font-size font-family',
);
const mathAttributes = tags(
  'display mathvariant mathsize mathcolor mathbackground stretchy symmetric fence separator form lspace rspace accent accentunder linethickness columnalign rowalign columnspan rowspan notation',
);
const block = tags(
  'article section main header footer nav aside address div p h1 h2 h3 h4 h5 h6 blockquote pre hr ul ol li dl dt dd table thead tbody tfoot tr th td caption figure figcaption details summary',
);
const asciiSpace = /[\t\n\f\r ]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject controls in URLs and IDs.
const control = /[\u0000-\u001f\u007f]/u;
const scheme = /^[a-z][a-z\d+.-]*:/i;

export function attr(element: Element, name: string): string | undefined {
  return element.attrs.find((attribute) => attribute.name === name)?.value;
}

export function* elements(parent: Parent): Generator<Element> {
  const stack = [...parent.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (!node || !tree.isElementNode(node)) continue;
    yield node;
    for (let index = node.childNodes.length - 1; index >= 0; index--)
      stack.push(node.childNodes[index]);
  }
}

function linkAttributes(
  element: Element,
  options: SanitizeOptions,
  epubLink?: (href: string) => EpubLink | undefined,
): Element['attrs'] {
  const href = (
    attr(element, 'href') ??
    attr(element, 'data-ziegel-href') ??
    attr(element, 'data-ziegel-external-href')
  )?.trim();
  if (!href || control.test(href)) return [];
  const internal = epubLink?.(href);
  if (internal) {
    const attrs = [
      {
        name: 'data-ziegel-epub-section',
        value: String(internal.sectionIndex),
      },
    ];
    if (internal.fragment)
      attrs.push(
        { name: 'data-ziegel-fragment', value: internal.fragment },
        {
          name: 'data-ziegel-href',
          value: `#${encodeURIComponent(internal.fragment)}`,
        },
      );
    return attrs;
  }
  if (href.startsWith('#')) return [{ name: 'data-ziegel-href', value: href }];
  try {
    const url = scheme.test(href)
      ? new URL(href)
      : new URL(href, options.sourceUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:')
      return [{ name: 'data-ziegel-external-href', value: url.href }];
  } catch {
    // Relative links without an origin cannot be opened externally.
  }
  return [];
}

function imageUrl(href: string, options: SanitizeOptions): string | undefined {
  const source = href.trim();
  if (control.test(source) || source.startsWith('//') || source.includes('\\'))
    return;
  const resource = /^data:/i.test(source)
    ? source
    : !scheme.test(source)
      ? options.resolveResource?.(source)
      : undefined;
  return resource && isRasterDataUrl(resource) ? resource : undefined;
}

function safeAttributes(
  element: Element,
  options: SanitizeOptions,
  epubLink?: (href: string) => EpubLink | undefined,
): Element['attrs'] {
  const { tagName, namespaceURI } = element;
  const attrs: Element['attrs'] = [];
  for (const attribute of element.attrs) {
    const { name, value, namespace } = attribute;
    if (namespace) continue;
    if (
      commonAttributes.has(name) ||
      (name === 'id' && value && !control.test(value))
    ) {
      attrs.push(attribute);
    } else if (name === 'style') {
      const style = sanitizeInlineStyle(value, options.resolveResource);
      if (style) attrs.push({ name, value: style });
    } else if (
      namespaceURI === html.NS.HTML &&
      Object.hasOwn(htmlAttributes, tagName) &&
      htmlAttributes[tagName].has(name)
    ) {
      attrs.push(attribute);
    } else if (namespaceURI === html.NS.MATHML && mathAttributes.has(name)) {
      attrs.push(attribute);
    } else if (
      namespaceURI === html.NS.SVG &&
      svgAttributes.has(name) &&
      !/[\\@]/.test(value)
    ) {
      // SVG presentation attributes may reference local paint servers.
      if (!/url\s*\(/i.test(value) || /^url\(#[\w.:-]+\)$/.test(value))
        attrs.push(attribute);
    }
  }
  if (namespaceURI === html.NS.HTML && tagName === 'a')
    attrs.push(...linkAttributes(element, options, epubLink));
  if (namespaceURI === html.NS.HTML && tagName === 'img') {
    const value = imageUrl(attr(element, 'src') ?? '', options);
    if (value) attrs.push({ name: 'src', value });
  }
  if (
    namespaceURI === html.NS.HTML &&
    (tagName === 'source' || tagName === 'img')
  ) {
    // Keep one verified candidate. Data URLs contain a comma within the URL itself.
    const candidate = /^\s*(data:[^\s,]+,[^\s,]+|[^\s,]+)(?:\s|,|$)/i.exec(
      attr(element, 'srcset') ?? '',
    )?.[1];
    const value = candidate && imageUrl(candidate, options);
    if (value) attrs.push({ name: 'srcset', value });
  }
  if (
    namespaceURI === html.NS.SVG &&
    (tagName === 'use' || tagName === 'image')
  ) {
    const href = attr(element, 'href')?.trim() ?? '';
    const value =
      tagName === 'image'
        ? imageUrl(href, options)
        : /^#[\w.:-]+$/.test(href)
          ? href
          : undefined;
    if (value) attrs.push({ name: 'href', value });
  }
  return attrs;
}

export function textContent(element: Parent): string {
  const text: string[] = [];
  const stack = [...element.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    if (tree.isTextNode(node)) text.push(node.value);
    else if (tree.isElementNode(node)) {
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        stack.push(node.childNodes[index]);
    }
  }
  return text.join('');
}

function isHidden(element: Element): boolean {
  return (
    attr(element, 'hidden') !== undefined ||
    attr(element, 'aria-hidden') === 'true' ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!\s*important)?\s*(?:;|$)/i.test(
      attr(element, 'style') ?? '',
    ) ||
    (element.namespaceURI === html.NS.SVG &&
      [
        'defs',
        'desc',
        'title',
        'symbol',
        'clipPath',
        'mask',
        'pattern',
        'linearGradient',
        'radialGradient',
      ].includes(element.tagName))
  );
}

/**
 * Walk sanitized body child nodes in DOM order, excluding hidden subtrees and
 * SVG definitions. Emit LF before and after each block in the block set and
 * once for each BR. In text nodes replace ASCII whitespace (TAB, LF, FF, CR,
 * SPACE) with SPACE. Collapse adjacent spaces, then collapse runs of emitted
 * LFs and adjoining spaces to one LF. Strip resulting edge spaces and LFs.
 * Offsets are UTF-16. CSS selectors and layout do not affect these offsets.
 */
function canonicalText(body: Parent): string {
  const pieces: string[] = [];
  function visit(parent: Parent) {
    for (const node of parent.childNodes) {
      if (tree.isTextNode(node))
        pieces.push(node.value.replace(asciiSpace, ' '));
      if (!tree.isElementNode(node) || isHidden(node)) continue;
      const boundary = block.has(node.tagName);
      if (boundary || node.tagName === 'br') pieces.push('\n');
      visit(node);
      if (boundary) pieces.push('\n');
    }
  }
  if (!tree.isElementNode(body) || !isHidden(body)) visit(body);
  return pieces
    .join('')
    .replace(/ +/g, ' ')
    .replace(/ *(?:\n *)+/g, '\n')
    .replace(/^[ \n]+|[ \n]+$/g, '');
}

export function extractPublicationCanonicalText(
  rawHtml: string,
  fallbackTitle?: string,
): { title?: string; canonicalText: string } {
  const source = parse(rawHtml);
  const root = source.childNodes.find(tree.isElementNode);
  const head = root?.childNodes.find(
    (node): node is Element =>
      tree.isElementNode(node) && node.tagName === 'head',
  );
  const body = root?.childNodes.find(
    (node): node is Element =>
      tree.isElementNode(node) && node.tagName === 'body',
  );
  let documentTitle: string | undefined;
  for (const node of head?.childNodes ?? []) {
    if (tree.isElementNode(node) && node.tagName === 'title') {
      documentTitle = textContent(node).trim();
      break;
    }
  }
  const pieces: string[] = [];
  let firstHeading: string | undefined;
  function visit(parent: Parent, depth: number) {
    if (depth >= 128) return;
    for (const node of parent.childNodes) {
      if (tree.isTextNode(node)) {
        pieces.push(node.value.replace(asciiSpace, ' '));
        continue;
      }
      if (!tree.isElementNode(node)) continue;
      const { tagName, namespaceURI } = node;
      if (
        namespaceURI === html.NS.HTML &&
        (tagName === 'style' || discarded.has(tagName))
      )
        continue;
      const allowed =
        namespaceURI === html.NS.HTML
          ? semantic
          : namespaceURI === html.NS.SVG
            ? svg
            : math;
      if (!allowed.has(tagName)) {
        if (namespaceURI === html.NS.HTML) visit(node, depth + 1);
        continue;
      }
      if (isHidden(node)) continue;
      if (
        !firstHeading &&
        namespaceURI === html.NS.HTML &&
        /^h[1-4]$/.test(tagName)
      ) {
        const label = textContent(node).replace(asciiSpace, ' ').trim();
        if (label) firstHeading = label;
      }
      const boundary = block.has(tagName);
      if (boundary || tagName === 'br') pieces.push('\n');
      visit(node, depth + 1);
      if (boundary) pieces.push('\n');
    }
  }
  if (body && !isHidden(body)) visit(body, 0);
  return {
    title: fallbackTitle?.trim() || documentTitle || firstHeading,
    canonicalText: pieces
      .join('')
      .replace(/ +/g, ' ')
      .replace(/ *(?:\n *)+/g, '\n')
      .replace(/^[ \n]+|[ \n]+$/g, ''),
  };
}

export function sanitizeSnapshotHtml(
  rawHtml: string,
  options?: SanitizeOptions,
): SanitizedHtmlResult {
  return sanitizePublicationHtml(rawHtml, options);
}

export function sanitizePublicationHtml(
  rawHtml: string,
  options: SanitizeOptions = {},
  epubLink?: (href: string) => EpubLink | undefined,
  linkedStyles?: (href: string) =>
    | {
        css: string;
        resolveResource: SanitizeOptions['resolveResource'];
      }
    | undefined,
): SanitizedHtmlResult {
  const source = parse(rawHtml);
  const root = source.childNodes.find(tree.isElementNode);
  const head = root?.childNodes.find(
    (node): node is Element =>
      tree.isElementNode(node) && node.tagName === 'head',
  );
  const body = root?.childNodes.find(
    (node): node is Element =>
      tree.isElementNode(node) && node.tagName === 'body',
  );
  const clean = parse(
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body></body></html>`,
  );
  const cleanRoot = clean.childNodes.find(tree.isElementNode);
  if (!cleanRoot) throw new Error('Could not initialize reader document');
  const [cleanHead, cleanBody] = cleanRoot.childNodes.filter(
    tree.isElementNode,
  );
  const styles: Array<{ css: string; media?: string }> = [];

  function addStyle(
    input: string,
    resolve = options.resolveResource,
    rawMedia?: string,
  ) {
    const css = sanitizeStylesheet(input, resolve);
    if (!css) return;
    const media = rawMedia ? sanitizeMediaAttribute(rawMedia) : undefined;
    // Drop stylesheets whose media attribute was present but could not be safely validated.
    if (rawMedia?.trim() && !media) return;
    styles.push({ css, ...(media ? { media } : {}) });
  }
  function addLinkedStyle(node: Element) {
    if (!attr(node, 'rel')?.toLowerCase().split(/\s+/).includes('stylesheet'))
      return;
    const sheet = linkedStyles?.(attr(node, 'href') ?? '');
    if (sheet) addStyle(sheet.css, sheet.resolveResource, attr(node, 'media'));
  }
  let documentTitle: string | undefined;
  for (const node of head?.childNodes ?? []) {
    if (!tree.isElementNode(node)) continue;
    if (node.tagName === 'title' && !documentTitle)
      documentTitle = textContent(node).trim();
    if (
      node.tagName === 'style' &&
      attr(node, 'data-ziegel-theme') === undefined
    )
      addStyle(textContent(node), options.resolveResource, attr(node, 'media'));
    if (node.tagName === 'link') addLinkedStyle(node);
  }
  for (const css of options.inlineStylesheets ?? []) addStyle(css);

  function copyChildren(from: Parent, to: Parent, depth: number) {
    if (depth >= 128) return;
    for (const node of from.childNodes) {
      if (tree.isTextNode(node)) {
        tree.insertText(to, node.value);
        continue;
      }
      if (!tree.isElementNode(node)) continue;
      const { tagName, namespaceURI } = node;
      if (namespaceURI === html.NS.HTML && tagName === 'style') {
        addStyle(
          textContent(node),
          options.resolveResource,
          attr(node, 'media'),
        );
        continue;
      }
      if (namespaceURI === html.NS.HTML && tagName === 'link')
        addLinkedStyle(node);
      if (namespaceURI === html.NS.HTML && discarded.has(tagName)) continue;
      const allowed =
        namespaceURI === html.NS.HTML
          ? semantic
          : namespaceURI === html.NS.SVG
            ? svg
            : math;
      if (!allowed.has(tagName)) {
        if (namespaceURI === html.NS.HTML) copyChildren(node, to, depth + 1);
        continue;
      }
      const child = tree.createElement(
        tagName,
        namespaceURI,
        safeAttributes(node, options, epubLink),
      );
      tree.appendChild(to, child);
      copyChildren(node, child, depth + 1);
    }
  }
  if (root) cleanRoot.attrs = safeAttributes(root, options);
  if (body) {
    cleanBody.attrs = safeAttributes(body, options);
    copyChildren(body, cleanBody, 0);
  }

  const toc: ReaderTocItem[] = [];
  const ids = new Set(
    Array.from(elements(cleanBody), (node) => attr(node, 'id')),
  );
  let nextId = 0;
  for (const heading of elements(cleanBody)) {
    if (!/^h[1-4]$/.test(heading.tagName)) continue;
    const label = textContent(heading).replace(asciiSpace, ' ').trim();
    if (!label) continue;
    let id = attr(heading, 'id');
    if (!id) {
      do id = `ziegel-h-${++nextId}`;
      while (ids.has(id));
      heading.attrs.push({ name: 'id', value: id });
      ids.add(id);
    }
    toc.push({
      id,
      label,
      sectionIndex: 0,
      fragment: id,
      level: Number(heading.tagName[1]),
    });
  }

  for (const { css, media } of styles) {
    const style = tree.createElement(
      'style',
      html.NS.HTML,
      media ? [{ name: 'media', value: media }] : [],
    );
    tree.insertText(style, css);
    tree.appendChild(cleanHead, style);
  }
  tree.appendChild(
    cleanHead,
    tree.createElement('style', html.NS.HTML, [
      { name: 'data-ziegel-theme', value: '' },
    ]),
  );
  const title = options.title?.trim() || documentTitle || toc[0]?.label;
  if (title) {
    const node = tree.createElement('title', html.NS.HTML, []);
    tree.insertText(node, title);
    tree.appendChild(cleanHead, node);
  }
  return {
    html: serialize(clean),
    title,
    toc,
    canonicalText: canonicalText(cleanBody),
  };
}
