export interface ProjectMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ProjectRegistryEntry {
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

export interface SourceAuthor {
  first?: string;
  last: string;
  literal?: string;
}

export type SourceType =
  | 'article'
  | 'inproceedings'
  | 'book'
  | 'incollection'
  | 'phdthesis'
  | 'mastersthesis'
  | 'techreport'
  | 'preprint'
  | 'webpage'
  | 'misc';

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

export interface HighlightAuthor {
  id: string;
  name: string;
}

export interface PdfHighlight {
  id: string;
  sourceId: string;
  /** One-indexed PDF page number. */
  page: number;
  text: string;
  annotation?: string;
  section?: string;
  color: HighlightColor;
  rects: HighlightRect[];
  /** Present on freehand highlights/annotations. */
  strokes?: FreehandStroke[];
  author?: HighlightAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface SourceItem {
  id: string;
  citekey: string;
  type: SourceType;
  title: string;
  authors: SourceAuthor[];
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
  url?: string;
  abstract?: string;
  tags: string[];
  collectionIds: string[];
  /** Relative to the project root, e.g. sources/foo.pdf. */
  pdfPath?: string;
  pdfSha256?: string;
  /** Relative to the project root, e.g. notes/smith2024.md. */
  notePath?: string;
  highlights: PdfHighlight[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFileData {
  meta: ProjectMeta;
  collections: Collection[];
  noteCollections: Collection[];
  /** Relative note path (e.g. notes/ideas.md) -> explicit collection IDs. */
  noteCollectionIds: Record<string, string[]>;
}

export interface ProjectData extends ProjectFileData {
  sources: SourceItem[];
}

export interface NoteSummary {
  /** Relative to the project root. */
  path: string;
  name: string;
  title: string;
  sourceId?: string;
  /** Explicit collection IDs assigned directly to this note (note collections or citation collections). */
  collectionIds: string[];
  /** Mirrored citation collection IDs derived from the linked source's collectionIds. */
  mirroredCollectionIds: string[];
  updatedAt: string;
}

export interface TypstFileSummary {
  /** Relative to the project root. */
  path: string;
  name: string;
  updatedAt: string;
}

export type TypstEntryKind = 'typst' | 'asset' | 'folder';

export interface TypstAssetSummary {
  /** Relative to the project root, e.g. typst/figures/plot.png. */
  path: string;
  /** Basename including extension, e.g. plot.png. */
  name: string;
  /** Lowercase extension including dot (e.g. '.png'), or '' if none. */
  extension: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface TypstFolderSummary {
  /** Relative to the project root, e.g. typst/chapters. */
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
  projectId: string;
  title: string;
  expiresAt: string;
}

export interface ConnectorMatchRequest {
  projectId?: string;
  source: Partial<SourceItem> & { title: string };
  pageUrl?: string;
}

export interface ConnectorMatchResponse {
  ok: true;
  status: 'none' | 'exists_with_pdf' | 'exists_without_pdf';
  source?: SourceItem;
  reason?: string;
  confidence?: 'exact' | 'high' | 'fuzzy';
  pendingJob?: ConnectorPendingJob;
}

export interface ConnectorImportPayload {
  projectId?: string;
  collectionId?: string;
  targetSourceId?: string;
  pendingJobId?: string;
  source: Partial<SourceItem> & { title: string };
  pdfUrl?: string;
  pdfFallbackUrls?: string[];
  pdfUploadId?: string;
  pageUrl?: string;
  isDirectPdf?: boolean;
}

export interface ConnectorPdfUploadResponse {
  ok: true;
  uploadId: string;
  bytes: number;
}

export interface ConnectorImportResponse {
  ok: true;
  source: SourceItem;
  pdfAttached: boolean;
  status?: 'imported' | 'upgraded' | 'duplicate';
  pdfError?: string;
}

export interface ConnectorStatusResponse {
  ok: boolean;
  app: 'ziegel';
  version: string;
  authRequired?: boolean;
  authenticated?: boolean;
  activeProjectId?: string;
  projects: Array<{
    id: string;
    name: string;
    path: string;
    collections: Array<{ id: string; name: string }>;
  }>;
}

export interface MetadataLookupResult {
  source: Partial<SourceItem> & { title: string };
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

export type SemanticZone = 'abstract' | 'body' | 'caption' | 'reference';
export type DuplicateKind = 'duplicate' | 'preprint-upgrade';

export interface DuplicateMatch {
  kind: DuplicateKind;
  existingSourceId: string;
  reason: string;
  confidence?: 'exact' | 'high' | 'fuzzy';
  matchCount?: number;
}

export type PdfImportResult =
  | { status: 'imported'; source: SourceItem }
  | { status: 'upgraded'; source: SourceItem }
  | {
      status: 'conflict';
      match: DuplicateMatch;
      existingSource: SourceItem;
      candidate: Partial<SourceItem> & { title: string };
      localPdfPath: string;
    };

export interface MetadataConsolidationResult {
  source: Partial<SourceItem> & { title: string };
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
