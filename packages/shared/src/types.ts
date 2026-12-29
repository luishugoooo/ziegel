export interface WorkspaceMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface WorkspaceRegistryEntry {
  id: string;
  name: string;
  path: string;
  lastOpenedAt: string;
  managed?: boolean;
}

export interface Collection {
  id: string;
  name: string;
  parentId?: string | null;
  createdAt: string;
}

export type SourceAuthor =
  | { kind: 'person'; last: string; first?: string }
  | { kind: 'org'; name: string };

export const sourceTypeLabels = {
  article: 'Journal article',
  inproceedings: 'Conference paper',
  book: 'Book',
  incollection: 'Book chapter',
  phdthesis: 'Doctoral thesis',
  mastersthesis: 'Master’s thesis',
  techreport: 'Technical report',
  preprint: 'Preprint',
  webpage: 'Webpage',
  dataset: 'Dataset',
  software: 'Software',
  standard: 'Standard',
  patent: 'Patent',
  newspaper: 'Newspaper article',
  magazine: 'Magazine article',
  misc: 'Other',
} as const;
export type SourceType = keyof typeof sourceTypeLabels;
export const extendedTextFields = [
  'date',
  'accessed',
  'edition',
  'place',
  'series',
  'language',
  'issn',
  'number',
  'version',
] as const;

export type HighlightColor = 'amber' | 'ziegel' | 'sage' | 'slate';

export type FreehandTool = 'highlighter' | 'pen';

/** Top-left origin, normalized to 0–1 relative to the unrotated PDF page. */
export interface FreehandPoint {
  x: number;
  y: number;
}

/** A single freehand stroke on a PDF page in normalized 0–1 coordinates. */
export interface FreehandStroke {
  points: FreehandPoint[];
  /** Stroke thickness normalized to the page's short edge (rotation-invariant). */
  width: number;
  style?: FreehandTool;
}

/** Top-left origin, with all dimensions normalized to 0–1 relative to the PDF page. */
export interface HighlightRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AttachmentKind = 'pdf' | 'epub' | 'snapshot';

export interface SourceAttachment {
  name?: string;
  kind: AttachmentKind;
  /** Relative to the workspace root, e.g. sources/foo.pdf, sources/book.epub, sources/page.html. */
  path: string;
  /** Lowercase 64-char hex SHA-256 of the stored attachment bytes. */
  sha256: string;
  /** Embedded PDF page labels in physical page order. */
  pageLabels?: string[];
}

export interface TextQuoteAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  /** UTF-16 start offset in canonical section text. */
  start: number;
  /** UTF-16 exclusive end offset in canonical section text. */
  end: number;
}

export interface PdfHighlightAnchor {
  kind: 'pdf';
  /** One-indexed PDF page number. */
  page: number;
  rects: HighlightRect[];
  /** Selected rectangles on later pages, in page order. */
  continuations?: { page: number; rects: HighlightRect[] }[];
  /** Present on freehand highlights/annotations. */
  strokes?: FreehandStroke[];
}

export interface SnapshotHighlightAnchor {
  kind: 'snapshot';
  sectionIndex: 0;
  quote: TextQuoteAnchor;
}

export interface EpubHighlightAnchor {
  kind: 'epub';
  /** Zero-based spine occurrence index. */
  sectionIndex: number;
  /** Canonical archive-root-relative resource path. */
  spineHref: string;
  quote: TextQuoteAnchor;
}

export type HighlightAnchor =
  PdfHighlightAnchor | SnapshotHighlightAnchor | EpubHighlightAnchor;

export interface HighlightAuthor {
  id: string;
  name: string;
}

export interface SourceHighlight {
  id: string;
  sourceId: string;
  /** Lowercase SHA-256 of the stored attachment bytes this highlight belongs to. */
  attachmentSha256: string;
  anchor: HighlightAnchor;
  text: string;
  annotation?: string;
  section?: string;
  color: HighlightColor;
  author?: HighlightAuthor;
  createdAt: string;
  updatedAt: string;
}

export const LOCAL_READ_KEY = 'local';

export interface BibliographicFields
  extends Partial<Record<(typeof extendedTextFields)[number], string>> {
  editors?: SourceAuthor[];
  translators?: SourceAuthor[];
  title: string;
  type?: SourceType;
  authors?: SourceAuthor[];
  year?: string;
  venue?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
  openAlexId?: string;
  url?: string;
  abstract?: string;
  tags?: string[];
}

