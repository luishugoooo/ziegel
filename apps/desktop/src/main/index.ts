import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  safeStorage,
  screen,
  session,
  shell,
} from 'electron';
import {
  CITATION_ENRICHMENT_UPDATED,
  EMBEDDINGS_STATUS_UPDATED,
  IMPORT_PROGRESS,
  NOSCO_AVAILABILITY_UPDATED,
  NOTE_UPDATED,
  type NoscoAvailability,
  PDF_FETCH_STATUS,
  PROJECT_UPDATED,
  SEMANTIC_INDEX_UPDATED,
  SOURCE_UPGRADED,
  SPELLCHECK_UPDATED,
  SYNC_ACCOUNT_UPDATED,
  SYNC_DEEP_LINK,
  SYNC_EPHEMERAL,
  SYNC_NOTIFICATION,
  SYNC_STATUS_UPDATED,
  SYNC_TEXT_DELTA,
  TOOLCHAIN_PROGRESS,
  type ToolchainProgressEvent,
  TYPST_DIAGNOSTICS,
  TYPST_PREVIEW_STATUS,
  TYPST_SHOW_DOCUMENT,
} from '../shared/ipc';
import { CitationEnrichmentService } from './citation-enrichment-service';
import { ensureBundledCliOnPath } from './cli-installer';
import { ConnectorServer } from './connector-server';
import { startDesktopUpdates } from './desktop-updates';
import { resolveDevSandbox } from './dev-sandbox';
import { EmbeddingIndexService } from './embedding-index-service';
import { registerIpcHandlers, titleBarColors } from './ipc-handlers';
import { LibraryImportService } from './library-import-service';
import { LlamaEmbeddingsRuntime } from './llama-embeddings-runtime';
import { NoscoService } from './nosco-service';
import { ProjectManager } from './project-manager';
import { SemanticIndexService } from './semantic-index-service';
import { SettingsStore } from './settings-store';
import { SpellcheckService } from './spellcheck-service';
import { SyncAuthStore } from './sync/auth-store';
import { bindDeepLinkWebContents, DeepLinkController } from './sync/deep-link';
import { SyncService } from './sync/sync-service';
import { TinymistLspService } from './tinymist-lsp';
import { TinymistPreviewProxy } from './tinymist-preview-proxy';
import { ToolchainManager } from './toolchain-manager';
import { TypstService } from './typst-service';
import { VectorSearchClient } from './vector-search-client';
import {
  finishDesktopShutdown,
  installWindowLifecycle,
} from './window-lifecycle';
import { WindowSession } from './window-session';

const devSandbox = resolveDevSandbox({
  isPackaged: app.isPackaged,
  argv: process.argv,
  env: process.env,
});
if (devSandbox) {
  app.setPath('userData', devSandbox.userDataDir);
  console.info('Ziegel dev sandbox:', devSandbox.root);
}

let mainWindow: BrowserWindow | undefined;
let windowLifecycle: ReturnType<typeof installWindowLifecycle> | undefined;
let connector: ConnectorServer | undefined;
let windowSession: WindowSession;
let quitting = false;
let updates: Awaited<ReturnType<typeof startDesktopUpdates>> | undefined;
let noscoService: NoscoService | undefined;
let syncService: SyncService | undefined;
let tinymistLsp: TinymistLspService | undefined;
let previewProxy: TinymistPreviewProxy | undefined;
let typst: TypstService | undefined;
let embeddingIndex: EmbeddingIndexService | undefined;
let libraryImportService: LibraryImportService | undefined;
let citationEnrichmentService: CitationEnrichmentService | undefined;
let spellcheckService: SpellcheckService | undefined;
let appInitialized = false;
let windowReadyToShow = false;

function focusOrCreateWindow() {
  if (quitting) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (windowReadyToShow) mainWindow.show();
    mainWindow.focus();
    if (process.platform === 'darwin') app.focus({ steal: true });
    return;
  }
  if (appInitialized) {
    createWindow();
    if (process.platform === 'darwin') app.focus({ steal: true });
  }
}

const deepLinks = new DeepLinkController({
  focusOrCreateWindow,
  sendEvent: (event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send(SYNC_DEEP_LINK, event);
    return true;
  },
});

