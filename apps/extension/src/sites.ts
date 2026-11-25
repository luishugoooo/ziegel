import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  type SourceAuthor,
  type SourceType,
} from '@ziegel/shared';
import type { PageDetection } from './messages';

type Source = PageDetection['source'];
type Data = Record<string, unknown>;
type Site = {
  source: Partial<Source>;
  pdfs?: Array<string | undefined>;
  webOnly?: boolean;
};

export function clean(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim() || undefined
    : undefined;
}

export function httpUrl(value?: string, base?: string): URL | undefined {
  const url = value && URL.parse(value, base);
  if (url && /^https?:$/.test(url.protocol) && !url.username && !url.password)
    return url;
}

export function plainText(value: unknown): string | undefined {
  const text = clean(value);
  if (!text) return;
  const serialized = /^a:\d+:\{/.test(text);
  const body = serialized
    ? text.match(/s:7:"content";s:\d+:"([\s\S]*)";\s*\}$/)?.[1]
    : text;
  if (!body) return;
  const stripped = body.replace(/<[^>]+>/g, ' ');
  return clean(
    stripped.replace(
      /&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/gi,
      (match, entity: string) => {
        if (entity.startsWith('#')) {
          const code =
            entity[1].toLowerCase() === 'x'
              ? Number.parseInt(entity.slice(2), 16)
              : Number(entity.slice(1));
          return code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        return (
          (
            {
              amp: '&',
              quot: '"',
              apos: "'",
              lt: '<',
              gt: '>',
              nbsp: ' ',
            } as Record<string, string>
          )[entity.toLowerCase()] ?? match
        );
      },
    ),
  );
}

export function person(value: unknown): SourceAuthor | undefined {
  const entry = record(value);
  const first = clean(entry.givenName) ?? clean(entry.firstName);
  const last = clean(entry.familyName) ?? clean(entry.lastName);
  if (last) return { first, last };
  const name = clean(value) ?? clean(entry.name) ?? clean(entry.fullName);
  if (!name) return;
  const comma = name.indexOf(',');
  if (comma !== -1)
    return {
      last: name.slice(0, comma).trim(),
      first: clean(name.slice(comma + 1)),
    };
  const split = name.lastIndexOf(' ');
  return split === -1
    ? { last: name }
    : { first: name.slice(0, split), last: name.slice(split + 1) };
}

export function people(value: unknown): SourceAuthor[] | undefined {
  const authors = (Array.isArray(value) ? value : [value])
    .map(person)
    .filter((author): author is SourceAuthor => Boolean(author));
  return authors.length ? authors : undefined;
}

export function year(value: unknown): string | undefined {
  return /\b\d{4}\b/.exec(String(value ?? ''))?.[0];
}

export function pageRange(start: unknown, end: unknown): string | undefined {
  const first = clean(start);
  const last = clean(end);
  return first && last && first !== last
    ? `${first}--${last}`
    : (first ?? last);
}

export function record(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : {};
}

export function json(value?: string | null): unknown {
  if (!value) return;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function assignedJson(script: string, variable: string): unknown {
  const index = script.indexOf(variable);
  if (index < 0) return;
  const start = /^\s*=\s*(?=\{)/.exec(script.slice(index + variable.length));
  if (!start) return;
  const offset = index + variable.length + start[0].length;
  let depth = 0;
  let quoted = false;
  for (let i = offset; i < script.length; i++) {
    const char = script[i];
    if (quoted && char === '\\') {
      i++;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) return json(script.slice(offset, i + 1));
  }
}

function scriptData(page: Document | undefined, variable: string): unknown {
  for (const script of Array.from(page?.scripts ?? [])) {
    const data = assignedJson(script.textContent ?? '', variable);
    if (data !== undefined) return data;
  }
}

export function cleanDoi(value?: string): string | undefined {
  return extractDoi(value ?? '')?.replace(
    /\/(?:html|full|fulltext|abs|abstract|pdf|epdf|pdfdirect|references|meta)\/?$/i,
    '',
  );
}

function siteContext(
  url: URL,
  page?: Document,
  meta: (key: string) => string | undefined = () => undefined,
) {
  const { hostname, pathname: path, searchParams } = url;
  const host = (...domains: string[]) =>
    domains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    );
  const text = (selector: string) =>
    clean(page?.querySelector(selector)?.textContent);
  const texts = (selector: string) =>
    Array.from(page?.querySelectorAll(selector) ?? [], (node) =>
      clean(node.textContent),
    );
  const href = (selector: string) =>
    page?.querySelector(selector)?.getAttribute('href') ?? undefined;
  const doi = cleanDoi(meta('citation_doi') ?? path);
  const result = (
    type: SourceType,
    pdfs: Site['pdfs'] = [],
    source: Partial<Source> = {},
  ): Site => ({
    source: {
      type,
      ...(doi ? { doi } : {}),
      ...Object.fromEntries(
        Object.entries(source).filter(([, value]) => value !== undefined),
      ),
    },
    pdfs,
  });

  return {
    url,
    hostname,
    path,
    searchParams,
    page,
    meta,
    host,
    text,
    texts,
    href,
    doi,
    result,
  };
}

type SiteContext = ReturnType<typeof siteContext>;

function preprintSite({
  host,
  path,
  doi,
  meta,
  page,
  result,
  text,
  texts,
}: SiteContext): Site | undefined {
  const arxiv = host('arxiv.org') && /^\/(abs|pdf|html)\//.test(path);
  const hf = host('huggingface.co') && path.startsWith('/papers/');
  if (arxiv || hf) {
    const id = extractArxivId(
      `arXiv:${path
        .split('/')
        .slice(2)
        .join('/')
        .replace(/\.pdf$/, '')}`,
    );
    if (id)
      return result('preprint', [`https://arxiv.org/pdf/${id}.pdf`], {
        arxivId: id,
        url: `https://arxiv.org/abs/${id}`,
        venue: 'arXiv',
        title: hf
          ? clean(meta('og:title') ?? page?.title)?.replace(
              /^Paper page\s*-\s*/i,
              '',
            )
          : text('.ltx_title_document, .ltx_title'),
        authors: people(texts('.ltx_personname')),
        abstract: text('.ltx_abstract')?.replace(/^Abstract\s*/i, ''),
        year:
          year(text('.ltx_dates')) ??
          year(meta('citation_date')) ??
          (arxiv && /^\d{4}\./.test(id)
            ? String(2000 + Number(id.slice(0, 2)))
            : undefined),
      });
  }
  if (
    host('biorxiv.org', 'medrxiv.org') &&
    path.startsWith('/content/') &&
    doi
  ) {
    const base = path
      .replace(/\.(?:full(?:\.pdf(?:\+html)?)?|abstract)\/?$/i, '')
      .replace(/\/$/, '');
    const unversioned = base.replace(/v\d+$/i, '');
    return result('preprint', [`${unversioned}.full.pdf`, `${base}.full.pdf`], {
      doi: (cleanDoi(unversioned) ?? doi).replace(/v\d+$/i, ''),
      abstract: plainText(meta('dc.description') ?? meta('citation_abstract')),
    });
  }
}

function publisherSite({
  host,
  hostname,
  path,
  searchParams,
  doi,
  meta,
  page,
  result,
  text,
  texts,
  href,
}: SiteContext): Site | undefined {
  if (
    host('nature.com', 'springer.com', 'biomedcentral.com') &&
    /^\/(articles?|chapter|book|content\/pdf)\//.test(path)
  ) {
    const type = path.startsWith('/book/')
      ? 'book'
      : path.startsWith('/chapter/') || meta('citation_inbook_title')
        ? 'incollection'
        : 'article';
    const id = /^\/articles\/(s[^/]+?)(?:\.pdf)?$/.exec(path)?.[1];
    const identifier = doi?.replace(/\.pdf$/i, '');
    return result(
      type,
      [
        id && host('nature.com')
          ? `/articles/${id}.pdf`
          : identifier
            ? `/content/pdf/${identifier}.pdf`
            : undefined,
      ],
      {
        doi: identifier,
        venue: meta('citation_inbook_title'),
      },
    );
  }
  if (host('sciencedirect.com')) {
    const pii = /\/science\/article\/(?:abs\/)?pii\/([A-Z0-9]+)/i.exec(
      path,
    )?.[1];
    if (pii) {
      const state = record(
        json(page?.querySelector('script[data-iso-key="_0"]')?.textContent) ??
          scriptData(page, 'window.__PRELOADED_STATE__'),
      );
      const article = record(state.article ?? state);
      const urlMetadata = record(article.pdfDownload).urlMetadata;
      const download = record(urlMetadata);
      const pdf =
        clean(urlMetadata) ??
        clean(download.url) ??
        clean(download.href) ??
        clean(record(article.pdfDownload).url);
      const endpoint = `/science/article/pii/${pii}/pdfft`;
      const signed =
        clean(download.md5) && clean(download.pid)
          ? `${endpoint}?${new URLSearchParams({ md5: String(download.md5), pid: String(download.pid) })}`
          : undefined;
      return result(
        'article',
        [
          pdf,
          signed,
          href('a.pdf-download-btn, a[href*="/pdfft"]'),
          `${endpoint}?download=true`,
          `${endpoint}?isDTMRedir=true&download=true`,
        ],
        {
          title: plainText(article.title),
          doi: cleanDoi(clean(article.doi)),
          abstract: plainText(article.abstract),
          authors: people(record(state.authors).authors ?? article.authors),
          venue: clean(record(article.publication).title),
        },
      );
    }
  }
  if (host('ieee.org') && hostname.startsWith('ieeexplore.')) {
    const id =
      /^\/(?:document|abstract\/document)\/(\d+)/.exec(path)?.[1] ??
      searchParams.get('arnumber');
    const metadata = record(scriptData(page, 'xplGlobal.document.metadata'));
    const number =
      id ??
      (/^\d+$/.test(String(metadata.articleNumber))
        ? String(metadata.articleNumber)
        : undefined);
    if (number)
      return result(
        /^(true|1)$/i.test(String(metadata.isConference)) ||
          /conference/i.test(String(metadata.contentType))
          ? 'inproceedings'
          : 'article',
        [
          `/stampPDF/getPDF.jsp?tp=&arnumber=${number}`,
          clean(metadata.pdfPath),
          clean(metadata.pdfUrl),
          `/stamp/stamp.jsp?tp=&arnumber=${number}`,
        ],
        {
          title: plainText(metadata.title),
          authors: people(metadata.authors),
          venue: clean(metadata.publicationTitle),
          volume: clean(metadata.volume),
          issue: clean(metadata.issue),
          pages: pageRange(metadata.startPage, metadata.endPage),
          doi: cleanDoi(clean(metadata.doi)),
          isbn: extractIsbn(clean(metadata.isbn) ?? '') ?? undefined,
          abstract: plainText(metadata.abstract),
          year: year(metadata.publicationYear),
        },
      );
  }
  if (
    host(
      'onlinelibrary.wiley.com',
      'dl.acm.org',
      'tandfonline.com',
      'journals.sagepub.com',
      'science.org',
      'pnas.org',
      'pubs.acs.org',
      'nejm.org',
    ) &&
    path.startsWith('/doi/') &&
    doi
  ) {
    const endpoint = `/doi/pdf/${doi}`;
    const primary = host('onlinelibrary.wiley.com')
      ? `/doi/pdfdirect/${doi}?download=true`
      : host('tandfonline.com')
        ? `${endpoint}?needAccess=true`
        : host('journals.sagepub.com')
          ? `${endpoint}?download=true`
          : endpoint;
    return result('article', [primary, endpoint]);
  }
  if (host('pubmed.ncbi.nlm.nih.gov') && /^\/\d+\/?$/.test(path)) {
    const cit = text('.cit');
    const details = /;\s*([\w-]+)(?:\(([^)]+)\))?(?::([\w–-]+))?/.exec(
      cit ?? '',
    );
    const pmc = /\/articles\/(PMC\d+)/i.exec(
      href('a[href*="/articles/PMC"]') ?? '',
    )?.[1];
    return result(
      'article',
      [pmc && `https://pmc.ncbi.nlm.nih.gov/articles/${pmc}/pdf/`],
      {
        title: text('h1.heading-title'),
        pmid: path.split('/')[1],
        pmcid: pmc,
        authors: people(texts('.authors-list .full-name')),
        venue: text('.journal-actions-trigger'),
        year: year(cit),
        volume: details?.[1],
        issue: details?.[2],
        pages: details?.[3]?.replace(/[-–]/, '--'),
        abstract: text('#eng-abstract .abstract-content, .abstract-content'),
        doi: cleanDoi(
          href('a[data-ga-action="DOI"]') ?? text('span.citation-doi'),
        ),
      },
    );
  }
  if (host('ncbi.nlm.nih.gov')) {
    const pmc = /^\/(?:pmc\/)?articles\/(PMC\d+)/i.exec(path)?.[1];
    if (pmc)
      return result(
        'article',
        [
          href('a.int-view[href*=".pdf"], a[href*="/pdf/"][data-ga-action]'),
          meta('citation_pdf_url'),
          `https://pmc.ncbi.nlm.nih.gov/articles/${pmc}/pdf/`,
        ],
        { pmcid: pmc },
      );
  }
  if (
    host('academic.oup.com', 'jamanetwork.com') &&
    /\/(?:article|fullarticle|article-abstract|articlepdf|article-pdf)\//.test(
      path,
    )
  )
    return result('article', [
      meta('citation_pdf_url'),
      href('a.article-pdfLink, a.al-link.pdf'),
    ]);
  if (host('cambridge.org') && /^\/core\/.*\/(?:article|books?)\//.test(path))
    return result(path.includes('/article/') ? 'article' : 'book', [
      meta('citation_pdf_url'),
      href(
        'a[href*="/core/services/aop-cambridge-core/content/view/"][href*=".pdf"], a.pdf, a[href*="/core/services/aop-cambridge-core/content/view/"]',
      ),
    ]);
  if (host('jstor.org') && /^\/stable\//.test(path)) {
    const id = path
      .replace(/^\/stable\/(?:pdf\/)?/, '')
      .replace(/(?:\.pdf)?\/$|\.pdf$/g, '');
    if (id)
      return result(
        'article',
        [`/stable/pdf/${id}.pdf`, `/stable/pdf/${id}.pdf?acceptTC=true`],
        {
          title: meta('citation_title') ?? meta('st.ti') ?? text('h1'),
          authors: people(texts('.contrib, .contributor')),
        },
      );
  }
  if (host('plos.org') && /\/article(?:\/|$)/.test(path)) {
    const id = cleanDoi(searchParams.get('id') ?? doi);
    if (id)
      return result(
        'article',
        [`${path.split('/article')[0]}/article/file?id=${id}&type=printable`],
        { doi: id },
      );
  }
  if (host('mdpi.com') && /^\/[\dX-]+\/\d+\/\d+\/\d+/i.test(path))
    return result('article', [
      `${path.replace(/\/(?:pdf|htm)\/?$|\/$/i, '')}/pdf`,
    ]);
  if (host('frontiersin.org') && path.includes('/articles/') && doi)
    return result('article', [
      `${path.replace(/\/(?:full|abstract|pdf)\/?$|\/$/i, '')}/pdf`,
    ]);
  if (host('elifesciences.org') && /^\/articles\/\d+/.test(path))
    return result('article', [
      meta('citation_pdf_url'),
      href('a[href*="/download/"][href*=".pdf"]'),
    ]);
  if (host('peerj.com') && /^\/articles\/[\w-]+/.test(path))
    return result('article', [
      `/articles/${path.split('/')[2].replace(/\.pdf$/, '')}.pdf`,
    ]);
  if (host('aps.org') && doi && /\/(?:abstract|pdf|fulltext)\//.test(path))
    return result('article', [
      `https://link.aps.org/pdf/${doi}`,
      path.replace(/\/(?:abstract|fulltext)\//, '/pdf/'),
    ]);
  if (host('iop.org') && path.startsWith('/article/') && doi)
    return result('article', [`/article/${doi}/pdf`]);
  if (host('rsc.org') && /\/article(?:landing|html|pdf)\//i.test(path))
    return result('article', [
      path.replace(/\/article(?:landing|html)\//i, '/articlepdf/'),
    ]);
  if (host('cell.com', 'thelancet.com')) {
    const pii =
      /\b(?:PII)?(S\d{4}-\d{3}[\dX]\(\d{2}\)\d{4}[\dX]-[\dX])/i.exec(
        path,
      )?.[1] ?? searchParams.get('pii');
    if (pii) return result('article', [`/action/showPdf?pii=${pii}`]);
  }
  if (host('bmj.com') && /^\/content\/\d/.test(path))
    return result('article', [
      `${path.replace(/\.(?:full(?:\.pdf)?|abstract)$|\/$/, '')}.full.pdf`,
    ]);
  if (
    host('degruyter.com', 'degruyterbrill.com') &&
    path.startsWith('/document/doi/') &&
    doi
  )
    return result(
      meta('citation_journal_title')
        ? 'article'
        : /\/10\.\d+\/97[89]\d{10}(?:\/|$)/.test(path)
          ? 'book'
          : 'article',
      [`/document/doi/${doi}/pdf`],
    );
  if (host('muse.jhu.edu') && /\/(article|book)\/\d+/.test(path))
    return result(path.includes('/book/') ? 'book' : 'article', [
      `${path.replace(/\/pdf\/?$|\/$/, '')}/pdf`,
    ]);
  if (host('annualreviews.org') && doi)
    return result('article', [`/doi/pdf/${doi}`]);
}

function computingSite({
  host,
  path,
  searchParams,
  doi,
  meta,
  page,
  result,
  text,
  texts,
  href,
}: SiteContext): Site | undefined {
  if (
    host('aclanthology.org') &&
    /^\/(?:[A-Z]\d{2}-\d+|\d{4}\.[^/]+)(?:\/|\.pdf|$)/i.test(path)
  )
    return result('inproceedings', [`${path.replace(/\/$|\.pdf$/, '')}.pdf`], {
      abstract: text('.acl-abstract span'),
    });
  if (
    host('openreview.net') &&
    /^\/(?:forum|pdf)$/.test(path) &&
    searchParams.get('id')
  ) {
    const next = record(
      json(page?.querySelector('#__NEXT_DATA__')?.textContent),
    );
    const props = record(record(next.props).pageProps);
    const notes = Array.isArray(props.notes) ? props.notes : [];
    const note = record(
      props.note ??
        props.forumNote ??
        notes.find((item) => record(item).id === searchParams.get('id')),
    );
    const field = (name: string) => {
      const value = record(note.content)[name];
      return record(value).value ?? value;
    };
    return result(
      'inproceedings',
      [
        `/pdf?${new URLSearchParams({ id: searchParams.get('id') ?? '' })}`,
        clean(field('pdf')),
      ],
      {
        title: clean(field('title')),
        authors: people(field('authors')),
        abstract: plainText(field('abstract')),
        venue: clean(field('venue')) ?? clean(field('venueid')),
        year:
          typeof note.cdate === 'number'
            ? year(new Date(note.cdate).getUTCFullYear())
            : undefined,
      },
    );
  }
  if (host('proceedings.mlr.press') && /^\/v\d+\/[^/]+\.html$/.test(path)) {
    const stem = path.replace(/\.html$/, '');
    return result('inproceedings', [
      meta('citation_pdf_url'),
      `${stem}/${stem.split('/').at(-1)}.pdf`,
    ]);
  }
  if (
    host('neurips.cc', 'nips.cc') &&
    /\/hash\/.*-(Abstract|Paper)\.(html|pdf)$/i.test(path)
  )
    return result('inproceedings', [
      path
        .replace('/hash/', '/file/')
        .replace(/-(?:Abstract|Paper)\.(?:html|pdf)$/i, '-Paper.pdf'),
    ]);
  if (host('openaccess.thecvf.com') && /\/html\/[^/]+\.html$/.test(path))
    return result(
      'inproceedings',
      [
        href('#paper a[href$=".pdf"], a[href*="/papers/"][href$=".pdf"]'),
        path.replace('/html/', '/papers/').replace(/\.html$/, '.pdf'),
      ],
      {
        title: text('#papertitle'),
        authors: people(texts('#authors a')),
      },
    );
  if (host('jmlr.org') && /\/papers\/(?:v\d+\/|volume\d+\/)/.test(path))
    return result('article', [
      meta('citation_pdf_url'),
      href('a[href*="/papers/"][href$=".pdf"], a[href$=".pdf"]'),
    ]);
  if (host('usenix.org') && path.includes('/presentation/'))
    return result('inproceedings', [
      meta('citation_pdf_url'),
      href('a[href*="/system/files/"][href$=".pdf"]'),
    ]);
  if (host('distill.pub') && /^\/\d{4}\//.test(path))
    return {
      ...result('article', [], {
        title: text('d-title h1'),
        abstract: text('d-title p'),
        year: year(path),
      }),
      webOnly: true,
    };
  if (host('joss.theoj.org') && path.startsWith('/papers/') && doi)
    return result('article', [`/papers/${doi}.pdf`]);
}

function repositorySite({
  host,
  path,
  searchParams,
  meta,
  result,
  text,
  texts,
  href,
}: SiteContext): Site | undefined {
  if (host('semanticscholar.org') && /^\/paper\//.test(path))
    return result('article', [
      meta('citation_pdf_url'),
      href(
        'a[data-test-id="paper-link"][href*=".pdf"], a[data-test-id="paper-link"][href*="arxiv.org/pdf/"]',
      ),
    ]);
  if (host('ssrn.com') && searchParams.has('abstract_id'))
    return result('preprint', [
      href('a[href*="Delivery.cfm"]'),
      `/sol3/Delivery.cfm?${new URLSearchParams({ abstractid: searchParams.get('abstract_id') ?? '' })}`,
    ]);
  if (host('nber.org') && /^\/papers\/[a-z]\d+/i.test(path))
    return result(
      'techreport',
      [
        meta('citation_pdf_url'),
        `/system/files/working_papers/${path.split('/')[2]}/${path.split('/')[2]}.pdf`,
      ],
      {
        publisher:
          meta('citation_technical_report_institution') ??
          'National Bureau of Economic Research',
        abstract:
          plainText(meta('citation_abstract')) ??
          text('.page-header__intro-inner > p, .paper-abstract, .abstract'),
      },
    );
  if (
    host('hal.science', 'archives-ouvertes.fr') &&
    /^\/(?:hal|tel|halshs|inria|pasteur)-\d+(?:v\d+)?(?:\/|$)/.test(path)
  )
    return result('preprint', [
      meta('citation_pdf_url'),
      `/${path.split('/')[1]}/document`,
    ]);
  if (host('zenodo.org') && /^\/records?\/\d+/.test(path))
    return result('misc', [
      href('a[href*="/files/"][href*=".pdf"]:not([href*="preview"])'),
    ]);
  if (
    host('osf.io', 'psyarxiv.com', 'socarxiv.org') &&
    /^\/(?:preprints\/(?:[\w-]+\/)?)?[a-z\d]{5}(?:\/|$)/i.test(path)
  ) {
    const preprint =
      path.startsWith('/preprints/') ||
      !host('osf.io') ||
      /preprint/i.test(meta('dc.type') ?? '');
    if (preprint) {
      const id = path.replace(/\/$/, '').split('/').at(-1);
      return result('preprint', [
        id ? `https://osf.io/${id}/download` : undefined,
      ]);
    }
  }
  if (host('philpapers.org') && path.startsWith('/rec/'))
    return result('article', [href('a[href^="/archive/"][href$=".pdf"]')]);
  if (host('dblp.org') && path.startsWith('/rec/'))
    return result(
      path.startsWith('/rec/conf/') ? 'inproceedings' : 'article',
      [],
      {
        title: text('#headline > h1, .data .title'),
        authors: people(texts('.data [itemprop="author"] [itemprop="name"]')),
        doi: cleanDoi(href('.ee a[href*="doi.org/"], a.ee[href*="doi.org/"]')),
      },
    );
  if (host('oapen.org') && /\/handle\//.test(path))
    return result('book', [href('a[href*="/bitstream/"][href*=".pdf"]')]);
}

function bookSite({
  host,
  hostname,
  path,
  searchParams,
  meta,
  page,
  result,
  text,
  texts,
}: SiteContext): Site | undefined {
  const googleBooks =
    (host('books.google.com') || /^books\.google\.[a-z.]+$/i.test(hostname)) &&
    path.startsWith('/books') &&
    searchParams.has('id');
  const amazon =
    /^([\w-]+\.)*amazon\.[a-z.]+$/i.test(hostname) &&
    /\/(?:dp|gp\/product)\//.test(path) &&
    Boolean(
      meta('books:isbn') ||
        text('#isbn') ||
        texts(
          '#detailBullets_feature_div li, #productDetailsTable tr, #productDetails_detailBullets_sections1 tr',
        ).some((row) => /ISBN/i.test(row ?? '')),
    );
  if (
    googleBooks ||
    amazon ||
    (host('openlibrary.org') && /^\/(books|works)\/OL\d+[MW]/.test(path)) ||
    (host('worldcat.org') && /\/(oclc|title)\//.test(path))
  ) {
    const details = Array.from(
      page?.querySelectorAll(
        '#metadata_content_table tr, #detailBullets_feature_div li, #productDetailsTable tr, #productDetails_detailBullets_sections1 tr',
      ) ?? [],
      (row) => {
        const cells = Array.from(row.querySelectorAll('td, th'), (cell) =>
          clean(cell.textContent),
        );
        return cells.length > 1 ? cells.join(': ') : clean(row.textContent);
      },
    );
    const detail = (label: RegExp) =>
      details
        .find((row) => label.test(row ?? ''))
        ?.replace(label, '')
        .replace(/^\s*[:\u200e\u200f]+\s*/, '')
        .trim();
    const isbn = [
      meta('books:isbn'),
      detail(/^ISBN(?:-13|-10)?\b/i),
      text('[itemprop="isbn"]'),
    ]
      .map((value) => extractIsbn(value ?? ''))
      .find(Boolean);
    const publisher = detail(/^(?:Publisher|Verlag|Éditeur)\b/i);
    return result('book', [], {
      title: text('#productTitle') ?? meta('og:title'),
      isbn: isbn ?? undefined,
      authors: people(
        texts(
          '#metadata_content_table a[href*="inauthor"], #bylineInfo .author a, [itemprop="author"] [itemprop="name"]',
        ),
      ),
      publisher: publisher?.replace(/,?\s*\b(?:18|19|20)\d{2}\b.*$/, ''),
      year: year(publisher ?? detail(/^(?:Published|Veröffentlicht)\b/i)),
    });
  }
}

function journalPlatform({
  host,
  url,
  text,
  path,
  doi,
  meta,
  result,
  href,
}: SiteContext): Site | undefined {
  const galley = href(
    'a.obj_galley_link.pdf, a.galley-link[href*="/article/view/"]:has(.fa-file-pdf)',
  );
  const download = galley?.replace(
    /^(?:https?:\/\/[^/]+)?(?:\/index\.php\/[^/]+)?\/article\/view\//,
    '/article/download/',
  );
  if (
    galley ||
    (/Open Journal Systems/i.test(meta('generator') ?? '') &&
      path.includes('/article/view/'))
  )
    return result(
      'article',
      [
        download,
        galley?.replace('/article/view/', '/article/download/'),
        galley,
      ],
      { url: url.href, abstract: text('.article-abstract, .item.abstract') },
    );
  if (meta('bepress_citation_title')) return result('article');
  if (host('doi.org') && doi) return result('article');
}

export function extractSite(
  url: URL,
  page?: Document,
  meta?: SiteContext['meta'],
): Site | undefined {
  const context = siteContext(url, page, meta);
  return (
    preprintSite(context) ??
    publisherSite(context) ??
    computingSite(context) ??
    repositorySite(context) ??
    bookSite(context) ??
    journalPlatform(context)
  );
}
