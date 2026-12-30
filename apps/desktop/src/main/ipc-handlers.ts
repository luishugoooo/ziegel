import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { parseCanvasFile, renderCanvasSvg } from '@ziegel/canvas';
import {
  formatApaCitation,
  noteIdentityHeader,
} from '@ziegel/editor/markdown/syntax';
import {
  expandHighlightEmbedsForExport,
  formatAuthorName,
  generateBibtex,
  generateRis,
  pdfPageLabel,
  sourceAttachment,
  toCslItem,
} from '@ziegel/shared';
import type { BrowserWindow, Dialog, Shell } from 'electron';
import type {
  AppInfo,
  BulkImportDuplicatePolicy,
  CopyCollectionPlacement,
  CopyDestination,
  CopyToWorkspaceInput,
  CopyToWorkspaceSelection,
  ImportAttachmentOptions,
  NativeDragTarget,
  NoscoAvailability,
  ReferenceFileFormat,
  ReferenceFileImportRequest,
  SyncDeepLinkEvent,
  ZiegelRequests,
  ZoteroCollectionGranularity,
  ZoteroImportMode,
  ZoteroImportRequest,
} from '../shared/ipc';
import { requestHandlers } from '../shared/ipc-descriptor';
import type { CitationEnrichmentService } from './citation-enrichment-service';
import type { ConnectorServer } from './connector-server';
import type { LibraryImportService } from './library-import-service';
import {
  buildFallbackDragBitmap,
  createDragIconResolver,
  resolveDragFilePath,
} from './native-drag';
import type { NoscoInstaller } from './nosco-installer';
import type { NoscoService } from './nosco-service';
import type { SettingsStore } from './settings-store';
import { resolveFirstRunSetupState } from './setup-state';
import type { SpellcheckService } from './spellcheck-service';
import type { SyncService } from './sync/sync-service';
import type { TinymistLspService } from './tinymist-lsp';
import type { TypstService } from './typst-service';
import { atomicWrite } from './workspace-files';
import type { WorkspaceIndexService } from './workspace-index-service';
import type { WorkspaceManager } from './workspace-manager';

const pdfFilters = [{ name: 'PDF documents', extensions: ['pdf'] }];
const attachmentFilters = [
  { name: 'Supported sources', extensions: ['pdf', 'epub', 'html', 'htm'] },
  { name: 'PDF documents', extensions: ['pdf'] },
  { name: 'EPUB books', extensions: ['epub'] },
  { name: 'Webpage snapshots', extensions: ['html', 'htm'] },
];
const referenceFilters = [
  { name: 'Reference files', extensions: ['bib', 'bibtex', 'ris', 'json'] },
  { name: 'BibTeX', extensions: ['bib', 'bibtex'] },
  { name: 'RIS', extensions: ['ris'] },
  { name: 'CSL-JSON', extensions: ['json'] },
];

const validImportModes = new Set<ZoteroImportMode>([
  'per-library',
  'per-collection',
  'monoworkspace',
  'current-workspace',
]);
const validGranularities = new Set<ZoteroCollectionGranularity>([
  'top-level',
  'every',
]);
const validDuplicatePolicies = new Set<BulkImportDuplicatePolicy>([
  'skip',
  'merge',
  'keep-both',
]);
const validReferenceFormats = new Set<ReferenceFileFormat>([
  'bibtex',
  'ris',
  'csl-json',
]);
const MAX_INLINE_REFERENCE_BYTES = 32 * 1024 * 1024;
const MAX_REFERENCE_FILES = 200;
const CANONICAL_POSITIVE_INT_RE = /^[1-9]\d*$/;

function requireObject(raw: unknown, message: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(message);
  return raw as Record<string, unknown>;
}

function requireAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a path.`);
  if (!value || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path.`);
  }
  return value;
}

function optEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  errorMessage: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value as T))
    throw new Error(errorMessage);
  return value as T;
}

function optBool(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean')
    throw new Error(`${label} must be a boolean.`);
  return value;
}

function optNonEmptyStr(
  value: unknown,
  label: string,
  maxLength?: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed || (maxLength !== undefined && trimmed.length > maxLength)) {
    throw new Error(`Invalid ${label}.`);
  }
  return trimmed;
}

function optPosIntArray(value: unknown, label: string): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value.map((item) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
      throw new Error(`${label} must contain positive safe integers.`);
    }
    return item;
  });
}

function parseCollectionIdsByLibrary(
  value: unknown,
): Record<number, number[]> | undefined {
  if (value === undefined) return undefined;
  const obj = requireObject(value, 'collectionIdsByLibrary must be an object.');
  const result: Record<number, number[]> = {};
  for (const [key, rawIds] of Object.entries(obj)) {
    const libraryId = Number(key);
    if (
      !CANONICAL_POSITIVE_INT_RE.test(key) ||
      !Number.isSafeInteger(libraryId)
    ) {
      throw new Error('Invalid library ID in collectionIdsByLibrary.');
    }
    result[libraryId] =
      optPosIntArray(rawIds, `collectionIdsByLibrary[${key}]`) ?? [];
  }
  return result;
}

function sanitizeZoteroImportRequest(raw: unknown): ZoteroImportRequest {
  const input = requireObject(raw, 'Invalid Zotero import request.');
  const mode = optEnum(
    input.mode,
    validImportModes,
    'Unsupported Zotero import mode.',
  );
  if (!mode) throw new Error('Unsupported Zotero import mode.');
  if (
    input.monoworkspaceName !== undefined &&
    typeof input.monoworkspaceName !== 'string'
  ) {
    throw new Error('Workspace name must be a string.');
  }
  return {
    jobId: optNonEmptyStr(input.jobId, 'import job ID', 128),
    sessionId: optNonEmptyStr(input.sessionId, 'Zotero inspection ID', 128),
    dataDir: requireAbsolutePath(input.dataDir, 'Zotero data folder'),
    mode,
    targetWorkspaceId: optNonEmptyStr(
      input.targetWorkspaceId,
      'targetWorkspaceId',
    ),
    collectionGranularity: optEnum(
      input.collectionGranularity,
      validGranularities,
      'Invalid collection granularity.',
    ),
    monoworkspaceName: input.monoworkspaceName,
    libraryIds: optPosIntArray(input.libraryIds, 'libraryIds'),
    collectionIdsByLibrary: parseCollectionIdsByLibrary(
      input.collectionIdsByLibrary,
    ),
    allCollections: optBool(input.allCollections, 'allCollections'),
    includeSubcollections: optBool(
      input.includeSubcollections,
      'includeSubcollections',
    ),
    includeUnfiled: optBool(input.includeUnfiled, 'includeUnfiled'),
    includeAttachments: optBool(input.includeAttachments, 'includeAttachments'),
    includeHighlights: optBool(input.includeHighlights, 'includeHighlights'),
    includeNotes: optBool(input.includeNotes, 'includeNotes'),
    includeAutomaticTags: optBool(
      input.includeAutomaticTags,
      'includeAutomaticTags',
    ),
    includeStandaloneAttachments: optBool(
      input.includeStandaloneAttachments,
      'includeStandaloneAttachments',
    ),
    useBetterBibtexCitekeys: optBool(
      input.useBetterBibtexCitekeys,
      'useBetterBibtexCitekeys',
    ),
    duplicatePolicy: optEnum(
      input.duplicatePolicy,
      validDuplicatePolicies,
      'Invalid duplicate policy.',
    ),
  };
}

