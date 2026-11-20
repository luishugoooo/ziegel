import { basename, extname } from 'node:path';
import { type BrowserWindow, dialog, ipcMain, shell } from 'electron';
import type { MapleRequests } from '../shared/ipc';
import type { ConnectorServer } from './connector-server';
import type { ProjectManager } from './project-manager';
import type { TypstService } from './typst-service';

const pdfFilters = [{ name: 'PDF documents', extensions: ['pdf'] }];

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
  connector: ConnectorServer,
) {
  const window = () => {
    const owner = getWindow();
    if (!owner || owner.isDestroyed())
      throw new Error('Maple window is unavailable.');
    return owner;
  };
  const selectPdf = async () =>
    (
      await dialog.showOpenDialog(window(), {
        title: 'Choose a PDF',
        properties: ['openFile'],
        filters: pdfFilters,
      })
    ).filePaths[0];

  const handlers: MapleRequests = {
    projects: {
      async create(name) {
        const result = await dialog.showOpenDialog(window(), {
          title: 'Choose a folder for your project',
          properties: ['openDirectory', 'createDirectory'],
        });
        return result.canceled
          ? null
          : projects.createProject(result.filePaths[0], name);
      },
      async open() {
        const result = await dialog.showOpenDialog(window(), {
          title: 'Open a Maple project folder',
          properties: ['openDirectory'],
        });
        return result.canceled
          ? null
          : projects.openProject(result.filePaths[0]);
      },
      openRecent: (id) => projects.openRecent(id),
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
    sources: {
      add: (input) => projects.addSource({ ...input, localPdfPath: undefined }),
      update: (id, changes) => projects.updateSource(id, changes),
      delete: (id) => projects.deleteSource(id),
      lookup: (input) => projects.lookupMetadata(input),
      async importPdf() {
        const active = await projects.getActiveProject();
        if (!active) throw new Error('Open a project first.');
        const path = await selectPdf();
        return path
          ? projects.addSource(
              { title: basename(path, extname(path)), localPdfPath: path },
              active.project.meta.id,
            )
          : null;
      },
      async attachPdf(id) {
        const path = await selectPdf();
        return path ? projects.attachPdf(id, path) : null;
      },
      detachPdf: (id) => projects.detachPdf(id),
      ensureLinkedNote: (id) => projects.ensureLinkedNote(id),
      readPdf: (id) => projects.readPdf(id),
    },
    highlights: {
      add: (sourceId, input) => projects.addHighlight(sourceId, input),
      update: (sourceId, id, changes) =>
        projects.updateHighlight(sourceId, id, changes),
      delete: (sourceId, id) => projects.deleteHighlight(sourceId, id),
    },
    notes: {
      list: () => projects.listNotes(),
      read: (path) => projects.readNote(path),
      create: (path, content) => projects.createNote(path, content),
      write: (path, content) => projects.writeNote(path, content),
      rename: (path, newPath) => projects.renameNote(path, newPath),
      delete: (path) => projects.deleteNote(path),
    },
    typst: {
      list: () => projects.listTypstFiles(),
      read: (path) => projects.readTypstFile(path),
      create: (path, content) => projects.createTypstFile(path, content),
      write: (path, content) => projects.writeTypstFile(path, content),
      rename: (path, newPath) => projects.renameTypstFile(path, newPath),
      delete: (path) => projects.deleteTypstFile(path),
      checkAvailability: () => typst.checkAvailability(),
      compile: (path, content) => typst.compile(path, content),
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
    connector: { status: () => connector.status() },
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
    },
  };

  for (const [namespace, methods] of Object.entries(handlers)) {
    for (const [name, handler] of Object.entries(methods)) {
      ipcMain.handle(
        `maple:${namespace}:${name}`,
        (event, ...args: unknown[]) => {
          const owner = window();
          if (
            event.sender !== owner.webContents ||
            event.senderFrame !== owner.webContents.mainFrame
          ) {
            throw new Error('Untrusted Maple IPC sender.');
          }
          return handler(...args);
        },
      );
    }
  }
}
