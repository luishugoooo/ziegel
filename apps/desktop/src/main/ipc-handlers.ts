import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import {
  formatApaCitation,
  noteIdentityHeader,
} from '@ziegel/editor/markdown/syntax';
import {
  expandHighlightEmbedsForExport,
  generateBibtex,
  generateRis,
  toCslItem,
} from '@ziegel/shared';
import type { BrowserWindow, Dialog, Shell } from 'electron';
import type {
  AppInfo,
  BulkImportDuplicatePolicy,
  ImportAttachmentOptions,
  NativeDragTarget,
  NoscoAvailability,
  ReferenceFileFormat,
  ReferenceFileImportRequest,
  SyncDeepLinkEvent,
  ToolchainId,
  ToolchainInstallResultMap,
  ToolchainProgressEvent,
  ZiegelRequests,
  ZoteroCollectionGranularity,
  ZoteroImportMode,
  ZoteroImportRequest,
} from '../shared/ipc';
import { requestHandlers } from '../shared/ipc-descriptor';
import type { CitationEnrichmentService } from './citation-enrichment-service';
import type { ConnectorServer } from './connector-server';
import type { EmbeddingIndexService } from './embedding-index-service';
import { checkEmbeddingsHardware } from './hardware-probe';
import type { LibraryImportService } from './library-import-service';
import {
  buildFallbackDragBitmap,
  createDragIconResolver,
  resolveDragFilePath,
} from './native-drag';
import type { NoscoService } from './nosco-service';
import { atomicWrite } from './project-files';
import type { ProjectManager } from './project-manager';
import type { SemanticIndexService } from './semantic-index-service';
import type { SettingsStore } from './settings-store';
import { resolveFirstRunSetupState } from './setup-state';
import type { SpellcheckService } from './spellcheck-service';
import type { SyncService } from './sync/sync-service';
import type { TinymistLspService } from './tinymist-lsp';
import type { ToolchainManager } from './toolchain-manager';
import type { TypstService } from './typst-service';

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
  'monoproject',
  'current-project',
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
    input.monoprojectName !== undefined &&
    typeof input.monoprojectName !== 'string'
  ) {
    throw new Error('Project name must be a string.');
  }
  return {
    jobId: optNonEmptyStr(input.jobId, 'import job ID', 128),
    sessionId: optNonEmptyStr(input.sessionId, 'Zotero inspection ID', 128),
    dataDir: requireAbsolutePath(input.dataDir, 'Zotero data folder'),
    mode,
    targetProjectId: optNonEmptyStr(input.targetProjectId, 'targetProjectId'),
    collectionGranularity: optEnum(
      input.collectionGranularity,
      validGranularities,
      'Invalid collection granularity.',
    ),
    monoprojectName: input.monoprojectName,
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
    targetProjectId: optNonEmptyStr(input.targetProjectId, 'targetProjectId'),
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
  checkEmbeddingsHardware: typeof checkEmbeddingsHardware;
}

export interface AppHandlerDependencies {
  platform: AppPlatform;
  projects: ProjectManager;
  settings: SettingsStore;
  defaultProjectsDir: string;
  userDataDir: string;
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
  semanticIndex: Pick<
    SemanticIndexService,
    | 'getCitationContexts'
    | 'getCitationGraph'
    | 'getIndex'
    | 'getVisualCitationGraph'
    | 'indexProjectInBackground'
    | 'isFullNoscoAvailable'
    | 'reindex'
    | 'search'
  >;
  toolchains: Pick<ToolchainManager, 'install' | 'uninstall'> &
    Partial<Pick<ToolchainManager, 'getNoscoDownloadBytes'>>;
  embeddingIndex: Pick<
    EmbeddingIndexService,
    | 'cancelVectorSearch'
    | 'checkAvailability'
    | 'onUninstalled'
    | 'reindexProject'
    | 'searchVectors'
    | 'setEnabled'
  >;
  citationEnrichment: Pick<
    CitationEnrichmentService,
    'cancel' | 'enrich' | 'readActiveCache'
  >;
  sync: Pick<
    SyncService,
    | 'applyMirrorDelta'
    | 'billingCheckout'
    | 'billingPortal'
    | 'closeMirror'
    | 'completePasskeySignIn'
    | 'createInvite'
    | 'deleteActiveProject'
    | 'deleteRemoteProject'
    | 'getAccount'
    | 'getHighlightAuthor'
    | 'getReadActor'
    | 'getStatus'
    | 'joinProject'
    | 'leaveActiveProject'
    | 'listFileHistory'
    | 'listInvites'
    | 'listMembers'
    | 'listRemoteProjects'
    | 'notify'
    | 'openMirror'
    | 'openRemoteProject'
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
    | 'setEndpointUrl'
    | 'shareActiveProject'
    | 'signOut'
    | 'startPasskeySignIn'
    | 'unlinkActiveProject'
    | 'updateMemberRole'
    | 'updateNickname'
    | 'verifyEmailChange'
    | 'verifyOtp'
  >;
  spellcheck: Pick<
    SpellcheckService,
    | 'addWord'
    | 'check'
    | 'closeDocument'
    | 'getState'
    | 'removeWord'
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
  onToolchainProgress?: (event: ToolchainProgressEvent) => void;
  onNoscoAvailabilityUpdated?: (availability: NoscoAvailability) => void;
  consumePendingDeepLinks?: () => SyncDeepLinkEvent[];
}