function sanitizeReferenceFileImportRequest(
  raw: unknown,
): ReferenceFileImportRequest {
  const input = requireObject(raw, 'Invalid reference import request.');
  let filePaths: string[] | undefined;
  if (input.filePaths !== undefined) {
    if (!Array.isArray(input.filePaths))
      throw new Error('filePaths must be an array.');
    if (input.filePaths.length > MAX_REFERENCE_FILES) {
      throw new Error(
        `Choose at most ${MAX_REFERENCE_FILES} reference files per import.`,
      );
    }
    filePaths = input.filePaths.map((p) =>
      requireAbsolutePath(p, 'Reference file'),
    );
  }

  let inline: ReferenceFileImportRequest['inline'];
  if (input.inline !== undefined) {
    const rawInline = requireObject(
      input.inline,
      'Invalid inline reference payload.',
    );
    const format = optEnum(
      rawInline.format,
      validReferenceFormats,
      'Unsupported reference format.',
    );
    if (!format) throw new Error('Unsupported reference format.');
    if (typeof rawInline.content !== 'string') {
      throw new Error('Reference content must be a string.');
    }
    if (
      Buffer.byteLength(rawInline.content, 'utf8') > MAX_INLINE_REFERENCE_BYTES
    ) {
      throw new Error('Reference text exceeds the 32 MB import limit.');
    }
    inline = { format, content: rawInline.content };
  }

  if (!inline && !filePaths?.length) {
    throw new Error(
      'Provide at least one reference file or pasted reference text.',
    );
  }

  return {
    jobId: optNonEmptyStr(input.jobId, 'import job ID', 128),
    targetWorkspaceId: optNonEmptyStr(
      input.targetWorkspaceId,
      'targetWorkspaceId',
    ),
    filePaths,
    inline,
    targetCollectionId: optNonEmptyStr(
      input.targetCollectionId,
      'targetCollectionId',
    ),
    duplicatePolicy: optEnum(
      input.duplicatePolicy,
      validDuplicatePolicies,
      'Invalid duplicate policy.',
    ),
  };
}

function optStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`${label} must contain non-empty strings.`);
    }
    return item;
  });
}

function sanitizeCopyPlacement(
  raw: unknown,
): CopyCollectionPlacement | undefined {
  if (raw === undefined) return undefined;
  const obj = requireObject(raw, 'Invalid collection placement.');
  if (obj.mode === 'recreate' || obj.mode === 'root') {
    return { mode: obj.mode };
  }
  if (obj.mode === 'target') {
    const collectionId = optNonEmptyStr(obj.collectionId, 'collectionId');
    if (!collectionId) throw new Error('Target collection is required.');
    return { mode: 'target', collectionId };
  }
  throw new Error('Invalid collection placement mode.');
}

function sanitizeCopyToWorkspaceInput(raw: unknown): CopyToWorkspaceInput {
  const input = requireObject(raw, 'Invalid copy request.');
  const rawDest = requireObject(input.destination, 'Destination is required.');
  let destination: CopyDestination;
  if (rawDest.kind === 'existing') {
    const workspaceId = optNonEmptyStr(rawDest.workspaceId, 'workspaceId');
    if (!workspaceId) throw new Error('Destination workspace is required.');
    destination = { kind: 'existing', workspaceId };
  } else if (rawDest.kind === 'new') {
    const name = optNonEmptyStr(rawDest.name, 'workspace name', 200);
    if (!name) throw new Error('Workspace name is required.');
    destination = { kind: 'new', name };
  } else {
    throw new Error('Invalid copy destination.');
  }

  const rawSel = requireObject(input.selection, 'Selection is required.');
  let selection: CopyToWorkspaceSelection;
  if (rawSel.kind === 'sources') {
    selection = {
      kind: 'sources',
      sourceIds: optStringArray(rawSel.sourceIds, 'sourceIds'),
      collectionIds: optStringArray(rawSel.collectionIds, 'collectionIds'),
      collectionPlacement: sanitizeCopyPlacement(rawSel.collectionPlacement),
      includeHighlights: optBool(rawSel.includeHighlights, 'includeHighlights'),
    };
  } else if (rawSel.kind === 'notes') {
    selection = {
      kind: 'notes',
      notePaths: optStringArray(rawSel.notePaths, 'notePaths'),
      noteCollectionIds: optStringArray(
        rawSel.noteCollectionIds,
        'noteCollectionIds',
      ),
      collectionPlacement: sanitizeCopyPlacement(rawSel.collectionPlacement),
      includeCitedSources: optBool(
        rawSel.includeCitedSources,
        'includeCitedSources',
      ),
      includeAllSourceHighlights: optBool(
        rawSel.includeAllSourceHighlights,
        'includeAllSourceHighlights',
      ),
    };
  } else if (rawSel.kind === 'typst') {
    const path = optNonEmptyStr(rawSel.path, 'Typst path');
    if (!path) throw new Error('Typst path is required.');
    selection = {
      kind: 'typst',
      path,
      includeCitedSources: optBool(
        rawSel.includeCitedSources,
        'includeCitedSources',
      ),
      includeHighlights: optBool(rawSel.includeHighlights, 'includeHighlights'),
    };
  } else {
    throw new Error('Invalid copy selection.');
  }

  return { destination, selection };
}

export function titleBarColors(dark: boolean) {
  return {
    height: 36,
    color: dark ? '#15100d' : '#f5f0e9',
    symbolColor: dark ? '#d6d0c6' : '#352c25',
  };
}

interface AppPlatform {
  dialog: {
    showOpenDialog(
      options: Electron.OpenDialogOptions,
    ): ReturnType<Dialog['showOpenDialog']>;
    showSaveDialog(
      options: Electron.SaveDialogOptions,
    ): ReturnType<Dialog['showSaveDialog']>;
    showMessageBox(
      options: Electron.MessageBoxOptions,
    ): ReturnType<Dialog['showMessageBox']>;
  };
  shell: Pick<
    Shell,
    'openExternal' | 'openPath' | 'showItemInFolder' | 'trashItem'
  >;
  startDrag(target: NativeDragTarget): Promise<void>;
  setWindowTheme(dark: boolean): void;
  getAppInfo(): AppInfo;
}

