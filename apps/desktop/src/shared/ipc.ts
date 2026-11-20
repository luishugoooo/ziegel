import type {
  Collection,
  ConnectorStatusResponse,
  MetadataLookupResult,
  NoteSummary,
  PdfHighlight,
  ProjectData,
  ProjectRegistryEntry,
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
  | 'notePath'
  | 'highlights'
>;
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
  error?: string;
}

export interface TypstExportResult {
  success: boolean;
  diagnostics: TypstDiagnostic[];
}

export interface MapleApi {
  projects: {
    create(name: string): Promise<ProjectSnapshot | null>;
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
  sources: {
    add(input: Omit<SourceInput, 'localPdfPath'>): Promise<SourceItem>;
    update(id: string, changes: Partial<SourceFields>): Promise<SourceItem>;
    delete(id: string): Promise<void>;
    lookup(input: string): Promise<MetadataLookupResult | null>;
    importPdf(): Promise<SourceItem | null>;
    attachPdf(id: string): Promise<SourceItem | null>;
    detachPdf(id: string): Promise<SourceItem>;
    ensureLinkedNote(
      sourceId: string,
    ): Promise<{ path: string; source: SourceItem }>;
    readPdf(id: string): Promise<Uint8Array | null>;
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
    create(path: string, content?: string): Promise<NoteSummary>;
    write(path: string, content: string): Promise<NoteSummary>;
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
  connector: {
    status(): Promise<ConnectorStatusResponse>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    revealProject(): Promise<void>;
    setWindowTheme(dark: boolean): Promise<void>;
  };
  events: {
    onProjectUpdated(
      listener: (event: ProjectUpdatedEvent) => void,
    ): () => void;
    onNoteUpdated(listener: (event: NoteUpdatedEvent) => void): () => void;
  };
}

export type MapleRequests = Omit<MapleApi, 'events'>;
export const PROJECT_UPDATED = 'maple:project-updated';
export const NOTE_UPDATED = 'maple:note-updated';

declare global {
  interface Window {
    maple: MapleApi;
  }
}
