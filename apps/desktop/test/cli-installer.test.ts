import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildAppImageCliShim,
  ensureBundledCliOnPath,
  ZIEGEL_CLI_SHIM_MARKER,
} from '../src/main/cli-installer';

const desktopRoot = resolve(import.meta.dir, '..');
const requireFromDesktop = createRequire(join(desktopRoot, 'package.json'));

let scratch: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-cli-installer-'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('ensureBundledCliOnPath', () => {
  test('does nothing when unpackaged or on Windows', async () => {
    const resUnpackaged = await ensureBundledCliOnPath({
      isPackaged: false,
      resourcesPath: join(scratch, 'resources'),
      platform: 'darwin',
      homeDir: scratch,
    });
    expect(resUnpackaged.installed).toEqual([]);

    const resWin = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: join(scratch, 'resources'),
      platform: 'win32',
      homeDir: scratch,
    });
    expect(resWin.installed).toEqual([]);
  });

  test('on macOS, symlinks ~/.local/bin/ziegel and writable system dirs without clobbering unmanaged files', async () => {
    const homeDir = join(scratch, 'home');
    const resourcesPath = join(scratch, 'Ziegel.app', 'Contents', 'Resources');
    const shimPath = join(resourcesPath, 'bin', 'ziegel');
    await mkdir(join(resourcesPath, 'bin'), { recursive: true });
    await writeFile(shimPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const writableSystemDir = join(scratch, 'opt-homebrew-bin');
    const occupiedSystemDir = join(scratch, 'usr-local-bin');
    const missingSystemDir = join(scratch, 'missing-bin');
    await mkdir(writableSystemDir, { recursive: true });
    await mkdir(occupiedSystemDir, { recursive: true });
    // Put an unrelated user binary in occupiedSystemDir; it must never be overwritten.
    await writeFile(
      join(occupiedSystemDir, 'ziegel'),
      '#!/bin/sh\necho custom\n',
      { mode: 0o755 },
    );

    const first = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath,
      platform: 'darwin',
      homeDir,
      systemBinDirs: [writableSystemDir, occupiedSystemDir, missingSystemDir],
    });

    const userBin = join(homeDir, '.local', 'bin', 'ziegel');
    const homebrewBin = join(writableSystemDir, 'ziegel');
    expect(first.installed).toEqual([userBin, homebrewBin]);
    expect(await readlink(userBin)).toBe(shimPath);
    expect(await readlink(homebrewBin)).toBe(shimPath);
    expect(await readFile(join(occupiedSystemDir, 'ziegel'), 'utf8')).toContain(
      'echo custom',
    );
    expect(first.skipped).toEqual([
      {
        path: join(occupiedSystemDir, 'ziegel'),
        reason: 'unmanaged-existing-file',
      },
      {
        path: join(missingSystemDir, 'ziegel'),
        reason: 'directory-not-writable',
      },
    ]);

    // Running again is idempotent, and moving the app refreshes managed symlinks.
    const movedResources = join(
      scratch,
      'Applications',
      'Ziegel.app',
      'Contents',
      'Resources',
    );
    const movedShim = join(movedResources, 'bin', 'ziegel');
    await mkdir(join(movedResources, 'bin'), { recursive: true });
    await writeFile(movedShim, '#!/bin/sh\necho moved\n', { mode: 0o755 });

    const second = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: movedResources,
      platform: 'darwin',
      homeDir,
      systemBinDirs: [writableSystemDir],
    });
    expect(second.installed).toEqual([userBin, homebrewBin]);
    expect(await readlink(userBin)).toBe(movedShim);
    expect(await readlink(homebrewBin)).toBe(movedShim);
  });

  test('on Linux AppImage, writes and refreshes a managed ~/.local/bin/ziegel shim', async () => {
    const homeDir = join(scratch, 'home');
    const appImage1 = join(scratch, "My Apps/Ziegel's 0.1.0.AppImage");
    const appImage2 = join(scratch, 'Apps/Ziegel-0.2.0.AppImage');

    const res1 = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: join(scratch, 'mount/resources'),
      platform: 'linux',
      homeDir,
      appImagePath: appImage1,
    });

    const userBin = join(homeDir, '.local', 'bin', 'ziegel');
    expect(res1.installed).toEqual([userBin]);
    const stats = await lstat(userBin);
    expect(stats.mode & 0o111).not.toBe(0);
    const content1 = await readFile(userBin, 'utf8');
    expect(content1).toContain(ZIEGEL_CLI_SHIM_MARKER);
    expect(content1).toContain("Ziegel'\\''s 0.1.0.AppImage");
    expect(content1).toContain('ELECTRON_RUN_AS_NODE=1');

    // Moving the AppImage refreshes the managed shim automatically.
    const res2 = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: join(scratch, 'mount2/resources'),
      platform: 'linux',
      homeDir,
      appImagePath: appImage2,
    });
    expect(res2.installed).toEqual([userBin]);
    const content2 = await readFile(userBin, 'utf8');
    expect(content2).toContain(appImage2);
    expect(content2).not.toContain('0.1.0');
  });

  test('on Linux .deb leaves /usr/bin/ziegel alone and falls back to ~/.local/bin for unpacked installs', async () => {
    const homeDir = join(scratch, 'home');
    const resourcesPath = join(scratch, 'opt/Ziegel/resources');
    const shimPath = join(resourcesPath, 'bin', 'ziegel');
    await mkdir(join(resourcesPath, 'bin'), { recursive: true });
    await writeFile(shimPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const fakeDebBin = join(scratch, 'usr-bin-ziegel');
    await writeFile(fakeDebBin, '#!/bin/sh\n', { mode: 0o755 });

    const debRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath,
      platform: 'linux',
      homeDir,
      linuxSystemBin: fakeDebBin,
    });
    expect(debRes.installed).toEqual([fakeDebBin]);

    const unpackedRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath,
      platform: 'linux',
      homeDir,
      linuxSystemBin: join(scratch, 'does-not-exist'),
    });
    const userBin = join(homeDir, '.local', 'bin', 'ziegel');
    expect(unpackedRes.installed).toEqual([userBin]);
    expect(await readlink(userBin)).toBe(shimPath);
  });

  test('on macOS, skips auto-symlinking when launched from /Volumes/ or AppTranslocation', async () => {
    const homeDir = join(scratch, 'home');
    const systemDir = join(scratch, 'opt-homebrew-bin');
    await mkdir(systemDir, { recursive: true });

    const dmgRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: '/Volumes/Ziegel 0.1.0/Ziegel.app/Contents/Resources',
      platform: 'darwin',
      homeDir,
      systemBinDirs: [systemDir],
    });
    expect(dmgRes.installed).toEqual([]);
    expect(dmgRes.skipped).toEqual([
      {
        path: '/Volumes/Ziegel 0.1.0/Ziegel.app/Contents/Resources',
        reason: 'ephemeral-volume',
      },
    ]);

    const translocatedRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath:
        '/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/Ziegel.app/Contents/Resources',
      platform: 'darwin',
      homeDir,
      systemBinDirs: [systemDir],
    });
    expect(translocatedRes.installed).toEqual([]);
    expect(translocatedRes.skipped).toEqual([
      {
        path: '/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/Ziegel.app/Contents/Resources',
        reason: 'app-translocation',
      },
    ]);

    // Also skips when execPath is translocated even if resourcesPath looks normal.
    const normalResources = join(
      scratch,
      'Applications',
      'Ziegel.app',
      'Contents',
      'Resources',
    );
    await mkdir(join(normalResources, 'bin'), { recursive: true });
    await writeFile(join(normalResources, 'bin', 'ziegel'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    const execTranslocated = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: normalResources,
      execPath:
        '/private/var/folders/xx/yy/T/AppTranslocation/ABCD/d/Ziegel.app/Contents/MacOS/Ziegel',
      platform: 'darwin',
      homeDir,
      systemBinDirs: [systemDir],
    });
    expect(execTranslocated.installed).toEqual([]);
    expect(execTranslocated.skipped).toEqual([
      { path: normalResources, reason: 'app-translocation' },
    ]);

    // Normal /Applications-style install still installs cleanly.
    const normalRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath: normalResources,
      execPath: join(
        scratch,
        'Applications',
        'Ziegel.app',
        'Contents',
        'MacOS',
        'Ziegel',
      ),
      platform: 'darwin',
      homeDir,
      systemBinDirs: [systemDir],
    });
    expect(normalRes.installed).toEqual([
      join(homeDir, '.local', 'bin', 'ziegel'),
      join(systemDir, 'ziegel'),
    ]);
  });

  test('on Linux .deb removes stale managed AppImage shim in ~/.local/bin but preserves unmanaged files', async () => {
    const homeDir = join(scratch, 'home');
    const userBinDir = join(homeDir, '.local', 'bin');
    const userBin = join(userBinDir, 'ziegel');
    await mkdir(userBinDir, { recursive: true });

    const resourcesPath = join(scratch, 'opt/Ziegel/resources');
    const shimPath = join(resourcesPath, 'bin', 'ziegel');
    await mkdir(join(resourcesPath, 'bin'), { recursive: true });
    await writeFile(shimPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const fakeDebBin = join(scratch, 'usr-bin-ziegel');
    await writeFile(fakeDebBin, '#!/bin/sh\n', { mode: 0o755 });

    // Seed a managed AppImage shim that would shadow /usr/bin/ziegel.
    await writeFile(
      userBin,
      buildAppImageCliShim('/home/user/Ziegel-0.1.0.AppImage'),
      { mode: 0o755 },
    );

    const debRes = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath,
      platform: 'linux',
      homeDir,
      linuxSystemBin: fakeDebBin,
    });
    expect(debRes.installed).toEqual([fakeDebBin]);
    expect(debRes.removed).toEqual([userBin]);
    await expect(lstat(userBin)).rejects.toThrow();

    // Unmanaged user file in ~/.local/bin/ziegel must never be removed.
    await writeFile(userBin, '#!/bin/sh\necho custom-user-script\n', {
      mode: 0o755,
    });
    const debResUnmanaged = await ensureBundledCliOnPath({
      isPackaged: true,
      resourcesPath,
      platform: 'linux',
      homeDir,
      linuxSystemBin: fakeDebBin,
    });
    expect(debResUnmanaged.installed).toEqual([fakeDebBin]);
    expect(debResUnmanaged.removed).toEqual([]);
    expect(await readFile(userBin, 'utf8')).toContain('custom-user-script');
  });

  test('buildAppImageCliShim quotes paths safely and forwards GUI deep links', () => {
    const shim = buildAppImageCliShim('/home/user/My Apps/Ziegel.AppImage');
    expect(shim).toContain("APPIMAGE_BIN='/home/user/My Apps/Ziegel.AppImage'");
    expect(shim).toContain('ziegel://*)');
    expect(shim).toContain('--gui)');
  });

  test('bundled POSIX shim resolves symlinks and runs bundled CLI via ELECTRON_RUN_AS_NODE', async () => {
    if (process.platform === 'win32') return;
    const electronBin = requireFromDesktop('electron') as string;
    const appDir = join(scratch, 'mock app with spaces');
    const resourcesDir = join(appDir, 'resources');
    const binDir = join(resourcesDir, 'bin');
    const unpackedCliDir = join(resourcesDir, 'app', 'out', 'main');
    await mkdir(binDir, { recursive: true });
    await mkdir(unpackedCliDir, { recursive: true });

    await symlink(electronBin, join(appDir, 'ziegel'));
    const copiedShim = join(binDir, 'ziegel');
    await copyFile(join(desktopRoot, 'build', 'bin', 'ziegel'), copiedShim);
    await chmod(copiedShim, 0o755);
    await writeFile(
      join(unpackedCliDir, 'cli.js'),
      'process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2), runAsNode: process.env.ELECTRON_RUN_AS_NODE }) + "\\n");\n',
    );

    const pathLink = join(scratch, 'path-bin', 'ziegel');
    await mkdir(join(scratch, 'path-bin'), { recursive: true });
    await symlink(copiedShim, pathLink);

    const output = execFileSync(
      pathLink,
      ['status', '--json', '--workspace', '/tmp/a b'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual({
      ok: true,
      argv: ['status', '--json', '--workspace', '/tmp/a b'],
      runAsNode: '1',
    });
  });
});
