import type {
  AttachmentImportResult,
  BibliographicFields,
  Collection,
  ConnectorStatusResponse,
  MetadataConsolidationResult,
  MetadataLookupResult,
  NoteSummary,
  ProjectCitationGraph,
  ProjectData,
  ProjectFileData,
  ProjectRegistryEntry,
  SemanticPdfIndex,
  SemanticSearchHit,
  SmartCollection,
  SourceHighlight,
  SourceItem,
  TypstAssetSummary,
  TypstDiagnostic,
  TypstEntryKind,
  TypstFileSummary,
  TypstFolderSummary,
  VisualCitationContext,
  VisualCitationGraph,
} from '@ziegel/shared';
import type {
  FileRevision,
  FileRevisionAuthor,
  FileRevisionFrontier,
} from '@ziegel/sync-core';
import type {
  Account,
  AccountBilling,
  AccountStorage,
  BillingInterval,
  BlobDownloadPolicy,
  CreateInviteRequest,
  CreateInviteResponse,
  HostedProject,
  InvitePreviewResponse,
  ListInvitesResponse,
  ListMembersResponse,
  MemberRole,
  OtpRequestResponse,
  ProjectMember,
  ProjectRole,
} from '@ziegel-app/sync-protocol';
import type {
  English,
  ProjectProofreading,
  ProofreadingChange,
} from './proofreading';

export interface ProjectSnapshot {
  revision?: number;
  project: ProjectData;
  path: string;
  notes: NoteSummary[];
  typstFiles: TypstFileSummary[];
  typstAssets: TypstAssetSummary[];
  typstFolders: TypstFolderSummary[];
}

export interface TypstImportItem {
  path: string;
  kind: 'typst' | 'asset';
}

export interface TypstMoveResult {
  path: string;
  kind: TypstEntryKind;
}

export type ProjectMutationOrigin = 'local' | 'sync';

export interface ProjectUpdatedEvent {
  projectId: string | null;
  activeProjectId: string | null;
  snapshot: ProjectSnapshot | null;
  origin?: ProjectMutationOrigin;
}

export interface ProjectChangeEvent
  extends Omit<ProjectUpdatedEvent, 'snapshot' | 'projectId'> {
  projectId: string;
  revision: number;
  kind: 'activated' | 'closed' | 'delta';
  snapshot?: ProjectSnapshot | null;
  upsertedSources?: SourceItem[];
  deletedSourceIds?: string[];
  collectionsChanged?: boolean;
  metadata?: ProjectFileData;
  upsertedNotes?: NoteSummary[];
  deletedNotePaths?: string[];
  typstChanged?: boolean;
  typstEntries?: Pick<
    ProjectSnapshot,
    'typstFiles' | 'typstAssets' | 'typstFolders'
  >;
  updatedTypstFiles?: Array<{ path: string; content: string }>;
  renamedPaths?: Array<{ kind: 'note' | 'typst'; from: string; to: string }>;
}

export interface NoteUpdatedEvent {
  projectId: string;
  path: string;
  content: string | null;
  origin?: ProjectMutationOrigin;
}

export type LibraryAction =
  | {
      kind: 'tag' | 'collection';
      ids: string[];
      value: string;
      remove: boolean;
    }
  | { kind: 'read'; ids: string[]; read: boolean }
  | { kind: 'delete'; ids: string[] }
  | { kind: 'renameTag'; tag: string; replacement: string | null }
  | { kind: 'saveFilter'; filter: SmartCollection }
  | { kind: 'deleteFilter'; id: string };
export type BibliographyFormat = 'bib' | 'ris' | 'json';

export type SourceFields = Omit<
  SourceItem,
  | 'id'
  | 'citekey'
  | 'createdAt'
  | 'updatedAt'
  | 'readBy'
  | 'attachments'
  | 'highlights'
>;
export type SourceUpdateFields = Partial<SourceFields> & { citekey?: string };
export type SourceInput = Partial<SourceFields> & {
  title: string;
  localFilePath?: string;
  pdfUrl?: string;
};
export type HighlightInput = Omit<
  SourceHighlight,
  'id' | 'sourceId' | 'createdAt' | 'updatedAt'
>;
export type HighlightUpdateFields = Partial<
  Pick<SourceHighlight, 'color' | 'annotation' | 'text' | 'section'>
>;
export type HighlightIdentity = Pick<SourceHighlight, 'id' | 'createdAt'>;
export type CollectionInput = Pick<Collection, 'name' | 'parentId'>;