export interface AppHandlerDependencies {
  platform: AppPlatform;
  workspaces: WorkspaceManager;
  settings: SettingsStore;
  defaultWorkspacesDir: string;
  typst: Pick<TypstService, 'exportPdf'>;
  lsp: Pick<
    TinymistLspService,
    | 'changeDocument'
    | 'closeDocument'
    | 'complete'
    | 'definition'
    | 'focusDocument'
    | 'format'
    | 'hover'
    | 'killPreview'
    | 'openDocument'
    | 'saveDocument'
    | 'scrollPreview'
    | 'signatureHelp'
    | 'startPreview'
  >;
  connector: Pick<ConnectorServer, 'status'>;
  nosco: Pick<
    NoscoService,
    'checkAvailability' | 'invalidateCapabilities' | 'refreshCapabilities'
  >;
  workspaceIndex: Pick<
    WorkspaceIndexService,
    | 'getCitationContexts'
    | 'getCitationGraph'
    | 'getIndex'
    | 'getPaperCitationGraph'
    | 'getVisualCitationGraph'
    | 'indexWorkspaceInBackground'
    | 'isFullNoscoAvailable'
    | 'reindex'
    | 'search'
  >;
  noscoInstaller: Pick<
    NoscoInstaller,
    'install' | 'uninstall' | 'getDownloadBytes'
  >;
  citationEnrichment: Pick<
    CitationEnrichmentService,
    'cancel' | 'enrich' | 'enrichPaperNet' | 'readActiveCache'
  >;
  sync: Pick<
    SyncService,
    | 'applyMirrorDelta'
    | 'billingCheckout'
    | 'billingPortal'
    | 'closeMirror'
    | 'completePasskeySignIn'
    | 'createInvite'
    | 'deleteActiveWorkspace'
    | 'deleteRemoteWorkspace'
    | 'getAccount'
    | 'getHighlightAuthor'
    | 'getReadActor'
    | 'getStatus'
    | 'joinWorkspace'
    | 'leaveActiveWorkspace'
    | 'listFileHistory'
    | 'listInvites'
    | 'listMembers'
    | 'listRemoteWorkspaces'
    | 'notify'
    | 'openMirror'
    | 'openRemoteWorkspace'
    | 'previewFileRevision'
    | 'previewInvite'
    | 'refreshAccount'
    | 'removeMember'
    | 'requestEmailChange'
    | 'requestOtp'
    | 'restoreFileRevision'
    | 'resumePaused'
    | 'revokeInvite'
    | 'sendEphemeral'
    | 'setBlobPolicy'
    | 'shareActiveWorkspace'
    | 'signOut'
    | 'startPasskeySignIn'
    | 'unlinkActiveWorkspace'
    | 'updateMemberRole'
    | 'updateNickname'
    | 'verifyEmailChange'
    | 'verifyOtp'
  >;
  spellcheck: Pick<
    SpellcheckService,
    | 'update'
    | 'checkWithLanguage'
    | 'closeDocument'
    | 'getState'
    | 'setEnabled'
    | 'setLanguages'
    | 'setStyleEnabled'
  >;
  libraryImport: Pick<
    LibraryImportService,
    | 'cancel'
    | 'cancelInspection'
    | 'detectZotero'
    | 'importReferenceFiles'
    | 'inspectZoteroPath'
    | 'runZoteroImport'
  >;
  onNoscoAvailabilityUpdated?: (availability: NoscoAvailability) => void;
  consumePendingDeepLinks?: () => SyncDeepLinkEvent[];
  onAutoUpdateCheckChanged?: (enabled: boolean) => void;
}

