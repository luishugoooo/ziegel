import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { AppUpdater } from 'electron-updater';

export type UpdaterLike = Pick<
  AppUpdater,
  | 'allowPrerelease'
  | 'allowDowngrade'
  | 'autoDownload'
  | 'autoInstallOnAppQuit'
  | 'checkForUpdates'
  | 'quitAndInstall'
> & {
  on(event: 'error', listener: (error: Error) => void): void;
};

export type NativeUpdaterLike = {
  on(event: 'update-downloaded', listener: () => void): void;
};

export type UpdateStatus =
  'checking' | 'current' | 'downloading' | 'ready' | 'failed';

export interface UpdateCheckerOptions {
  onError?: (error: unknown) => void;
  onStatusChange?: (status: UpdateStatus) => void;
}

export interface UpdateChecker {
  check(): Promise<UpdateStatus>;
  getStatus(): UpdateStatus;
  quitAndInstall(): void;
}

export function createUpdateChecker(
  updater: UpdaterLike,
  nativeUpdater: NativeUpdaterLike,
  options: UpdateCheckerOptions = {},
): UpdateChecker {
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;

  const logError =
    options.onError ??
    ((error: unknown) => {
      console.error('Ziegel updater:', error);
    });

  let status: UpdateStatus = 'current';
  const getStatus = (): UpdateStatus => status;
  const setStatus = (next: UpdateStatus) => {
    if (status === next) return;
    status = next;
    options.onStatusChange?.(status);
  };

  // electron-updater finishes downloading before Squirrel.Mac verifies the
  // signature and stages the update. Only the native event means it's ready.
  nativeUpdater.on('update-downloaded', () => {
    setStatus('ready');
  });
  updater.on('error', (error) => {
    logError(error);
    if (getStatus() !== 'ready') setStatus('failed');
  });

  async function check(): Promise<UpdateStatus> {
    const initial = getStatus();
    if (
      initial === 'checking' ||
      initial === 'downloading' ||
      initial === 'ready'
    )
      return initial;

    setStatus('checking');
    try {
      const result = await updater.checkForUpdates();
      // The separate download promise can reject after the check succeeded.
      void result?.downloadPromise?.catch((error) => {
        logError(error);
        if (getStatus() !== 'ready') setStatus('failed');
      });
      // Do not clobber a synchronous/early transition to 'ready' or 'failed'.
      if (getStatus() === 'checking') {
        if (!result) {
          setStatus('failed');
        } else if (!result.isUpdateAvailable) {
          setStatus('current');
        } else {
          setStatus('downloading');
        }
      }
    } catch (error) {
      logError(error);
      if (getStatus() !== 'ready') setStatus('failed');
    }
    return getStatus();
  }

  function quitAndInstall() {
    if (getStatus() !== 'ready') return;
    updater.quitAndInstall();
  }

  return {
    check,
    getStatus,
    quitAndInstall,
  };
}

export interface DesktopUpdateControllerOptions {
  autoCheckEnabled?: boolean;
  startupDelayMs?: number;
  periodicIntervalMs?: number;
  showMessageBox: (
    options: MessageBoxOptions,
  ) => Promise<Pick<MessageBoxReturnValue, 'response'>>;
}

export interface DesktopUpdateController {
  checkManually(): Promise<void>;
  isReady(): boolean;
  quitAndInstall(): void;
  setAutoCheckEnabled(enabled: boolean): void;
  stop(): void;
}

const DEFAULT_STARTUP_DELAY_MS = 30_000;
const DEFAULT_PERIODIC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function createDesktopUpdateController(
  checker: UpdateChecker,
  options: DesktopUpdateControllerOptions,
): DesktopUpdateController {
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  const periodicIntervalMs =
    options.periodicIntervalMs ?? DEFAULT_PERIODIC_INTERVAL_MS;
  let autoCheckEnabled = options.autoCheckEnabled !== false;
  let startupPending = true;
  let stopped = false;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;

  const backgroundCheck = () => void checker.check();

  const clearTimers = () => {
    if (startup !== undefined) {
      clearTimeout(startup);
      startup = undefined;
    }
    if (periodic !== undefined) {
      clearInterval(periodic);
      periodic = undefined;
    }
  };

  const scheduleTimers = () => {
    if (stopped || !autoCheckEnabled) return;
    if (startupPending && startup === undefined) {
      startup = setTimeout(() => {
        startup = undefined;
        startupPending = false;
        backgroundCheck();
      }, startupDelayMs);
    }
    if (periodic === undefined) {
      periodic = setInterval(backgroundCheck, periodicIntervalMs);
    }
  };

  scheduleTimers();

  return {
    async checkManually() {
      startupPending = false;
      if (startup !== undefined) {
        clearTimeout(startup);
        startup = undefined;
      }
      const status = await checker.check();
      if (status === 'ready') {
        const { response } = await options.showMessageBox({
          type: 'info',
          message: 'An update is ready to install.',
          detail:
            'Restart Ziegel to finish installing the update, or install it the next time you quit.',
          buttons: ['Restart & Install', 'Later'],
          defaultId: 0,
          cancelId: 1,
        });
        if (response === 0) {
          checker.quitAndInstall();
        }
        return;
      }
      const messages = {
        checking: 'Ziegel is checking for updates.',
        current: 'Ziegel is up to date.',
        downloading:
          'Ziegel is downloading an update. It will install when you quit.',
        failed: 'Could not check for updates. Please try again later.',
      };
      await options.showMessageBox({
        type: status === 'failed' ? 'warning' : 'info',
        message: messages[status],
      });
    },
    isReady() {
      return checker.getStatus() === 'ready';
    },
    quitAndInstall() {
      checker.quitAndInstall();
    },
    setAutoCheckEnabled(enabled: boolean) {
      autoCheckEnabled = enabled;
      if (stopped) return;
      if (autoCheckEnabled) {
        scheduleTimers();
      } else {
        clearTimers();
      }
    },
    stop() {
      stopped = true;
      clearTimers();
    },
  };
}

export interface StartDesktopUpdatesOptions {
  autoCheckEnabled?: boolean;
  onStatusChange?: (status: UpdateStatus) => void;
}

export async function startDesktopUpdates(
  options: StartDesktopUpdatesOptions = {},
): Promise<DesktopUpdateController> {
  const { autoUpdater: nativeUpdater, dialog } = await import('electron');
  const { default: updater } = await import('electron-updater');
  const checker = createUpdateChecker(updater.autoUpdater, nativeUpdater, {
    onStatusChange: options.onStatusChange,
  });
  return createDesktopUpdateController(checker, {
    autoCheckEnabled: options.autoCheckEnabled,
    showMessageBox: (messageOptions) => dialog.showMessageBox(messageOptions),
  });
}
