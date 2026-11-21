import type {
  Collection,
  ConnectorStatusResponse,
  MetadataConsolidationResult,
  MetadataLookupResult,
  NoteSummary,
  PdfHighlight,
  PdfImportResult,
  ProjectCitationGraph,
  ProjectData,
  ProjectRegistryEntry,
  SemanticPdfIndex,
  SemanticSearchHit,
  SourceItem,
  TypstCompileResult,
  TypstDiagnostic,
  TypstFileSummary,
} from '@maple/shared';

export interface ProjectSnapshot {
  project: ProjectData;
  path: string;
  notes: NoteSummary[];
  typstFiles: TypstFileSummary[];
}

export interface ProjectUpdatedEvent {
  projectId: string | null;
  activeProjectId: string | null;
  snapshot: ProjectSnapshot | null;
}

export interface NoteUpdatedEvent {
  projectId: string;
  path: string;
  content: string | null;
}

export type SourceFields = Omit<
  SourceItem,
  | 'id'
  | 'citekey'
  | 'createdAt'
  | 'updatedAt'
  | 'pdfPath'
  | 'pdfSha256'
  | 'notePath'
  | 'highlights'
>;
export type SourceUpdateFields = Partial<SourceFields> & { citekey?: string };
export type SourceInput = Partial<SourceFields> & {
  title: string;
  localPdfPath?: string;
  pdfUrl?: string;
};
export type HighlightInput = Omit<
  PdfHighlight,
  'id' | 'sourceId' | 'createdAt' | 'updatedAt'
>;
export type CollectionInput = Pick<Collection, 'name' | 'parentId'>;

export interface TypstAvailability {
  available: boolean;
  version?: string;
  binaryPath?: string;
  managed?: boolean;
  error?: string;
}

export interface TypstExportResult {
  success: boolean;
  diagnostics: TypstDiagnostic[];
}

export interface NoscoSettings {
  noscoBinaryPath?: string;
  noscoModelsPath?: string;
}

export interface AppSettings extends NoscoSettings {
  projectsDir?: string;
}

export interface ProjectsDirInfo {
  current: string;
  custom?: string;
  defaultDir: string;
}

export interface CreateProjectOptions {
  customFolder?: boolean;
}

export interface CopySourcesFromProjectInput {
  fromProjectId: string;
  sourceIds: string[];
  includeHighlights?: boolean;
  includeNote?: boolean;
  targetCollectionId?: string;
  forceDuplicate?: boolean;
}

export interface SkippedCopySource {
  sourceId: string;
  title: string;
  reason: string;
  existingSourceId: string;
}

export interface CopySourcesFromProjectResult {
  copied: SourceItem[];
  skipped: SkippedCopySource[];
}

export interface NoscoAvailability {
  available: boolean;
  binaryFound: boolean;
  modelsFound: boolean;
  version?: string;
  binaryPath?: string;
  modelsPath?: string;
  modelMode: 'full' | 'header' | 'none';
  managed?: boolean;
  managedBinary?: boolean;
  managedModels?: boolean;
  error?: string;
}

export type ToolchainId = 'typst' | 'nosco';

export type ToolchainInstallStage =
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'done'
  | 'error';

export interface ToolchainProgressEvent {
  tool: ToolchainId;
  stage: ToolchainInstallStage;
  receivedBytes?: number;
  totalBytes?: number;
  message?: string;
}

export interface SemanticIndexUpdatedEvent {
  projectId: string;
  sourceId: string;
  index: SemanticPdfIndex | null;
}

export interface SourceUpgradedEvent {
  projectId: string;
  source: SourceItem;
  provider: string;
}

export interface ImportPdfOptions {
  collectionId?: string;
  forceDuplicate?: boolean;
  replaceSourceId?: string;
}

export interface ClipFigureInput {
  sourceId: string;
  pngBase64: string;
  page: number;
  label?: string;
  caption?: string;
}

export interface ClipFigureResult {
  imagePath: string;
  notePath: string;
}

