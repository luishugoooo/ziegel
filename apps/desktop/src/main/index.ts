import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
} from 'electron';
import {
  NOTE_UPDATED,
  PDF_FETCH_STATUS,
  PROJECT_UPDATED,
  SEMANTIC_INDEX_UPDATED,
  SOURCE_UPGRADED,
  TOOLCHAIN_PROGRESS,
  TYPST_DIAGNOSTICS,
  TYPST_PREVIEW_STATUS,
  TYPST_SHOW_DOCUMENT,
} from '../shared/ipc';
import { ConnectorServer } from './connector-server';
import { registerIpcHandlers, titleBarColors } from './ipc-handlers';
import { NoscoService } from './nosco-service';
import { ProjectManager } from './project-manager';
import { SemanticIndexService } from './semantic-index-service';
import { SettingsStore } from './settings-store';
import { TinymistLspService } from './tinymist-lsp';
import { TinymistPreviewProxy } from './tinymist-preview-proxy';
import { ToolchainManager } from './toolchain-manager';
import { TypstService } from './typst-service';

let mainWindow: BrowserWindow | undefined;
let connector: ConnectorServer | undefined;
let quitting = false;
let tinymistLsp: TinymistLspService | undefined;
let previewProxy: TinymistPreviewProxy | undefined;
let typst: TypstService | undefined;

function installApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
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
        { role: 'reload' },
        { role: 'forceReload' },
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
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1041,
    minHeight: 640,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 12 } }
      : { titleBarOverlay: titleBarColors(nativeTheme.shouldUseDarkColors) }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1612' : '#fbf9f5',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  window.once('ready-to-show', () => window.show());
  window.once('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const destination = new URL(url);
    if (
      destination.origin !== rendererUrl.origin ||
      destination.pathname !== rendererUrl.pathname
    )
      event.preventDefault();
  });
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  void (devUrl ? window.loadURL(devUrl) : window.loadFile(rendererPath)).catch(
    console.error,
  );
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });

  void app
    .whenReady()
    .then(async () => {
      installApplicationMenu();
      const registryDir = app.getPath('userData');
      const defaultProjectsDir = join(app.getPath('documents'), 'Maple');
      const settings = new SettingsStore(registryDir);
      const toolchains = new ToolchainManager(registryDir, {
        onProgress: (event) =>
          mainWindow?.webContents.send(TOOLCHAIN_PROGRESS, event),
      });
      const nosco = new NoscoService({
        getSettings: () => settings.get(),
        getManagedBinary: () => toolchains.getInstalledNoscoBinary(),
        getManagedModelsDir: () => toolchains.getInstalledNoscoModelsDir(),
        resourcesPath: process.resourcesPath,
      });
      if (quitting) return;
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
        onProjectUpdated: (event) => {
          if (quitting) return;
          if (!event.activeProjectId) lsp.stop();
          else if (
            event.snapshot &&
            event.activeProjectId === event.projectId &&
            lsp.switchProject(event.activeProjectId, event.snapshot.path)
          ) {
            void lsp
              .ensureProject(event.activeProjectId, event.snapshot.path)
              .catch(console.warn);
          }
          mainWindow?.webContents.send(PROJECT_UPDATED, event);
        },
        onNoteUpdated: (event) =>
          mainWindow?.webContents.send(NOTE_UPDATED, event),
      });
      const semanticIndex = new SemanticIndexService(projects, nosco, (event) =>
        mainWindow?.webContents.send(SEMANTIC_INDEX_UPDATED, event),
      );
      const connectorToken = await settings.ensureConnectorToken();
      connector = new ConnectorServer(projects, {
        version: app.getVersion(),
        authToken: connectorToken,
        onError: (error) => console.warn('Maple connector:', error.message),
      });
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
      );
      await connector.start();
      if (!quitting) {
        createWindow();
        void toolchains
          .updateInstalledNosco()
          .then((updated) => {
            if (updated && !quitting)
              return semanticIndex.indexProjectInBackground();
          })
          .catch((error: unknown) =>
            console.warn('Maple Nosco update:', error),
          );
      }
    })
    .catch((error: unknown) => {
      console.error(error);
      app.quit();
    });

  app.on('activate', () => {
    if (connector && !mainWindow && !quitting) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  const closeServices = () => {
    quitting = true;
    connector?.closeNow();
    tinymistLsp?.dispose();
    previewProxy?.dispose();
    typst?.dispose();
  };
  app.on('before-quit', closeServices);
  app.on('will-quit', closeServices);

  const quitFromSignal = () => {
    closeServices();
    setTimeout(() => app.exit(0), 1500).unref();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    app.quit();
  };
  process.once('SIGTERM', quitFromSignal);
  process.once('SIGINT', quitFromSignal);
}
