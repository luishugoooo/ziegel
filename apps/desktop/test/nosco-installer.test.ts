import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_NOSCO_MANIFEST,
  NOSCO_MODELS_VERSION,
  NOSCO_VERSION,
  NoscoInstaller,
  type NoscoManifest,
} from '../src/main/nosco-installer';
import { NoscoService } from '../src/main/nosco-service';
import { SettingsStore } from '../src/main/settings-store';
import type { NoscoInstallProgressEvent } from '../src/shared/ipc';

import { fakeNoscoCapabilities } from './fixtures/nosco-v2';

const exec = promisify(execFile);

let scratch: string;
let userDataDir: string;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function createTarGz(
  rootFolderName: string,
  files: Record<string, string>,
  extraSetup?: (folderPath: string) => Promise<void>,
): Promise<{ bytes: Uint8Array; digest: string }> {
  const workDir = await mkdtemp(join(scratch, 'fixture-'));
  const contentRoot = join(workDir, rootFolderName);
  await mkdir(contentRoot, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(contentRoot, relativePath);
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content);
  }
  if (extraSetup) await extraSetup(contentRoot);
  const archivePath = join(workDir, `${rootFolderName}.tar.gz`);
  await exec('tar', ['-czf', archivePath, '-C', workDir, rootFolderName]);
  const bytes = new Uint8Array(await readFile(archivePath));
  return { bytes, digest: sha256(bytes) };
}

function streamedResponse(
  bytes: Uint8Array,
  chunkSize = 1024,
  delayMs = 0,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        if (delayMs > 0) await Bun.sleep(delayMs);
        controller.enqueue(
          bytes.subarray(
            offset,
            Math.min(offset + chunkSize, bytes.byteLength),
          ),
        );
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-length': String(bytes.byteLength) },
  });
}

function makeFakeNoscoScript(versionLabel: string): string {
  return `#!${process.execPath}
import { existsSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
${fakeNoscoCapabilities(versionLabel)}
`;
}

