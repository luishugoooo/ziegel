import type { ZiegelApi, ZiegelRequests } from './ipc';
import * as IPC from './ipc';

type RequestDescriptor = {
  [N in keyof ZiegelRequests]: {
    [M in keyof ZiegelRequests[N] & string]: `ziegel:${N}:${M}`;
  };
};

export const ipcDescriptor = {
  requests: {
    sync: {
      getAccount: 'ziegel:sync:getAccount',
      refreshAccount: 'ziegel:sync:refreshAccount',
      billingCheckout: 'ziegel:sync:billingCheckout',
      billingPortal: 'ziegel:sync:billingPortal',
      requestOtp: 'ziegel:sync:requestOtp',
      verifyOtp: 'ziegel:sync:verifyOtp',
      startPasskeySignIn: 'ziegel:sync:startPasskeySignIn',
      completePasskeySignIn: 'ziegel:sync:completePasskeySignIn',
      signOut: 'ziegel:sync:signOut',
      updateNickname: 'ziegel:sync:updateNickname',
      requestEmailChange: 'ziegel:sync:requestEmailChange',
      verifyEmailChange: 'ziegel:sync:verifyEmailChange',
      getStatus: 'ziegel:sync:getStatus',
      listRemoteWorkspaces: 'ziegel:sync:listRemoteWorkspaces',
      openRemoteWorkspace: 'ziegel:sync:openRemoteWorkspace',
      shareActiveWorkspace: 'ziegel:sync:shareActiveWorkspace',
      previewInvite: 'ziegel:sync:previewInvite',
      joinWorkspace: 'ziegel:sync:joinWorkspace',
      leaveActiveWorkspace: 'ziegel:sync:leaveActiveWorkspace',
      unlinkActiveWorkspace: 'ziegel:sync:unlinkActiveWorkspace',
      deleteActiveWorkspace: 'ziegel:sync:deleteActiveWorkspace',
      deleteRemoteWorkspace: 'ziegel:sync:deleteRemoteWorkspace',
      listMembers: 'ziegel:sync:listMembers',
      updateMemberRole: 'ziegel:sync:updateMemberRole',
      removeMember: 'ziegel:sync:removeMember',
      createInvite: 'ziegel:sync:createInvite',
      listInvites: 'ziegel:sync:listInvites',
      revokeInvite: 'ziegel:sync:revokeInvite',
      setBlobPolicy: 'ziegel:sync:setBlobPolicy',
      resumePaused: 'ziegel:sync:resumePaused',
      openMirror: 'ziegel:sync:openMirror',
      closeMirror: 'ziegel:sync:closeMirror',
      applyMirrorDelta: 'ziegel:sync:applyMirrorDelta',
      sendEphemeral: 'ziegel:sync:sendEphemeral',
      listFileHistory: 'ziegel:sync:listFileHistory',
      previewFileRevision: 'ziegel:sync:previewFileRevision',
      restoreFileRevision: 'ziegel:sync:restoreFileRevision',
      pickJoinFolder: 'ziegel:sync:pickJoinFolder',
      consumePendingDeepLinks: 'ziegel:sync:consumePendingDeepLinks',
    },
    workspaces: {
      search: 'ziegel:workspaces:search',
      create: 'ziegel:workspaces:create',
      listSources: 'ziegel:workspaces:listSources',
      listCollections: 'ziegel:workspaces:listCollections',
      copyToWorkspace: 'ziegel:workspaces:copyToWorkspace',
      getStartupBehavior: 'ziegel:workspaces:getStartupBehavior',
      setStartupBehavior: 'ziegel:workspaces:setStartupBehavior',
      getWorkspacesDir: 'ziegel:workspaces:getWorkspacesDir',
      pickWorkspacesDir: 'ziegel:workspaces:pickWorkspacesDir',
      setWorkspacesDir: 'ziegel:workspaces:setWorkspacesDir',
      open: 'ziegel:workspaces:open',
      openRecent: 'ziegel:workspaces:openRecent',
      getActive: 'ziegel:workspaces:getActive',
      listRecent: 'ziegel:workspaces:listRecent',
      rename: 'ziegel:workspaces:rename',
      close: 'ziegel:workspaces:close',
      forget: 'ziegel:workspaces:forget',
      delete: 'ziegel:workspaces:delete',
    },
    collections: {
      create: 'ziegel:collections:create',
      update: 'ziegel:collections:update',
      delete: 'ziegel:collections:delete',
    },
    noteCollections: {
      create: 'ziegel:noteCollections:create',
      update: 'ziegel:noteCollections:update',
      delete: 'ziegel:noteCollections:delete',
    },
    sources: {
      bulk: 'ziegel:sources:bulk',
      exportBibliography: 'ziegel:sources:exportBibliography',
      merge: 'ziegel:sources:merge',
      findDuplicates: 'ziegel:sources:findDuplicates',
      copyFromWorkspace: 'ziegel:sources:copyFromWorkspace',
      add: 'ziegel:sources:add',
      addReference: 'ziegel:sources:addReference',
      findPdf: 'ziegel:sources:findPdf',
      openInBrowser: 'ziegel:sources:openInBrowser',
      update: 'ziegel:sources:update',
      setRead: 'ziegel:sources:setRead',
      delete: 'ziegel:sources:delete',
      lookup: 'ziegel:sources:lookup',
      importFiles: 'ziegel:sources:importFiles',
      importFilePaths: 'ziegel:sources:importFilePaths',
      consolidate: 'ziegel:sources:consolidate',
      attachFile: 'ziegel:sources:attachFile',
      changeAttachment: 'ziegel:sources:changeAttachment',
      attachPaths: 'ziegel:sources:attachPaths',
      detachAttachment: 'ziegel:sources:detachAttachment',
      readPdf: 'ziegel:sources:readPdf',
      getReaderManifest: 'ziegel:sources:getReaderManifest',
      readReaderSection: 'ziegel:sources:readReaderSection',
      searchReaderDocument: 'ziegel:sources:searchReaderDocument',
      openAttachmentExternal: 'ziegel:sources:openAttachmentExternal',
      revealAttachment: 'ziegel:sources:revealAttachment',
    },
    files: {
      startDrag: 'ziegel:files:startDrag',
    },
    nosco: {
      install: 'ziegel:nosco:install',
      uninstall: 'ziegel:nosco:uninstall',
      checkAvailability: 'ziegel:nosco:checkAvailability',
      getSettings: 'ziegel:nosco:getSettings',
      configure: 'ziegel:nosco:configure',
      pickBinary: 'ziegel:nosco:pickBinary',
      pickModelsDir: 'ziegel:nosco:pickModelsDir',
      getIndex: 'ziegel:nosco:getIndex',
      reindex: 'ziegel:nosco:reindex',
      getCitationGraph: 'ziegel:nosco:getCitationGraph',
      getVisualCitationGraph: 'ziegel:nosco:getVisualCitationGraph',
      getPaperCitationGraph: 'ziegel:nosco:getPaperCitationGraph',
      getCitationContexts: 'ziegel:nosco:getCitationContexts',
      enrichCitationGraph: 'ziegel:nosco:enrichCitationGraph',
      enrichPaperCitationGraph: 'ziegel:nosco:enrichPaperCitationGraph',
      cancelCitationEnrichment: 'ziegel:nosco:cancelCitationEnrichment',
      promoteGraphNode: 'ziegel:nosco:promoteGraphNode',
    },
    highlights: {
      add: 'ziegel:highlights:add',
      update: 'ziegel:highlights:update',
      delete: 'ziegel:highlights:delete',
    },
    notes: {
      list: 'ziegel:notes:list',
      read: 'ziegel:notes:read',
      exportMarkdown: 'ziegel:notes:exportMarkdown',
      exportCanvasSvg: 'ziegel:notes:exportCanvasSvg',
      readImage: 'ziegel:notes:readImage',
      importImage: 'ziegel:notes:importImage',
      create: 'ziegel:notes:create',
      write: 'ziegel:notes:write',
      updateCollections: 'ziegel:notes:updateCollections',
      rename: 'ziegel:notes:rename',
      delete: 'ziegel:notes:delete',
      reveal: 'ziegel:notes:reveal',
    },
    typst: {
      bibliography: 'ziegel:typst:bibliography',
      list: 'ziegel:typst:list',
      read: 'ziegel:typst:read',
      readAsset: 'ziegel:typst:readAsset',
      importImage: 'ziegel:typst:importImage',
      create: 'ziegel:typst:create',
      createFolder: 'ziegel:typst:createFolder',
      write: 'ziegel:typst:write',
      rename: 'ziegel:typst:rename',
      move: 'ziegel:typst:move',
      delete: 'ziegel:typst:delete',
      importFiles: 'ziegel:typst:importFiles',
      importPaths: 'ziegel:typst:importPaths',
      openExternal: 'ziegel:typst:openExternal',
      reveal: 'ziegel:typst:reveal',
      exportPdf: 'ziegel:typst:exportPdf',
      lspOpen: 'ziegel:typst:lspOpen',
      lspChange: 'ziegel:typst:lspChange',
      lspSave: 'ziegel:typst:lspSave',
      lspClose: 'ziegel:typst:lspClose',
      lspFocus: 'ziegel:typst:lspFocus',
      lspComplete: 'ziegel:typst:lspComplete',
      lspHover: 'ziegel:typst:lspHover',
      lspSignatureHelp: 'ziegel:typst:lspSignatureHelp',
      lspDefinition: 'ziegel:typst:lspDefinition',
      lspFormat: 'ziegel:typst:lspFormat',
      previewStart: 'ziegel:typst:previewStart',
      previewKill: 'ziegel:typst:previewKill',
      previewScroll: 'ziegel:typst:previewScroll',
    },
    setup: {
      getState: 'ziegel:setup:getState',
      complete: 'ziegel:setup:complete',
    },
    connector: {
      status: 'ziegel:connector:status',
      getToken: 'ziegel:connector:getToken',
    },
    shell: {
      openExternal: 'ziegel:shell:openExternal',
      revealWorkspace: 'ziegel:shell:revealWorkspace',
      setWindowTheme: 'ziegel:shell:setWindowTheme',
      getAppInfo: 'ziegel:shell:getAppInfo',
    },
    updates: {
      getAutoCheckEnabled: 'ziegel:updates:getAutoCheckEnabled',
      setAutoCheckEnabled: 'ziegel:updates:setAutoCheckEnabled',
    },
    spellcheck: {
      getState: 'ziegel:spellcheck:getState',
      setEnabled: 'ziegel:spellcheck:setEnabled',
      setStyleEnabled: 'ziegel:spellcheck:setStyleEnabled',
      setLanguages: 'ziegel:spellcheck:setLanguages',
      update: 'ziegel:spellcheck:update',
      check: 'ziegel:spellcheck:check',
      closeDocument: 'ziegel:spellcheck:closeDocument',
    },
    import: {
      cancelInspection: 'ziegel:import:cancelInspection',
      detectZotero: 'ziegel:import:detectZotero',
      pickZoteroDir: 'ziegel:import:pickZoteroDir',
      pickZoteroAttachmentDir: 'ziegel:import:pickZoteroAttachmentDir',
      inspectZoteroDir: 'ziegel:import:inspectZoteroDir',
      runZotero: 'ziegel:import:runZotero',
      cancel: 'ziegel:import:cancel',
      pickReferenceFiles: 'ziegel:import:pickReferenceFiles',
      importReferenceFiles: 'ziegel:import:importReferenceFiles',
    },
  } satisfies RequestDescriptor,
  events: {
    onImportProgress: IPC.IMPORT_PROGRESS,
    onSpellcheckUpdated: IPC.SPELLCHECK_UPDATED,
    onSyncAccountUpdated: IPC.SYNC_ACCOUNT_UPDATED,
    onSyncStatusUpdated: IPC.SYNC_STATUS_UPDATED,
    onSyncTextDelta: IPC.SYNC_TEXT_DELTA,
    onSyncEphemeral: IPC.SYNC_EPHEMERAL,
    onSyncDeepLink: IPC.SYNC_DEEP_LINK,
    onSyncNotification: IPC.SYNC_NOTIFICATION,
    onPdfIndexUpdated: IPC.PDF_INDEX_UPDATED,
    onNoscoAvailabilityUpdated: IPC.NOSCO_AVAILABILITY_UPDATED,
    onCitationEnrichmentUpdated: IPC.CITATION_ENRICHMENT_UPDATED,
    onNoscoInstallProgress: IPC.NOSCO_INSTALL_PROGRESS,
    onSourceUpgraded: IPC.SOURCE_UPGRADED,
    onPdfFetchStatus: IPC.PDF_FETCH_STATUS,
    onWorkspaceUpdated: IPC.WORKSPACE_UPDATED,
    onNoteUpdated: IPC.NOTE_UPDATED,
    onTypstDiagnostics: IPC.TYPST_DIAGNOSTICS,
    onTypstShowDocument: IPC.TYPST_SHOW_DOCUMENT,
    onTypstPreviewStatus: IPC.TYPST_PREVIEW_STATUS,
  } satisfies Record<
    Exclude<keyof ZiegelApi['events'], 'onWindowSaveRequest'>,
    `ziegel:${string}`
  >,
  windowSave: {
    request: IPC.WINDOW_SAVE_REQUEST,
    cancel: IPC.WINDOW_SAVE_CANCEL,
    ready: IPC.WINDOW_SAVE_READY,
    result: IPC.WINDOW_SAVE_RESULT,
  },
} as const;

