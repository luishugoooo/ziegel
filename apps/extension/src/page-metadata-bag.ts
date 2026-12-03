import type { PageMetadataBag } from '@ziegel/shared/page-metadata';
import { clean, json } from './sites';

export function collectPageMetadata(
  page: Document,
  url = page.URL,
  includeBody = true,
): PageMetadataBag {
  const tags = Array.from(
    page.querySelectorAll<HTMLMetaElement>('meta[content]'),
  );
  const metadata = new Map<string, string[]>();
  for (const tag of tags) {
    const key = clean(
      tag.name || tag.getAttribute('property') || tag.getAttribute('itemprop'),
    )?.toLowerCase();
    const content =
      key?.replace(/^bepress_citation_/, 'citation_') === 'citation_abstract' &&
      /^a:\d+:\{/.test(tag.content)
        ? tag.content
        : clean(tag.content);
    if (key && content) {
      if (key.startsWith('bepress_citation_'))
        metadata.set(key, [...(metadata.get(key) ?? []), content]);
      const normalized = key.replace(/^bepress_citation_/, 'citation_');
      const entries = metadata.get(normalized) ?? [];
      entries.push(content);
      metadata.set(normalized, entries);
    }
  }
  const schemaTags = Array.from(
    page.querySelectorAll('script[type="application/ld+json"]'),
  );
  const links = includeBody
    ? Array.from(
        page.querySelectorAll(
          'base[href], link[rel="canonical"], link[rel="alternate"][type="application/pdf"], link[rel="item"][type="application/pdf"], a.article-pdfLink, a.al-link.pdf',
        ),
        (element) => ({
          tag: element.localName,
          ...Object.fromEntries(
            Array.from(element.attributes, ({ name, value }) => [name, value]),
          ),
        }),
      )
    : [];
  return {
    url,
    meta: metadata,
    links,
    jsonLd: schemaTags.map((tag) => json(tag.textContent)),
    titleTag: clean(page.title),
    domAbstract: includeBody
      ? clean(
          page.querySelector(
            'section[aria-labelledby*="abstract"] p, #abstract > p, .abstract > p, .paper-abstract',
          )?.textContent,
        )
      : undefined,
  };
}
