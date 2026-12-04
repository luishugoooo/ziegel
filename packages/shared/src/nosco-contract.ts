import { noscoSchema, type Schema } from './nosco-schema.js';

// Wire types aligned to the serialized contracts from `nosco schema`.
export interface NoscoAddress {
  addr_line?: string | null;
  country?: string | null;
  country_code?: string | null;
  post_box?: string | null;
  post_code?: string | null;
  region?: string | null;
  settlement?: string | null;
}

export interface NoscoAffiliation {
  address?: NoscoAddress | null;
  departments?: Array<string>;
  institutions?: Array<string>;
  key?: string | null;
  laboratories?: Array<string>;
  marker?: string | null;
  raw_affiliation?: string | null;
}

export interface NoscoBBox {
  height: number;
  page: number;
  width: number;
  x: number;
  y: number;
}

export type NoscoBodyElement =
  | {
      Paragraph: NoscoParagraph;
    }
  | {
      Formula: NoscoFormula;
    }
  | {
      List: Array<NoscoListItem>;
    }
  | {
      Note: string;
    };

export interface NoscoBoundingBox {
  height: number;
  page: number;
  width: number;
  x: number;
  y: number;
}

export interface NoscoCallout {
  end: number;
  kind: NoscoCalloutKind;
  start: number;
  target_groups: Array<Array<string>>;
  target_ids: Array<string>;
  target_match: NoscoCalloutMatch;
  text?: string;
}

export type NoscoCalloutKind =
  | 'Bibr'
  | 'Figure'
  | 'Table'
  | 'Formula'
  | 'Footnote';

export type NoscoCalloutMatch =
  | 'unmatched'
  | 'single'
  | 'multiple'
  | 'ambiguous'
  | 'partial';

export interface NoscoCapabilities {
  models_home: string | null;
  operations: Array<NoscoOperationCapability>;
  pack_mode: NoscoPackMode;
  schema_version: NoscoSchemaVersion;
  version: string;
}

export interface NoscoBibItem {
  arxiv_id?: string | null;
  authors?: Array<NoscoPerson>;
  bboxes?: Array<NoscoBBox>;
  book_title?: string | null;
  date?: NoscoDate | null;
  doi?: string | null;
  editors?: Array<NoscoPerson>;
  first_page?: string | null;
  id?: string | null;
  institution?: string | null;
  isbn?: string | null;
  issn?: string | null;
  issue?: string | null;
  journal?: string | null;
  label?: string | null;
  last_page?: string | null;
  location?: string | null;
  note?: string | null;
  page_range?: string | null;
  pmcid?: string | null;
  pmid?: string | null;
  publisher?: string | null;
  raw_citation?: string;
  schema_version: NoscoSchemaVersion;
  series?: string | null;
  title?: string | null;
  url?: string | null;
  volume?: string | null;
}

export interface NoscoDate {
  day?: number | null;
  month?: number | null;
  raw?: string;
  year?: number | null;
}

export interface NoscoDocument {
  acknowledgements?: string | null;
  annexes?: Array<NoscoSection>;
  body?: Array<NoscoSection>;
  extraction_status: NoscoExtractionStatus;
  failed_pages: Array<NoscoPageFailure>;
  figures?: Array<NoscoFigure>;
  footnotes?: Array<NoscoFootnote>;
  header: NoscoHeader;
  page_labels: Array<string> | null;
  physical_page_count: number;
  references?: Array<NoscoBibItem>;
  sampled_pages: number;
  schema_version: NoscoSchemaVersion;
  tables?: Array<NoscoTable>;
  xmp_diagnostics: Array<string>;
}

export type NoscoExtractionStatus = 'complete' | 'partial' | 'failed';

export interface NoscoFigure {
  bboxes?: Array<NoscoBBox>;
  caption?: string | null;
  content?: string | null;
  header?: string | null;
  id?: string | null;
  label?: string | null;
}

export interface NoscoFootnote {
  id?: string | null;
  label?: string | null;
  page?: number | null;
  text?: string;
}

export interface NoscoFormula {
  bboxes?: Array<NoscoBBox>;
  id?: string | null;
  label?: string | null;
  text?: string;
}

