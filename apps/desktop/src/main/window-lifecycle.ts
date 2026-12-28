import type { BrowserWindow } from 'electron';
import {
  WINDOW_SAVE_CANCEL,
  WINDOW_SAVE_READY,
  WINDOW_SAVE_REQUEST,
  WINDOW_SAVE_RESULT,
} from '../shared/ipc';

export function installWindowLifecycle(
  window: BrowserWindow,
  reportFailure: () => void,
  timeoutMs = 15_000,
  onReload?: () => void,
) {
  const contents = window.webContents;
  let ready = false;
  let requestId = 0;
  let pending: { id: number; finish: (saved: boolean) => void } | undefined;
  let transitioning = false;
  let allowClose = false;

  contents.ipc.on(WINDOW_SAVE_READY, (event) => {
    if (event.senderFrame === contents.mainFrame) ready = true;
  });
  contents.ipc.on(WINDOW_SAVE_RESULT, (event, id: number, saved: boolean) => {
    if (event.senderFrame === contents.mainFrame && pending?.id === id)
      pending.finish(saved === true);
  });
  contents.on('render-process-gone', () => {
    ready = false;
    pending?.finish(false);
  });
  window.on('closed', () => pending?.finish(false));

  async function afterSaving(action: () => void) {
    if (transitioning || window.isDestroyed()) return;
    transitioning = true;
    const id = ++requestId;
    try {
      if (ready) {
        const saved = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), timeoutMs);
          const finish = (saved: boolean) => {
            clearTimeout(timer);
            resolve(saved);
          };
          pending = { id, finish };
          try {
            contents.send(WINDOW_SAVE_REQUEST, id);
          } catch {
            finish(false);
          }
        });
        if (window.isDestroyed()) return;
        if (!saved) {
          if (ready) contents.send(WINDOW_SAVE_CANCEL, id);
          reportFailure();
          return;
        }
      }
      action();
    } finally {
      pending = undefined;
      transitioning = false;
    }
  }

  function reload(force = false) {
    void afterSaving(() => {
      ready = false;
      onReload?.();
      if (force) contents.reloadIgnoringCache();
      else contents.reload();
    }).catch(console.error);
  }

  function close(action: () => void) {
    void afterSaving(() => {
      allowClose = true;
      action();
    }).catch(console.error);
  }

  window.on('close', (event) => {
    if (allowClose || !ready) return;
    event.preventDefault();
    close(() => window.close());
  });

  contents.on('will-prevent-unload', (event) => {
    // The main process can also see reloads initiated outside the app menu.
    if (allowClose) event.preventDefault();
    else reload();
  });

  return {
    reload,
    beforeQuit(event: { preventDefault(): void }, quit: () => void) {
      if (allowClose || !ready) return;
      event.preventDefault();
      close(quit);
    },
  };
}

// Run even when an earlier asynchronous service failed to shut down.
export function finishDesktopShutdown(
  nosco: { dispose(): void } | undefined,
  sandbox: { cleanup(): void } | undefined,
) {
  try {
    nosco?.dispose();
  } finally {
    sandbox?.cleanup();
  }
}

export interface WillQuitHandlerOptions {
  disposeAsync: () => Promise<void>;
  finalize: () => void;
  quit: () => void;
  timeoutMs?: number;
}

// Electron's `will-quit` must eventually terminate via `app.quit()` (not
// `app.exit(0)`) so Electron emits `quit` and macOS posts
// `NSApplicationWillTerminateNotification` for Squirrel.Mac auto-updates.
// Re-entering `app.quit()` must happen in a later macrotask turn: Electron
// drains V8 microtasks before `Browser::NotifyAndShutdown()` checks
// `prevent_default` and resets `is_quitting_ = false`, so a microtask-settled
// `disposeAsync()` calling `app.quit()` directly is silently ignored by
// `Browser::Quit()`'s `if (is_quitting_) return;` guard.
export function createWillQuitHandler({
  disposeAsync,
  finalize,
  quit,
  timeoutMs = 5_000,
}: WillQuitHandlerOptions) {
  let shutdownStarted = false;
  let shutdownComplete = false;

  return (event: { preventDefault(): void }) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (shutdownStarted) return;
    shutdownStarted = true;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (shutdownComplete) return;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        finalize();
      } finally {
        shutdownComplete = true;
        setTimeout(quit, 0);
      }
    };

    timer = setTimeout(finish, timeoutMs);
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(disposeAsync());
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending
      .catch((error) => {
        console.warn('Ziegel shutdown:', error);
      })
      .finally(finish);
  };
}
