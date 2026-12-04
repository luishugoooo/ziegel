import {
  contextBridge,
  type IpcRendererEvent,
  ipcRenderer,
  webFrame,
  webUtils,
} from 'electron';
import {
  CITATION_ENRICHMENT_UPDATED,
  type CitationEnrichmentStatusEvent,
  EMBEDDINGS_STATUS_UPDATED,
  type EmbeddingsAvailability,
  IMPORT_PROGRESS,
  type ImportProgressEvent,
  NOSCO_AVAILABILITY_UPDATED,
  NOTE_UPDATED,
  type NoscoAvailability,
  type NoteUpdatedEvent,
  PDF_FETCH_STATUS,
  type PdfFetchStatusEvent,
  PROJECT_UPDATED,
  type ProjectUpdatedEvent,
  SEMANTIC_INDEX_UPDATED,
  type SemanticIndexUpdatedEvent,
  SOURCE_UPGRADED,
  type SourceUpgradedEvent,
  SPELLCHECK_UPDATED,
  type SpellcheckState,
  SYNC_ACCOUNT_UPDATED,
  SYNC_DEEP_LINK,
  SYNC_EPHEMERAL,
  SYNC_NOTIFICATION,
  SYNC_STATUS_UPDATED,
  SYNC_TEXT_DELTA,
  type SyncAccount,
  type SyncDeepLinkEvent,
  type SyncEphemeralEvent,
  type SyncNotificationEvent,
  type SyncStatus,
  type SyncTextDeltaEvent,
  TOOLCHAIN_PROGRESS,
  type ToolchainProgressEvent,
  TYPST_DIAGNOSTICS,
  TYPST_PREVIEW_STATUS,
  TYPST_SHOW_DOCUMENT,
  type TypstDiagnosticsEvent,
  type TypstPreviewStatusEvent,
  type TypstShowDocumentEvent,
  WINDOW_SAVE_CANCEL,
  WINDOW_SAVE_READY,
  WINDOW_SAVE_REQUEST,
  WINDOW_SAVE_RESULT,
  type ZiegelApi,
  type ZiegelRequests,
} from '../shared/ipc';

function request<
  N extends keyof ZiegelRequests,
  K extends keyof ZiegelRequests[N] & string,
>(namespace: N, method: K): ZiegelRequests[N][K] {
  return ((...args: unknown[]) =>
    ipcRenderer.invoke(
      `ziegel:${namespace}:${method}`,
      ...args,
    )) as ZiegelRequests[N][K];
}

function subscribe<T>(
  channel: string,
  listener: (event: T) => void,
): () => void {
  const callback = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, callback);
  return () => ipcRenderer.removeListener(channel, callback);
}

