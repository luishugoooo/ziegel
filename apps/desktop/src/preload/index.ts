import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron';
import {
  type MapleApi,
  type MapleRequests,
  NOTE_UPDATED,
  type NoteUpdatedEvent,
  PROJECT_UPDATED,
  type ProjectUpdatedEvent,
} from '../shared/ipc';

function request<
  N extends keyof MapleRequests,
  K extends keyof MapleRequests[N] & string,
>(namespace: N, method: K): MapleRequests[N][K] {
  return ((...args: unknown[]) =>
    ipcRenderer.invoke(
      `maple:${namespace}:${method}`,
      ...args,
    )) as MapleRequests[N][K];
}

function subscribe<T>(
  channel: string,
  listener: (event: T) => void,
): () => void {
  const callback = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, callback);
  return () => ipcRenderer.removeListener(channel, callback);
}

const maple: MapleApi = {
  projects: {
    create: request('projects', 'create'),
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
  sources: {
    add: request('sources', 'add'),
    update: request('sources', 'update'),
    delete: request('sources', 'delete'),
    lookup: request('sources', 'lookup'),
    importPdf: request('sources', 'importPdf'),
    attachPdf: request('sources', 'attachPdf'),
    detachPdf: request('sources', 'detachPdf'),
    ensureLinkedNote: request('sources', 'ensureLinkedNote'),
    readPdf: request('sources', 'readPdf'),
  },
  highlights: {
    add: request('highlights', 'add'),
    update: request('highlights', 'update'),
    delete: request('highlights', 'delete'),
  },
  notes: {
    list: request('notes', 'list'),
    read: request('notes', 'read'),
    create: request('notes', 'create'),
    write: request('notes', 'write'),
    rename: request('notes', 'rename'),
    delete: request('notes', 'delete'),
  },
  typst: {
    list: request('typst', 'list'),
    read: request('typst', 'read'),
    create: request('typst', 'create'),
    write: request('typst', 'write'),
    rename: request('typst', 'rename'),
    delete: request('typst', 'delete'),
    checkAvailability: request('typst', 'checkAvailability'),
    compile: request('typst', 'compile'),
    exportPdf: request('typst', 'exportPdf'),
  },
  connector: { status: request('connector', 'status') },
  shell: {
    openExternal: request('shell', 'openExternal'),
    revealProject: request('shell', 'revealProject'),
    setWindowTheme: request('shell', 'setWindowTheme'),
  },
  events: {
    onProjectUpdated: (listener) =>
      subscribe<ProjectUpdatedEvent>(PROJECT_UPDATED, listener),
    onNoteUpdated: (listener) =>
      subscribe<NoteUpdatedEvent>(NOTE_UPDATED, listener),
  },
};

contextBridge.exposeInMainWorld('maple', maple);