function registerProtocolClient() {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('ziegel', process.execPath, [
        resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient('ziegel');
  }
}

async function spawnThrowawayDevInstance() {
  if (app.isPackaged) return;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZIEGEL_DEV_SANDBOX: '1',
  };
  delete env.ZIEGEL_DEV_SANDBOX_DIR;
  delete env.ELECTRON_RUN_AS_NODE;
  const args =
    process.defaultApp && process.argv[1]
      ? [resolve(process.argv[1]), '--dev-sandbox']
      : ['--dev-sandbox'];
  const child = spawn(process.execPath, args, {
    env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

function installApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              ...(updates
                ? [
                    {
                      label: 'Check for Updates…',
                      click: () =>
                        void updates?.checkManually().catch(console.warn),
                    },
                  ]
                : []),
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        ...(!app.isPackaged
          ? [
              {
                label: 'New Throwaway Instance',
                click: () => {
                  void spawnThrowawayDevInstance().catch(console.warn);
                },
              },
              { type: 'separator' as const },
            ]
          : []),
        {
          label: 'Resume Sync',
          click: () => {
            if (syncService?.getStatus().state === 'paused')
              void syncService.resumePaused().catch(console.warn);
          },
        },
        { type: 'separator' },
        {
          role: 'close',
          accelerator: 'CmdOrCtrl+Shift+W',
        },
        ...(isMac ? [] : [{ role: 'quit' as const }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? [
              { role: 'pasteAndMatchStyle' as const },
              { role: 'delete' as const },
              { role: 'selectAll' as const },
            ]
          : [
              { role: 'delete' as const },
              { type: 'separator' as const },
              { role: 'selectAll' as const },
            ]),
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => windowLifecycle?.reload(),
        },
        {
          label: 'Force Reload',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => windowLifecycle?.reload(true),
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        ...(isMac
          ? [
              { role: 'zoom' as const },
              { type: 'separator' as const },
              { role: 'front' as const },
            ]
          : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const rendererPath = join(import.meta.dirname, '../renderer/index.html');
  const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  const rendererUrl = new URL(devUrl ?? pathToFileURL(rendererPath));
  const bounds = windowSession.bounds;
  const display = bounds
    ? screen.getDisplayMatching(bounds)
    : screen.getPrimaryDisplay();
  const window = new BrowserWindow({
    ...windowSession.windowOptions(display.workArea),
    ...(devSandbox ? { title: `Ziegel · ${devSandbox.label}` } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 10 } }
      : { titleBarOverlay: titleBarColors(nativeTheme.shouldUseDarkColors) }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1612' : '#fbf9f5',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow = window;
  windowReadyToShow = false;
  deepLinks.markRendererNotReady();
  windowLifecycle = installWindowLifecycle(
    window,
    () => {
      void dialog
        .showMessageBox(window, {
          type: 'error',
          message: 'Could not save all changes.',
          detail:
            'Your drafts are still open. Check the editors and try again.',
        })
        .catch(console.error);
    },
    undefined,
    () => deepLinks.markRendererNotReady(),
  );
  if (devSandbox) {
    window.on('page-title-updated', (event) => event.preventDefault());
  }
  window.once('ready-to-show', () => {
    if (mainWindow === window) windowReadyToShow = true;
    if (windowSession.maximized) window.maximize();
    window.show();
  });
  let normalBounds = window.getNormalBounds();
  let maximized = windowSession.maximized ?? false;
  function captureBounds() {
    normalBounds = window.getNormalBounds();
    if (!window.isMinimized() && !window.isFullScreen()) {
      maximized = window.isMaximized();
    }
  }
  window.on('move', captureBounds);
  window.on('resize', captureBounds);
  window.on('maximize', captureBounds);
  window.on('unmaximize', captureBounds);
  window.on('close', captureBounds);
  window.once('closed', () => {
    windowSession.setWindow(normalBounds, maximized);
    if (mainWindow === window) {
      mainWindow = undefined;
      windowLifecycle = undefined;
      windowReadyToShow = false;
      deepLinks.markRendererNotReady();
    }
  });
  bindDeepLinkWebContents(window.webContents, deepLinks);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const destination = new URL(url);
    if (
      destination.origin !== rendererUrl.origin ||
      destination.pathname !== rendererUrl.pathname
    )
      event.preventDefault();
  });
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.frame || event.frame === window.webContents.mainFrame) return;
    if (event.url === 'about:srcdoc' || event.url === 'about:blank') return;
    try {
      const destination = new URL(event.url);
      if (
        destination.protocol === 'http:' &&
        destination.hostname === '127.0.0.1'
      ) {
        return;
      }
    } catch {
      // Invalid URLs are blocked below.
    }
    event.preventDefault();
  });
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  void (devUrl ? window.loadURL(devUrl) : window.loadFile(rendererPath)).catch(
    console.error,
  );
}

