import { expect, test } from 'bun:test';
import { pageFromUrl } from '../src/extractor-fallback';
import { extractSite } from '../src/sites';

const cases = [
  [
    'arxiv.org/abs/2401.04088v1',
    'preprint',
    'https://arxiv.org/pdf/2401.04088v1.pdf',
  ],
  [
    'www.biorxiv.org/content/10.1101/123456v2',
    'preprint',
    '/content/10.1101/123456.full.pdf',
  ],
  [
    'www.medrxiv.org/content/10.1101/123456v3',
    'preprint',
    '/content/10.1101/123456.full.pdf',
  ],
  [
    'www.nature.com/articles/s41586-021-03819-2?error=cookies_not_supported',
    'article',
    '/articles/s41586-021-03819-2.pdf',
  ],
  [
    'link.springer.com/chapter/10.1007/978-3-030-58452-8_13',
    'incollection',
    '/content/pdf/10.1007/978-3-030-58452-8_13.pdf',
  ],
  [
    'link.springer.com/book/10.1007/978-3-030-58452-8',
    'book',
    '/content/pdf/10.1007/978-3-030-58452-8.pdf',
  ],
  [
    'bmcmedicine.biomedcentral.com/articles/10.1186/example',
    'article',
    '/content/pdf/10.1186/example.pdf',
  ],
  [
    'www.sciencedirect.com/science/article/abs/pii/S0004370221000862',
    'article',
    '/science/article/pii/S0004370221000862/pdfft?download=true',
  ],
  [
    'agupubs.onlinelibrary.wiley.com/doi/epdf/10.1002/example',
    'article',
    '/doi/pdfdirect/10.1002/example?download=true',
  ],
  [
    'ieeexplore.ieee.org/document/7780459',
    'article',
    '/stampPDF/getPDF.jsp?tp=&arnumber=7780459',
  ],
  [
    'dl.acm.org/doi/full/10.1145/example',
    'article',
    '/doi/pdf/10.1145/example',
  ],
  [
    'www.tandfonline.com/doi/abs/10.1080/example',
    'article',
    '/doi/pdf/10.1080/example?needAccess=true',
  ],
  [
    'journals.sagepub.com/doi/full/10.1177/example',
    'article',
    '/doi/pdf/10.1177/example?download=true',
  ],
  [
    'www.journals.uchicago.edu/doi/reader/10.1017/S0022381614000139',
    'article',
    '/doi/pdf/10.1017/S0022381614000139?download=true',
  ],
  ['academic.oup.com/nar/article/51/D1/D523/6825349', 'article'],
  ['jamanetwork.com/journals/jama/fullarticle/2762130', 'article'],
  ['www.cambridge.org/core/journals/foo/article/bar', 'article'],
  ['www.jstor.org/stable/1914185', 'article', '/stable/pdf/1914185.pdf'],
  ['pubmed.ncbi.nlm.nih.gov/34265844/', 'article'],
  [
    'pmc.ncbi.nlm.nih.gov/articles/PMC8371605/',
    'article',
    '/articles/PMC8371605/pdf/',
  ],
  [
    'journals.plos.org/plosone/article?id=10.1371/journal.pone.0115069',
    'article',
    '/plosone/article/file?id=10.1371/journal.pone.0115069&type=printable',
  ],
  ['www.mdpi.com/2079-9292/10/1/1', 'article', '/2079-9292/10/1/1/pdf'],
  [
    'www.frontiersin.org/journals/neuroscience/articles/10.3389/example/full',
    'article',
    '/journals/neuroscience/articles/10.3389/example/pdf',
  ],
  ['elifesciences.org/articles/65466', 'article'],
  ['peerj.com/articles/4375/', 'article', '/articles/4375.pdf'],
  [
    'www.science.org/doi/10.1126/example',
    'article',
    '/doi/pdf/10.1126/example',
  ],
  [
    'www.pnas.org/doi/full/10.1073/example',
    'article',
    '/doi/pdf/10.1073/example',
  ],
  [
    'pubs.acs.org/doi/epdf/10.1021/example',
    'article',
    '/doi/pdf/10.1021/example',
  ],
  [
    'journals.aps.org/prl/abstract/10.1103/example',
    'article',
    'https://link.aps.org/pdf/10.1103/example',
  ],
  [
    'iopscience.iop.org/article/10.3847/2041-8213/ab0ec7',
    'article',
    '/article/10.3847/2041-8213/ab0ec7/pdf',
  ],
  [
    'pubs.rsc.org/en/content/articlelanding/2020/sc/c9sc04386a',
    'article',
    '/en/content/articlepdf/2020/sc/c9sc04386a',
  ],
  [
    'www.cell.com/cell/fulltext/S0092-8674(20)30229-4',
    'article',
    '/action/showPdf?pii=S0092-8674(20)30229-4',
  ],
  [
    'www.thelancet.com/journals/lancet/article/PIIS0140-6736(20)30183-5/fulltext',
    'article',
    '/action/showPdf?pii=S0140-6736(20)30183-5',
  ],
  [
    'www.bmj.com/content/371/bmj.m3862',
    'article',
    '/content/371/bmj.m3862.full.pdf',
  ],
  [
    'www.nejm.org/doi/full/10.1056/NEJMoa2034577',
    'article',
    '/doi/pdf/10.1056/NEJMoa2034577',
  ],
  [
    'www.degruyter.com/document/doi/10.1515/9783110665529/html',
    'book',
    '/document/doi/10.1515/9783110665529/pdf',
  ],
  ['muse.jhu.edu/article/753802', 'article', '/article/753802/pdf'],
  [
    'www.annualreviews.org/doi/abs/10.1146/example',
    'article',
    '/doi/pdf/10.1146/example',
  ],
  ['aclanthology.org/N19-1423/', 'inproceedings', '/N19-1423.pdf'],
  ['openreview.net/forum?id=rJgsskrFwH', 'inproceedings', '/pdf?id=rJgsskrFwH'],
  [
    'proceedings.mlr.press/v139/radford21a.html',
    'inproceedings',
    '/v139/radford21a/radford21a.pdf',
  ],
  [
    'proceedings.neurips.cc/paper/2017/hash/example-Abstract.html',
    'inproceedings',
    '/paper/2017/file/example-Paper.pdf',
  ],
  [
    'openaccess.thecvf.com/content_cvpr_2016/html/example.html',
    'inproceedings',
    '/content_cvpr_2016/papers/example.pdf',
  ],
  ['jmlr.org/papers/v21/20-074.html', 'article'],
  [
    'www.usenix.org/conference/usenixsecurity24/presentation/example',
    'inproceedings',
  ],
  ['distill.pub/2016/augmented-rnns/', 'article'],
  [
    'joss.theoj.org/papers/10.21105/joss.01686',
    'article',
    '/papers/10.21105/joss.01686.pdf',
  ],
  [
    'huggingface.co/papers/1706.03762',
    'preprint',
    'https://arxiv.org/pdf/1706.03762.pdf',
  ],
  ['www.semanticscholar.org/paper/example/0123', 'article'],
  [
    'papers.ssrn.com/sol3/papers.cfm?abstract_id=2956101',
    'preprint',
    '/sol3/Delivery.cfm?abstractid=2956101',
  ],
  [
    'www.nber.org/papers/w26945',
    'techreport',
    '/system/files/working_papers/w26945/w26945.pdf',
  ],
  ['hal.science/hal-01456328', 'preprint', '/hal-01456328/document'],
  ['zenodo.org/records/5570425', 'misc'],
  ['osf.io/preprints/psyarxiv/74b8k', 'preprint', '/74b8k/download'],
  ['osf.io/preprints/socarxiv/74b8k', 'preprint', '/74b8k/download'],
  ['philpapers.org/rec/CHAFAT', 'article'],
  ['dblp.org/rec/conf/nips/VaswaniSPUJGKP17.html', 'inproceedings'],
  ['library.oapen.org/handle/20.500.12657/50589', 'book'],
  [
    'openlibrary.org/books/OL7353617M/The_Structure_of_Scientific_Revolutions',
    'book',
  ],
  ['books.google.com/books?id=zyTCAlFPjgYC', 'book'],
  ['search.worldcat.org/title/123', 'book'],
] as const;

