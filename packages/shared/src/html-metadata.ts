import {
  type DefaultTreeAdapterTypes,
  parse,
  parseFragment,
  defaultTreeAdapter as tree,
} from 'parse5';
import { httpUrl } from './identifiers.js';
import { clean } from './metadata-fields.js';
import { extractPageMetadata, type PageMetadataBag } from './page-metadata.js';

function textContent(node: DefaultTreeAdapterTypes.Node): string {
  if (tree.isTextNode(node)) return tree.getTextNodeContent(node);
  return 'childNodes' in node ? node.childNodes.map(textContent).join('') : '';
}

export function markupText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const html = value
    .replace(/(<\/?)\w+:/g, '$1')
    .replace(/<\/?(?:p|br|div|section|title)\b[^>]*>/gi, ' ');
  return clean(textContent(parseFragment(html)));
}

function referenceContainer(node: DefaultTreeAdapterTypes.Element): boolean {
  for (
    let parent = node.parentNode;
    parent && tree.isElementNode(parent);
    parent = parent.parentNode
  ) {
    if (
      parent.attrs.some(
        ({ name, value }) =>
          (name === 'role' &&
            /doc-(?:bibliography|footnote|endnote)/i.test(value)) ||
          (['id', 'class'].includes(name) &&
            /\b(?:references?|bibliography|footnotes?|reflist|ref-list|ref-bib|citations?)\b/i.test(
              value,
            )),
      )
    )
      return true;
  }
  return false;
}

export function parseHtmlToMetadataBag(
  html: string,
  url: string,
): PageMetadataBag {
  const meta = new Map<string, string[]>();
  const links: Array<Record<string, string>> = [];
  const jsonLd: unknown[] = [];
  const coins: URLSearchParams[] = [];
  const domAuthors: string[] = [];
  let domAbstract: string | undefined;
  const googleBook = new Map<string, string>();
  const elementClass = (element: DefaultTreeAdapterTypes.Element) =>
    element.attrs.find(({ name }) => name === 'class')?.value ?? '';
  const page = httpUrl(url);
  const host = page?.hostname ?? '';
  const wikipedia = /(?:^|\.)wikipedia\.org$/i.test(host);
  let titleTag: string | undefined;
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) break;
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        nodes.push(node.childNodes[index]);
    }
    if (!tree.isElementNode(node)) continue;
    const attrs = Object.fromEntries(
      node.attrs.map(({ name, value }) => [name, value]),
    );
    if (node.tagName === 'meta') {
      const name = (attrs.name || attrs.property || attrs.itemprop)
        ?.trim()
        .toLowerCase()
        .replace(/^bepress_citation_/, 'citation_');
      const content =
        name === 'citation_abstract' && /^a:\d+:\{/.test(attrs.content ?? '')
          ? attrs.content
          : clean(attrs.content);
      if (name && content) meta.set(name, [...(meta.get(name) ?? []), content]);
    }
    if (
      ['link', 'a', 'base', 'embed', 'object'].includes(node.tagName) &&
      (node.tagName === 'link' ||
        node.tagName === 'base' ||
        !referenceContainer(node))
    )
      links.push({
        ...attrs,
        tag: node.tagName,
        text: clean(textContent(node)) ?? '',
        icon: node.childNodes
          .filter(tree.isElementNode)
          .map(elementClass)
          .join(' '),
      });
    if (
      !wikipedia &&
      node.tagName === 'span' &&
      /(?:^|\s)Z3988(?:\s|$)/.test(attrs.class ?? '')
    )
      coins.push(new URLSearchParams(attrs.title));
    if (/\bltx_personname\b/.test(attrs.class ?? '')) {
      const name = clean(textContent(node))?.replace(/\s*\d+\s*$/, '');
      if (name) domAuthors.push(name);
    }
    if (
      /\b(?:ltx_abstract|article-abstract)\b/.test(attrs.class ?? '') ||
      (/(?:^|\.)nber\.org$/.test(host) &&
        /\bpage-header__intro-inner\b/.test(attrs.class ?? ''))
    )
      domAbstract ??= clean(textContent(node))?.replace(/^Abstract\s*/i, '');
    if (
      /^h[2-6]$/.test(node.tagName) &&
      /^abstract$/i.test(clean(textContent(node)) ?? '')
    ) {
      const siblings = node.parentNode?.childNodes ?? [];
      for (const next of siblings
        .slice(siblings.indexOf(node) + 1)
        .filter(tree.isElementNode)
        .slice(0, 3)) {
        if (!['p', 'span', 'div'].includes(next.tagName)) break;
        const text = clean(textContent(next));
        if (text) {
          domAbstract ??= text;
          break;
        }
      }
    }
    if (
      /^books\.google\./.test(host) &&
      node.tagName === 'tr' &&
      /\bmetadata_row\b/.test(attrs.class ?? '')
    ) {
      const [label, cell] = node.childNodes.filter(tree.isElementNode);
      const key = label && clean(textContent(label))?.toLowerCase();
      const value =
        cell &&
        clean(
          key && /^(?:author|autor)/.test(key)
            ? cell.childNodes
                .map(textContent)
                .filter((name) => /\p{L}/u.test(name))
                .join('; ')
            : textContent(cell),
        );
      if (key && value) googleBook.set(key, value);
    }
    if (node.tagName === 'title') titleTag ??= clean(textContent(node));
    if (
      node.tagName === 'script' &&
      attrs.type?.trim().toLowerCase() === 'application/ld+json'
    ) {
      try {
        jsonLd.push(JSON.parse(textContent(node)));
      } catch {
        // Malformed JSON-LD is common; the remaining page metadata still applies.
      }
    }
  }
  return {
    url,
    meta,
    links,
    jsonLd,
    coins,
    domAuthors,
    domAbstract,
    googleBook,
    titleTag,
  };
}

export function extractMetadataFromHtml(html: string, url: string) {
  return extractPageMetadata(parseHtmlToMetadataBag(html, url), markupText);
}