export type RequestChannel = {
  [N in keyof typeof ipcDescriptor.requests]: (typeof ipcDescriptor.requests)[N][keyof (typeof ipcDescriptor.requests)[N]];
}[keyof typeof ipcDescriptor.requests];

export function bindRequests(
  invoke: (channel: RequestChannel, ...args: unknown[]) => Promise<unknown>,
): ZiegelRequests {
  const namespaces = Object.entries(ipcDescriptor.requests).map(
    ([namespace, methods]) => [
      namespace,
      Object.fromEntries(
        Object.entries(methods).map(([method, channel]) => [
          method,
          (...args: unknown[]) => invoke(channel, ...args),
        ]),
      ),
    ],
  );
  return Object.fromEntries(namespaces) as ZiegelRequests;
}

export function bindEvents(
  subscribe: <T>(channel: string, listener: (event: T) => void) => () => void,
): Omit<ZiegelApi['events'], 'onWindowSaveRequest'> {
  return Object.fromEntries(
    Object.entries(ipcDescriptor.events).map(([method, channel]) => [
      method,
      (listener: (event: unknown) => void) => subscribe(channel, listener),
    ]),
  ) as Omit<ZiegelApi['events'], 'onWindowSaveRequest'>;
}

export function requestHandlers(handlers: ZiegelRequests) {
  // At the transport boundary the sender's arguments are untyped. The
  // descriptor guarantees the matching namespace and method exist.
  const table = handlers as Record<
    string,
    Record<string, (...args: unknown[]) => unknown>
  >;
  return new Map(
    Object.entries(ipcDescriptor.requests).flatMap(([namespace, methods]) =>
      Object.entries(methods).map(
        ([method, channel]) => [channel, table[namespace][method]] as const,
      ),
    ),
  );
}