const ziegel: ZiegelApi = {
  sync: {
    getAccount: request('sync', 'getAccount'),
    refreshAccount: request('sync', 'refreshAccount'),
    billingCheckout: request('sync', 'billingCheckout'),
    billingPortal: request('sync', 'billingPortal'),
    requestOtp: request('sync', 'requestOtp'),
    verifyOtp: request('sync', 'verifyOtp'),
    startPasskeySignIn: request('sync', 'startPasskeySignIn'),
    completePasskeySignIn: request('sync', 'completePasskeySignIn'),
    signOut: request('sync', 'signOut'),
    setEndpointUrl: request('sync', 'setEndpointUrl'),
    updateNickname: request('sync', 'updateNickname'),
    requestEmailChange: request('sync', 'requestEmailChange'),
    verifyEmailChange: request('sync', 'verifyEmailChange'),
    getStatus: request('sync', 'getStatus'),
    listRemoteProjects: request('sync', 'listRemoteProjects'),
    openRemoteProject: request('sync', 'openRemoteProject'),
    shareActiveProject: request('sync', 'shareActiveProject'),
    previewInvite: request('sync', 'previewInvite'),
    joinProject: request('sync', 'joinProject'),
    leaveActiveProject: request('sync', 'leaveActiveProject'),
    unlinkActiveProject: request('sync', 'unlinkActiveProject'),
    deleteActiveProject: request('sync', 'deleteActiveProject'),
    deleteRemoteProject: request('sync', 'deleteRemoteProject'),
    listMembers: request('sync', 'listMembers'),
    updateMemberRole: request('sync', 'updateMemberRole'),
    removeMember: request('sync', 'removeMember'),
    createInvite: request('sync', 'createInvite'),
    listInvites: request('sync', 'listInvites'),
    revokeInvite: request('sync', 'revokeInvite'),
    setBlobPolicy: request('sync', 'setBlobPolicy'),
    resumePaused: request('sync', 'resumePaused'),
    openMirror: request('sync', 'openMirror'),
    closeMirror: request('sync', 'closeMirror'),
    applyMirrorDelta: request('sync', 'applyMirrorDelta'),
    sendEphemeral: request('sync', 'sendEphemeral'),
    listFileHistory: request('sync', 'listFileHistory'),
    previewFileRevision: request('sync', 'previewFileRevision'),
    restoreFileRevision: request('sync', 'restoreFileRevision'),
    pickJoinFolder: request('sync', 'pickJoinFolder'),
    consumePendingDeepLinks: request('sync', 'consumePendingDeepLinks'),
  },
  projects: {
    create: request('projects', 'create'),
    listSources: request('projects', 'listSources'),
    getStartupBehavior: request('projects', 'getStartupBehavior'),
    setStartupBehavior: request('projects', 'setStartupBehavior'),
    getProjectsDir: request('projects', 'getProjectsDir'),
    pickProjectsDir: request('projects', 'pickProjectsDir'),
    setProjectsDir: request('projects', 'setProjectsDir'),
    open: request('projects', 'open'),
    openRecent: request('projects', 'openRecent'),
    getActive: request('projects', 'getActive'),
    listRecent: request('projects', 'listRecent'),
    rename: request('projects', 'rename'),
    close: request('projects', 'close'),
    forget: request('projects', 'forget'),
    delete: request('projects', 'delete'),
  },
  collections: {
    create: request('collections', 'create'),
    update: request('collections', 'update'),
    delete: request('collections', 'delete'),
  },
  noteCollections: {
    create: request('noteCollections', 'create'),
    update: request('noteCollections', 'update'),
    delete: request('noteCollections', 'delete'),
  },
  sources: {
    merge: request('sources', 'merge'),
    findDuplicates: request('sources', 'findDuplicates'),
    copyFromProject: request('sources', 'copyFromProject'),
    add: request('sources', 'add'),
    addReference: request('sources', 'addReference'),
    findPdf: request('sources', 'findPdf'),
    openInBrowser: request('sources', 'openInBrowser'),
    update: request('sources', 'update'),
    setRead: request('sources', 'setRead'),
    delete: request('sources', 'delete'),
    lookup: request('sources', 'lookup'),
    importFiles: request('sources', 'importFiles'),
    importFilePaths: request('sources', 'importFilePaths'),
    consolidate: request('sources', 'consolidate'),
    attachFile: request('sources', 'attachFile'),
    detachAttachment: request('sources', 'detachAttachment'),
    ensureLinkedNote: request('sources', 'ensureLinkedNote'),
    readPdf: request('sources', 'readPdf'),
    getReaderManifest: request('sources', 'getReaderManifest'),
    readReaderSection: request('sources', 'readReaderSection'),
    searchReaderDocument: request('sources', 'searchReaderDocument'),
    openAttachmentExternal: request('sources', 'openAttachmentExternal'),
    revealAttachment: request('sources', 'revealAttachment'),
  },
  files: {
    getPath: (file) => webUtils.getPathForFile(file),
    canStartDrag: true,
    startDrag: request('files', 'startDrag'),
  },
  semantic: {
    checkAvailability: request('semantic', 'checkAvailability'),
    getSettings: request('semantic', 'getSettings'),
    configure: request('semantic', 'configure'),
    pickBinary: request('semantic', 'pickBinary'),
    pickModelsDir: request('semantic', 'pickModelsDir'),
    getIndex: request('semantic', 'getIndex'),
    reindex: request('semantic', 'reindex'),
    getCitationGraph: request('semantic', 'getCitationGraph'),
    getVisualCitationGraph: request('semantic', 'getVisualCitationGraph'),
    getCitationContexts: request('semantic', 'getCitationContexts'),
    enrichCitationGraph: request('semantic', 'enrichCitationGraph'),
    cancelCitationEnrichment: request('semantic', 'cancelCitationEnrichment'),
    promoteGraphNode: request('semantic', 'promoteGraphNode'),
    search: request('semantic', 'search'),
    checkEmbeddings: request('semantic', 'checkEmbeddings'),
    setEmbeddingsEnabled: request('semantic', 'setEmbeddingsEnabled'),
    reindexEmbeddings: request('semantic', 'reindexEmbeddings'),
    searchVectors: request('semantic', 'searchVectors'),
    cancelVectorSearch: request('semantic', 'cancelVectorSearch'),
    clipFigure: request('semantic', 'clipFigure'),
  },
  highlights: {
    add: request('highlights', 'add'),
    update: request('highlights', 'update'),
    delete: request('highlights', 'delete'),
  },
  notes: {
    list: request('notes', 'list'),
    read: request('notes', 'read'),
    readImage: request('notes', 'readImage'),
    importImage: request('notes', 'importImage'),
    create: request('notes', 'create'),
    write: request('notes', 'write'),
    updateCollections: request('notes', 'updateCollections'),
    rename: request('notes', 'rename'),
    delete: request('notes', 'delete'),
    reveal: request('notes', 'reveal'),
  },
  typst: {
    bibliography: request('typst', 'bibliography'),
    list: request('typst', 'list'),
    read: request('typst', 'read'),
    readAsset: request('typst', 'readAsset'),
    importImage: request('typst', 'importImage'),
    create: request('typst', 'create'),
    createFolder: request('typst', 'createFolder'),
    write: request('typst', 'write'),
    rename: request('typst', 'rename'),
    move: request('typst', 'move'),
    delete: request('typst', 'delete'),
    importFiles: request('typst', 'importFiles'),
    importPaths: request('typst', 'importPaths'),
    openExternal: request('typst', 'openExternal'),
    reveal: request('typst', 'reveal'),
    exportPdf: request('typst', 'exportPdf'),
    lspOpen: request('typst', 'lspOpen'),
    lspChange: request('typst', 'lspChange'),
    lspSave: request('typst', 'lspSave'),
    lspClose: request('typst', 'lspClose'),
    lspComplete: request('typst', 'lspComplete'),
    lspHover: request('typst', 'lspHover'),
    lspSignatureHelp: request('typst', 'lspSignatureHelp'),
    lspDefinition: request('typst', 'lspDefinition'),
    lspFormat: request('typst', 'lspFormat'),
    previewStart: request('typst', 'previewStart'),
    previewKill: request('typst', 'previewKill'),
    previewScroll: request('typst', 'previewScroll'),
  },
  toolchains: {
    install: request('toolchains', 'install'),
    uninstall: request('toolchains', 'uninstall'),
    onProgress: (listener) =>
      subscribe<ToolchainProgressEvent>(TOOLCHAIN_PROGRESS, listener),
  },
  setup: {
    getState: request('setup', 'getState'),
    complete: request('setup', 'complete'),
  },
  connector: {
    status: request('connector', 'status'),
    getToken: request('connector', 'getToken'),
  },
  annotations: {
    getHighlightInsertionOrder: request(
      'annotations',
      'getHighlightInsertionOrder',
    ),
    setHighlightInsertionOrder: request(
      'annotations',
      'setHighlightInsertionOrder',
    ),
  },
  shell: {
    openExternal: request('shell', 'openExternal'),
    revealProject: request('shell', 'revealProject'),
    setWindowTheme: request('shell', 'setWindowTheme'),
    getAppInfo: request('shell', 'getAppInfo'),
  },
  spellcheck: {
    isWordMisspelled: (word) => {
      try {
        return webFrame.isWordMisspelled(word);
      } catch {
        return false;
      }
    },
    getWordSuggestions: (word) => {
      try {
        return webFrame.getWordSuggestions(word);
      } catch {
        return [];
      }
    },
    getState: request('spellcheck', 'getState'),
    setEnabled: request('spellcheck', 'setEnabled'),
    setLanguages: request('spellcheck', 'setLanguages'),
    setDocumentLanguage: request('spellcheck', 'setDocumentLanguage'),
    addWord: request('spellcheck', 'addWord'),
    removeWord: request('spellcheck', 'removeWord'),
  },
  import: {
    cancelInspection: request('import', 'cancelInspection'),
    detectZotero: request('import', 'detectZotero'),
    pickZoteroDir: request('import', 'pickZoteroDir'),
    pickZoteroAttachmentDir: request('import', 'pickZoteroAttachmentDir'),
    inspectZoteroDir: request('import', 'inspectZoteroDir'),
    runZotero: request('import', 'runZotero'),
    cancel: request('import', 'cancel'),
    pickReferenceFiles: request('import', 'pickReferenceFiles'),
    importReferenceFiles: request('import', 'importReferenceFiles'),
  },
  events: {
    onWindowSaveRequest: (flush, cancel) => {
      const offRequest = subscribe<number>(WINDOW_SAVE_REQUEST, (id) => {
        void Promise.resolve()
          .then(() => flush(id))
          .catch(() => false)
          .then((saved) => ipcRenderer.send(WINDOW_SAVE_RESULT, id, saved));
      });
      const offCancel = subscribe<number>(WINDOW_SAVE_CANCEL, cancel);
      ipcRenderer.send(WINDOW_SAVE_READY);
      return () => {
        offRequest();
        offCancel();
      };
    },
    onImportProgress: (listener) =>
      subscribe<ImportProgressEvent>(IMPORT_PROGRESS, listener),
    onSpellcheckUpdated: (listener) =>
      subscribe<SpellcheckState>(SPELLCHECK_UPDATED, listener),
    onSyncAccountUpdated: (listener) =>
      subscribe<SyncAccount>(SYNC_ACCOUNT_UPDATED, listener),
    onSyncStatusUpdated: (listener) =>
      subscribe<SyncStatus>(SYNC_STATUS_UPDATED, listener),
    onSyncTextDelta: (listener) =>
      subscribe<SyncTextDeltaEvent>(SYNC_TEXT_DELTA, listener),
    onSyncEphemeral: (listener) =>
      subscribe<SyncEphemeralEvent>(SYNC_EPHEMERAL, listener),
    onSyncDeepLink: (listener) =>
      subscribe<SyncDeepLinkEvent>(SYNC_DEEP_LINK, listener),
    onSyncNotification: (listener) =>
      subscribe<SyncNotificationEvent>(SYNC_NOTIFICATION, listener),
    onSemanticIndexUpdated: (listener) =>
      subscribe<SemanticIndexUpdatedEvent>(SEMANTIC_INDEX_UPDATED, listener),
    onNoscoAvailabilityUpdated: (listener) =>
      subscribe<NoscoAvailability>(NOSCO_AVAILABILITY_UPDATED, listener),
    onCitationEnrichmentUpdated: (listener) =>
      subscribe<CitationEnrichmentStatusEvent>(
        CITATION_ENRICHMENT_UPDATED,
        listener,
      ),
    onEmbeddingsStatusUpdated: (listener) =>
      subscribe<EmbeddingsAvailability>(EMBEDDINGS_STATUS_UPDATED, listener),
    onSourceUpgraded: (listener) =>
      subscribe<SourceUpgradedEvent>(SOURCE_UPGRADED, listener),
    onPdfFetchStatus: (listener) =>
      subscribe<PdfFetchStatusEvent>(PDF_FETCH_STATUS, listener),
    onProjectUpdated: (listener) =>
      subscribe<ProjectUpdatedEvent>(PROJECT_UPDATED, listener),
    onNoteUpdated: (listener) =>
      subscribe<NoteUpdatedEvent>(NOTE_UPDATED, listener),
    onTypstDiagnostics: (listener) =>
      subscribe<TypstDiagnosticsEvent>(TYPST_DIAGNOSTICS, listener),
    onTypstShowDocument: (listener) =>
      subscribe<TypstShowDocumentEvent>(TYPST_SHOW_DOCUMENT, listener),
    onTypstPreviewStatus: (listener) =>
      subscribe<TypstPreviewStatusEvent>(TYPST_PREVIEW_STATUS, listener),
  },
};

contextBridge.exposeInMainWorld('ziegel', ziegel);
