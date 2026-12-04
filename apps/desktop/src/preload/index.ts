import {
  contextBridge,
  type IpcRendererEvent,
  ipcRenderer,
  webFrame,
  webUtils,
} from 'electron';
import type { ZiegelApi } from '../shared/ipc';
import {
  bindEvents,
  bindRequests,
  ipcDescriptor,
} from '../shared/ipc-descriptor';

function subscribe<T>(
  channel: string,
  listener: (event: T) => void,
): () => void {
  const callback = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, callback);
  return () => ipcRenderer.removeListener(channel, callback);
}

const requests = bindRequests((channel, ...args) =>
  ipcRenderer.invoke(channel, ...args),
);

const ziegel: ZiegelApi = {
  ...requests,
  files: {
    ...requests.files,
    getPath: (file) => webUtils.getPathForFile(file),
    canStartDrag: true,
  },
  spellcheck: {
    ...requests.spellcheck,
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
  },
  toolchains: {
    ...requests.toolchains,
    onProgress: (listener) =>
      subscribe(ipcDescriptor.toolchainProgress, listener),
  },
  events: {
    ...bindEvents(subscribe),
    onWindowSaveRequest: (flush, cancel) => {
      const offRequest = subscribe<number>(
        ipcDescriptor.windowSave.request,
        (id) => {
          void Promise.resolve()
            .then(() => flush(id))
            .catch(() => false)
            .then((saved) =>
              ipcRenderer.send(ipcDescriptor.windowSave.result, id, saved),
            );
        },
      );
      const offCancel = subscribe<number>(
        ipcDescriptor.windowSave.cancel,
        cancel,
      );
      ipcRenderer.send(ipcDescriptor.windowSave.ready);
      return () => {
        offRequest();
        offCancel();
      };
    },
  },
};

if (process.isMainFrame) contextBridge.exposeInMainWorld('ziegel', ziegel);