export interface SourceItem extends BibliographicFields {
  id: string;
  citekey: string;
  type: SourceType;
  authors: SourceAuthor[];
  tags: string[];
  collectionIds: string[];
  readBy?: string[];
  /** Stable source identities assigned by library importers. */
  importOrigins?: string[];
  /** Attached files; index 0 is the primary attachment. Secondary ordering is unspecified across sync replicas. */
  attachments: SourceAttachment[];
  highlights: SourceHighlight[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFileData {
  smartCollections?: import('./library.js').SmartCollection[];
  meta: WorkspaceMeta;
  collections: Collection[];
  noteCollections: Collection[];
  /** Relative note path (e.g. notes/ideas.md) -> explicit note collection IDs. */
  noteCollectionIds: Record<string, string[]>;
}

export interface WorkspaceData extends WorkspaceFileData {
  sources: SourceItem[];
}

export interface NoteLinkReference {
  id?: string;
  title: string;
  excerpt: string;
}

export interface NoteSummary {
  /** Relative to the workspace root. */
  path: string;
  name: string;
  title: string;
  /** Note format; defaults to 'markdown' when omitted. */
  kind?: 'markdown' | 'canvas';
  /** Explicit note collection IDs assigned to this note. */
  collectionIds: string[];
  updatedAt: string;
  /** Persisted link identity when it differs from the current path. */
  linkId?: string;
  links?: NoteLinkReference[];
  /** One entry per live embed in document order, including repeated uses. */
  highlightIds?: string[];
}

export type TypstCitationForm = 'normal' | 'prose' | 'author' | 'year' | 'full';

export interface TypstCitationRef {
  key: string;
  kind: 'at' | 'cite' | 'ref';
  form?: TypstCitationForm;
  supplementWords: number;
}

export interface TypstFileSummary {
  /** Conservative body-text word count. */
  words: number;
  /** Words in non-body elements (headings, captions, footnotes, tables, titles, headers/footers). */
  otherWords: number;
  /** Citation/reference candidates for resolution against workspace sources and document labels. */
  citations: TypstCitationRef[];
  /** Markup `<label>` definitions in this file (distinguishes internal cross-references from citations). */
  labels: string[];
  includes: string[];
  imports: string[];
  language?: string;
  /** Relative to the workspace root. */
  path: string;
  name: string;
  updatedAt: string;
}

export type TypstEntryKind = 'typst' | 'asset' | 'folder';

export interface TypstAssetSummary {
  /** Relative to the workspace root, e.g. typst/figures/plot.png. */
  path: string;
  /** Basename including extension, e.g. plot.png. */
  name: string;
  /** Lowercase extension including dot (e.g. '.png'), or '' if none. */
  extension: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface TypstFolderSummary {
  /** Relative to the workspace root, e.g. typst/chapters. */
  path: string;
  /** Folder basename, e.g. chapters. */
  name: string;
}

export interface TypstDiagnostic {
  severity: 'error' | 'warning';
  message: string;
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  hint?: string;
}

export interface OpenAccessPdfCandidate {
  url: string;
  provider:
    | 'arxiv'
    | 'consolidation'
    | 'europepmc'
    | 'openalex'
    | 'unpaywall'
    | 'aclanthology'
    | 'source-url';
  version?: string;
  identifier?: string;
}

export interface ConnectorPendingJob {
  jobId: string;
  sourceId: string;
  workspaceId: string;
  title: string;
  expiresAt: string;
}

export interface ConnectorMatchRequest {
  workspaceId?: string;
  source: BibliographicFields;
  pageUrl?: string;
}

export interface ConnectorMatchResponse {
  ok: true;
  status: 'none' | 'exists_with_attachment' | 'exists_without_attachment';
  source?: SourceItem;
  reason?: string;
  confidence?: 'exact' | 'high' | 'fuzzy';
  pendingJob?: ConnectorPendingJob;
}

export interface ConnectorImportPayload {
  workspaceId?: string;
  collectionId?: string;
  targetSourceId?: string;
  pendingJobId?: string;
  source: BibliographicFields;
  pdfUrl?: string;
  pdfFallbackUrls?: string[];
  attachmentUploadId?: string;
  attachmentKind?: 'pdf' | 'snapshot';
  pageUrl?: string;
  isDirectPdf?: boolean;
}

export interface ConnectorAttachmentUploadResponse {
  ok: true;
  uploadId: string;
  kind: 'pdf' | 'snapshot';
  bytes: number;
}

export interface ConnectorImportResponse {
  ok: true;
  workspaceId: string;
  source: SourceItem;
  attachedKind: AttachmentKind | null;
  status?: 'imported' | 'upgraded' | 'duplicate';
  attachmentError?: string;
}

export interface ConnectorStatusResponse {
  canOpenSource?: boolean;
  ok: boolean;
  app: 'ziegel';
  version: string;
  authenticated: boolean;
  activeWorkspaceId?: string;
  workspaces: Array<{
    id: string;
    name: string;
    path: string;
    collections: Array<{ id: string; name: string }>;
  }>;
}

export interface MetadataLookupResult {
  source: BibliographicFields;
  pdfUrl?: string;
  pdfUrls?: string[];
  resolvedFrom:
    | 'doi'
    | 'arxiv'
    | 'isbn'
    | 'pmid'
    | 'url'
    | 'bibtex'
    | 'citation'
    | 'pdf';
}

export type DuplicateKind = 'duplicate' | 'preprint-upgrade';

export interface DuplicateMatch {
  kind: DuplicateKind;
  existingSourceId: string;
  reason: string;
  confidence?: 'exact' | 'high' | 'fuzzy';
  matchCount?: number;
}

export type AttachmentImportResult =
  | { status: 'imported'; source: SourceItem }
  | { status: 'upgraded'; source: SourceItem }
  | {
      status: 'conflict';
      match: DuplicateMatch;
      existingSource: SourceItem;
      candidate: Partial<SourceItem> & { title: string };
      localFilePath: string;
      attachmentKind: AttachmentKind;
    };

export interface MetadataConsolidationResult {
  source: BibliographicFields;
  upgraded: boolean;
  provider?:
    | 'crossref'
    | 'datacite'
    | 'arxiv'
    | 'openlibrary'
    | 'lobid'
    | 'k10plus'
    | 'openalex'
    | 'europepmc';
  pdfUrl?: string;
  pdfUrls?: string[];
}

export interface ImportedReferenceEntry {
  source: Partial<SourceItem>;
  /** Local attachment file paths parsed from BibTeX `file`, RIS `L1`, etc. */
  filePaths?: string[];
  /** Collection or group names parsed from BibTeX `groups` / `collections`, etc. */
  collections?: string[];
}