export interface MapleApi {
  projects: {
    create(
      name: string,
      options?: CreateProjectOptions,
    ): Promise<ProjectSnapshot | null>;
    listSources(projectId: string): Promise<SourceItem[]>;
    getProjectsDir(): Promise<ProjectsDirInfo>;
    pickProjectsDir(): Promise<string | null>;
    setProjectsDir(dir: string | null): Promise<ProjectsDirInfo>;
    open(): Promise<ProjectSnapshot | null>;
    openRecent(projectId: string): Promise<ProjectSnapshot>;
    getActive(): Promise<ProjectSnapshot | null>;
    listRecent(): Promise<ProjectRegistryEntry[]>;
    rename(name: string): Promise<ProjectSnapshot>;
    close(): Promise<void>;
    forget(projectId: string): Promise<void>;
    delete(projectId: string): Promise<boolean>;
  };
  collections: {
    create(input: CollectionInput): Promise<Collection>;
    update(id: string, changes: Partial<CollectionInput>): Promise<Collection>;
    delete(id: string): Promise<void>;
  };
  noteCollections: {
    create(input: CollectionInput): Promise<Collection>;
    update(id: string, changes: Partial<CollectionInput>): Promise<Collection>;
    delete(id: string): Promise<void>;
  };
  sources: {
    copyFromProject(
      input: CopySourcesFromProjectInput,
    ): Promise<CopySourcesFromProjectResult>;
    add(input: Omit<SourceInput, 'localPdfPath'>): Promise<SourceItem>;
    update(id: string, changes: SourceUpdateFields): Promise<SourceItem>;
    delete(id: string): Promise<void>;
    lookup(input: string): Promise<MetadataLookupResult | null>;
    importPdf(): Promise<SourceItem | null>;
    importPdfs(collectionId?: string): Promise<PdfImportResult[]>;
    importPdfPaths(
      paths: string[],
      options?: ImportPdfOptions,
    ): Promise<PdfImportResult[]>;
    consolidate(id: string): Promise<MetadataConsolidationResult | null>;
    attachPdf(id: string): Promise<SourceItem | null>;
    detachPdf(id: string): Promise<SourceItem>;
    ensureLinkedNote(
      sourceId: string,
    ): Promise<{ path: string; source: SourceItem }>;
    readPdf(id: string): Promise<Uint8Array | null>;
  };
  semantic: {
    checkAvailability(): Promise<NoscoAvailability>;
    getSettings(): Promise<NoscoSettings>;
    configure(settings: NoscoSettings): Promise<NoscoAvailability>;
    pickBinary(): Promise<string | null>;
    pickModelsDir(): Promise<string | null>;
    getIndex(sourceId: string): Promise<SemanticPdfIndex | null>;
    reindex(sourceId: string): Promise<SemanticPdfIndex | null>;
    getCitationGraph(): Promise<ProjectCitationGraph>;
    search(
      query: string,
      zones?: SemanticSearchHit['zone'][],
    ): Promise<SemanticSearchHit[]>;
    clipFigure(input: ClipFigureInput): Promise<ClipFigureResult>;
  };
  files: {
    getPath(file: File): string;
  };
  highlights: {
    add(sourceId: string, input: HighlightInput): Promise<PdfHighlight>;
    update(
      sourceId: string,
      id: string,
      changes: Partial<HighlightInput>,
    ): Promise<PdfHighlight>;
    delete(sourceId: string, id: string): Promise<void>;
  };
  notes: {
    list(): Promise<NoteSummary[]>;
    read(path: string): Promise<string>;
    create(
      path: string,
      content?: string,
      collectionId?: string,
    ): Promise<NoteSummary>;
    write(path: string, content: string): Promise<NoteSummary>;
    updateCollections(
      path: string,
      collectionIds: string[],
    ): Promise<NoteSummary>;
    rename(path: string, newPath: string): Promise<NoteSummary>;
    delete(path: string): Promise<void>;
  };
  typst: {
    list(): Promise<TypstFileSummary[]>;
    read(path: string): Promise<string>;
    create(path: string, content?: string): Promise<TypstFileSummary>;
    write(path: string, content: string): Promise<TypstFileSummary>;
    rename(path: string, newPath: string): Promise<TypstFileSummary>;
    delete(path: string): Promise<void>;
    checkAvailability(): Promise<TypstAvailability>;
    compile(path: string, content?: string): Promise<TypstCompileResult>;
    exportPdf(path: string): Promise<TypstExportResult | null>;
  };
  toolchains: {
    install(tool: 'typst'): Promise<TypstAvailability>;
    install(tool: 'nosco'): Promise<NoscoAvailability>;
    install(tool: ToolchainId): Promise<TypstAvailability | NoscoAvailability>;
    uninstall(tool: ToolchainId): Promise<void>;
    onProgress(listener: (event: ToolchainProgressEvent) => void): () => void;
  };
  connector: {
    status(): Promise<ConnectorStatusResponse>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    revealProject(): Promise<void>;
    setWindowTheme(dark: boolean): Promise<void>;
  };
  events: {
    onSemanticIndexUpdated(
      listener: (event: SemanticIndexUpdatedEvent) => void,
    ): () => void;
    onSourceUpgraded(
      listener: (event: SourceUpgradedEvent) => void,
    ): () => void;
    onProjectUpdated(
      listener: (event: ProjectUpdatedEvent) => void,
    ): () => void;
    onNoteUpdated(listener: (event: NoteUpdatedEvent) => void): () => void;
  };
}

export type MapleRequests = Omit<
  MapleApi,
  'events' | 'files' | 'toolchains'
> & {
  toolchains: Omit<MapleApi['toolchains'], 'onProgress'>;
};
export const PROJECT_UPDATED = 'maple:project-updated';
export const NOTE_UPDATED = 'maple:note-updated';

export const SEMANTIC_INDEX_UPDATED = 'maple:semantic-index-updated';
export const SOURCE_UPGRADED = 'maple:source-upgraded';
export const TOOLCHAIN_PROGRESS = 'maple:toolchain-progress';

declare global {
  interface Window {
    maple: MapleApi;
  }
}