export interface NoscoHeader {
  abstract_text?: string | null;
  affiliations?: Array<NoscoAffiliation>;
  arxiv_id?: string | null;
  authors?: Array<NoscoPerson>;
  copyright?: string | null;
  dates?: Array<NoscoDate>;
  doi?: string | null;
  editors?: Array<NoscoPerson>;
  eissn?: string | null;
  funding_note?: string | null;
  isbn?: string | null;
  issn?: string | null;
  issue?: string | null;
  journal?: string | null;
  keywords?: Array<string>;
  language?: string | null;
  location?: string | null;
  meeting?: string | null;
  note?: string | null;
  pages?: string | null;
  pmcid?: string | null;
  pmid?: string | null;
  publication_date?: NoscoDate | null;
  publisher?: string | null;
  schema_version: NoscoSchemaVersion;
  submission_note?: string | null;
  title?: string | null;
  urls?: Array<string>;
  volume?: string | null;
}

export interface NoscoIdentifierCandidate {
  kind: NoscoIdentifierKind;
  origin: NoscoIdentifierOrigin;
  page: number | null;
  rank: number;
  value: string;
}

export type NoscoIdentifierKind = 'doi' | 'isbn' | 'arxiv' | 'pmid' | 'pmcid';

export type NoscoIdentifierOrigin =
  | 'xmp'
  | 'info'
  | 'frontmatter'
  | 'link'
  | 'cover';

export interface NoscoInspectResult {
  extraction_status: NoscoExtractionStatus;
  failed_pages: Array<NoscoPageFailure>;
  header: NoscoHeader;
  identifier_candidates: Array<NoscoIdentifierCandidate>;
  is_scanned: boolean;
  page_labels: Array<string> | null;
  physical_page_count: number;
  sampled_pages: number;
  sampled_paragraphs: Array<NoscoSampledParagraph>;
  sampled_text_chars: number;
  schema_version: NoscoSchemaVersion;
  xmp_diagnostics: Array<string>;
}

export interface NoscoListItem {
  label?: string | null;
  text?: string;
}

export type NoscoOperation =
  | 'inspect'
  | 'header'
  | 'fulltext'
  | 'references'
  | 'parse-citation';

export interface NoscoOperationCapability {
  available: boolean;
  missing_assets: Array<string>;
  missing_optional_assets: Array<string>;
  operation: NoscoOperation;
  optional_assets: Array<string>;
  required_assets: Array<string>;
}

export type NoscoPackMode = 'compact' | 'raw_grobid' | 'missing';

export interface NoscoPageFailure {
  message: string;
  page: number;
}

export interface NoscoPageInfo {
  block_range: NoscoRange;
  error: string | null;
  extraction_status: NoscoExtractionStatus;
  height: number;
  line_range: NoscoRange;
  main_area: NoscoBoundingBox;
  number: number;
  token_range: NoscoRange;
  width: number;
}

export interface NoscoParagraph {
  bboxes?: Array<NoscoBBox>;
  callouts?: Array<NoscoCallout>;
  text?: string;
}

export interface NoscoPerson {
  affiliation_keys?: Array<string>;
  affiliation_markers?: Array<string>;
  corresp?: boolean;
  email?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  middle_name?: string | null;
  orcid?: string | null;
  organization?: string | null;
  raw_name?: string | null;
  suffix?: string | null;
  title?: string | null;
}

export interface NoscoRange {
  end: number;
  start: number;
}

export interface NoscoSampledParagraph {
  page: number;
  text: string;
}

export type NoscoSchemaVersion = 2;

export interface NoscoSection {
  elements?: Array<NoscoBodyElement>;
  number?: string | null;
  subsections?: Array<NoscoSection>;
  title?: string | null;
}

export interface NoscoTable {
  bboxes?: Array<NoscoBBox>;
  caption?: string | null;
  content?: string | null;
  header?: string | null;
  id?: string | null;
  label?: string | null;
  note?: string | null;
  rows?: Array<NoscoTableRow>;
}

export interface NoscoTableCell {
  cols: number;
  is_header?: boolean;
  rows: number;
  text?: string;
}

export interface NoscoTableRow {
  cells?: Array<NoscoTableCell>;
}

export type NoscoFailureCategory =
  | 'binary-missing'
  | 'models-missing'
  | 'schema-incompatible'
  | 'timeout'
  | 'parse-failed'
  | 'io-error';

