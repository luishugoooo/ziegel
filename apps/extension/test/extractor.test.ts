import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { extractPage } from '../src/extractor';
import { pageFromUrl } from '../src/extractor-fallback';
import { connectorPermissionOrigin } from '../src/settings';

function page(
  url: string,
  html: string,
  fields: {
    title?: string;
    contentType?: string;
    selectors?: Record<string, Partial<HTMLMetaElement>>;
  } = {},
): Document {
  const metas = Array.from(
    html.matchAll(/<meta\s+([^>]+)>/gi),
    ([outerHTML, attributes]) => {
      const attrs = Object.fromEntries(
        Array.from(
          attributes.matchAll(/([\w:-]+)="([^"]*)"/g),
          ([, key, value]) => [key, value],
        ),
      );
      return {
        outerHTML,
        name: attrs.name ?? '',
        content: attrs.content,
        getAttribute: (key: string) => attrs[key] ?? null,
      };
    },
  );
  const schemas = Array.from(
    html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
    ([, textContent]) => ({ textContent }),
  );
  return {
    URL: url,
    title: fields.title ?? /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? '',
    contentType: fields.contentType ?? 'text/html',
    querySelectorAll: (selector: string) => {
      if (selector === 'meta[content]') return metas;
      if (selector === 'script[type="application/ld+json"]') return schemas;
      return Object.entries(fields.selectors ?? {})
        .filter(([key]) => selector.includes(key))
        .map(([, node]) => node);
    },
    querySelector: (selector: string) =>
      Object.entries(fields.selectors ?? {}).find(([key]) =>
        selector.includes(key),
      )?.[1] ?? null,
  } as unknown as Document;
}