export interface ReaderTocItem {
  id: string;
  label: string;
  sectionIndex: number;
  fragment?: string;
  level: number;
  children?: ReaderTocItem[];
}

export interface ReaderSectionSummary {
  index: number;
  href: string;
  title?: string;
}

export interface ReaderManifest {
  kind: 'epub' | 'snapshot';
  attachmentSha256: string;
  title?: string;
  sectionCount: number;
  sections: ReaderSectionSummary[];
  toc: ReaderTocItem[];
}

export interface ReaderSectionContent {
  attachmentSha256: string;
  sectionIndex: number;
  href: string;
  title?: string;
  /** Sanitized self-contained HTML document ready for sandboxed iframe srcdoc. */
  html: string;
  /** Canonical plain text matching the DOM walker used for search and anchoring. */
  canonicalText: string;
}

export interface ReaderSearchHit {
  sectionIndex: number;
  sectionTitle?: string;
  start: number;
  end: number;
  excerpt: string;
}

export interface TypstExportResult {
  success: boolean;
  diagnostics: TypstDiagnostic[];
}

export interface TypstPosition {
  /** 0-indexed line (LSP convention). */
  line: number;
  /** 0-indexed UTF-16 character offset (LSP convention). */
  character: number;
}

export interface TypstRange {
  start: TypstPosition;
  end: TypstPosition;
}

export interface TypstTextEdit {
  range: TypstRange;
  newText: string;
}

export interface TypstCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
  /** 1 = PlainText, 2 = Snippet. */
  insertTextFormat?: number;
  filterText?: string;
  sortText?: string;
  preselect?: boolean;
  textEdit?: TypstTextEdit;
}

export interface TypstHoverResult {
  contents: string;
  range?: TypstRange;
}

export interface TypstSignatureParameter {
  label: string | [number, number];
  documentation?: string;
}

export interface TypstSignatureInformation {
  label: string;
  documentation?: string;
  parameters?: TypstSignatureParameter[];
  activeParameter?: number;
}

export interface TypstSignatureHelp {
  signatures: TypstSignatureInformation[];
  activeSignature?: number;
  activeParameter?: number;
}

export interface TypstDefinitionTarget {
  kind: 'typst' | 'bib' | 'external';
  /** Project-relative POSIX path if inside the project. */
  path?: string;
  /** Citekey extracted when kind === 'bib'. */
  citekey?: string;
  /** 1-indexed line. */
  line: number;
  /** 1-indexed column. */
  column: number;
}

export interface TypstPreviewStartResult {
  /** Proxied loopback URL served by Electron's main-process preview proxy. */
  url: string;
  /** Unique task/session id used for scroll sync and teardown. */
  taskId: string;
}

export type TypstProjectDiagnostic = TypstDiagnostic & {
  /** Project-relative paths in the compiler diagnostic trace. */
  relatedPaths?: string[];
};

export interface TypstDiagnosticsEvent {
  projectId: string;
  /** Project-relative POSIX path (e.g. 'typst/main.typ'). */
  path: string;
  diagnostics: TypstProjectDiagnostic[];
}

export interface TypstShowDocumentEvent {
  projectId: string;
  /** Project-relative POSIX path (e.g. 'typst/main.typ'). */
  path: string;
  /** 1-indexed line. */
  line: number;
  /** 1-indexed column. */
  column: number;
}

export interface TypstPreviewStatusEvent {
  projectId: string;
  path: string;
  status: 'ready' | 'compiling' | 'disposed' | 'error';
  message?: string;
  durationMs?: number;
  url?: string;
}

export interface NoscoSettings {
  noscoSource: 'managed' | 'external';
  noscoBinaryPath?: string;
  noscoModelsPath?: string;
}

export type StartupBehavior = 'reopen' | 'welcome';

export interface AppSettings extends NoscoSettings {
  startupBehavior?: StartupBehavior;
  embeddingsEnabled?: boolean;
  projectsDir?: string;
  setupCompleted?: boolean;
  connectorToken?: string;
  spellcheckEnabled?: boolean;
  spellcheckStyleEnabled?: boolean;
  spellcheckLanguages?: string[];
  spellcheckWords?: string[];
  spellcheckEnglish?: English;
  spellcheckProjects?: Record<string, ProjectProofreading>;
}

export type ProofreadKind =
  | 'spelling'
  | 'grammar'
  | 'repetition'
  | 'capitalization'
  | 'punctuation'
  | 'style';

export interface ProofreadDiagnostic {
  language: string;
  rule: string;
  kind: ProofreadKind;
  message: string;
  from: number;
  to: number;
  word: string;
  suggestions: string[];
}