async function createFullNoscoModelsArchive() {
  const files: Record<string, string> = {
    'lexicon.glex': 'lexicon',
    LICENSE: 'Apache-2.0',
    NOTICE: 'GROBID 0.9.1 notice',
  };
  for (const slug of ['header', 'fulltext']) {
    files[`${slug}.gcrf`] = `model:${slug}`;
  }
  return createTarGz('nosco-models-grobid-0.9.1', files);
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-toolchain-test-'));
  userDataDir = join(scratch, 'userData');
  await mkdir(userDataDir, { recursive: true });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('NoscoInstaller', () => {
  test('pins all supported platform assets and valid SHA-256 digests in the default manifest', () => {
    const platforms = [
      'darwin/arm64',
      'darwin/x64',
      'linux/x64',
      'linux/arm64',
      'win32/x64',
      'win32/arm64',
    ];
    expect(DEFAULT_NOSCO_MANIFEST.noscoVersion).toBe('v0.4.2');
    expect(DEFAULT_NOSCO_MANIFEST.noscoModelsVersion).toBe('grobid-0.9.1');
    for (const key of platforms) {
      const noscoAsset = DEFAULT_NOSCO_MANIFEST.nosco[key];
      expect(noscoAsset).toBeDefined();
      expect(noscoAsset.url).toStartWith(
        `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/`,
      );
      expect(noscoAsset.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(noscoAsset.sizeBytes).toBeGreaterThan(0);
    }
    expect(DEFAULT_NOSCO_MANIFEST.noscoModels.url).toBe(
      `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/nosco-models-${NOSCO_MODELS_VERSION}.tar.gz`,
    );
    expect(DEFAULT_NOSCO_MANIFEST.noscoModels.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(DEFAULT_NOSCO_MANIFEST.noscoModels.sizeBytes).toBeGreaterThan(0);
    const manager = new NoscoInstaller(userDataDir, {
      platform: 'linux',
      arch: 'x64',
    });
    expect(manager.getDownloadBytes()).toBe(3134963 + 9825580);
    expect(manager.getDownloadBytes({ modelsOnly: true })).toBe(9825580);
  });

  test('rejects SHA-256 mismatch and removes temporary staging files', async () => {
    const noscoArchive = await createTarGz('nosco-bad', {
      nosco: makeFakeNoscoScript('nosco 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    const manifest: NoscoManifest = {
      ...DEFAULT_NOSCO_MANIFEST,
      nosco: {
        [key]: {
          filename: 'nosco-bad.tar.gz',
          url: 'https://example.test/nosco-bad.tar.gz',
          sha256: '0'.repeat(64),
          format: 'tar.gz',
        },
      },
    };
    const events: NoscoInstallProgressEvent[] = [];
    const manager = new NoscoInstaller(userDataDir, {
      manifest,
      onProgress: (event) => events.push(event),
      fetchImpl: (async () =>
        streamedResponse(noscoArchive.bytes)) as typeof fetch,
    });

    await expect(manager.install()).rejects.toThrow(
      /SHA-256 checksum mismatch/,
    );
    expect(await manager.getInstalledBinary()).toBeUndefined();
    expect(await readdir(manager.getToolsDir())).toEqual([]);
    expect(events.at(-1)).toMatchObject({ stage: 'error' });
  });

  test('keeps the previous managed Nosco available until the upgrade is verified', async () => {
    const noscoBinArchive = await createTarGz(
      'nosco-x86_64-unknown-linux-musl',
      {
        nosco: makeFakeNoscoScript('nosco 0.2.1'),
        LICENSE: 'Apache-2.0',
        NOTICE: 'Nosco notice',
        'README.md': '# Nosco',
      },
    );
    const noscoModelsArchive = await createFullNoscoModelsArchive();
    const key = `${process.platform}/${process.arch}`;
    const manifest: NoscoManifest = {
      ...DEFAULT_NOSCO_MANIFEST,
      nosco: {
        [key]: {
          filename: 'nosco-test.tar.gz',
          url: 'https://example.test/nosco-test.tar.gz',
          sha256: noscoBinArchive.digest,
          format: 'tar.gz',
        },
      },
      noscoModels: {
        filename: 'nosco-models-grobid-0.9.1.tar.gz',
        url: 'https://example.test/nosco-models.tar.gz',
        sha256: noscoModelsArchive.digest,
        format: 'tar.gz',
      },
    };

    const requests: string[] = [];
    let failModelsOnce = true;
    const manager = new NoscoInstaller(userDataDir, {
      manifest,
      fetchImpl: (async (url: string | URL | Request) => {
        const target = String(url);
        requests.push(target);
        if (target.endsWith('nosco-test.tar.gz')) {
          return streamedResponse(noscoBinArchive.bytes);
        }
        expect(await nosco.checkAvailability()).toMatchObject({
          version: 'nosco 0.2.0',
          modelMode: 'full',
        });
        if (failModelsOnce) {
          failModelsOnce = false;
          return new Response('boom', { status: 503 });
        }
        return streamedResponse(noscoModelsArchive.bytes);
      }) as typeof fetch,
    });

    const previousDir = join(manager.getToolsDir(), 'nosco', 'v0.2.0');
    const previousBinary = join(previousDir, basename(manager.getBinaryPath()));
    await mkdir(previousDir, { recursive: true });
    await writeFile(previousBinary, makeFakeNoscoScript('nosco 0.2.0'), {
      mode: 0o755,
    });
    const models = manager.getModelsDir();
    await mkdir(models, { recursive: true });
    await writeFile(join(models, 'header.gcrf'), 'previous header');
    await writeFile(join(models, 'fulltext.gcrf'), 'previous fulltext');
    const nosco = new NoscoService({
      getSettings: () => ({ noscoSource: 'managed' }),
      managed: () => manager.getSelection(),
    });
    expect(await manager.getInstalledBinary()).toBeUndefined();
    expect(await nosco.checkAvailability()).toMatchObject({
      version: 'nosco 0.2.0',
      modelMode: 'full',
    });

    // The update installs the binary, then fails on the models download.
    await expect(manager.updateInstalled()).rejects.toThrow(/HTTP 503/);
    expect(await manager.getInstalledBinary()).toBe(manager.getBinaryPath());
    expect(await readFile(join(models, 'header.gcrf'), 'utf8')).toBe(
      'previous header',
    );
    expect(await nosco.checkAvailability()).toMatchObject({
      binaryPath: previousBinary,
      version: 'nosco 0.2.0',
      modelMode: 'full',
    });
    const restarted = new NoscoInstaller(userDataDir, { manifest });
    expect((await restarted.getSelection()).binary).toBe(previousBinary);
    expect(requests).toEqual([
      'https://example.test/nosco-test.tar.gz',
      'https://example.test/nosco-models.tar.gz',
    ]);

    // Second attempt skips already-verified binary and only downloads models
    expect(await manager.updateInstalled()).toBe(true);
    expect(await manager.updateInstalled()).toBe(false);
    expect(requests).toEqual([
      'https://example.test/nosco-test.tar.gz',
      'https://example.test/nosco-models.tar.gz',
      'https://example.test/nosco-models.tar.gz',
    ]);
    expect(await manager.getInstalledBinary()).toBe(manager.getBinaryPath());
    expect(await nosco.checkAvailability()).toMatchObject({
      binaryPath: manager.getBinaryPath(),
      version: 'nosco 0.2.1',
      modelMode: 'full',
    });
    expect(
      await Bun.file(join(manager.getModelsDir(), 'header.gcrf')).exists(),
    ).toBe(true);
    expect(await readFile(join(manager.getDir(), 'NOTICE'), 'utf8')).toBe(
      'Nosco notice',
    );
    expect(await readFile(join(manager.getModelsDir(), 'NOTICE'), 'utf8')).toBe(
      'GROBID 0.9.1 notice',
    );

    expect(await readFile(join(manager.getDir(), 'LICENSE'), 'utf8')).toBe(
      'Apache-2.0',
    );
    if (process.platform !== 'win32') {
      expect((await stat(manager.getBinaryPath())).mode & 0o111).toBe(0o111);
    }
    expect(await readdir(manager.getToolsDir())).toEqual(['nosco']);

    await manager.uninstall();
    expect(await readdir(manager.getToolsDir())).toEqual([]);
    expect(await manager.getInstalledBinary()).toBeUndefined();
    expect(await manager.updateInstalled()).toBe(false);
    expect(
      await Bun.file(join(manager.getModelsDir(), 'header.gcrf')).exists(),
    ).toBe(false);
  });

  test('skips the startup upgrade when Nosco has never been installed', async () => {
    const manager = new NoscoInstaller(userDataDir, {
      fetchImpl: (async () => {
        throw new Error('Unexpected download');
      }) as typeof fetch,
    });
    expect(await manager.updateInstalled()).toBe(false);
    expect(await readdir(userDataDir)).toEqual([]);
  });

  test('rejects archives missing expected files or containing symbolic links', async () => {
    const missingBinArchive = await createTarGz('nosco-empty', {
      LICENSE: 'Apache-2.0',
    });
    const symlinkArchive = await createTarGz(
      'nosco-symlink',
      { nosco: makeFakeNoscoScript('nosco 0.15.1') },
      async (folder) => {
        await symlink('/etc/passwd', join(folder, 'evil-link'));
      },
    );
    const key = `${process.platform}/${process.arch}`;

    const managerMissing = new NoscoInstaller(userDataDir, {
      manifest: {
        ...DEFAULT_NOSCO_MANIFEST,
        nosco: {
          [key]: {
            filename: 'missing.tar.gz',
            url: 'https://example.test/missing.tar.gz',
            sha256: missingBinArchive.digest,
            format: 'tar.gz',
          },
        },
      },
      fetchImpl: (async () =>
        streamedResponse(missingBinArchive.bytes)) as typeof fetch,
    });
    await expect(managerMissing.install()).rejects.toThrow(
      /missing from archive/,
    );
    expect(await managerMissing.getInstalledBinary()).toBeUndefined();

    const managerSymlink = new NoscoInstaller(userDataDir, {
      manifest: {
        ...DEFAULT_NOSCO_MANIFEST,
        nosco: {
          [key]: {
            filename: 'symlink.tar.gz',
            url: 'https://example.test/symlink.tar.gz',
            sha256: symlinkArchive.digest,
            format: 'tar.gz',
          },
        },
      },
      fetchImpl: (async () =>
        streamedResponse(symlinkArchive.bytes)) as typeof fetch,
    });
    await expect(managerSymlink.install()).rejects.toThrow(/symbolic link/i);
    expect(await managerSymlink.getInstalledBinary()).toBeUndefined();
  });

  test('deduplicates concurrent Nosco installs and reports unsupported platforms clearly', async () => {
    const noscoArchive = await createTarGz('nosco-concurrent', {
      nosco: makeFakeNoscoScript('nosco 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    const modelsArchive = await createFullNoscoModelsArchive();
    let fetchCount = 0;
    const manager = new NoscoInstaller(userDataDir, {
      manifest: {
        ...DEFAULT_NOSCO_MANIFEST,
        nosco: {
          [key]: {
            filename: 'nosco-concurrent.tar.gz',
            url: 'https://example.test/nosco-concurrent.tar.gz',
            sha256: noscoArchive.digest,
            format: 'tar.gz',
          },
        },
        noscoModels: {
          ...DEFAULT_NOSCO_MANIFEST.noscoModels,
          sha256: modelsArchive.digest,
        },
      },
      fetchImpl: (async (url: string) => {
        if (url.endsWith(DEFAULT_NOSCO_MANIFEST.noscoModels.filename))
          return streamedResponse(modelsArchive.bytes);
        fetchCount++;
        return streamedResponse(noscoArchive.bytes, 128, 10);
      }) as typeof fetch,
    });

    await Promise.all([manager.install(), manager.install()]);
    expect(fetchCount).toBe(1);

    const unsupported = new NoscoInstaller(userDataDir, {
      platform: 'freebsd',
      arch: 'x64',
    });
    await expect(unsupported.install()).rejects.toThrow(
      /not supported on freebsd\/x64/,
    );
  });

  test('detects models-only updates when the Nosco binary version is unchanged', async () => {
    const key = `${process.platform}/${process.arch}`;
    const noscoBinArchive = await createTarGz('nosco-same-bin', {
      nosco: makeFakeNoscoScript('nosco 0.4.2'),
    });
    const modelsV1 = await createTarGz('nosco-models-grobid-0.9.1', {
      'header.gcrf': 'header-v1',
      'fulltext.gcrf': 'fulltext-v1',
    });
    const modelsV2 = await createTarGz('nosco-models-grobid-0.9.2', {
      'header.gcrf': 'header-v2',
      'fulltext.gcrf': 'fulltext-v2',
    });

    const binAsset = {
      filename: 'nosco-same-bin.tar.gz',
      url: 'https://example.test/nosco-same-bin.tar.gz',
      sha256: noscoBinArchive.digest,
      format: 'tar.gz' as const,
    };

    const manifestV1: NoscoManifest = {
      noscoVersion: NOSCO_VERSION,
      noscoModelsVersion: 'grobid-0.9.1',
      nosco: { [key]: binAsset },
      noscoModels: {
        filename: 'nosco-models-grobid-0.9.1.tar.gz',
        url: 'https://example.test/nosco-models-v1.tar.gz',
        sha256: modelsV1.digest,
        format: 'tar.gz',
      },
    };
    const installerV1 = new NoscoInstaller(userDataDir, {
      manifest: manifestV1,
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes('models'))
          return streamedResponse(modelsV1.bytes);
        return streamedResponse(noscoBinArchive.bytes);
      }) as typeof fetch,
    });
    await installerV1.install();
    expect(await installerV1.updateInstalled()).toBe(false);

    // Upgrade manifest to models v2 with the exact same binary version.
    const requests: string[] = [];
    const manifestV2: NoscoManifest = {
      noscoVersion: NOSCO_VERSION,
      noscoModelsVersion: 'grobid-0.9.2',
      nosco: { [key]: binAsset },
      noscoModels: {
        filename: 'nosco-models-grobid-0.9.2.tar.gz',
        url: 'https://example.test/nosco-models-v2.tar.gz',
        sha256: modelsV2.digest,
        format: 'tar.gz',
      },
    };
    const installerV2 = new NoscoInstaller(userDataDir, {
      manifest: manifestV2,
      fetchImpl: (async (url: string | URL | Request) => {
        requests.push(String(url));
        return streamedResponse(modelsV2.bytes);
      }) as typeof fetch,
    });

    // While un-upgraded, selection keeps pointing at the existing models dir.
    expect((await installerV2.getSelection()).models).toBe(
      installerV1.getModelsDir(),
    );

    // updateInstalled detects the models-only change and downloads ONLY models.
    expect(await installerV2.updateInstalled()).toBe(true);
    expect(requests).toEqual(['https://example.test/nosco-models-v2.tar.gz']);
    expect((await installerV2.getSelection()).models).toBe(
      installerV2.getModelsDir(),
    );
    expect(
      await readFile(join(installerV2.getModelsDir(), 'header.gcrf'), 'utf8'),
    ).toBe('header-v2');
    expect(await installerV2.updateInstalled()).toBe(false);
  });

  test('aborts stalled fetch or stream downloads on timeout without wedging inFlight', async () => {
    const key = `${process.platform}/${process.arch}`;
    const noscoArchive = await createTarGz('nosco-timeout', {
      nosco: makeFakeNoscoScript('nosco 0.4.2'),
    });
    const modelsArchive = await createFullNoscoModelsArchive();
    const manifest: NoscoManifest = {
      ...DEFAULT_NOSCO_MANIFEST,
      nosco: {
        [key]: {
          filename: 'nosco-timeout.tar.gz',
          url: 'https://example.test/nosco-timeout.tar.gz',
          sha256: noscoArchive.digest,
          format: 'tar.gz',
        },
      },
      noscoModels: {
        filename: 'nosco-models.tar.gz',
        url: 'https://example.test/nosco-models.tar.gz',
        sha256: modelsArchive.digest,
        format: 'tar.gz',
      },
    };

    let attempt = 0;
    let sawAbortSignal = false;
    const manager = new NoscoInstaller(userDataDir, {
      manifest,
      connectTimeoutMs: 30,
      idleTimeoutMs: 30,
      downloadTimeoutMs: 200,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('models')) {
          return streamedResponse(modelsArchive.bytes);
        }
        attempt++;
        if (attempt === 1) {
          // Stall before response headers arrive.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              sawAbortSignal = true;
              reject(init.signal?.reason ?? new Error('aborted'));
            });
          });
        }
        if (attempt === 2) {
          // Return headers immediately, then stall mid-stream without closing.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
          });
          return new Response(stream, { status: 200 });
        }
        return streamedResponse(noscoArchive.bytes);
      }) as typeof fetch,
    });

    await expect(manager.install()).rejects.toThrow(/Timed out downloading/);
    expect(sawAbortSignal).toBe(true);

    // Second attempt stalls mid-stream and also rejects cleanly.
    await expect(manager.install()).rejects.toThrow(/Timed out downloading/);

    // Third attempt succeeds, proving inFlight was not wedged.
    await manager.install();
    expect(await manager.getInstalledBinary()).toBe(manager.getBinaryPath());
  });
});

