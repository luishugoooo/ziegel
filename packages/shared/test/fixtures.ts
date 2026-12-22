import type {
  NoscoDocument,
  SemanticPdfIndex,
  SourceItem,
} from '../src/index.js';

export function mockHttp(
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  const request: (
    ...args: Parameters<typeof fetch>
  ) => ReturnType<typeof fetch> = async (input, init) =>
    respond(input instanceof Request ? input.url : String(input), init);
  return Object.assign(request, { preconnect: fetch.preconnect });
}

export function source(
  id: string,
  fields: Partial<SourceItem> = {},
): SourceItem {
  return {
    id,
    citekey: id,
    type: 'article',
    title: id,
    authors: [],
    tags: [],
    collectionIds: [],
    attachments: [],
    highlights: [],
    createdAt: '',
    updatedAt: '',
    ...fields,
  };
}

export function pdfIndex(
  sha256: string,
  pageCount: number,
  fields: Partial<NoscoDocument> = {},
  engine: SemanticPdfIndex['engine'] = 'nosco',
): SemanticPdfIndex {
  const document: NoscoDocument = {
    schema_version: 2,
    header: { schema_version: 2 },
    physical_page_count: pageCount,
    sampled_pages: pageCount,
    failed_pages: [],
    extraction_status: 'complete',
    page_labels: null,
    xmp_diagnostics: [],
    ...fields,
  };
  return {
    version: 2,
    sha256,
    extractedAt: '',
    engine,
    extractionStatus: document.extraction_status,
    physicalPageCount: document.physical_page_count,
    failedPages: document.failed_pages,
    pageLabels: document.page_labels,
    document,
  };
}