export interface ProofreadResult {
  language?: string;
  diagnostics: ProofreadDiagnostic[];
}

export interface ProofreadRequest {
  docId: string;
  text: string;
  spans: Array<[number, number]>;
  cursorUtf16?: number | null;
  vocabulary?: string[];
  language?: string | null;
}

export interface SpellcheckState {
  version: number;
  enabled: boolean;
  styleEnabled: boolean;
  languages: string[];
  activeLanguages: string[];
  availableLanguages: string[];
  english: English;
  projects: Record<string, ProjectProofreading>;
  words: string[];
}

export interface SetupState {
  completed: boolean;
  nosco?: NoscoAvailability;
  noscoDownloadBytes?: number;
}

export interface ProjectsDirInfo {
  current: string;
  custom?: string;
  defaultDir: string;
}

export interface CreateProjectOptions {
  customFolder?: boolean;
  sync?: boolean;
}

export interface CopySourcesFromProjectInput {
  fromProjectId: string;
  sourceIds: string[];
  includeHighlights?: boolean;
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
  source: NoscoSettings['noscoSource'];
  canInspect?: boolean;
  error?: string;
}

export type ToolchainId = 'nosco' | 'embeddings';

export type ToolchainInstallStage =
  'probing' | 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';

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

export interface PdfFetchStatusEvent {
  projectId: string;
  sourceId: string;
  status: 'fetching' | 'attached' | 'not_found' | 'error';
  message?: string;
  openUrl?: string;
}

export interface ImportAttachmentOptions {
  keepMetadata?: boolean;
  collectionId?: string;
  forceDuplicate?: boolean;
  replaceSourceId?: string;
}

export interface CitationEnrichmentStatusEvent {
  projectId: string;
  state: 'idle' | 'enriching' | 'error';
  message?: string;
  enrichedAt?: string;
  error?: string;
}

export interface PromoteGraphNodeInput {
  projectId: string;
  payload: BibliographicFields & { pdfUrl?: string };
}

export interface PromoteGraphNodeResult {
  source: SourceItem;
  created: boolean;
}

export type NativeDragTarget =
  | { kind: 'source'; sourceId: string }
  | { kind: 'note'; path: string }
  | { kind: 'typst'; path: string };

export interface SyncAccount {
  endpointUrl: string;
  user?: Account;
  expiresAt?: string;
  billing?: AccountBilling;
  storage?: AccountStorage;
}

export interface AppInfo {
  version: string;
  electron: string;
  platform: string;
}

export interface JoinSyncProject {
  tokenOrUrl: string;
  customFolderPath?: string;
  blobPolicy?: BlobDownloadPolicy;
}

export interface OpenRemoteProject {
  remoteProjectId: string;
  customFolderPath?: string;
  blobPolicy?: BlobDownloadPolicy;
}

export interface SyncStatus {
  state:
    | 'unlinked'
    | 'offline'
    | 'signed-out'
    | 'paused'
    | 'connecting'
    | 'backoff'
    | 'catching-up'
    | 'ready'
    | 'revoked'
    | 'billing-paused'
    | 'fenced-update-required'
    | 'failed';
  projectId?: string;
  remoteProjectId?: string;
  role?: ProjectRole;
  blobPolicy?: BlobDownloadPolicy;
  /** Present while syncing. A zero total means the amount of work is unknown. */
  progress?: { completed: number; total: number };
  reason?: string;
}

export interface SyncMirrorOpenResult {
  docId: string;
  snapshot: Uint8Array;
  readOnly: boolean;
  user?: { id: string; name: string };
}

export interface SyncTextDeltaEvent {
  docId: string;
  delta: Uint8Array;
  reset?: boolean;
}

export interface SyncEphemeralEvent {
  docId: string;
  payload: Uint8Array;
}

export type SyncDeepLinkEvent =
  | { kind: 'join'; token: string }
  | { kind: 'auth-completed'; account: SyncAccount }
  | { kind: 'auth-error'; message: string }
  | {
      kind: 'billing-return';
      status: 'success' | 'cancel' | 'portal';
      account: SyncAccount;
    }
  | { kind: 'billing-error'; message: string }
  | {
      kind: 'source';
      sourceId: string;
      projectId?: string;
      page?: number;
      highlightId?: string;
      attachmentSha256?: string;
    };

export interface SyncNotificationEvent {
  message: string;
  kind: 'info' | 'error' | 'success';
}

export type { FileRevision, FileRevisionAuthor, FileRevisionFrontier };

export interface FileHistoryListResult {
  revisions: FileRevision[];
  readOnly: boolean;
}