test.each(cases.map(([path, type, pdf]) => ({ path, type, pdf })))(
  'recognizes $path',
  ({ path, type, pdf }) => {
    const url = new URL(`https://${path}`);
    const detection = pageFromUrl(url.href);
    expect(detection).toMatchObject({
      detectedAcademic: true,
      source: { type },
    });
    expect(detection?.pdfUrl).toBe(
      typeof pdf === 'string' ? new URL(pdf, url).href : undefined,
    );
  },
);

test.each([
  'https://arxiv.org/pdf/2401.04088v1',
  'https://openreview.net/pdf?id=example',
  'https://dl.acm.org/doi/pdf/10.1145/example',
  'https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/example',
  'https://journal.example/article/download/1/2',
  'https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?arnumber=123',
  'https://www.sciencedirect.com/science/article/pii/S0004370221000862/pdfft',
])('recognizes direct PDF tab %s', (url) => {
  expect(pageFromUrl(url)).toMatchObject({ isDirectPdf: true, pdfUrl: url });
});

test('decodes embedded IEEE bibliographic metadata and keeps the stamp viewer as a fallback', () => {
  const page = {
    querySelectorAll: () => [],
    scripts: [
      {
        textContent:
          'xplGlobal.document.metadata = {"title":"An IEEE study","authors":[{"name":"Jo Rao"}],"isConference":true,"startPage":"1","endPage":"8","publicationYear":"2024","doi":"10.1109/example","pdfUrl":"/stamp/stamp.jsp?arnumber=123"}; init();',
      },
    ],
  } as unknown as Document;
  expect(
    extractSite(new URL('https://ieeexplore.ieee.org/document/123'), page),
  ).toMatchObject({
    source: {
      title: 'An IEEE study',
      type: 'inproceedings',
      authors: [{ kind: 'person', first: 'Jo', last: 'Rao' }],
      year: '2024',
      pages: '1--8',
      doi: '10.1109/example',
    },
    pdfs: [
      '/stampPDF/getPDF.jsp?tp=&arnumber=123',
      undefined,
      '/stamp/stamp.jsp?arnumber=123',
      '/stamp/stamp.jsp?tp=&arnumber=123',
    ],
  });
});

