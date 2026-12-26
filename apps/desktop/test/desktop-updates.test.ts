import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { UpdateCheckResult } from 'electron-updater';
import { createUpdateChecker } from '../src/main/desktop-updates';

function fixture(check: () => Promise<UpdateCheckResult | null>) {
  const updater = Object.assign(new EventEmitter(), {
    allowPrerelease: true,
    allowDowngrade: true,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: mock(check),
  });
  const native = new EventEmitter();
  return {
    updater,
    native,
    check: createUpdateChecker(updater, native),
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
  const { check, updater, native } = fixture(async () => available);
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
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
});

test('failed checks and downloads can be retried without an unhandled rejection', async () => {
  let attempt = 0;
  const { check, updater } = fixture(async () => {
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
});