export interface FileHistoryPreview {
  content: string;
  previousContent: string | null;
  currentContent: string;
}

export interface FileHistoryRestoreResult {
  restored: boolean;
  content: string;
}

export interface ZiegelApi {
  sync: {
    getAccount(): Promise<SyncAccount>;
    refreshAccount(): Promise<SyncAccount>;
    billingCheckout(interval: BillingInterval): Promise<void>;
    billingPortal(): Promise<void>;
    requestOtp(email: string): Promise<OtpRequestResponse>;
    verifyOtp(email: string, code: string): Promise<SyncAccount>;
    startPasskeySignIn(): Promise<{ expiresAt: string }>;
    completePasskeySignIn(code: string): Promise<SyncAccount>;
    signOut(): Promise<SyncAccount>;
    updateNickname(name: string | null): Promise<SyncAccount>;
    requestEmailChange(email: string): Promise<OtpRequestResponse>;
    verifyEmailChange(email: string, code: string): Promise<SyncAccount>;
    getStatus(): Promise<SyncStatus>;
    listRemoteProjects(): Promise<HostedProject[]>;
    openRemoteProject(input: OpenRemoteProject): Promise<ProjectSnapshot>;
    shareActiveProject(): Promise<HostedProject>;
    previewInvite(tokenOrUrl: string): Promise<InvitePreviewResponse>;
    joinProject(input: JoinSyncProject): Promise<ProjectSnapshot>;
    leaveActiveProject(): Promise<void>;
    unlinkActiveProject(): Promise<void>;
    deleteActiveProject(): Promise<boolean>;
    deleteRemoteProject(
      remoteProjectId: string,
      name?: string,
    ): Promise<boolean>;
    listMembers(): Promise<ListMembersResponse>;
    updateMemberRole(userId: string, role: MemberRole): Promise<ProjectMember>;
    removeMember(userId: string): Promise<void>;
    createInvite(input: CreateInviteRequest): Promise<CreateInviteResponse>;
    listInvites(): Promise<ListInvitesResponse>;
    revokeInvite(inviteId: string): Promise<void>;
    setBlobPolicy(policy: BlobDownloadPolicy): Promise<void>;
    resumePaused(): Promise<void>;
    openMirror(path: string): Promise<SyncMirrorOpenResult | null>;
    closeMirror(docId: string): Promise<void>;
    applyMirrorDelta(docId: string, delta: Uint8Array): Promise<void>;
    sendEphemeral(docId: string, payload: Uint8Array): Promise<void>;
    listFileHistory(path: string): Promise<FileHistoryListResult>;
    previewFileRevision(
      path: string,
      frontiers: FileRevisionFrontier[],
      previousFrontiers?: FileRevisionFrontier[] | null,
    ): Promise<FileHistoryPreview>;
    restoreFileRevision(
      path: string,
      frontiers: FileRevisionFrontier[],
    ): Promise<FileHistoryRestoreResult>;
    pickJoinFolder(): Promise<string | null>;
    consumePendingDeepLinks(): Promise<SyncDeepLinkEvent[]>;
  };
  projects: {
    create(
      name: string,
      options?: CreateProjectOptions,
    ): Promise<ProjectSnapshot | null>;
    listSources(projectId: string): Promise<SourceItem[]>;
    getStartupBehavior(): Promise<StartupBehavior>;
    setStartupBehavior(value: StartupBehavior): Promise<StartupBehavior>;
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
    bulk(projectId: string, action: LibraryAction): Promise<number>;
    exportBibliography(
      projectId: string,
      ids: string[],
      format: BibliographyFormat,
    ): Promise<boolean>;
    merge(targetId: string, duplicateId: string): Promise<SourceItem>;
    findDuplicates(): Promise<Array<[string, string]>>;
    copyFromProject(
      input: CopySourcesFromProjectInput,
    ): Promise<CopySourcesFromProjectResult>;
    add(input: Omit<SourceInput, 'localFilePath'>): Promise<SourceItem>;
    addReference(
      input: Omit<SourceInput, 'localFilePath'>,
    ): Promise<SourceItem>;
    findPdf(id: string, projectId: string): Promise<PdfFetchStatusEvent>;
    openInBrowser(
      id: string,
      projectId: string,
    ): Promise<{ url: string; jobId: string } | null>;
    update(id: string, changes: SourceUpdateFields): Promise<SourceItem>;
    setRead(id: string, read: boolean): Promise<SourceItem>;
    delete(id: string): Promise<void>;
    lookup(input: string): Promise<MetadataLookupResult | null>;
    importFiles(collectionId?: string): Promise<AttachmentImportResult[]>;
    importFilePaths(
      paths: string[],
      options?: ImportAttachmentOptions,
    ): Promise<AttachmentImportResult[]>;
    consolidate(id: string): Promise<MetadataConsolidationResult | null>;
    attachFile(id: string): Promise<SourceItem | null>;
    changeAttachment(
      id: string,
      hash: string,
      action: 'primary' | 'rename',
      name?: string,
    ): Promise<SourceItem>;
    attachPaths(paths: string[], id: string): Promise<SourceItem | null>;
    detachAttachment(id: string, hash?: string): Promise<SourceItem>;
    readPdf(id: string, hash?: string): Promise<Uint8Array | null>;
    getReaderManifest(
      id: string,
      hash?: string,
    ): Promise<ReaderManifest | null>;
    readReaderSection(
      id: string,
      sectionIndex: number,
      expectedSha256?: string,
    ): Promise<ReaderSectionContent | null>;
    searchReaderDocument(
      id: string,
      query: string,
      expectedSha256?: string,
    ): Promise<ReaderSearchHit[]>;
    openAttachmentExternal(id: string, hash?: string): Promise<void>;
    revealAttachment(id: string, hash?: string): Promise<void>;
  };
  semantic: {
    checkAvailability(): Promise<NoscoAvailability>;
    getSettings(): Promise<NoscoSettings>;
    configure(settings: NoscoSettings): Promise<NoscoAvailability>;
    pickBinary(): Promise<string | null>;
    pickModelsDir(): Promise<string | null>;
    getIndex(sourceId: string, hash?: string): Promise<SemanticPdfIndex | null>;
    reindex(sourceId: string): Promise<SemanticPdfIndex | null>;
    getCitationGraph(): Promise<ProjectCitationGraph>;
    getVisualCitationGraph(): Promise<VisualCitationGraph | null>;
    getCitationContexts(
      fromSourceIds: string[],
      targetNodeId: string,
    ): Promise<Record<string, VisualCitationContext[]>>;
    enrichCitationGraph(options?: {
      force?: boolean;
      focusSourceId?: string;
    }): Promise<CitationEnrichmentStatusEvent>;
    cancelCitationEnrichment(): Promise<void>;
    promoteGraphNode(
      input: PromoteGraphNodeInput,
    ): Promise<PromoteGraphNodeResult>;
    search(
      query: string,
      zones?: SemanticSearchHit['zone'][],
    ): Promise<SemanticSearchHit[]>;
    checkEmbeddings(): Promise<EmbeddingsAvailability>;
    setEmbeddingsEnabled(enabled: boolean): Promise<EmbeddingsAvailability>;
    reindexEmbeddings(): Promise<void>;
    searchVectors(
      request: SemanticVectorSearchRequest,
    ): Promise<SemanticVectorSearchHit[]>;
    cancelVectorSearch(requestId: string): Promise<void>;
  };
  files: {
    getPath(file: File): string;
    canStartDrag: boolean;
    startDrag(target: NativeDragTarget): Promise<void>;
  };
  highlights: {
    add(
      sourceId: string,
      input: HighlightInput,
      restore?: HighlightIdentity,
    ): Promise<SourceHighlight>;
    update(
      sourceId: string,
      id: string,
      changes: HighlightUpdateFields,
    ): Promise<SourceHighlight>;
    delete(sourceId: string, id: string): Promise<void>;
  };
  notes: {
    list(): Promise<NoteSummary[]>;
    read(path: string): Promise<string>;
    exportMarkdown(projectId: string, path: string): Promise<boolean>;
    readImage(path: string): Promise<Uint8Array>;
    importImage(
      notePath: string,
      name: string,
      png: Uint8Array,
    ): Promise<string>;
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
    reveal(path: string): Promise<void>;
  };
  typst: {
    bibliography(): Promise<string>;
    list(): Promise<TypstFileSummary[]>;
    read(path: string): Promise<string>;
    readAsset(path: string): Promise<Uint8Array>;
    importImage(filePath: string, png: Uint8Array): Promise<string>;
    create(
      path: string,
      content?: string,
      components?: { path: string; content: string }[],
    ): Promise<TypstFileSummary>;
    createFolder(path: string): Promise<TypstFolderSummary>;
    write(path: string, content: string): Promise<TypstFileSummary>;
    rename(path: string, newPath: string): Promise<TypstFileSummary>;
    move(path: string, newPath: string): Promise<TypstMoveResult>;
    delete(path: string): Promise<void>;
    importFiles(targetFolder?: string): Promise<TypstImportItem[]>;
    importPaths(
      paths: string[],
      targetFolder?: string,
    ): Promise<TypstImportItem[]>;
    openExternal(path: string): Promise<void>;
    reveal(path: string): Promise<void>;
    exportPdf(path: string): Promise<TypstExportResult | null>;
    lspOpen(path: string, text: string, version: number): Promise<void>;
    lspChange(path: string, text: string, version: number): Promise<void>;
    lspSave(path: string, text?: string): Promise<void>;
    lspClose(path: string): Promise<void>;
    lspFocus(path: string | null): Promise<void>;
    lspComplete(
      path: string,
      position: TypstPosition,
      triggerCharacter?: string,
    ): Promise<TypstCompletionItem[]>;
    lspHover(
      path: string,
      position: TypstPosition,
    ): Promise<TypstHoverResult | null>;
    lspSignatureHelp(
      path: string,
      position: TypstPosition,
      triggerCharacter?: string,
    ): Promise<TypstSignatureHelp | null>;
    lspDefinition(
      path: string,
      position: TypstPosition,
    ): Promise<TypstDefinitionTarget | null>;
    lspFormat(path: string): Promise<TypstTextEdit[]>;
    previewStart(path: string): Promise<TypstPreviewStartResult>;
    previewKill(path: string): Promise<void>;
    previewScroll(
      sourcePath: string,
      position: TypstPosition,
      previewPath?: string | string[],
    ): Promise<void>;
  };
  toolchains: {
    install<T extends ToolchainId>(
      tool: T,
    ): Promise<ToolchainInstallResultMap[T]>;
    uninstall(tool: ToolchainId): Promise<void>;
    onProgress(listener: (event: ToolchainProgressEvent) => void): () => void;
  };
  setup: {
    getState(): Promise<SetupState>;
    complete(): Promise<void>;
  };
  connector: {
    status(): Promise<ConnectorStatusResponse>;
    getToken(): Promise<string>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    revealProject(): Promise<void>;
    setWindowTheme(dark: boolean): Promise<void>;
    getAppInfo(): Promise<AppInfo>;
  };
  spellcheck: {
    getState(): Promise<SpellcheckState>;
    setEnabled(enabled: boolean): Promise<SpellcheckState>;
    setStyleEnabled(enabled: boolean): Promise<SpellcheckState>;
    setLanguages(languages: string[]): Promise<SpellcheckState>;
    update(change: ProofreadingChange): Promise<SpellcheckState>;
    check(request: ProofreadRequest): Promise<ProofreadResult>;
    closeDocument(docId: string): Promise<void>;
  };
  import: {
    cancelInspection(sessionId: string): Promise<void>;
    detectZotero(): Promise<ZoteroDetectionResult>;
    pickZoteroDir(): Promise<ZoteroLibraryInspection | null>;
    pickZoteroAttachmentDir(
      dataDir: string,
    ): Promise<ZoteroLibraryInspection | null>;
    inspectZoteroDir(dataDir: string): Promise<ZoteroLibraryInspection>;
    runZotero(request: ZoteroImportRequest): Promise<ZoteroImportSummary>;
    cancel(jobId: string): Promise<boolean>;
    pickReferenceFiles(): Promise<string[]>;
    importReferenceFiles(
      request: ReferenceFileImportRequest,
    ): Promise<ReferenceFileImportSummary>;
  };
  events: {
    onWindowSaveRequest?(
      flush: (id: number) => Promise<boolean>,
      cancel: (id: number) => void,
    ): () => void;
    onImportProgress(
      listener: (event: ImportProgressEvent) => void,
    ): () => void;
    onSpellcheckUpdated(listener: (event: SpellcheckState) => void): () => void;
    onSyncAccountUpdated(listener: (event: SyncAccount) => void): () => void;
    onSyncStatusUpdated(listener: (event: SyncStatus) => void): () => void;
    onSyncTextDelta(listener: (event: SyncTextDeltaEvent) => void): () => void;
    onSyncEphemeral(listener: (event: SyncEphemeralEvent) => void): () => void;
    onSyncDeepLink(listener: (event: SyncDeepLinkEvent) => void): () => void;
    onSyncNotification(
      listener: (event: SyncNotificationEvent) => void,
    ): () => void;
    onSemanticIndexUpdated(
      listener: (event: SemanticIndexUpdatedEvent) => void,
    ): () => void;
    onNoscoAvailabilityUpdated(
      listener: (event: NoscoAvailability) => void,
    ): () => void;
    onCitationEnrichmentUpdated(
      listener: (event: CitationEnrichmentStatusEvent) => void,
    ): () => void;
    onEmbeddingsStatusUpdated(
      listener: (event: EmbeddingsAvailability) => void,
    ): () => void;
    onSourceUpgraded(
      listener: (event: SourceUpgradedEvent) => void,
    ): () => void;
    onPdfFetchStatus(
      listener: (event: PdfFetchStatusEvent) => void,
    ): () => void;
    onProjectUpdated(
      listener: (event: ProjectUpdatedEvent | ProjectChangeEvent) => void,
    ): () => void;
    onNoteUpdated(listener: (event: NoteUpdatedEvent) => void): () => void;
    onTypstDiagnostics(
      listener: (event: TypstDiagnosticsEvent) => void,
    ): () => void;
    onTypstShowDocument(
      listener: (event: TypstShowDocumentEvent) => void,
    ): () => void;
    onTypstPreviewStatus(
      listener: (event: TypstPreviewStatusEvent) => void,
    ): () => void;
  };
}

