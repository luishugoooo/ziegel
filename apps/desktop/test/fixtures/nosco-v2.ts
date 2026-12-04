import type {
  NoscoDocument,
  NoscoInspectResult,
  SemanticPdfIndex,
} from '@ziegel/shared';

export function noscoDocument(
  pageCount: number,
  fields: Partial<NoscoDocument> = {},
): NoscoDocument {
  return {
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
}

export function noscoInspection(
  fields: Partial<NoscoInspectResult> = {},
): NoscoInspectResult {
  return {
    ...noscoDocument(1),
    is_scanned: false,
    sampled_text_chars: 0,
    sampled_paragraphs: [],
    identifier_candidates: [],
    ...fields,
  };
}

export function noscoIndex(
  sha256: string,
  document: NoscoDocument,
): SemanticPdfIndex {
  return {
    version: 2,
    sha256,
    extractedAt: '2026-01-01T00:00:00.000Z',
    engine: 'nosco',
    extractionStatus: document.extraction_status,
    physicalPageCount: document.physical_page_count,
    failedPages: document.failed_pages,
    pageLabels: document.page_labels,
    document,
  };
}

export function fakeNoscoCapabilities(version: string) {
  return `const models = args.includes('--models') ? args[args.indexOf('--models') + 1] : null;
const has = (slug) => models && (existsSync(join(models, slug + '.gcrf')) ||
  existsSync(join(models, 'models', slug, 'model.wapiti')));
const header = Boolean(has('header'));
const full = header && Boolean(has('fulltext'));
console.log(JSON.stringify({
  schema_version: 2,
  version: ${JSON.stringify(version)},
  models_home: models,
  pack_mode: header ? 'compact' : 'missing',
  operations: Object.entries({ inspect: true, header, fulltext: full, 'parse-citation': full })
    .map(([operation, available]) => ({
      operation, available, required_assets: [], optional_assets: [],
      missing_assets: [], missing_optional_assets: []
    })),
}));`;
}