export interface SemanticPdfIndex {
  version: 2;
  sha256: string;
  extractedAt: string;
  engine: 'nosco' | 'inspect' | 'unavailable';
  noscoVersion?: string;
  isScanned?: boolean;
  extractionStatus: NoscoExtractionStatus;
  physicalPageCount: number;
  failedPages: NoscoPageFailure[];
  pageLabels: string[] | null;
  failureCategory?: NoscoFailureCategory | 'scanned' | 'low-text';
  failureReason?: string;
  document: NoscoDocument;
}

export class NoscoContractError extends Error {
  constructor(
    readonly kind: 'version' | 'schema',
    readonly path: string,
    detail: string,
  ) {
    super(`Incompatible Nosco v2 JSON at ${path}: ${detail}`);
    this.name = 'NoscoContractError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    default:
      return typeof value === type;
  }
}

function validate(value: unknown, schema: Schema, path: string): void {
  if (schema.$ref) {
    validate(value, noscoSchema[schema.$ref.slice('#/$defs/'.length)], path);
    return;
  }
  const fail = (detail: string) => {
    throw new NoscoContractError('schema', path, detail);
  };
  if (schema.const !== undefined && value !== schema.const) {
    throw new NoscoContractError('version', path, 'expected schema_version 2');
  }
  if (schema.enum && !schema.enum.includes(value)) fail('unexpected value');
  const alternatives = schema.oneOf ?? schema.anyOf;
  if (alternatives) {
    const matches = alternatives.filter((alternative) => {
      try {
        validate(value, alternative, path);
        return true;
      } catch (error) {
        if (!(error instanceof NoscoContractError)) throw error;
        return false;
      }
    });
    if (schema.oneOf ? matches.length !== 1 : matches.length === 0)
      fail('does not match an allowed shape');
  }
  if (schema.type && ![schema.type].flat().some((type) => hasType(value, type)))
    fail(`expected ${[schema.type].flat().join(' or ')}`);
  if (
    typeof value === 'number' &&
    ((schema.minimum !== undefined && value < schema.minimum) ||
      (schema.maximum !== undefined && value > schema.maximum))
  ) {
    fail('number outside the allowed range');
  }
  if (isRecord(value)) {
    if (
      schema.required?.includes('schema_version') &&
      (!Object.hasOwn(value, 'schema_version') || value.schema_version !== 2)
    )
      throw new NoscoContractError(
        'version',
        `${path}.schema_version`,
        'expected schema_version 2',
      );
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail(`missing ${key}`);
    }
    for (const [key, element] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key))
        validate(element, schema.properties[key], `${path}.${key}`);
      else if (schema.additionalProperties === false)
        fail(`unexpected property ${key}`);
    }
  }
  const items = schema.items;
  if (items && Array.isArray(value))
    value.forEach((element, index) => {
      validate(element, items, `${path}[${index}]`);
    });
}

function decode<T>(value: unknown, definition: string): T {
  validate(value, noscoSchema[definition], definition);
  return value as T;
}

function validateCalloutSpans(sections: NoscoSection[]) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (const section of sections) {
    for (const element of section.elements ?? []) {
      if (!('Paragraph' in element) || !element.Paragraph.callouts?.length)
        continue;
      const bytes = encoder.encode(element.Paragraph.text ?? '');
      for (const { start, end, text } of element.Paragraph.callouts) {
        if (start < end && end <= bytes.length) {
          try {
            const span = decoder.decode(bytes.subarray(start, end));
            if (text === undefined || text === span) continue;
          } catch {
            // The span crosses a UTF-8 code point boundary.
          }
        }
        throw new NoscoContractError(
          'schema',
          'Document.Paragraph.callouts',
          'invalid UTF-8 byte span',
        );
      }
    }
    validateCalloutSpans(section.subsections ?? []);
  }
}

export function decodeNoscoDocument(value: unknown): NoscoDocument {
  const document = decode<NoscoDocument>(value, 'Document');
  validateCalloutSpans(document.body ?? []);
  validateCalloutSpans(document.annexes ?? []);
  return document;
}

export function decodeNoscoHeader(value: unknown): NoscoHeader {
  return decode(value, 'Header');
}

export function decodeNoscoInspectResult(value: unknown): NoscoInspectResult {
  return decode(value, 'InspectResult');
}

export function decodeNoscoCapabilities(value: unknown): NoscoCapabilities {
  return decode(value, 'Capabilities');
}

export function decodeNoscoCitations(value: unknown): NoscoBibItem[] {
  return (Array.isArray(value) ? value : [value]).map((citation) =>
    decode<NoscoBibItem>(citation, 'Citation'),
  );
}