export type ZiegelRequests = Omit<
  ZiegelApi,
  'events' | 'files' | 'toolchains'
> & {
  files: Omit<ZiegelApi['files'], 'getPath' | 'canStartDrag'>;
  toolchains: Omit<ZiegelApi['toolchains'], 'onProgress'>;
};
export const SPELLCHECK_UPDATED = 'ziegel:spellcheck-updated';
export const IMPORT_PROGRESS = 'ziegel:import-progress';
export const SYNC_ACCOUNT_UPDATED = 'ziegel:sync-account-updated';
export const SYNC_STATUS_UPDATED = 'ziegel:sync-status-updated';
export const SYNC_TEXT_DELTA = 'ziegel:sync-text-delta';
export const SYNC_EPHEMERAL = 'ziegel:sync-ephemeral';
export const SYNC_DEEP_LINK = 'ziegel:sync-deep-link';
export const SYNC_NOTIFICATION = 'ziegel:sync-notification';
export const PROJECT_UPDATED = 'ziegel:project-updated';
export const NOTE_UPDATED = 'ziegel:note-updated';

export const SEMANTIC_INDEX_UPDATED = 'ziegel:semantic-index-updated';
export const NOSCO_AVAILABILITY_UPDATED = 'ziegel:nosco-availability-updated';
export const CITATION_ENRICHMENT_UPDATED = 'ziegel:citation-enrichment-updated';
export const SOURCE_UPGRADED = 'ziegel:source-upgraded';
export const PDF_FETCH_STATUS = 'ziegel:pdf-fetch-status';
export const TOOLCHAIN_PROGRESS = 'ziegel:toolchain-progress';
export const TYPST_DIAGNOSTICS = 'ziegel:typst-diagnostics';
export const TYPST_SHOW_DOCUMENT = 'ziegel:typst-show-document';
export const TYPST_PREVIEW_STATUS = 'ziegel:typst-preview-status';