export function createAppHandlers({
  platform,
  workspaces,
  settings,
  defaultWorkspacesDir,
  typst,
  lsp,
  connector,
  nosco,
  workspaceIndex,
  noscoInstaller,
  citationEnrichment,
  sync,
  spellcheck,
  libraryImport,
  onNoscoAvailabilityUpdated,
  consumePendingDeepLinks,
  onAutoUpdateCheckChanged,
}: AppHandlerDependencies): ZiegelRequests {
  const { dialog, shell } = platform;
  const selectAttachment = async () =>
    (
      await dialog.showOpenDialog({
        title: 'Choose a file',
        properties: ['openFile', 'multiSelections'],
        filters: attachmentFilters,
      })
    ).filePaths;

  let pickedBinary: string | undefined;
  const authorizedZoteroDirs = new Map<
    string,
    { dataDir: string; baseAttachmentPath?: string }
  >();
  const authorizedReferenceFiles = new Set<string>();
  const pendingImportJobIds = new Set<string>();
  const cancelledPendingImportJobIds = new Set<string>();
  const canonicalPath = async (targetPath: string): Promise<string | null> =>
    realpath(targetPath).catch(() => null);
  const requireAuthorizedZoteroDir = async (
    rawDataDir: string,
  ): Promise<{
    realDataDir: string;
    dataDir: string;
    baseAttachmentPath?: string;
  }> => {
    const dataDir = requireAbsolutePath(rawDataDir, 'Zotero data folder');
    const realDataDir = await canonicalPath(dataDir);
    const entry = realDataDir
      ? authorizedZoteroDirs.get(realDataDir)
      : undefined;
    if (!realDataDir || !entry) {
      throw new Error('Choose or detect a Zotero folder before importing.');
    }
    return { realDataDir, ...entry };
  };
  const requireWorkspaceId = async () => {
    const workspace = await workspaces.getActiveWorkspaceLocation();
    if (!workspace) throw new Error('Open a workspace first.');
    return workspace.workspaceId;
  };
  const importPaths = async (
    paths: string[],
    options: ImportAttachmentOptions | undefined,
    workspaceId: string,
  ) => {
    const results = [];
    if (
      !Array.isArray(paths) ||
      (options?.replaceSourceId && paths.length !== 1)
    )
      throw new Error('Choose a single file when replacing a source.');
    for (const path of paths)
      results.push(
        await workspaces.importAttachmentFromPath(path, options, workspaceId),
      );
    return results;
  };
  const startIndexing = () =>
    void workspaceIndex.indexWorkspaceInBackground().catch(console.warn);
  const workspacesDirInfo = (custom?: string) => ({
    current: custom ?? defaultWorkspacesDir,
    custom,
    defaultDir: defaultWorkspacesDir,
  });

  const handlers: ZiegelRequests = {
    sync: {
      getAccount: async (...args) => sync.getAccount(...args),
      refreshAccount: async (...args) => sync.refreshAccount(...args),
      billingCheckout: async (...args) => sync.billingCheckout(...args),
      billingPortal: async (...args) => sync.billingPortal(...args),
      requestOtp: async (...args) => sync.requestOtp(...args),
      verifyOtp: async (...args) => sync.verifyOtp(...args),
      startPasskeySignIn: async (...args) => sync.startPasskeySignIn(...args),
      completePasskeySignIn: async (...args) =>
        sync.completePasskeySignIn(...args),
      signOut: async (...args) => sync.signOut(...args),
      updateNickname: async (...args) => sync.updateNickname(...args),
      requestEmailChange: async (...args) => sync.requestEmailChange(...args),
      verifyEmailChange: async (...args) => sync.verifyEmailChange(...args),
      getStatus: async (...args) => sync.getStatus(...args),
      listRemoteWorkspaces: async () => sync.listRemoteWorkspaces(),
      openRemoteWorkspace: async (input) => {
        const workspace = await sync.openRemoteWorkspace(input);
        startIndexing();
        return workspace;
      },
      shareActiveWorkspace: async (...args) =>
        sync.shareActiveWorkspace(...args),
      previewInvite: async (...args) => sync.previewInvite(...args),
      joinWorkspace: async (input) => {
        const workspace = await sync.joinWorkspace(input);
        startIndexing();
        return workspace;
      },
      leaveActiveWorkspace: async (...args) =>
        sync.leaveActiveWorkspace(...args),
      unlinkActiveWorkspace: async (...args) =>
        sync.unlinkActiveWorkspace(...args),
      async deleteActiveWorkspace() {
        const confirmation = await dialog.showMessageBox({
          type: 'warning',
          message: 'Delete this synced workspace from the server?',
          detail:
            'This permanently deletes the synced copy for all members. Your local workspace folder will remain on disk.',
          buttons: ['Cancel', 'Delete Synced Workspace'],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmation.response === 0) return false;
        await sync.deleteActiveWorkspace();
        return true;
      },
      async deleteRemoteWorkspace(remoteWorkspaceId, name) {
        const confirmation = await dialog.showMessageBox({
          type: 'warning',
          message: name
            ? `Delete "${name}" from the sync server?`
            : 'Delete this synced workspace from the server?',
          detail:
            'This permanently deletes the synced workspace for all members.',
          buttons: ['Cancel', 'Delete Synced Workspace'],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmation.response === 0) return false;
        await sync.deleteRemoteWorkspace(remoteWorkspaceId);
        return true;
      },
      listMembers: async (...args) => sync.listMembers(...args),
      updateMemberRole: async (...args) => sync.updateMemberRole(...args),
      removeMember: async (...args) => sync.removeMember(...args),
      createInvite: async (...args) => sync.createInvite(...args),
      listInvites: async (...args) => sync.listInvites(...args),
      revokeInvite: async (...args) => sync.revokeInvite(...args),
      setBlobPolicy: async (...args) => sync.setBlobPolicy(...args),
      resumePaused: async (...args) => sync.resumePaused(...args),
      openMirror: async (path) => sync.openMirror(path),
      closeMirror: async (docId) => {
        sync.closeMirror(docId);
      },
      applyMirrorDelta: async (docId, delta) =>
        sync.applyMirrorDelta(
          docId,
          delta instanceof Uint8Array ? delta : new Uint8Array(delta),
        ),
      sendEphemeral: async (docId, payload) => {
        sync.sendEphemeral(
          docId,
          payload instanceof Uint8Array ? payload : new Uint8Array(payload),
        );
      },
      listFileHistory: async (path) => sync.listFileHistory(path),
      previewFileRevision: async (path, frontiers, previousFrontiers) =>
        sync.previewFileRevision(path, frontiers, previousFrontiers),
      restoreFileRevision: async (path, frontiers) =>
        sync.restoreFileRevision(path, frontiers),
      async pickJoinFolder() {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose a folder for the synced workspace',
          properties: ['openDirectory', 'createDirectory'],
        });
        return filePaths[0] ?? null;
      },
      consumePendingDeepLinks: async () => consumePendingDeepLinks?.() ?? [],
    },
    workspaces: {
      search: (query, zones, options) =>
        workspaceIndex.search(query, zones, options),
      async create(name, options) {
        const folder = options?.customFolder
          ? (
              await dialog.showOpenDialog({
                title: 'Choose a folder for your workspace',
                properties: ['openDirectory', 'createDirectory'],
              })
            ).filePaths[0]
          : undefined;
        if (options?.customFolder && !folder) return null;
        const workspace = folder
          ? await workspaces.createWorkspace(folder, name)
          : await workspaces.createManagedWorkspace(name);
        startIndexing();
        if (options?.sync) {
          try {
            await sync.shareActiveWorkspace();
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            sync.notify(
              `Workspace created locally, but sync could not be enabled: ${detail}`,
              'error',
            );
          }
        }
        return workspace;
      },
      async getStartupBehavior() {
        return (await settings.get()).startupBehavior ?? 'reopen';
      },
      async setStartupBehavior(value) {
        if (value !== 'reopen' && value !== 'welcome')
          throw new Error('Invalid startup behavior.');
        return (
          (await settings.update({ startupBehavior: value })).startupBehavior ??
          'reopen'
        );
      },
      async getWorkspacesDir() {
        return workspacesDirInfo((await settings.get()).workspacesDir);
      },
      async pickWorkspacesDir() {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose the workspaces folder',
          properties: ['openDirectory', 'createDirectory'],
        });
        return filePaths[0] ?? null;
      },
      async setWorkspacesDir(dir) {
        const path = dir?.trim();
        if (path && !isAbsolute(path))
          throw new Error('Choose an absolute folder path.');
        const workspacesDir = path ? resolve(path) : undefined;
        if (workspacesDir) await mkdir(workspacesDir, { recursive: true });
        return workspacesDirInfo(
          (await settings.update({ workspacesDir })).workspacesDir,
        );
      },
      listSources: (id) => workspaces.listWorkspaceSources(id),
      listCollections: (id) => workspaces.listWorkspaceCollections(id),
      copyToWorkspace: (input) =>
        workspaces.copyToWorkspace(sanitizeCopyToWorkspaceInput(input)),
      async open() {
        const result = await dialog.showOpenDialog({
          title: 'Open a Ziegel workspace folder',
          properties: ['openDirectory'],
        });
        if (result.canceled) return null;
        const workspace = await workspaces.openWorkspace(result.filePaths[0]);
        startIndexing();
        return workspace;
      },
      async openRecent(id) {
        const workspace = await workspaces.openRecent(id);
        startIndexing();
        return workspace;
      },
      getActive: () => workspaces.getActiveWorkspace(),
      listRecent: () => workspaces.listRecentWorkspaces(),
      rename: (name) => workspaces.renameWorkspace(name),
      close: () => workspaces.closeWorkspace(),
      forget: (id) => workspaces.forgetWorkspace(id),
      async delete(id) {
        let deleted = false;
        await workspaces.deleteWorkspace(id, async (path) => {
          const confirmation = await dialog.showMessageBox({
            type: 'warning',
            message: 'Move this workspace folder to the trash?',
            detail: path,
            buttons: ['Cancel', 'Move to Trash'],
            defaultId: 0,
            cancelId: 0,
          });
          if (confirmation.response === 0) return false;
          await shell.trashItem(path);
          deleted = true;
          return true;
        });
        return deleted;
      },
    },
    collections: {
      create: (input) => workspaces.addCollection(input),
      update: (id, changes) => workspaces.updateCollection(id, changes),
      delete: (id) => workspaces.deleteCollection(id),
    },
    noteCollections: {
      create: (input) => workspaces.addNoteCollection(input),
      update: (id, changes) => workspaces.updateNoteCollection(id, changes),
      delete: (id) => workspaces.deleteNoteCollection(id),
    },
    sources: {
      async bulk(workspaceId, action) {
        return workspaces.bulkSources(
          workspaceId,
          action,
          action.kind === 'read' ? await sync.getReadActor() : undefined,
        );
      },
      async exportBibliography(workspaceId, ids, format) {
        const active = await workspaces.getActiveWorkspaceReadonly();
        if (!active || active.workspaceId !== workspaceId)
          throw new Error('The active workspace changed.');
        const formats = { bib: 'BibTeX', ris: 'RIS', json: 'CSL-JSON' };
        if (!Object.hasOwn(formats, format))
          throw new Error('Unknown export format.');
        const index = new Map(
          active.sources.map((source) => [source.id, source]),
        );
        const sources = [...new Set(ids)].map((id) => {
          const item = index.get(id);
          if (!item) throw new Error('A selected source no longer exists.');
          return item;
        });
        if (!sources.length) throw new Error('Select sources to export.');
        const target = await dialog.showSaveDialog({
          title: 'Export bibliography',
          defaultPath: `bibliography.${format}`,
          filters: [{ name: formats[format], extensions: [format] }],
        });
        if (target.canceled || !target.filePath) return false;
        const text =
          format === 'bib'
            ? generateBibtex(sources)
            : format === 'ris'
              ? generateRis(sources)
              : `${JSON.stringify(sources.map(toCslItem), null, 2)}\n`;
        await writeFile(target.filePath, text);
        return true;
      },
      merge: (targetId, duplicateId) =>
        workspaces.mergeSources(targetId, duplicateId),
      findDuplicates: () => workspaces.findDuplicates(),
      copyFromWorkspace: (input) => workspaces.copySourcesFromWorkspace(input),
      add: (input) =>
        workspaces.addSource({ ...input, localFilePath: undefined }),
      addReference: (input) =>
        workspaces.addReferenceSource({ ...input, localFilePath: undefined }),
      findPdf: (id, workspaceId) =>
        workspaces.findPdfForSource(id, workspaceId),
      async openInBrowser(id, workspaceId) {
        const prepared = await workspaces.prepareBrowserPdfFetch(
          id,
          workspaceId,
        );
        if (!prepared) return null;
        await shell.openExternal(prepared.url);
        return prepared;
      },
      update: (id, changes) => workspaces.updateSource(id, changes),
      async setRead(id, read) {
        if (typeof read !== 'boolean')
          throw new Error('Read state must be a boolean.');
        const actor = await sync.getReadActor();
        return workspaces.setSourceRead(id, read, actor);
      },
      delete: (id) => workspaces.deleteSource(id),
      lookup: (input) => workspaces.lookupMetadata(input),
      async importFiles(collectionId) {
        const workspaceId = await requireWorkspaceId();
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose PDFs, EPUBs, or HTML snapshots',
          properties: ['openFile', 'multiSelections'],
          filters: attachmentFilters,
        });
        return importPaths(filePaths, { collectionId }, workspaceId);
      },
      async importFilePaths(paths, options) {
        return importPaths(paths, options, await requireWorkspaceId());
      },
      consolidate: (id) => workspaces.consolidateSource(id),
      async attachFile(id) {
        const workspaceId = await requireWorkspaceId();
        const paths = await selectAttachment();
        return paths.length
          ? workspaces.attachFiles(id, paths, workspaceId)
          : null;
      },
      attachPaths: (paths, id) => workspaces.attachFiles(id, paths),
      changeAttachment: (id, hash, action, name) =>
        workspaces.changeAttachment(id, hash, action, name),
      detachAttachment: (id, hash) => workspaces.detachAttachment(id, hash),
      readPdf: (id, hash) => workspaces.readPdf(id, hash),
      getReaderManifest: (id, hash) => workspaces.getReaderManifest(id, hash),
      readReaderSection: (id, sectionIndex, expectedSha256) =>
        workspaces.readReaderSection(id, sectionIndex, expectedSha256),
      searchReaderDocument: (id, query, expectedSha256) =>
        workspaces.searchReaderDocument(id, query, expectedSha256),
      async openAttachmentExternal(id, hash) {
        const filePath = await workspaces.prepareExternalAttachmentPath(
          id,
          hash,
        );
        const error = await shell.openPath(filePath);
        if (error) throw new Error(error);
      },
      async revealAttachment(id, hash) {
        shell.showItemInFolder(
          await workspaces.resolveAttachmentPath(id, hash),
        );
      },
    },
    files: {
      startDrag: platform.startDrag,
    },
    nosco: {
      async install() {
        try {
          await noscoInstaller.install();
          await settings.update({ noscoSource: 'managed' });
        } finally {
          nosco.invalidateCapabilities();
        }
        const availability = await nosco.checkAvailability();
        onNoscoAvailabilityUpdated?.(availability);
        if (availability.canInspect) startIndexing();
        return availability;
      },
      async uninstall() {
        await noscoInstaller.uninstall();
        nosco.invalidateCapabilities();
        onNoscoAvailabilityUpdated?.(await nosco.checkAvailability());
      },
      checkAvailability: () => {
        nosco.refreshCapabilities();
        return nosco.checkAvailability();
      },
      async getSettings() {
        const { noscoSource, noscoBinaryPath, noscoModelsPath } =
          await settings.get();
        return { noscoSource, noscoBinaryPath, noscoModelsPath };
      },
      async configure(changes) {
        if (
          changes.noscoSource !== 'managed' &&
          changes.noscoSource !== 'external'
        )
          throw new Error('Choose a managed or external Nosco source.');
        const binary =
          changes.noscoSource === 'external'
            ? changes.noscoBinaryPath?.trim()
            : undefined;
        const current = await settings.get();
        // A renderer-supplied path must never grant permission to run an executable.
        if (
          binary &&
          binary !== pickedBinary &&
          binary !== current.noscoBinaryPath
        )
          throw new Error(
            'Use the Settings file picker to choose the Nosco executable.',
          );
        await settings.update({
          noscoSource: changes.noscoSource,
          noscoBinaryPath: binary,
          noscoModelsPath: changes.noscoModelsPath,
        });
        nosco.invalidateCapabilities();
        pickedBinary = undefined;
        const availability = await nosco.checkAvailability();
        onNoscoAvailabilityUpdated?.(availability);
        if (availability.canInspect) {
          startIndexing();
        }
        return availability;
      },
      async pickBinary() {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose the Nosco executable',
          properties: ['openFile'],
        });
        pickedBinary = filePaths[0];
        return pickedBinary ?? null;
      },
      async pickModelsDir() {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose the Nosco models folder',
          properties: ['openDirectory'],
        });
        return filePaths[0] ?? null;
      },
      getIndex: (sourceId, hash) => workspaceIndex.getIndex(sourceId, hash),
      reindex: (sourceId) => workspaceIndex.reindex(sourceId),
      getCitationGraph: () => workspaceIndex.getCitationGraph(),
      async getVisualCitationGraph() {
        if (!(await workspaceIndex.isFullNoscoAvailable())) return null;
        const cache = await citationEnrichment.readActiveCache();
        return workspaceIndex.getVisualCitationGraph(cache);
      },
      async getPaperCitationGraph(sourceId) {
        const cache = await citationEnrichment.readActiveCache();
        return workspaceIndex.getPaperCitationGraph(sourceId, cache);
      },
      async getCitationContexts(fromSourceIds, targetNodeId, paperSourceId) {
        if (!paperSourceId && !(await workspaceIndex.isFullNoscoAvailable()))
          return {};
        const cache = await citationEnrichment.readActiveCache();
        return workspaceIndex.getCitationContexts(
          fromSourceIds,
          targetNodeId,
          cache,
          paperSourceId,
        );
      },
      enrichCitationGraph: (options) => citationEnrichment.enrich(options),
      enrichPaperCitationGraph: (sourceId, options) =>
        citationEnrichment.enrichPaperNet(sourceId, options),
      cancelCitationEnrichment: () => citationEnrichment.cancel(),
      async promoteGraphNode(input) {
        return workspaces.promoteGraphSource(input);
      },
    },
    highlights: {
      async add(sourceId, input, restore) {
        const author = input.author ?? (await sync.getHighlightAuthor());
        return workspaces.addHighlight(
          sourceId,
          author ? { ...input, author } : input,
          restore,
        );
      },
      update: (sourceId, id, changes) =>
        workspaces.updateHighlight(sourceId, id, changes),
      delete: (sourceId, id) => workspaces.deleteHighlight(sourceId, id),
    },
    notes: {
      list: () => workspaces.listNotes(),
      read: (path) => workspaces.readNote(path),
      async exportMarkdown(workspaceId, path) {
        const active = await workspaces.getActiveWorkspaceReadonly();
        if (!active || active.workspaceId !== workspaceId)
          throw new Error('The active workspace changed.');
        const content = await workspaces.readNote(path);
        const sources = new Map(
          active.sources.map((source) => [source.id, source]),
        );
        const highlights = new Map(
          active.sources.flatMap((source) =>
            source.highlights.map((h) => [h.id, h] as const),
          ),
        );
        const markdown = expandHighlightEmbedsForExport(
          content.slice(noteIdentityHeader(content).length),
          highlights,
          (h) => {
            const source = sources.get(h.sourceId);
            return source && formatApaCitation(source, 'intext');
          },
        );
        const target = await dialog.showSaveDialog({
          title: 'Export as Markdown',
          defaultPath: basename(path),
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        if (target.canceled || !target.filePath) return false;
        const { filePath } = target;
        const destination = await realpath(filePath).catch(() =>
          resolve(filePath),
        );
        if (destination === (await realpath(resolve(active.path, path))))
          throw new Error(
            'Choose a different file to keep live highlights in the original note.',
          );
        await atomicWrite(filePath, markdown);
        return true;
      },
      async exportCanvasSvg(workspaceId, path) {
        const active = await workspaces.getActiveWorkspaceReadonly();
        if (!active || active.workspaceId !== workspaceId)
          throw new Error('The active workspace changed.');
        if (extname(path).toLowerCase() !== '.zcanvas')
          throw new Error('Expected a canvas file.');
        const raw = await workspaces.readNote(path, workspaceId);
        const canvas = parseCanvasFile(raw);
        const highlightLookup = new Map(
          active.sources.flatMap((source) =>
            source.highlights.map(
              (highlight) => [highlight.id, { source, highlight }] as const,
            ),
          ),
        );
        const svg = renderCanvasSvg(canvas, {
          resolveHighlight(highlightId) {
            const found = highlightLookup.get(highlightId);
            if (!found) {
              return {
                color: 'amber',
                quote: '',
                citation: '',
                missing: true,
              };
            }
            const { source, highlight } = found;
            const author = source.authors[0]
              ? formatAuthorName(source.authors[0])
              : source.title;
            let location = '';
            if (highlight.anchor.kind === 'pdf') {
              const attachment = sourceAttachment(
                source,
                highlight.attachmentSha256,
              );
              const labels =
                attachment?.kind === 'pdf' ? attachment.pageLabels : undefined;
              location = `p. ${pdfPageLabel(highlight.anchor.page, labels)}`;
            } else if (highlight.section?.trim()) {
              location = highlight.section.trim();
            } else if (highlight.anchor.kind === 'epub') {
              location = `Ch. ${highlight.anchor.sectionIndex + 1}`;
            }
            const reference = [author, source.year].filter(Boolean).join(' ');
            const citation = [reference, location].filter(Boolean).join(', ');
            return {
              color: highlight.color,
              quote: highlight.text,
              citation,
              annotation: highlight.annotation,
              missing: false,
            };
          },
        });
        const stem = basename(path, extname(path));
        const target = await dialog.showSaveDialog({
          title: 'Export canvas as SVG',
          defaultPath: `${stem}.svg`,
          filters: [{ name: 'SVG', extensions: ['svg'] }],
        });
        if (target.canceled || !target.filePath) return false;
        await atomicWrite(target.filePath, svg);
        return true;
      },
      readImage: (path) => workspaces.readNoteImage(path),
      importImage: (notePath, name, png) =>
        workspaces.importNoteImage(notePath, name, png),
      create: (path, content, collectionId) =>
        workspaces.createNote(path, content, collectionId),
      write: (path, content) => workspaces.writeNote(path, content),
      updateCollections: (path, collectionIds) =>
        workspaces.updateNoteCollections(path, collectionIds),
      rename: (path, newPath) => workspaces.renameNote(path, newPath),
      delete: (path) => workspaces.deleteNote(path),
      async reveal(path) {
        shell.showItemInFolder(await workspaces.resolveNotePath(path));
      },
    },
    typst: {
      bibliography: () => workspaces.deriveBibliography(),
      list: () => workspaces.listTypstFiles(),
      read: (path) => workspaces.readTypstFile(path),
      readAsset: (path) => workspaces.readTypstAsset(path),
      importImage: (filePath, png) =>
        workspaces.importTypstImage(filePath, png),
      createFolder: (path) => workspaces.createTypstFolder(path),
      create: (path, content, components) =>
        workspaces.createTypstFile(path, content, components),
      write: (path, content) => workspaces.writeTypstFile(path, content),
      rename: (path, newPath) => workspaces.renameTypstFile(path, newPath),
      move: (path, newPath) => workspaces.moveTypstEntry(path, newPath),
      delete: (path) => workspaces.deleteTypstFile(path),
      async importFiles(targetFolder) {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Import files into Typst',
          properties: ['openFile', 'multiSelections'],
        });
        return filePaths.length
          ? workspaces.importTypstFiles(filePaths, targetFolder)
          : [];
      },
      importPaths: (paths, targetFolder) =>
        workspaces.importTypstFiles(paths, targetFolder),
      async openExternal(path) {
        const filePath = await workspaces.resolveTypstPath(path);
        const error = await shell.openPath(filePath);
        if (error) throw new Error(error);
      },
      async reveal(path) {
        shell.showItemInFolder(await workspaces.resolveTypstPath(path));
      },
      async lspOpen(path, text, version) {
        const id = await requireWorkspaceId();
        await workspaces.deriveBibliography(id, true);
        return lsp.openDocument(path, text, version);
      },
      lspChange(path, text, version) {
        if (workspaces.isBibliographyStale()) {
          void workspaces.deriveBibliography(undefined, true).catch(() => {});
        }
        return lsp.changeDocument(path, text, version);
      },
      async lspSave(path, text) {
        const id = await requireWorkspaceId();
        await workspaces.deriveBibliography(id, true);
        return lsp.saveDocument(path, text);
      },
      lspClose: (path) => lsp.closeDocument(path),
      async lspFocus(path) {
        if (path) {
          const id = await requireWorkspaceId();
          await workspaces.deriveBibliography(id, true);
        }
        return lsp.focusDocument(path);
      },
      lspComplete: (path, position, trigger) =>
        lsp.complete(path, position, trigger),
      lspHover: (path, position) => lsp.hover(path, position),
      lspSignatureHelp: (path, position, trigger) =>
        lsp.signatureHelp(path, position, trigger),
      lspDefinition: (path, position) => lsp.definition(path, position),
      lspFormat: (path) => lsp.format(path),
      async previewStart(path) {
        const id = await requireWorkspaceId();
        await workspaces.deriveBibliography(id, true);
        return lsp.startPreview(path);
      },
      previewKill: (path) => lsp.killPreview(path),
      previewScroll: (source, position, preview) =>
        lsp.scrollPreview(source, position, preview),
      async exportPdf(path) {
        const id = await requireWorkspaceId();
        const workspacePath = await workspaces.getActivePath();
        const target = await dialog.showSaveDialog({
          title: 'Export Typst as PDF',
          defaultPath: `${basename(path, extname(path))}.pdf`,
          filters: pdfFilters,
        });
        if (target.canceled || !target.filePath) return null;
        await workspaces.deriveBibliography(id);
        return typst.exportPdf(workspacePath, path, target.filePath);
      },
    },
    setup: {
      getState: () =>
        resolveFirstRunSetupState(
          settings,
          () => nosco.checkAvailability(),
          (availability) =>
            noscoInstaller.getDownloadBytes({
              modelsOnly:
                availability.source === 'managed' && availability.binaryFound,
            }),
        ),
      async complete() {
        await settings.update({ setupCompleted: true });
      },
    },
    connector: {
      status: () => connector.status(),
      getToken: () => settings.ensureConnectorToken(),
    },
    shell: {
      async openExternal(input) {
        const url = new URL(input);
        if (!['https:', 'http:', 'mailto:'].includes(url.protocol))
          throw new Error('Unsupported external URL.');
        await shell.openExternal(url.href);
      },
      setWindowTheme: async (dark) => platform.setWindowTheme(dark === true),
      async revealWorkspace() {
        shell.showItemInFolder(await workspaces.getActivePath());
      },
      getAppInfo: async () => platform.getAppInfo(),
    },
    updates: {
      async getAutoCheckEnabled() {
        if (!onAutoUpdateCheckChanged) return null;
        return (await settings.get()).autoUpdateCheckEnabled !== false;
      },
      async setAutoCheckEnabled(enabled) {
        const value = enabled === true;
        const updated = await settings.update({
          autoUpdateCheckEnabled: value,
        });
        const effective = updated.autoUpdateCheckEnabled !== false;
        onAutoUpdateCheckChanged?.(effective);
        return effective;
      },
    },
    spellcheck: {
      getState: () => spellcheck.getState(),
      setEnabled: (enabled) => spellcheck.setEnabled(enabled === true),
      setStyleEnabled: (enabled) =>
        spellcheck.setStyleEnabled(enabled === true),
      setLanguages: (languages) =>
        spellcheck.setLanguages(Array.isArray(languages) ? languages : []),
      update: (change) => spellcheck.update(change),
      check: (request) =>
        spellcheck.checkWithLanguage(
          request && typeof request === 'object'
            ? request
            : { docId: '', text: '', spans: [] },
        ),
      closeDocument: (docId) =>
        spellcheck.closeDocument(typeof docId === 'string' ? docId : ''),
    },
    import: {
      cancelInspection: (id) => libraryImport.cancelInspection(id),
      async detectZotero() {
        const result = await libraryImport.detectZotero();
        let preferredOverrideBase: string | undefined;
        let preferredRealDir: string | undefined;
        for (const installation of result.installations) {
          const realDataDir = await canonicalPath(installation.dataDir);
          if (!realDataDir) continue;
          const existing = authorizedZoteroDirs.get(realDataDir);
          const realBase = installation.baseAttachmentPath
            ? ((await canonicalPath(installation.baseAttachmentPath)) ??
              undefined)
            : undefined;
          // Preserve a manually picked linked-attachment folder across dialog reopens.
          const effectiveBase = existing?.baseAttachmentPath ?? realBase;
          authorizedZoteroDirs.set(realDataDir, {
            dataDir: realDataDir,
            baseAttachmentPath: effectiveBase,
          });
          if (
            result.inspection &&
            installation.dataDir === result.inspection.installation.dataDir &&
            effectiveBase &&
            effectiveBase !== result.inspection.installation.baseAttachmentPath
          ) {
            preferredRealDir = realDataDir;
            preferredOverrideBase = effectiveBase;
          }
        }
        if (preferredRealDir && preferredOverrideBase) {
          const refreshed = await libraryImport
            .inspectZoteroPath(preferredRealDir, preferredOverrideBase)
            .catch(() => result.inspection);
          if (result.inspection?.sessionId && refreshed !== result.inspection)
            await libraryImport.cancelInspection(result.inspection.sessionId);
          return {
            installations: result.installations,
            inspection: refreshed,
          };
        }
        return result;
      },
      async pickZoteroDir() {
        const result = await dialog.showOpenDialog({
          title: 'Choose Zotero data folder',
          properties: ['openDirectory'],
        });
        if (result.canceled || !result.filePaths[0]) return null;
        const pickedReal = await canonicalPath(result.filePaths[0]);
        const existingBase = pickedReal
          ? authorizedZoteroDirs.get(pickedReal)?.baseAttachmentPath
          : undefined;
        const inspection = await libraryImport.inspectZoteroPath(
          result.filePaths[0],
          existingBase,
        );
        const realDataDir = await canonicalPath(
          inspection.installation.dataDir,
        );
        if (realDataDir) {
          authorizedZoteroDirs.set(realDataDir, {
            dataDir: realDataDir,
            baseAttachmentPath:
              existingBase ??
              authorizedZoteroDirs.get(realDataDir)?.baseAttachmentPath,
          });
        }
        return inspection;
      },
      async pickZoteroAttachmentDir(dataDir) {
        const authorized = await requireAuthorizedZoteroDir(dataDir);
        const result = await dialog.showOpenDialog({
          title: 'Choose linked attachments folder',
          properties: ['openDirectory'],
        });
        if (result.canceled || !result.filePaths[0]) return null;
        const realBase = await canonicalPath(result.filePaths[0]);
        if (!realBase) {
          throw new Error('Selected attachment folder is unavailable.');
        }
        authorizedZoteroDirs.set(authorized.realDataDir, {
          dataDir: authorized.dataDir,
          baseAttachmentPath: realBase,
        });
        return libraryImport.inspectZoteroPath(authorized.dataDir, realBase);
      },
      async inspectZoteroDir(dataDir) {
        const authorized = await requireAuthorizedZoteroDir(dataDir);
        return libraryImport.inspectZoteroPath(
          authorized.dataDir,
          authorized.baseAttachmentPath,
        );
      },
      async runZotero(request) {
        const sanitized = sanitizeZoteroImportRequest(request);
        if (!sanitized.sessionId)
          throw new Error('Inspect the Zotero library before importing.');
        const pendingJobId = sanitized.jobId;
        if (pendingJobId) pendingImportJobIds.add(pendingJobId);
        try {
          const authorized = await requireAuthorizedZoteroDir(
            sanitized.dataDir,
          );
          if (pendingJobId && cancelledPendingImportJobIds.has(pendingJobId)) {
            await libraryImport.cancelInspection(sanitized.sessionId);
            throw new Error('Import cancelled.');
          }
          const runPromise = libraryImport.runZoteroImport({
            ...sanitized,
            dataDir: authorized.dataDir,
            baseAttachmentPath: authorized.baseAttachmentPath,
            // Renderer routes workspace activation through workbench.changeWorkspace so unsaved edits flush safely.
            openResultWorkspace: false,
          });
          if (pendingJobId) {
            pendingImportJobIds.delete(pendingJobId);
            cancelledPendingImportJobIds.delete(pendingJobId);
          }
          return await runPromise;
        } finally {
          if (pendingJobId) {
            pendingImportJobIds.delete(pendingJobId);
            cancelledPendingImportJobIds.delete(pendingJobId);
          }
        }
      },
      async cancel(jobId) {
        if (typeof jobId !== 'string' || !jobId.trim()) return false;
        const cleanId = jobId.trim();
        if (libraryImport.cancel(cleanId)) return true;
        if (pendingImportJobIds.has(cleanId)) {
          cancelledPendingImportJobIds.add(cleanId);
          return true;
        }
        return false;
      },
      async pickReferenceFiles() {
        const result = await dialog.showOpenDialog({
          title: 'Choose reference files',
          properties: ['openFile', 'multiSelections'],
          filters: referenceFilters,
        });
        if (result.canceled) return [];
        const resolvedPaths: string[] = [];
        for (const filePath of result.filePaths) {
          const realFile = await canonicalPath(filePath);
          if (realFile) {
            authorizedReferenceFiles.add(realFile);
            resolvedPaths.push(realFile);
          }
        }
        return resolvedPaths;
      },
      async importReferenceFiles(request) {
        const sanitized = sanitizeReferenceFileImportRequest(request);
        let authorizedFiles: string[] | undefined;
        if (sanitized.filePaths?.length) {
          authorizedFiles = [];
          for (const filePath of sanitized.filePaths) {
            const realFile = await canonicalPath(filePath);
            if (!realFile || !authorizedReferenceFiles.has(realFile)) {
              throw new Error(
                'Choose reference files using the file picker before importing.',
              );
            }
            authorizedFiles.push(realFile);
          }
        }
        return libraryImport.importReferenceFiles({
          ...sanitized,
          ...(authorizedFiles ? { filePaths: authorizedFiles } : {}),
          allowExternalAttachments: false,
        });
      },
    },
  };

  return handlers;
}