test('Nosco keeps managed and external binaries and models independent', async () => {
  const noscoInstaller = new NoscoInstaller(userDataDir);
  const managed = await noscoInstaller.getSelection();
  const externalDir = join(scratch, 'external');
  const externalModels = join(scratch, 'external-models');
  await mkdir(externalDir);
  await mkdir(externalModels);
  await mkdir(noscoInstaller.getDir(), { recursive: true });
  await mkdir(managed.models, { recursive: true });
  await writeFile(managed.binary, makeFakeNoscoScript('managed'), {
    mode: 0o755,
  });
  await writeFile(join(externalDir, 'nosco'), makeFakeNoscoScript('external'), {
    mode: 0o755,
  });
  await writeFile(join(managed.models, 'header.gcrf'), '');
  await writeFile(join(managed.models, 'fulltext.gcrf'), '');
  await writeFile(join(externalModels, 'header.gcrf'), '');

  const settings = new SettingsStore(userDataDir);
  const nosco = new NoscoService({
    getSettings: () => settings.get(),
    managed,
    env: { ...process.env, PATH: externalDir, NOSCO_MODELS: externalModels },
  });
  expect(await nosco.checkAvailability()).toMatchObject({
    source: 'managed',
    binaryPath: managed.binary,
    modelsPath: managed.models,
    modelMode: 'full',
    version: 'managed',
  });
  await settings.update({ noscoSource: 'external' });
  expect(await nosco.checkAvailability()).toMatchObject({
    source: 'external',
    binaryPath: 'nosco',
    modelsPath: externalModels,
    modelMode: 'header',
    version: 'external',
  });
  await noscoInstaller.uninstall();
  expect(await nosco.checkAvailability()).toMatchObject({
    source: 'external',
    available: true,
  });
});