declare global {
  interface Window {
    ziegel: ZiegelApi;
  }
}

export const EMBEDDINGS_STATUS_UPDATED = 'ziegel:embeddings-status-updated';
export interface EmbeddingsHardwareCheck {
  supported: boolean;
  meetsFloor: boolean;
  recommended: boolean;
  platform: string;
  totalMemoryBytes: number;
  cpuCores: number;
  hasSimd: boolean;
  toolsDiskFreeBytes?: number;
  projectDiskFreeBytes?: number;
  downloadBytes?: number;
  reasons: string[];
}
export interface EmbeddingsIndexStatus {
  state: 'idle' | 'indexing' | 'error';
  indexedSources: number;
  totalSources: number;
  indexedPassages: number;
  error?: string;
}
export interface EmbeddingsAvailability {
  available: boolean;
  installed: boolean;
  enabled: boolean;
  binaryFound: boolean;
  modelFound: boolean;
  managed: boolean;
  runtimeVersion?: string;
  modelId?: string;
  backend?: 'cpu' | 'metal' | 'vulkan' | 'cuda';
  probeLatencyMs?: number;
  hardware: EmbeddingsHardwareCheck;
  indexing: EmbeddingsIndexStatus;
  error?: string;
}
export interface SemanticVectorSearchRequest {
  requestId: string;
  query: string;
  zones?: SemanticSearchHit['zone'][];
  limit?: number;
}
export type SemanticVectorSearchHit = SemanticSearchHit & {
  lexicalIds?: string[];
};
export interface ToolchainInstallResultMap {
  nosco: NoscoAvailability;
  embeddings: EmbeddingsAvailability;
}