export function registerIpcHandlers(
  getWindow: () => BrowserWindow | undefined,
  workspaces: WorkspaceManager,
  typst: TypstService,
  lsp: TinymistLspService,
  connector: ConnectorServer,
  settings: SettingsStore,
  nosco: NoscoService,
  workspaceIndex: WorkspaceIndexService,
  noscoInstaller: NoscoInstaller,
  defaultWorkspacesDir: string,
  citationEnrichment: CitationEnrichmentService,
  sync: SyncService,
  spellcheck: SpellcheckService,
  libraryImport: LibraryImportService,
  onNoscoAvailabilityUpdated?: (availability: NoscoAvailability) => void,
  consumePendingDeepLinks?: () => SyncDeepLinkEvent[],
  onAutoUpdateCheckChanged?: (enabled: boolean) => void,
) {
  const window = () => {
    const owner = getWindow();
    if (!owner || owner.isDestroyed())
      throw new Error('Ziegel window is unavailable.');
    return owner;
  };
  const { app, dialog, ipcMain, nativeImage, shell } = createRequire(
    import.meta.url,
  )('electron') as typeof import('electron');
  const resolveDragIcon = createDragIconResolver(
    (filePath) => app.getFileIcon(filePath, { size: 'normal' }),
    () => {
      const { buffer, width, height } = buildFallbackDragBitmap();
      return nativeImage.createFromBitmap(buffer, { width, height });
    },
  );
  const handlers = createAppHandlers({
    workspaces,
    typst,
    lsp,
    connector,
    settings,
    nosco,
    workspaceIndex,
    noscoInstaller,
    defaultWorkspacesDir,
    citationEnrichment,
    sync,
    spellcheck,
    libraryImport,
    onNoscoAvailabilityUpdated,
    consumePendingDeepLinks,
    onAutoUpdateCheckChanged,
    platform: {
      dialog: {
        showOpenDialog: (options) => dialog.showOpenDialog(window(), options),
        showSaveDialog: (options) => dialog.showSaveDialog(window(), options),
        showMessageBox: (options) => dialog.showMessageBox(window(), options),
      },
      shell,
      async startDrag(target) {
        const filePath = await resolveDragFilePath(workspaces, target);
        const icon = await resolveDragIcon(filePath);
        window().webContents.startDrag({ file: filePath, icon });
      },
      setWindowTheme(dark) {
        if (process.platform !== 'darwin')
          window().setTitleBarOverlay(titleBarColors(dark));
      },
      getAppInfo: () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        platform: process.platform,
      }),
    },
  });

  for (const [channel, handler] of requestHandlers(handlers)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const owner = window();
      if (
        event.sender !== owner.webContents ||
        event.senderFrame !== owner.webContents.mainFrame
      ) {
        throw new Error('Untrusted Ziegel IPC sender.');
      }
      return handler(...args);
    });
  }
}