test('reads OpenReview v2 notes and removes serialized bioRxiv abstract markup', () => {
  const page = {
    querySelectorAll: () => [],
    querySelector: () => ({
      textContent: JSON.stringify({
        props: {
          pageProps: {
            note: {
              content: {
                title: { value: 'A review' },
                authors: { value: ['Jo Rao'] },
                abstract: { value: '<p>Our study.</p>' },
              },
            },
          },
        },
      }),
    }),
  } as unknown as Document;
  expect(
    extractSite(new URL('https://openreview.net/forum?id=one'), page)?.source,
  ).toMatchObject({
    title: 'A review',
    authors: [{ kind: 'person', first: 'Jo', last: 'Rao' }],
    abstract: 'Our study.',
  });
  const meta = (key: string) =>
    key === 'citation_abstract'
      ? 'a:2:{s:4:"lang";s:2:"en";s:7:"content";s:17:"<p>Our study.</p>";}'
      : undefined;
  expect(
    extractSite(
      new URL('https://www.biorxiv.org/content/10.1101/examplev3'),
      undefined,
      meta,
    )?.source,
  ).toMatchObject({
    type: 'preprint',
    doi: '10.1101/example',
    abstract: 'Our study.',
  });
});

test('recognizes repository platforms and Amazon Books using page metadata', () => {
  const metadata = (fields: Record<string, string>) => (key: string) =>
    fields[key];
  expect(
    extractSite(
      new URL('https://repository.example/article/view/12'),
      undefined,
      metadata({ generator: 'Open Journal Systems' }),
    )?.source.type,
  ).toBe('article');
  expect(
    extractSite(
      new URL('https://repository.example/works/12'),
      undefined,
      metadata({ bepress_citation_title: 'Research' }),
    )?.source.type,
  ).toBe('article');
  expect(
    extractSite(
      new URL('https://www.amazon.com/dp/0440335701'),
      undefined,
      metadata({ 'books:isbn': '0440335701' }),
    )?.source,
  ).toMatchObject({ type: 'book', isbn: '9780440335702' });
  expect(
    pageFromUrl('https://www.amazon.com/dp/B00EXAMPLE')?.detectedAcademic,
  ).toBe(false);
  expect(
    pageFromUrl('https://scholar.google.com/scholar?q=Ziegel')
      ?.detectedAcademic,
  ).toBe(false);
  expect(
    pageFromUrl('https://github.com/example/10.1234/reference')
      ?.detectedAcademic,
  ).toBe(false);
});

test('prefers the signed ScienceDirect download, then keeps deterministic alternatives', () => {
  const page = {
    querySelector: (selector: string) =>
      selector.includes('data-iso-key')
        ? {
            textContent: JSON.stringify({
              article: {
                title: '<i>Academic</i> study',
                doi: '10.1016/example',
                pdfDownload: { urlMetadata: { md5: 'token', pid: 'main.pdf' } },
              },
            }),
          }
        : null,
  } as unknown as Document;
  const result = extractSite(
    new URL('https://www.sciencedirect.com/science/article/pii/S123'),
    page,
  );
  expect(result?.source).toMatchObject({
    title: 'Academic study',
    doi: '10.1016/example',
  });
  expect(result?.pdfs?.filter(Boolean)).toEqual([
    '/science/article/pii/S123/pdfft?md5=token&pid=main.pdf',
    '/science/article/pii/S123/pdfft?download=true',
    '/science/article/pii/S123/pdfft?isDTMRedir=true&download=true',
  ]);
});

test('prefers the OJS PDF galley download routes over its preview', () => {
  const galley = 'https://journal.example/index.php/jss/article/view/123/456';
  const page = {
    querySelector: (selector: string) =>
      selector.includes('galley') ? { getAttribute: () => galley } : null,
  } as unknown as Document;
  const url = new URL('https://journal.example/article/view/123');
  expect(extractSite(url, page)).toMatchObject({
    source: { type: 'article', url: url.href },
    pdfs: [
      '/article/download/123/456',
      'https://journal.example/index.php/jss/article/download/123/456',
      galley,
    ],
  });
});
