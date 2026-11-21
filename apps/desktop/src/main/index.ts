import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, nativeTheme } from 'electron';
import {
  NOTE_UPDATED,
  PROJECT_UPDATED,
  SEMANTIC_INDEX_UPDATED,
  SOURCE_UPGRADED,
  TOOLCHAIN_PROGRESS,
} from '../shared/ipc';
import { ConnectorServer } from './connector-server';
import { registerIpcHandlers, titleBarColors } from './ipc-handlers';
import { NoscoService } from './nosco-service';
import { ProjectManager } from './project-manager';
import { SemanticIndexService } from './semantic-index-service';
import { SettingsStore } from './settings-store';
import { ToolchainManager } from './toolchain-manager';
import { TypstService } from './typst-service';

let mainWindow: BrowserWindow | undefined;
let connector: ConnectorServer | undefined;
let quitting = false;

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
        onSourceUpgraded: (event) =>
          mainWindow?.webContents.send(SOURCE_UPGRADED, event),
        onProjectUpdated: (event) =>
          mainWindow?.webContents.send(PROJECT_UPDATED, event),
        onNoteUpdated: (event) =>
          mainWindow?.webContents.send(NOTE_UPDATED, event),
      });
      const semanticIndex = new SemanticIndexService(projects, nosco, (event) =>
        mainWindow?.webContents.send(SEMANTIC_INDEX_UPDATED, event),
      );
      const typst = new TypstService(() => projects.getActivePath(), 'typst', {
        getManagedBinary: () => toolchains.getInstalledTypstBinary(),
      });
      connector = new ConnectorServer(projects, {
        version: app.getVersion(),
        onError: (error) => console.warn('Maple connector:', error.message),
      });
      registerIpcHandlers(
        () => mainWindow,
        projects,
        typst,
        connector,
        settings,
        nosco,
        semanticIndex,
        toolchains,
        defaultProjectsDir,
      );
      await connector.start();
      if (!quitting) createWindow();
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

  const closeConnector = () => {
    quitting = true;
    connector?.closeNow();
  };
  app.on('before-quit', closeConnector);
  app.on('will-quit', closeConnector);

  const quitFromSignal = () => {
    closeConnector();
    setTimeout(() => app.exit(0), 1500).unref();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    app.quit();
  };
  process.once('SIGTERM', quitFromSignal);
  process.once('SIGINT', quitFromSignal);
}
