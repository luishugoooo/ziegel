import type { AppUpdater } from 'electron-updater';

type Updater = Pick<
  AppUpdater,
  | 'allowPrerelease'
  | 'allowDowngrade'
  | 'autoDownload'
  | 'autoInstallOnAppQuit'
  | 'checkForUpdates'
> & {
  on(event: 'error', listener: (error: Error) => void): void;
};

type UpdateStatus = 'checking' | 'current' | 'downloading' | 'ready' | 'failed';

export function createUpdateChecker(
  updater: Updater,
  nativeUpdater: { on(event: 'update-downloaded', listener: () => void): void },
) {
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;

  let status: UpdateStatus = 'current';
  // electron-updater finishes downloading before Squirrel.Mac verifies the
  // signature and stages the update. Only the native event means it's ready.
  nativeUpdater.on('update-downloaded', () => {
    status = 'ready';
  });
  updater.on('error', () => {
    status = 'failed';
  });

  async function check(): Promise<UpdateStatus> {
    if (status === 'checking' || status === 'downloading' || status === 'ready')
      return status;

    status = 'checking';
    try {
      const result = await updater.checkForUpdates();
      if (!result) {
        status = 'failed';
      } else if (!result.isUpdateAvailable) {
        status = 'current';
      } else {
        status = 'downloading';
        // The separate download promise can reject after the check succeeded.
        void result.downloadPromise?.catch(() => {
          status = 'failed';
        });
      }
    } catch {
      status = 'failed';
    }
    return status;
  }

  return check;
}

export async function startDesktopUpdates() {
  const { autoUpdater: nativeUpdater, dialog } = await import('electron');
  const { default: updater } = await import('electron-updater');
  const check = createUpdateChecker(updater.autoUpdater, nativeUpdater);
  const backgroundCheck = () => void check();
  const startup = setTimeout(backgroundCheck, 30_000);
  const periodic = setInterval(backgroundCheck, 6 * 60 * 60 * 1000);

  return {
    async checkManually() {
      clearTimeout(startup);
      const messages = {
        checking: 'Ziegel is checking for updates.',
        current: 'Ziegel is up to date.',
        downloading:
          'Ziegel is downloading an update. It will install when you quit.',
        ready: 'An update is ready. It will install when you quit Ziegel.',
        failed: 'Could not check for updates. Please try again later.',
      };
      const status = await check();
      await dialog.showMessageBox({
        type: status === 'failed' ? 'warning' : 'info',
        message: messages[status],
      });
    },
    stop() {
      clearTimeout(startup);
      clearInterval(periodic);
    },
  };
}