describe('page extraction', () => {
  test('recovers personal name casing from uppercase Cambridge bylines', () => {
    const result = extractPage(
      page(
        'https://www.cambridge.org/core/journals/apsr/article/incumbents',
        `<meta name="citation_title" content="Do Incumbents Still Enjoy a Financial Advantage?">
        <meta name="citation_author" content="MYERS, ANDREW C. W.">
        <meta name="citation_author" content="MARIA SILFA">
        <meta name="citation_author" content="ALEXANDER FOUIRNAIES">
        <meta name="citation_author" content="HALL, ANDREW B.">`,
      ),
    );
    expect(result?.source.authors).toEqual([
      { kind: 'person', first: 'Andrew C. W.', last: 'Myers' },
      { kind: 'person', first: 'Maria', last: 'Silfa' },
      { kind: 'person', first: 'Alexander', last: 'Fouirnaies' },
      { kind: 'person', first: 'Andrew B.', last: 'Hall' },
    ]);
  });

  test('arXiv preserves the version, author order and a canonical abstract URL', () => {
    const result = extractPage(
      page(
        'https://arxiv.org/abs/1706.03762v7',
        `<meta name="citation_title" content="Attention Is All You Need">
        <meta name="citation_author" content="Vaswani, Ashish">
        <meta name="citation_author" content="Noam Shazeer">
        <meta name="citation_date" content="2017/06/12">`,
      ),
    );
    expect(result).toMatchObject({
      detectedAcademic: true,
      pdfUrl: 'https://arxiv.org/pdf/1706.03762v7.pdf',
      source: {
        title: 'Attention Is All You Need',
        type: 'preprint',
        arxivId: '1706.03762v7',
        venue: 'arXiv',
        year: '2017',
        authors: [
          { kind: 'person', first: 'Ashish', last: 'Vaswani' },
          { kind: 'person', first: 'Noam', last: 'Shazeer' },
        ],
        url: 'https://arxiv.org/abs/1706.03762v7',
      },
    });
    expect(pageFromUrl('https://arxiv.org/pdf/hep-th/9901001v2')).toMatchObject(
      {
        detectedAcademic: true,
        pdfUrl: 'https://arxiv.org/pdf/hep-th/9901001v2',
        source: { url: 'https://arxiv.org/abs/hep-th/9901001v2' },
      },
    );
  });

  test('Nature-style Highwire metadata wins over OpenGraph and resolves relative PDFs', () => {
    const result = extractPage(
      page(
        'https://www.nature.com/articles/s41586-024-07123-4',
        `<meta property="og:title" content="Nature page title">
        <meta name="citation_title" content="An example study">
        <meta name="citation_author" content="Smith, Alex">
        <meta name="citation_publication_date" content="2024-03-11">
        <meta name="citation_journal_title" content="Nature">
        <meta name="citation_doi" content="10.1038/s41586-024-07123-4">
        <meta name="citation_pdf_url" content="/articles/s41586-024-07123-4.pdf">
        <meta name="citation_volume" content="627">
        <meta name="citation_issue" content="8003">
        <meta name="citation_firstpage" content="100">
        <meta name="citation_lastpage" content="108">
        <meta name="citation_abstract" content="A short study abstract.">`,
      ),
    );
    expect(result).toMatchObject({
      detectedAcademic: true,
      pdfUrl: 'https://www.nature.com/articles/s41586-024-07123-4.pdf',
      source: {
        title: 'An example study',
        authors: [{ kind: 'person', first: 'Alex', last: 'Smith' }],
        year: '2024',
        venue: 'Nature',
        type: 'article',
        doi: '10.1038/s41586-024-07123-4',
        volume: '627',
        issue: '8003',
        pages: '100--108',
        abstract: 'A short study abstract.',
      },
    });
  });

  test('Chicago Press prioritizes the article download over the PDF reader', () => {
    const origin = 'https://www.journals.uchicago.edu';
    const doi = '10.1017/S0022381614000139';
    const pdf = `${origin}/doi/pdf/${doi}`;
    const reader = `${origin}/doi/reader/${doi}`;
    const result = extractPage(
      page(
        `${origin}/doi/abs/${doi}?journalCode=jop`,
        `<meta name="citation_doi" content="${doi}">
         <meta name="citation_pdf_url" content="${reader}">`,
      ),
    );
    expect(result).toMatchObject({
      source: { type: 'article', doi },
      pdfUrl: `${pdf}?download=true`,
      pdfFallbackUrls: [pdf, reader],
    });
  });

  test('selects a JSON-LD scholarly article from a graph after malformed JSON-LD', () => {
    const result = extractPage(
      page(
        'https://repository.example/paper',
        `<script type="application/ld+json">{invalid}</script>
        <script type="application/ld+json">{"@graph":[
          {"@type":"WebPage","name":"Repository"},
          {"@type":"https://schema.org/ScholarlyArticle","headline":"Open research",
           "author":[{"givenName":"Sam","familyName":"Lee"}],
           "isPartOf":{"name":"Research Journal"},"datePublished":"2025-09-18",
           "identifier":{"propertyID":"DOI","value":"10.1234/research"},
           "encoding":{"encodingFormat":"application/pdf","contentUrl":"paper/download"}}
        ]}</script>`,
      ),
    );
    expect(result).toMatchObject({
      detectedAcademic: true,
      pdfUrl: 'https://repository.example/paper/download',
      source: {
        type: 'article',
        title: 'Open research',
        authors: [{ kind: 'person', first: 'Sam', last: 'Lee' }],
        year: '2025',
        doi: '10.1234/research',
        venue: 'Research Journal',
      },
    });
  });

  test('Dublin Core title, author and date are combined with the live document type', () => {
    const result = extractPage(
      page(
        'https://repository.example/book',
        `<meta name="DC.Title" content="Research Methods">
        <meta name="DC.Creator" content="Rao, Jo">
        <meta name="DC.Type" content="Book">
        <meta name="DC.Date" content="2019">
        <meta name="DC.Publisher" content="University Press">`,
        { selectors: { 'dc.type': { content: 'Book' } } },
      ),
    );
    expect(result).toMatchObject({
      detectedAcademic: true,
      source: {
        type: 'book',
        title: 'Research Methods',
        authors: [{ kind: 'person', first: 'Jo', last: 'Rao' }],
        year: '2019',
        publisher: 'University Press',
      },
    });
  });

  test('recognizes PubMed and reads the DOI from the citation block', () => {
    const result = extractPage(
      page('https://pubmed.ncbi.nlm.nih.gov/123456/', '<title>PubMed</title>', {
        selectors: {
          'span.citation-doi': { textContent: '10.1234/example' },
          'h1.heading-title': { textContent: 'A PubMed article' },
          '.authors-list .full-name': { textContent: 'ANDREW C. W. MYERS' },
          '.journal-actions-trigger': { textContent: 'Example Journal' },
        },
      }),
    );
    expect(result).toMatchObject({
      detectedAcademic: true,
      source: {
        title: 'A PubMed article',
        authors: [{ kind: 'person', first: 'Andrew C. W.', last: 'Myers' }],
        type: 'article',
        doi: '10.1234/example',
        venue: 'Example Journal',
        pmid: '123456',
      },
    });
  });

  test('falls back to a clean webpage title and hostname', () => {
    const url = 'https://notes.example/about?ref=home';
    expect(extractPage(page(url, '<title>  About\n us  </title>'))).toEqual({
      detectedAcademic: false,
      hostname: 'notes.example',
      pdfUrl: undefined,
      pdfFallbackUrls: [],
      pageUrl: url,
      isDirectPdf: false,
      source: {
        title: 'About us',
        type: 'webpage',
        url,
        authors: undefined,
        year: undefined,
        abstract: undefined,
      },
    });
  });

  test('uses OpenGraph for generic pages and ignores cited DOI and PDF links', () => {
    const result = extractPage(
      page(
        'https://notes.example/about',
        `<meta property="og:title" content="About us">
        <meta property="og:description" content="Our team">
        <meta property="article:author" content="Jo Rao">
        <meta property="article:published_time" content="2026-01-01">
        <a href="https://example.org/handout.pdf">Handout</a>
        <a href="https://doi.org/10.1234/handout">DOI</a>
        <script type="application/ld+json">{"@type":"NewsArticle","headline":"A generic headline"}</script>`,
      ),
    );
    expect(result).toMatchObject({
      detectedAcademic: false,
      pdfUrl: undefined,
      source: {
        title: 'About us',
        type: 'webpage',
        abstract: 'Our team',
        authors: [{ kind: 'person', first: 'Jo', last: 'Rao' }],
        year: '2026',
      },
    });
  });

  test('accepts direct PDFs by content type or pathname, including a query string', () => {
    const url = 'https://repository.example/download?id=42';
    expect(
      extractPage(page(url, '', { contentType: 'application/pdf' })),
    ).toMatchObject({ detectedAcademic: true, pdfUrl: url });
    expect(
      pageFromUrl('https://repository.example/study.PDF?v=2', 'Study'),
    ).toMatchObject({
      detectedAcademic: true,
      pdfUrl: 'https://repository.example/study.PDF?v=2',
      source: { title: 'Study' },
    });
    expect(pageFromUrl('chrome://extensions')).toBeUndefined();
    expect(
      pageFromUrl('about:debugging#/runtime/this-firefox'),
    ).toBeUndefined();
    expect(
      pageFromUrl(
        'moz-extension://12345678-1234-4123-8123-123456789abc/popup.html',
      ),
    ).toBeUndefined();
  });
});

