import { mkdir } from 'node:fs/promises';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import {
  app,
  type BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} from 'electron';
import type {
  ImportAttachmentOptions,
  NoscoAvailability,
  SyncDeepLinkEvent,
  ToolchainId,
  ToolchainInstallResultMap,
  ToolchainProgressEvent,
  ZiegelRequests,
} from '../shared/ipc';
import { needsNoscoInstall } from '../shared/setup';
import type { CitationEnrichmentService } from './citation-enrichment-service';
import type { ConnectorServer } from './connector-server';
import type { EmbeddingIndexService } from './embedding-index-service';
import { checkEmbeddingsHardware } from './hardware-probe';
import {
  buildFallbackDragBitmap,
  createDragIconResolver,
  resolveDragFilePath,
} from './native-drag';
import {
  detectNoscoModels,
  type NoscoService,
  probeNoscoBinary,
} from './nosco-service';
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

export function titleBarColors(dark: boolean) {
  return {
    height: 36,
    color: dark ? '#15100d' : '#f5f0e9',
    symbolColor: dark ? '#d6d0c6' : '#352c25',
  };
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
  const selectAttachment = async () =>
    (
      await dialog.showOpenDialog(window(), {
        title: 'Choose a file',
        properties: ['openFile'],
        filters: attachmentFilters,
      })
    ).filePaths[0];

  let pickedBinary: string | undefined;
  const requireProjectId = async () => {
    const project = await projects.getActiveProjectContext();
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
  const resolveDragIcon = createDragIconResolver(
    (filePath) => app.getFileIcon(filePath, { size: 'normal' }),
    () => {
      const { buffer, width, height } = buildFallbackDragBitmap();
      return nativeImage.createFromBitmap(buffer, { width, height });
    },
  );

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
      const hardware = await checkEmbeddingsHardware({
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
      requestOtp: async (...args) => sync.requestOtp(...args),
      verifyOtp: async (...args) => sync.verifyOtp(...args),
      startPasskeySignIn: async (...args) => sync.startPasskeySignIn(...args),
      completePasskeySignIn: async (...args) =>
        sync.completePasskeySignIn(...args),
      signOut: async (...args) => sync.signOut(...args),
      setEndpointUrl: async (...args) => sync.setEndpointUrl(...args),
      updateNickname: async (...args) => sync.updateNickname(...args),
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
        const confirmation = await dialog.showMessageBox(window(), {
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
        const confirmation = await dialog.showMessageBox(window(), {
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
        const { filePaths } = await dialog.showOpenDialog(window(), {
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
              await dialog.showOpenDialog(window(), {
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
      async getProjectsDir() {
        return projectsDirInfo((await settings.get()).projectsDir);
      },
      async pickProjectsDir() {
        const { filePaths } = await dialog.showOpenDialog(window(), {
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
        const result = await dialog.showOpenDialog(window(), {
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
          const confirmation = await dialog.showMessageBox(window(), {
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
      delete: (id) => projects.deleteSource(id),
      lookup: (input) => projects.lookupMetadata(input),
      async importFiles(collectionId) {
        const projectId = await requireProjectId();
        const { filePaths } = await dialog.showOpenDialog(window(), {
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
        const path = await selectAttachment();
        return path ? projects.attachFile(id, path) : null;
      },
      detachAttachment: (id) => projects.detachAttachment(id),
      ensureLinkedNote: (id) => projects.ensureLinkedNote(id),
      readPdf: (id) => projects.readPdf(id),
      getReaderManifest: (id) => projects.getReaderManifest(id),
      readReaderSection: (id, sectionIndex, expectedSha256) =>
        projects.readReaderSection(id, sectionIndex, expectedSha256),
      searchReaderDocument: (id, query, expectedSha256) =>
        projects.searchReaderDocument(id, query, expectedSha256),
      async openAttachmentExternal(id) {
        const filePath = await projects.prepareExternalAttachmentPath(id);
        const error = await shell.openPath(filePath);
        if (error) throw new Error(error);
      },
      async revealAttachment(id) {
        shell.showItemInFolder(await projects.resolveAttachmentPath(id));
      },
    },
    files: {
      async startDrag(target) {
        const filePath = await resolveDragFilePath(projects, target);
        const icon = await resolveDragIcon(filePath);
        window().webContents.startDrag({ file: filePath, icon });
      },
    },
    semantic: {
      checkAvailability: () => nosco.checkAvailability(),
      async getSettings() {
        const { noscoBinaryPath, noscoModelsPath } = await settings.get();
        return { noscoBinaryPath, noscoModelsPath };
      },
      async configure(changes) {
        const binary = changes.noscoBinaryPath?.trim();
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
          ...(Object.hasOwn(changes, 'noscoBinaryPath')
            ? { noscoBinaryPath: changes.noscoBinaryPath }
            : {}),
          ...(Object.hasOwn(changes, 'noscoModelsPath')
            ? { noscoModelsPath: changes.noscoModelsPath }
            : {}),
        });
        pickedBinary = undefined;
        const availability = await nosco.checkAvailability();
        onNoscoAvailabilityUpdated?.(availability);
        if (!needsNoscoInstall(availability)) {
          startIndexing();
        }
        return availability;
      },
      async pickBinary() {
        const { filePaths } = await dialog.showOpenDialog(window(), {
          title: 'Choose the Nosco executable',
          properties: ['openFile'],
        });
        pickedBinary = filePaths[0];
        return pickedBinary ?? null;
      },
      async pickModelsDir() {
        const { filePaths } = await dialog.showOpenDialog(window(), {
          title: 'Choose the Nosco models folder',
          properties: ['openDirectory'],
        });
        return filePaths[0] ?? null;
      },
      getIndex: (sourceId) => semanticIndex.getIndex(sourceId),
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
        const knownSourceId = await citationEnrichment.findPromotedSourceId(
          input.projectId,
          input.payload.openAlexId,
        );
        return projects.promoteGraphSource(
          input,
          knownSourceId,
          input.payload.openAlexId
            ? (projectRoot, source) =>
                citationEnrichment.recordPromotedAlias(
                  input.projectId,
                  source.id,
                  input.payload.openAlexId,
                  projectRoot,
                )
            : undefined,
        );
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
      clipFigure: (input) => semanticIndex.clipFigure(input),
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
      list: () => projects.listTypstFiles(),
      read: (path) => projects.readTypstFile(path),
      readAsset: (path) => projects.readTypstAsset(path),
      createFolder: (path) => projects.createTypstFolder(path),
      create: (path, content, components) =>
        projects.createTypstFile(path, content, components),
      write: (path, content) => projects.writeTypstFile(path, content),
      rename: (path, newPath) => projects.renameTypstFile(path, newPath),
      move: (path, newPath) => projects.moveTypstEntry(path, newPath),
      delete: (path) => projects.deleteTypstFile(path),
      async importFiles(targetFolder) {
        const { filePaths } = await dialog.showOpenDialog(window(), {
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
      lspOpen: (path, text, version) => lsp.openDocument(path, text, version),
      lspChange: (path, text, version) =>
        lsp.changeDocument(path, text, version),
      lspSave: (path, text) => lsp.saveDocument(path, text),
      lspClose: (path) => lsp.closeDocument(path),
      lspComplete: (path, position, trigger) =>
        lsp.complete(path, position, trigger),
      lspHover: (path, position) => lsp.hover(path, position),
      lspSignatureHelp: (path, position, trigger) =>
        lsp.signatureHelp(path, position, trigger),
      lspDefinition: (path, position) => lsp.definition(path, position),
      lspFormat: (path) => lsp.format(path),
      previewStart: (path) => lsp.startPreview(path),
      previewKill: (path) => lsp.killPreview(path),
      previewScroll: (source, position, preview) =>
        lsp.scrollPreview(source, position, preview),
      async exportPdf(path) {
        const projectPath = await projects.getActivePath();
        const target = await dialog.showSaveDialog(window(), {
          title: 'Export Typst as PDF',
          defaultPath: `${basename(path, extname(path))}.pdf`,
          filters: pdfFilters,
        });
        return target.canceled || !target.filePath
          ? null
          : typst.exportPdf(projectPath, path, target.filePath);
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
        await toolchains.install('nosco');
        const current = await settings.get();
        const updates: {
          noscoBinaryPath?: string;
          noscoModelsPath?: string;
        } = {};
        let needsUpdate = false;
        if (
          current.noscoBinaryPath &&
          (await probeNoscoBinary(current.noscoBinaryPath)) === undefined
        ) {
          updates.noscoBinaryPath = undefined;
          needsUpdate = true;
        }
        if (
          current.noscoModelsPath &&
          (await detectNoscoModels(current.noscoModelsPath)) !== 'full'
        ) {
          updates.noscoModelsPath = undefined;
          needsUpdate = true;
        }
        if (needsUpdate) await settings.update(updates);
        const availability = await nosco.checkAvailability();
        onNoscoAvailabilityUpdated?.(availability);
        if (!needsNoscoInstall(availability)) {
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
        const current = await settings.get();
        const managedRoot = `${resolve(toolchains.getToolsDir(), 'nosco')}`;
        const isManagedPath = (candidate?: string) => {
          if (!candidate) return false;
          const resolved = resolve(candidate);
          return (
            resolved === managedRoot ||
            resolved.startsWith(`${managedRoot}/`) ||
            resolved.startsWith(`${managedRoot}\\`)
          );
        };
        const clearBinary = isManagedPath(current.noscoBinaryPath);
        const clearModels = isManagedPath(current.noscoModelsPath);
        if (clearBinary || clearModels) {
          await settings.update({
            ...(clearBinary ? { noscoBinaryPath: undefined } : {}),
            ...(clearModels ? { noscoModelsPath: undefined } : {}),
          });
        }
        onNoscoAvailabilityUpdated?.(await nosco.checkAvailability());
      },
    },
    setup: {
      getState: () =>
        resolveFirstRunSetupState(settings, () => nosco.checkAvailability()),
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
      async setWindowTheme(dark) {
        if (process.platform !== 'darwin')
          window().setTitleBarOverlay(titleBarColors(dark === true));
      },
      async revealProject() {
        shell.showItemInFolder(await projects.getActivePath());
      },
      async getAppInfo() {
        return {
          version: app.getVersion(),
          electron: process.versions.electron,
          platform: process.platform,
        };
      },
    },
    spellcheck: {
      getState: () => spellcheck.getState(),
      setEnabled: (enabled) => spellcheck.setEnabled(enabled === true),
      setLanguages: (languages) =>
        spellcheck.setLanguages(Array.isArray(languages) ? languages : []),
      setDocumentLanguage: (language) =>
        spellcheck.setDocumentLanguage(
          typeof language === 'string' ? language : null,
        ),
      addWord: (word) =>
        spellcheck.addWord(typeof word === 'string' ? word : ''),
      removeWord: (word) =>
        spellcheck.removeWord(typeof word === 'string' ? word : ''),
    },
  };

  for (const [namespace, methods] of Object.entries(handlers)) {
    for (const [name, handler] of Object.entries(methods)) {
      ipcMain.handle(
        `ziegel:${namespace}:${name}`,
        (event, ...args: unknown[]) => {
          const owner = window();
          if (
            event.sender !== owner.webContents ||
            event.senderFrame !== owner.webContents.mainFrame
          ) {
            throw new Error('Untrusted Ziegel IPC sender.');
          }
          return handler(...args);
        },
      );
    }
  }
}