if (!app.requestSingleInstanceLock()) {
  devSandbox?.cleanup();
  app.quit();
} else {
  if (!devSandbox) registerProtocolClient();

  app.on('open-url', (event, url) => {
    event.preventDefault();
    deepLinks.handleUrl(url);
  });

  app.on('second-instance', (_event, argv) => {
    deepLinks.focusWindow();
    deepLinks.handleArgv(argv);
  });

  void app
    .whenReady()
    .then(async () => {
      if (quitting) return;
      if (
        app.isPackaged &&
        process.platform === 'darwin' &&
        process.arch === 'arm64' &&
        existsSync(join(process.resourcesPath, 'app-update.yml'))
      ) {
        updates = await startDesktopUpdates().catch((error) => {
          console.warn('Could not start desktop updates:', error);
          return undefined;
        });
      }
      installApplicationMenu();
      const registryDir = app.getPath('userData');
      const defaultProjectsDir = devSandbox
        ? devSandbox.projectsDir
        : join(app.getPath('documents'), 'Ziegel');
      windowSession = new WindowSession(registryDir);
      const settings = new SettingsStore(registryDir);
      if (
        devSandbox &&
        !devSandbox.runSetup &&
        !(await settings.get()).setupCompleted
      ) {
        await settings.update({ setupCompleted: true });
      }
      const emitToolchainProgress = (event: ToolchainProgressEvent) =>
        mainWindow?.webContents.send(TOOLCHAIN_PROGRESS, event);
      const toolchains = new ToolchainManager(registryDir, {
        onProgress: emitToolchainProgress,
      });
      const nosco = new NoscoService({
        getSettings: () => settings.get(),
        managed: () => toolchains.getNoscoSelection(),
      });
      noscoService = nosco;
      const publishNoscoAvailability = (availability: NoscoAvailability) =>
        mainWindow?.webContents.send(NOSCO_AVAILABILITY_UPDATED, availability);
      const bundle = {
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      };
      previewProxy = new TinymistPreviewProxy();
      const lsp = new TinymistLspService({
        ...bundle,
        proxy: previewProxy,
        onDiagnostics: (event) =>
          mainWindow?.webContents.send(TYPST_DIAGNOSTICS, event),
        onShowDocument: (event) =>
          mainWindow?.webContents.send(TYPST_SHOW_DOCUMENT, event),
        onPreviewStatus: (event) =>
          mainWindow?.webContents.send(TYPST_PREVIEW_STATUS, event),
      });
      tinymistLsp = lsp;
      typst = new TypstService(bundle);
      const projects = new ProjectManager({
        registryDir,
        getProjectsDir: async () =>
          (await settings.get()).projectsDir ?? defaultProjectsDir,
        nosco,
        onPdfAttached: (projectId, sourceId) => {
          void semanticIndex
            .indexSource(sourceId, { projectId })
            .catch(console.warn);
        },
        onPdfFetchStatus: (event) =>
          mainWindow?.webContents.send(PDF_FETCH_STATUS, event),
        onSourceUpgraded: (event) =>
          mainWindow?.webContents.send(SOURCE_UPGRADED, event),
        onProjectChange: (event) => {
          if (quitting) return;
          if (
            event.kind === 'closed' ||
            event.projectId === event.activeProjectId
          ) {
            windowSession.setProject(event.activeProjectId);
          }
          if (!event.activeProjectId) lsp.stop();
          else if (
            event.snapshot &&
            event.activeProjectId === event.projectId
          ) {
            lsp.switchProject(event.activeProjectId, event.snapshot.path);
          }
          mainWindow?.webContents.send(PROJECT_UPDATED, event);
        },
        onNoteUpdated: (event) =>
          mainWindow?.webContents.send(NOTE_UPDATED, event),
        onTypstFilesCreated: (projectId, root, paths) => {
          void lsp.invalidateFiles(projectId, root, paths).catch(console.warn);
        },
      });
      const sync = new SyncService({
        manager: projects,
        settings,
        authStore: new SyncAuthStore(registryDir, {
          isEncryptionAvailable: async () =>
            (await safeStorage.isAsyncEncryptionAvailable()) &&
            (process.platform !== 'linux' ||
              safeStorage.getSelectedStorageBackend() !== 'basic_text'),
          encryptString: (value) => safeStorage.encryptStringAsync(value),
          decryptString: async (value) =>
            (await safeStorage.decryptStringAsync(value)).result,
        }),
        getProjectsDir: async () =>
          (await settings.get()).projectsDir ?? defaultProjectsDir,
        openExternal: (url) => shell.openExternal(url),
        appVersion: app.getVersion(),
        onAccount: (account) =>
          mainWindow?.webContents.send(SYNC_ACCOUNT_UPDATED, account),
        onStatus: (status) =>
          mainWindow?.webContents.send(SYNC_STATUS_UPDATED, status),
        onNotification: (event) =>
          mainWindow?.webContents.send(SYNC_NOTIFICATION, event),
        onLocalEvent: (event) => {
          if (event.type !== 'git-branch-switched') {
            console.warn('Ziegel sync', event);
            return;
          }
          const window = mainWindow;
          if (!window || quitting) return;
          void dialog
            .showMessageBox(window, {
              type: 'info',
              message: 'Sync paused after Git HEAD changed',
              detail: 'Resume to sync the files from the current checkout.',
              buttons: ['Keep Paused', 'Resume Sync'],
              defaultId: 0,
              cancelId: 0,
            })
            .then(async ({ response }) => {
              if (
                response === 1 &&
                syncService?.getStatus().projectId === event.projectId
              )
                await syncService.resumePaused();
            })
            .catch(console.warn);
        },
      });
      syncService = sync;
      sync.onTextDelta((docId, delta, reset) => {
        mainWindow?.webContents.send(
          SYNC_TEXT_DELTA,
          reset ? { docId, delta, reset } : { docId, delta },
        );
      });
      sync.onEphemeral((docId, payload) => {
        mainWindow?.webContents.send(SYNC_EPHEMERAL, { docId, payload });
      });
      deepLinks.setSyncService(sync);
      deepLinks.handleArgv(process.argv);
      const semanticIndex = new SemanticIndexService(
        projects,
        nosco,
        (event) => {
          mainWindow?.webContents.send(SEMANTIC_INDEX_UPDATED, event);
          embeddingIndex?.onPdfIndexUpdated(event.projectId, event.sourceId);
        },
      );
      const citationEnrichment = new CitationEnrichmentService({
        projects,
        nosco,
        semanticIndex,
        onStatusUpdated: (event) =>
          mainWindow?.webContents.send(CITATION_ENRICHMENT_UPDATED, event),
      });
      citationEnrichmentService = citationEnrichment;
      const embeddingsRuntime = new LlamaEmbeddingsRuntime({
        getBinaryPath: () => toolchains.getInstalledEmbeddingsServerBinary(),
        getModelPath: () => toolchains.getInstalledEmbeddingsModel(),
      });
      const vectorWorker = new VectorSearchClient();
      const embeddings = new EmbeddingIndexService({
        projects,
        settings,
        toolchains,
        runtime: embeddingsRuntime,
        worker: vectorWorker,
        readCachedPdfIndex: (projectRoot, sha256) =>
          semanticIndex.readCachedPdfIndex(projectRoot, sha256),
        isNoscoBusy: () => semanticIndex.isBusy(),
        userDataDir: registryDir,
        onStatusUpdated: (status) =>
          mainWindow?.webContents.send(EMBEDDINGS_STATUS_UPDATED, status),
      });
      embeddingIndex = embeddings;
      const [connectorToken, launchSettings] = await Promise.all([
        settings.ensureConnectorToken(),
        settings.get(),
      ]);
      if (quitting) return;
      connector = new ConnectorServer(projects, {
        ...(devSandbox ? { port: 0 } : {}),
        runtimeFilePath: join(registryDir, 'cli-bridge.json'),
        version: app.getVersion(),
        authToken: connectorToken,
        onOpenSource: (source) =>
          deepLinks.dispatch({ kind: 'source', ...source }),
        onError: (error) => console.warn('Ziegel connector:', error.message),
      });
      try {
        session.defaultSession.setSpellCheckerEnabled(false);
      } catch {
        // Native Chromium spellcheck is permanently disabled in favor of Ziegel Proofreader.
      }
      const spellcheck = new SpellcheckService({
        settings,
        bundle,
        defaultLocale: app.getLocale(),
        onUpdated: (state) =>
          mainWindow?.webContents.send(SPELLCHECK_UPDATED, state),
      });
      spellcheckService = spellcheck;
      projects.addMutationObserver(spellcheck);
      void spellcheck.initialize().catch(console.warn);
      const libraryImport = new LibraryImportService(
        projects,
        (event) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(IMPORT_PROGRESS, event);
          }
        },
        () => {
          if (!quitting) {
            void semanticIndex.indexProjectInBackground().catch(console.warn);
          }
        },
      );
      libraryImportService = libraryImport;
      registerIpcHandlers(
        () => mainWindow,
        projects,
        typst,
        lsp,
        connector,
        settings,
        nosco,
        semanticIndex,
        toolchains,
        defaultProjectsDir,
        embeddings,
        registryDir,
        citationEnrichment,
        sync,
        spellcheck,
        libraryImport,
        emitToolchainProgress,
        publishNoscoAvailability,
        () => deepLinks.consumePendingEvents(),
      );
      void connector
        .start()
        .catch((error) => console.warn('Ziegel connector:', error));
      if (
        !quitting &&
        launchSettings.setupCompleted &&
        launchSettings.startupBehavior !== 'welcome' &&
        windowSession.projectId !== null
      ) {
        // Queue atomically ahead of renderer IPCs without blocking window creation.
        void projects
          .reopenLastProject(windowSession.projectId)
          .then((project) => {
            if (project && !quitting)
              void semanticIndex.indexProjectInBackground().catch(console.warn);
          })
          .catch((error) =>
            console.warn('Could not reopen the last project:', error),
          );
      }
      if (!quitting) {
        appInitialized = true;
        if (!mainWindow) createWindow();
        if (app.isPackaged && !devSandbox) {
          void ensureBundledCliOnPath({
            isPackaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
            appImagePath: process.env.APPIMAGE,
          }).catch((error) => console.warn('Ziegel CLI PATH setup:', error));
        }
        if (!devSandbox && launchSettings.noscoSource === 'managed') {
          void toolchains
            .updateInstalledNosco()
            .then(async (updated) => {
              if (!updated || quitting) return;
              const availability = await nosco.checkAvailability();
              if (quitting || availability.source !== 'managed') return;
              publishNoscoAvailability(availability);
              if (availability.canInspect)
                await semanticIndex.indexProjectInBackground();
            })
            .catch((error) => console.warn('Ziegel Nosco update:', error));
        }
      }
    })
    .catch((error: unknown) => {
      console.error(error);
      app.quit();
    });

  app.on('activate', () => {
    if (appInitialized && !mainWindow && !quitting) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  const shutdownAndExit = async () => {
    if (quitting) return;
    quitting = true;
    updates?.stop();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await libraryImportService?.dispose(2500);
      connector?.closeNow();
      await syncService?.dispose();
      tinymistLsp?.dispose();
      previewProxy?.dispose();
      typst?.dispose();
      citationEnrichmentService?.dispose();
      spellcheckService?.dispose();
      const timeout = new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 2500);
      });
      await Promise.race([embeddingIndex?.dispose(), timeout]);
    } catch (error) {
      console.warn('Ziegel shutdown:', error);
    } finally {
      clearTimeout(deadline);
      finishDesktopShutdown(noscoService, devSandbox, () => app.exit(0));
    }
  };
  app.on('before-quit', (event) => {
    windowLifecycle?.beforeQuit(event, () => app.quit());
  });
  app.on('will-quit', (event) => {
    // Electron has closed the windows. Finish cleanup without restarting quit.
    event.preventDefault();
    void shutdownAndExit();
  });

  process.on('SIGTERM', () => app.quit());
  process.on('SIGINT', () => app.quit());
}