test('formats connector permission origins for Chromium and Firefox', () => {
  expect(connectorPermissionOrigin(24817, false)).toBe(
    'http://127.0.0.1:24817/*',
  );
  expect(connectorPermissionOrigin(24817, true)).toBe('http://127.0.0.1/*');
});

test('build produces Chromium and Firefox packages with valid manifests and icons', async () => {
  const app = join(import.meta.dir, '..');
  const { version } = await Bun.file(join(app, 'package.json')).json();
  const build = Bun.spawnSync(['bun', 'run', 'scripts/build.ts'], { cwd: app });
  expect(build.exitCode, build.stderr.toString()).toBe(0);

  for (const target of ['chromium', 'firefox'] as const) {
    const dist = join(app, 'dist', target);
    const manifest = await Bun.file(join(dist, 'manifest.json')).json();
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe(version);
    expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest.optional_host_permissions).toBeUndefined();

    const backgroundFiles =
      target === 'firefox'
        ? manifest.background.scripts
        : [manifest.background.service_worker];
    if (target === 'firefox') {
      expect(manifest.background.scripts).toEqual(['background.js']);
      expect(manifest.background.service_worker).toBeUndefined();
      expect(manifest.incognito).toBe('not_allowed');
      expect(manifest.content_security_policy).toEqual({
        extension_pages: "script-src 'self';",
      });
      expect(manifest.browser_specific_settings).toEqual({
        gecko: {
          id: 'connector@ziegel.app',
          strict_min_version: '140.0',
          data_collection_permissions: {
            required: [
              'authenticationInfo',
              'browsingActivity',
              'websiteContent',
            ],
          },
        },
      });
    } else {
      expect(manifest.background.service_worker).toBe('background.js');
      expect(manifest.background.scripts).toBeUndefined();
      expect(manifest.incognito).toBeUndefined();
      expect(manifest.browser_specific_settings).toBeUndefined();
    }

    for (const name of [
      ...backgroundFiles,
      ...manifest.content_scripts[0].js,
      manifest.action.default_popup,
      'popup.css',
      'popup.js',
      'inter-LICENSE',
      'inter-latin-wght-normal.woff2',
    ]) {
      expect(await Bun.file(join(dist, name)).exists()).toBe(true);
    }

    const fontCss = await Bun.file(join(dist, 'inter.css')).text();
    expect(fontCss.match(/@font-face/g)).toHaveLength(1);
    expect(fontCss).toContain('./inter-latin-wght-normal.woff2');

    for (const size of [16, 32, 48, 128]) {
      expect(manifest.action.default_icon[size]).toBe(
        `icons/ziegel-${size}.png`,
      );
      for (const [mark, alpha] of [
        ['ziegel', 255],
        ['ziegel-dim', 115],
      ] as const) {
        const png = new Uint8Array(
          await Bun.file(
            join(dist, 'icons', `${mark}-${size}.png`),
          ).arrayBuffer(),
        );
        const view = new DataView(png.buffer);
        expect([...png.subarray(0, 8)]).toEqual([
          137, 80, 78, 71, 13, 10, 26, 10,
        ]);
        expect(view.getUint32(16)).toBe(size);
        expect(view.getUint32(20)).toBe(size);
        const raw = inflateSync(png.subarray(41, 41 + view.getUint32(33)));
        const stride = 1 + size * 4;
        const pixelAt = (x: number, y: number) => {
          const offset =
            Math.floor((y * size) / 64) * stride +
            Math.floor((x * size) / 64) * 4 +
            1;
          return [...raw.subarray(offset, offset + 4)];
        };
        expect(pixelAt(18, 41)).toEqual([197, 92, 70, alpha]);
        expect(pixelAt(40, 39)).toEqual([197, 92, 70, alpha]);
        if (size === 128) {
          for (const [x, y] of [
            [21.4, 27.7],
            [28.4, 23.8],
            [35.4, 19.9],
            [28.6, 31.7],
            [35.6, 27.8],
            [42.6, 23.9],
          ]) {
            expect(pixelAt(x, y)[3]).toBe(0);
          }
        }
        const alphas = raw.filter((_, index) => (index % stride) % 4 === 0);
        expect(alphas.some((value) => value > 0 && value < alpha)).toBe(true);
        expect(alphas.includes(0)).toBe(true);
      }
    }
  }

  const firefoxOnly = Bun.spawnSync(
    ['bun', 'run', 'scripts/build.ts', '--target', 'firefox'],
    { cwd: app },
  );
  expect(firefoxOnly.exitCode, firefoxOnly.stderr.toString()).toBe(0);
});