export type BulkImportDuplicatePolicy = 'skip' | 'merge' | 'keep-both';

export interface ZoteroInstallation {
  dataDir: string;
  sqlitePath: string;
  baseAttachmentPath?: string;
  betterBibtexSqlitePath?: string;
  profileName?: string;
  isDefault: boolean;
}

export interface ZoteroCollectionNode {
  collectionId: number;
  key: string;
  libraryId: number;
  name: string;
  parentCollectionId: number | null;
  directItemCount: number;
  itemCount: number;
}

export interface ZoteroInspectedLibrary {
  libraryId: number;
  type: 'user' | 'group';
  name: string;
  collections: ZoteroCollectionNode[];
  totalItems: number;
  unfiledCount: number;
  pdfCount: number;
  epubCount: number;
  snapshotCount: number;
  missingAttachmentCount: number;
  highlightCount: number;
  noteCount: number;
  standaloneAttachmentCount: number;
  standaloneNoteCount: number;
}

export interface ZoteroLibraryInspection {
  sessionId?: string;
  installation: ZoteroInstallation;
  hasBetterBibtex: boolean;
  libraries: ZoteroInspectedLibrary[];
  totals: {
    items: number;
    collections: number;
    attachments: number;
    pdfCount: number;
    epubCount: number;
    snapshotCount: number;
    missingAttachments: number;
    highlights: number;
    notes: number;
    standaloneAttachments: number;
    standaloneNotes: number;
  };
}

