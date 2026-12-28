import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { UpdateCheckResult } from 'electron-updater';
import {
  createDesktopUpdateController,
  createUpdateChecker,
  type UpdateStatus,
} from '../src/main/desktop-updates';

function fixture(
  check: () => Promise<UpdateCheckResult | null>,
  options: {
    onError?: (error: unknown) => void;
    onStatusChange?: (status: UpdateStatus) => void;
  } = {},
) {
  const updater = Object.assign(new EventEmitter(), {
    allowPrerelease: true,
    allowDowngrade: true,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: mock(check),
    quitAndInstall: mock(() => {}),
  });
  const native = new EventEmitter();
  const errors: unknown[] = [];
  const checker = createUpdateChecker(updater, native, {
    onError: options.onError ?? ((error) => errors.push(error)),
    onStatusChange: options.onStatusChange,
  });
  return {
    updater,
    native,
    errors,
    checker,
    check: checker.check,
  };
}

const info = {
  version: '0.2.0',
  files: [],
  path: '',
  sha512: '',
  releaseDate: '',
};
const available = {
  isUpdateAvailable: true,
  updateInfo: info,
  versionInfo: info,
  downloadPromise: Promise.resolve([]),
};

test('checks stable releases and waits for macOS to stage the update before reporting readiness', async () => {
  const statuses: UpdateStatus[] = [];
  const { check, checker, updater, native } = fixture(async () => available, {
    onStatusChange: (status) => statuses.push(status),
  });
  expect(updater.allowPrerelease).toBe(false);
  expect(updater.allowDowngrade).toBe(false);
  expect(updater.autoDownload).toBe(true);
  expect(updater.autoInstallOnAppQuit).toBe(true);

  const first = check();
  expect(await check()).toBe('checking');
  expect(await first).toBe('downloading');
  updater.emit('update-downloaded');
  expect(await check()).toBe('downloading');
  native.emit('update-downloaded');
  expect(await check()).toBe('ready');
  expect(checker.getStatus()).toBe('ready');
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  expect(statuses).toEqual(['checking', 'downloading', 'ready']);
});

test('does not clobber ready status if update-downloaded fires before checkForUpdates resolves', async () => {
  const { check, checker, native } = fixture(async () => {
    native.emit('update-downloaded');
    return available;
  });

  expect(await check()).toBe('ready');
  expect(checker.getStatus()).toBe('ready');
});

test('does not clobber failed status if error fires before checkForUpdates resolves', async () => {
  let emitError: ((err: Error) => void) | undefined;
  const { check, checker, updater, errors } = fixture(async () => {
    emitError?.(new Error('signature failed'));
    return available;
  });
  emitError = (err) => updater.emit('error', err);

  expect(await check()).toBe('failed');
  expect(checker.getStatus()).toBe('failed');
  expect(errors).toHaveLength(1);
  expect((errors[0] as Error).message).toBe('signature failed');
});

test('logs updater errors and failed checks/downloads can be retried without an unhandled rejection', async () => {
  let attempt = 0;
  const { check, updater, errors } = fixture(async () => {
    switch (++attempt) {
      case 1:
        throw new Error('offline');
      case 2:
        return {
          ...available,
          downloadPromise: Promise.reject(new Error('interrupted')),
        };
      case 3:
        return available;
      default:
        return {
          ...available,
          isUpdateAvailable: false,
          downloadPromise: null,
        };
    }
  });
  expect(await check()).toBe('failed');
  expect(await check()).toBe('downloading');
  expect(await check()).toBe('downloading');
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(3);
  updater.emit('error', new Error('staging failed'));
  expect(await check()).toBe('current');
  expect(errors.map((err) => (err as Error).message)).toEqual([
    'offline',
    'interrupted',
    'staging failed',
  ]);
});

test('quitAndInstall only invokes updater.quitAndInstall once an update is ready', async () => {
  const { check, checker, updater, native } = fixture(async () => available);

  checker.quitAndInstall();
  expect(updater.quitAndInstall).not.toHaveBeenCalled();

  await check();
  checker.quitAndInstall();
  expect(updater.quitAndInstall).not.toHaveBeenCalled();

  native.emit('update-downloaded');
  checker.quitAndInstall();
  expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
});

test('manual check offers Restart & Install when ready and honors Later', async () => {
  const { checker, updater, native } = fixture(async () => available);
  native.emit('update-downloaded');

  const dialogs: unknown[] = [];
  let nextResponse = 1;
  const controller = createDesktopUpdateController(checker, {
    autoCheckEnabled: false,
    showMessageBox: async (options) => {
      dialogs.push(options);
      return { response: nextResponse };
    },
  });

  try {
    expect(controller.isReady()).toBe(true);
    await controller.checkManually();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(dialogs[0]).toMatchObject({
      buttons: ['Restart & Install', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });

    nextResponse = 0;
    await controller.checkManually();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  } finally {
    controller.stop();
  }
});

test('autoCheckEnabled opt-out suppresses background polling while keeping manual checks working', async () => {
  const { checker, updater } = fixture(async () => ({
    ...available,
    isUpdateAvailable: false,
    downloadPromise: null,
  }));

  const controller = createDesktopUpdateController(checker, {
    autoCheckEnabled: false,
    startupDelayMs: 15,
    periodicIntervalMs: 30,
    showMessageBox: async () => ({ response: 0 }),
  });

  try {
    await Bun.sleep(60);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(0);

    // Manual checks remain functional even when background polling is disabled.
    await controller.checkManually();
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);

    // Re-enabling starts periodic background polling dynamically.
    controller.setAutoCheckEnabled(true);
    await Bun.sleep(50);
    expect(updater.checkForUpdates.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Disabling stops further background checks.
    controller.setAutoCheckEnabled(false);
    const countAfterDisable = updater.checkForUpdates.mock.calls.length;
    await Bun.sleep(60);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(countAfterDisable);
  } finally {
    controller.stop();
  }
});