export function createAppHandlers({
  platform,
  projects,
  settings,
  defaultProjectsDir,
  userDataDir,
  typst,
  lsp,
  connector,
  nosco,
  semanticIndex,
  toolchains,
  embeddingIndex,
  citationEnrichment,
  sync,
  spellcheck,
  libraryImport,
  onToolchainProgress,
  onNoscoAvailabilityUpdated,
  consumePendingDeepLinks,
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
  const requireProjectId = async () => {
    const project = await projects.getActiveProjectLocation();
    if (!project) throw new Error('Open a project first.');
    return project.projectId;
  };
  const importPaths = async (
    paths: string[],
    options: ImportAttachmentOptions | undefined,
    projectId: string,
  ) => {
    const results = [];
    if (
      !Array.isArray(paths) ||
      (options?.replaceSourceId && paths.length !== 1)
    )
      throw new Error('Choose a single file when replacing a source.');
    for (const path of paths)
      results.push(
        await projects.importAttachmentFromPath(path, options, projectId),
      );
    return results;
  };
  const startIndexing = () =>
    void semanticIndex.indexProjectInBackground().catch(console.warn);
  const projectsDirInfo = (custom?: string) => ({
    current: custom ?? defaultProjectsDir,
    custom,
    defaultDir: defaultProjectsDir,
  });

  let embeddingsInstall:
    | Promise<ToolchainInstallResultMap['embeddings']>
    | undefined;
  async function installEmbeddings(): Promise<
    ToolchainInstallResultMap['embeddings']
  > {
    let availability: ToolchainInstallResultMap['embeddings'];
    try {
      const activeLocation = await projects.getActiveProjectLocation();
      const hardware = await platform.checkEmbeddingsHardware({
        userDataDir,
        projectDir: activeLocation?.path,
      });
      if (!hardware.supported || !hardware.meetsFloor) {
        throw new Error(
          hardware.reasons[0] ??
            'Semantic search is not supported on this device.',
        );
      }
      await toolchains.install('embeddings', { emitTerminal: false });
      onToolchainProgress?.({
        tool: 'embeddings',
        stage: 'probing',
        message: 'Verifying runtime…',
      });
      availability = await embeddingIndex.checkAvailability({
        runProbe: true,
      });
      if (availability.available) {
        availability = await embeddingIndex.setEnabled(true);
      }
    } catch (error) {
      onToolchainProgress?.({
        tool: 'embeddings',
        stage: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    const ready = availability.available && availability.enabled;
    onToolchainProgress?.({
      tool: 'embeddings',
      stage: ready ? 'done' : 'error',
      message: ready
        ? 'Installed'
        : (availability.error ?? 'Semantic search could not be enabled.'),
    });
    return availability;
  }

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
      setEndpointUrl: async (...args) => sync.setEndpointUrl(...args),
      updateNickname: async (...args) => sync.updateNickname(...args),
      requestEmailChange: async (...args) => sync.requestEmailChange(...args),
      verifyEmailChange: async (...args) => sync.verifyEmailChange(...args),
      getStatus: async (...args) => sync.getStatus(...args),
      listRemoteProjects: async () => sync.listRemoteProjects(),
      openRemoteProject: async (input) => {
        const project = await sync.openRemoteProject(input);
        startIndexing();
        return project;
      },
      shareActiveProject: async (...args) => sync.shareActiveProject(...args),
      previewInvite: async (...args) => sync.previewInvite(...args),
      joinProject: async (input) => {
        const project = await sync.joinProject(input);
        startIndexing();
        return project;
      },
      leaveActiveProject: async (...args) => sync.leaveActiveProject(...args),
      unlinkActiveProject: async (...args) => sync.unlinkActiveProject(...args),
      async deleteActiveProject() {
        const confirmation = await dialog.showMessageBox({
          type: 'warning',
          message: 'Delete this synced project from the server?',
          detail:
            'This permanently deletes the synced copy for all members. Your local project folder will remain on disk.',
          buttons: ['Cancel', 'Delete Synced Project'],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmation.response === 0) return false;
        await sync.deleteActiveProject();
        return true;
      },
      async deleteRemoteProject(remoteProjectId, name) {
        const confirmation = await dialog.showMessageBox({
          type: 'warning',
          message: name
            ? `Delete "${name}" from the sync server?`
            : 'Delete this synced project from the server?',
          detail:
            'This permanently deletes the synced project for all members.',
          buttons: ['Cancel', 'Delete Synced Project'],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmation.response === 0) return false;
        await sync.deleteRemoteProject(remoteProjectId);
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
          title: 'Choose a folder for the synced project',
          properties: ['openDirectory', 'createDirectory'],
        });
        return filePaths[0] ?? null;
      },
      consumePendingDeepLinks: async () => consumePendingDeepLinks?.() ?? [],
    },
    projects: {
      async create(name, options) {
        const folder = options?.customFolder
          ? (
              await dialog.showOpenDialog({
                title: 'Choose a folder for your project',
                properties: ['openDirectory', 'createDirectory'],
              })
            ).filePaths[0]
          : undefined;
        if (options?.customFolder && !folder) return null;
        const project = folder
          ? await projects.createProject(folder, name)
          : await projects.createManagedProject(name);
        startIndexing();
        if (options?.sync) {
          try {
            await sync.shareActiveProject();
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            sync.notify(
              `Project created locally, but sync could not be enabled: ${detail}`,
              'error',
            );
          }
        }
        return project;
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
      async getProjectsDir() {
        return projectsDirInfo((await settings.get()).projectsDir);
      },
      async pickProjectsDir() {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose the managed projects folder',
          properties: ['openDirectory', 'createDirectory'],
        });
        return filePaths[0] ?? null;
      },
      async setProjectsDir(dir) {
        const path = dir?.trim();
        if (path && !isAbsolute(path))
          throw new Error('Choose an absolute folder path.');
        const projectsDir = path ? resolve(path) : undefined;
        if (projectsDir) await mkdir(projectsDir, { recursive: true });
        return projectsDirInfo(
          (await settings.update({ projectsDir })).projectsDir,
        );
      },
      listSources: (id) => projects.listProjectSources(id),
      async open() {
        const result = await dialog.showOpenDialog({
          title: 'Open a Ziegel project folder',
          properties: ['openDirectory'],
        });
        if (result.canceled) return null;
        const project = await projects.openProject(result.filePaths[0]);
        startIndexing();
        return project;
      },
      async openRecent(id) {
        const project = await projects.openRecent(id);
        startIndexing();
        return project;
      },
      getActive: () => projects.getActiveProject(),
      listRecent: () => projects.listRecentProjects(),
      rename: (name) => projects.renameProject(name),
      close: () => projects.closeProject(),
      forget: (id) => projects.forgetProject(id),
      async delete(id) {
        let deleted = false;
        await projects.deleteProject(id, async (path) => {
          const confirmation = await dialog.showMessageBox({
            type: 'warning',
            message: 'Move this project folder to the trash?',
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
      create: (input) => projects.addCollection(input),
      update: (id, changes) => projects.updateCollection(id, changes),
      delete: (id) => projects.deleteCollection(id),
    },
    noteCollections: {
      create: (input) => projects.addNoteCollection(input),
      update: (id, changes) => projects.updateNoteCollection(id, changes),
      delete: (id) => projects.deleteNoteCollection(id),
    },
    sources: {
      async bulk(projectId, action) {
        return projects.bulkSources(
          projectId,
          action,
          action.kind === 'read' ? await sync.getReadActor() : undefined,
        );
      },
      async exportBibliography(projectId, ids, format) {
        const active = await projects.getActiveProjectReadonly();
        if (!active || active.projectId !== projectId)
          throw new Error('The active project changed.');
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
        projects.mergeSources(targetId, duplicateId),
      findDuplicates: () => projects.findDuplicates(),
      copyFromProject: (input) => projects.copySourcesFromProject(input),
      add: (input) =>
        projects.addSource({ ...input, localFilePath: undefined }),
      addReference: (input) =>
        projects.addReferenceSource({ ...input, localFilePath: undefined }),
      findPdf: (id, projectId) => projects.findPdfForSource(id, projectId),
      async openInBrowser(id, projectId) {
        const prepared = await projects.prepareBrowserPdfFetch(id, projectId);
        if (!prepared) return null;
        await shell.openExternal(prepared.url);
        return prepared;
      },
      update: (id, changes) => projects.updateSource(id, changes),
      async setRead(id, read) {
        if (typeof read !== 'boolean')
          throw new Error('Read state must be a boolean.');
        const actor = await sync.getReadActor();
        return projects.setSourceRead(id, read, actor);
      },
      delete: (id) => projects.deleteSource(id),
      lookup: (input) => projects.lookupMetadata(input),
      async importFiles(collectionId) {
        const projectId = await requireProjectId();
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Choose PDFs, EPUBs, or HTML snapshots',
          properties: ['openFile', 'multiSelections'],
          filters: attachmentFilters,
        });
        return importPaths(filePaths, { collectionId }, projectId);
      },
      async importFilePaths(paths, options) {
        return importPaths(paths, options, await requireProjectId());
      },
      consolidate: (id) => projects.consolidateSource(id),
      async attachFile(id) {
        const projectId = await requireProjectId();
        const paths = await selectAttachment();
        return paths.length ? projects.attachFiles(id, paths, projectId) : null;
      },
      attachPaths: (paths, id) => projects.attachFiles(id, paths),
      changeAttachment: (id, hash, action, name) =>
        projects.changeAttachment(id, hash, action, name),
      detachAttachment: (id, hash) => projects.detachAttachment(id, hash),
      readPdf: (id, hash) => projects.readPdf(id, hash),
      getReaderManifest: (id, hash) => projects.getReaderManifest(id, hash),
      readReaderSection: (id, sectionIndex, expectedSha256) =>
        projects.readReaderSection(id, sectionIndex, expectedSha256),
      searchReaderDocument: (id, query, expectedSha256) =>
        projects.searchReaderDocument(id, query, expectedSha256),
      async openAttachmentExternal(id, hash) {
        const filePath = await projects.prepareExternalAttachmentPath(id, hash);
        const error = await shell.openPath(filePath);
        if (error) throw new Error(error);
      },
      async revealAttachment(id, hash) {
        shell.showItemInFolder(await projects.resolveAttachmentPath(id, hash));
      },
    },
    files: {
      startDrag: platform.startDrag,
    },
    semantic: {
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
      getIndex: (sourceId, hash) => semanticIndex.getIndex(sourceId, hash),
      reindex: (sourceId) => semanticIndex.reindex(sourceId),
      getCitationGraph: () => semanticIndex.getCitationGraph(),
      async getVisualCitationGraph() {
        if (!(await semanticIndex.isFullNoscoAvailable())) return null;
        const cache = await citationEnrichment.readActiveCache();
        return semanticIndex.getVisualCitationGraph(cache);
      },
      async getCitationContexts(fromSourceIds, targetNodeId) {
        if (!(await semanticIndex.isFullNoscoAvailable())) return {};
        const cache = await citationEnrichment.readActiveCache();
        return semanticIndex.getCitationContexts(
          fromSourceIds,
          targetNodeId,
          cache,
        );
      },
      enrichCitationGraph: (options) => citationEnrichment.enrich(options),
      cancelCitationEnrichment: () => citationEnrichment.cancel(),
      async promoteGraphNode(input) {
        if (!(await semanticIndex.isFullNoscoAvailable())) {
          throw new Error(
            'Citation graph requires Nosco with fulltext models installed.',
          );
        }
        return projects.promoteGraphSource(input);
      },
      search: (query, zones) => semanticIndex.search(query, zones),
      checkEmbeddings: () => embeddingIndex.checkAvailability(),
      setEmbeddingsEnabled: (enabled) =>
        embeddingIndex.setEnabled(enabled === true),
      reindexEmbeddings: () => embeddingIndex.reindexProject(),
      searchVectors: (request) => embeddingIndex.searchVectors(request),
      cancelVectorSearch: async (requestId) => {
        embeddingIndex.cancelVectorSearch(requestId);
      },
    },
    highlights: {
      async add(sourceId, input, restore) {
        const author = input.author ?? (await sync.getHighlightAuthor());
        return projects.addHighlight(
          sourceId,
          author ? { ...input, author } : input,
          restore,
        );
      },
      update: (sourceId, id, changes) =>
        projects.updateHighlight(sourceId, id, changes),
      delete: (sourceId, id) => projects.deleteHighlight(sourceId, id),
    },
    notes: {
      list: () => projects.listNotes(),
      read: (path) => projects.readNote(path),
      async exportMarkdown(projectId, path) {
        const active = await projects.getActiveProjectReadonly();
        if (!active || active.projectId !== projectId)
          throw new Error('The active project changed.');
        const content = await projects.readNote(path);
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
      readImage: (path) => projects.readNoteImage(path),
      importImage: (notePath, name, png) =>
        projects.importNoteImage(notePath, name, png),
      create: (path, content, collectionId) =>
        projects.createNote(path, content, collectionId),
      write: (path, content) => projects.writeNote(path, content),
      updateCollections: (path, collectionIds) =>
        projects.updateNoteCollections(path, collectionIds),
      rename: (path, newPath) => projects.renameNote(path, newPath),
      delete: (path) => projects.deleteNote(path),
      async reveal(path) {
        shell.showItemInFolder(await projects.resolveNotePath(path));
      },
    },
    typst: {
      bibliography: () => projects.deriveBibliography(),
      list: () => projects.listTypstFiles(),
      read: (path) => projects.readTypstFile(path),
      readAsset: (path) => projects.readTypstAsset(path),
      importImage: (filePath, png) => projects.importTypstImage(filePath, png),
      createFolder: (path) => projects.createTypstFolder(path),
      create: (path, content, components) =>
        projects.createTypstFile(path, content, components),
      write: (path, content) => projects.writeTypstFile(path, content),
      rename: (path, newPath) => projects.renameTypstFile(path, newPath),
      move: (path, newPath) => projects.moveTypstEntry(path, newPath),
      delete: (path) => projects.deleteTypstFile(path),
      async importFiles(targetFolder) {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Import files into Typst',
          properties: ['openFile', 'multiSelections'],
        });
        return filePaths.length
          ? projects.importTypstFiles(filePaths, targetFolder)
          : [];
      },
      importPaths: (paths, targetFolder) =>
        projects.importTypstFiles(paths, targetFolder),
      async openExternal(path) {
        const filePath = await projects.resolveTypstPath(path);
        const error = await shell.openPath(filePath);
        if (error) throw new Error(error);
      },
      async reveal(path) {
        shell.showItemInFolder(await projects.resolveTypstPath(path));
      },
      async lspOpen(path, text, version) {
        const id = await requireProjectId();
        await projects.deriveBibliography(id, true);
        return lsp.openDocument(path, text, version);
      },
      async lspChange(path, text, version) {
        await projects.deriveBibliography(undefined, true);
        return lsp.changeDocument(path, text, version);
      },
      async lspSave(path, text) {
        const id = await requireProjectId();
        await projects.deriveBibliography(id, true);
        return lsp.saveDocument(path, text);
      },
      lspClose: (path) => lsp.closeDocument(path),
      async lspFocus(path) {
        if (path) {
          const id = await requireProjectId();
          await projects.deriveBibliography(id, true);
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
        const id = await requireProjectId();
        await projects.deriveBibliography(id, true);
        return lsp.startPreview(path);
      },
      previewKill: (path) => lsp.killPreview(path),
      previewScroll: (source, position, preview) =>
        lsp.scrollPreview(source, position, preview),
      async exportPdf(path) {
        const id = await requireProjectId();
        const projectPath = await projects.getActivePath();
        const target = await dialog.showSaveDialog({
          title: 'Export Typst as PDF',
          defaultPath: `${basename(path, extname(path))}.pdf`,
          filters: pdfFilters,
        });
        if (target.canceled || !target.filePath) return null;
        await projects.deriveBibliography(id);
        return typst.exportPdf(projectPath, path, target.filePath);
      },
    },
    toolchains: {
      async install<T extends ToolchainId>(
        tool: T,
      ): Promise<ToolchainInstallResultMap[T]> {
        if (tool === 'embeddings') {
          embeddingsInstall ??= installEmbeddings().finally(() => {
            embeddingsInstall = undefined;
          });
          return (await embeddingsInstall) as ToolchainInstallResultMap[T];
        }
        if (tool !== 'nosco')
          throw new Error(`Unknown toolchain: ${String(tool)}`);
        try {
          await toolchains.install('nosco');
          await settings.update({ noscoSource: 'managed' });
        } finally {
          nosco.invalidateCapabilities();
        }
        const availability = await nosco.checkAvailability();
        onNoscoAvailabilityUpdated?.(availability);
        if (availability.canInspect) {
          startIndexing();
        }
        return availability as ToolchainInstallResultMap[T];
      },
      async uninstall(tool) {
        if (tool === 'embeddings') {
          await embeddingIndex.onUninstalled();
          await toolchains.uninstall('embeddings');
          return;
        }
        if (tool !== 'nosco') {
          throw new Error(`Unknown toolchain: ${String(tool)}`);
        }
        await toolchains.uninstall(tool);
        nosco.invalidateCapabilities();
        onNoscoAvailabilityUpdated?.(await nosco.checkAvailability());
      },
    },
    setup: {
      getState: () =>
        resolveFirstRunSetupState(
          settings,
          () => nosco.checkAvailability(),
          (availability) =>
            toolchains.getNoscoDownloadBytes?.({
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
      async revealProject() {
        shell.showItemInFolder(await projects.getActivePath());
      },
      getAppInfo: async () => platform.getAppInfo(),
    },
    spellcheck: {
      getState: () => spellcheck.getState(),
      setEnabled: (enabled) => spellcheck.setEnabled(enabled === true),
      setStyleEnabled: (enabled) =>
        spellcheck.setStyleEnabled(enabled === true),
      setLanguages: (languages) =>
        spellcheck.setLanguages(Array.isArray(languages) ? languages : []),
      addWord: (word) =>
        spellcheck.addWord(typeof word === 'string' ? word : ''),
      removeWord: (word) =>
        spellcheck.removeWord(typeof word === 'string' ? word : ''),
      check: (request) =>
        spellcheck.check(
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
            // Renderer routes project activation through workbench.changeProject so unsaved edits flush safely.
            openResultProject: false,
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
  projects: ProjectManager,
  typst: TypstService,
  lsp: TinymistLspService,
  connector: ConnectorServer,
  settings: SettingsStore,
  nosco: NoscoService,
  semanticIndex: SemanticIndexService,
  toolchains: ToolchainManager,
  defaultProjectsDir: string,
  embeddingIndex: EmbeddingIndexService,
  userDataDir: string,
  citationEnrichment: CitationEnrichmentService,
  sync: SyncService,
  spellcheck: SpellcheckService,
  libraryImport: LibraryImportService,
  onToolchainProgress?: (event: ToolchainProgressEvent) => void,
  onNoscoAvailabilityUpdated?: (availability: NoscoAvailability) => void,
  consumePendingDeepLinks?: () => SyncDeepLinkEvent[],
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
    projects,
    typst,
    lsp,
    connector,
    settings,
    nosco,
    semanticIndex,
    toolchains,
    defaultProjectsDir,
    embeddingIndex,
    userDataDir,
    citationEnrichment,
    sync,
    spellcheck,
    libraryImport,
    onToolchainProgress,
    onNoscoAvailabilityUpdated,
    consumePendingDeepLinks,
    platform: {
      dialog: {
        showOpenDialog: (options) => dialog.showOpenDialog(window(), options),
        showSaveDialog: (options) => dialog.showSaveDialog(window(), options),
        showMessageBox: (options) => dialog.showMessageBox(window(), options),
      },
      shell,
      async startDrag(target) {
        const filePath = await resolveDragFilePath(projects, target);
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
      checkEmbeddingsHardware,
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