export interface ZoteroDetectionResult {
  installations: ZoteroInstallation[];
  inspection: ZoteroLibraryInspection | null;
}

export type ZoteroImportMode =
  'per-library' | 'per-collection' | 'monoproject' | 'current-project';

export type ZoteroCollectionGranularity = 'top-level' | 'every';

export interface ZoteroImportRequest {
  sessionId?: string;
  jobId?: string;
  dataDir: string;
  mode: ZoteroImportMode;
  targetProjectId?: string;
  collectionGranularity?: ZoteroCollectionGranularity;
  monoprojectName?: string;
  libraryIds?: number[];
  collectionIdsByLibrary?: Record<number, number[]>;
  allCollections?: boolean;
  includeSubcollections?: boolean;
  includeUnfiled?: boolean;
  includeAttachments?: boolean;
  includeHighlights?: boolean;
  includeNotes?: boolean;
  includeAutomaticTags?: boolean;
  includeStandaloneAttachments?: boolean;
  useBetterBibtexCitekeys?: boolean;
  duplicatePolicy?: BulkImportDuplicatePolicy;
}

export interface ImportProgressEvent {
  jobId: string;
  stage: 'reading' | 'creating' | 'importing' | 'done' | 'cancelled' | 'error';
  current: number;
  total: number;
  projectIndex?: number;
  projectCount?: number;
  projectName?: string;
  label?: string;
  message?: string;
}

export interface ZoteroImportSummary {
  jobId: string;
  mode: ZoteroImportMode;
  projects: Array<{
    id: string;
    name: string;
    path: string;
    importedSources: number;
    mergedSources: number;
    skippedDuplicates: number;
    attachmentsImported: number;
    highlightsImported: number;
    notesImported: number;
  }>;
  totals: {
    projectsCreated: number;
    collectionsCreated: number;
    importedSources: number;
    mergedSources: number;
    skippedDuplicates: number;
    attachmentsImported: number;
    failedAttachments: number;
    missingAttachments: number;
    highlightsImported: number;
    notesImported: number;
  };
  openedProjectId?: string;
}

export type ReferenceFileFormat = 'bibtex' | 'ris' | 'csl-json';

export interface ReferenceFileImportRequest {
  jobId?: string;
  targetProjectId?: string;
  filePaths?: string[];
  inline?: {
    format: ReferenceFileFormat;
    content: string;
  };
  targetCollectionId?: string;
  duplicatePolicy?: BulkImportDuplicatePolicy;
}

export interface ReferenceFileImportSummary {
  jobId: string;
  importedSources: number;
  mergedSources: number;
  skippedDuplicates: number;
  collectionsCreated: number;
  attachmentsImported: number;
  failedAttachments: number;
}

export const WINDOW_SAVE_READY = 'ziegel:window-save-ready';
export const WINDOW_SAVE_REQUEST = 'ziegel:window-save-request';
export const WINDOW_SAVE_RESULT = 'ziegel:window-save-result';
export const WINDOW_SAVE_CANCEL = 'ziegel:window-save-cancel';
