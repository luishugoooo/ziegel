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
  NOSCO_ALL_MODELS,
  NOSCO_HEADER_MODELS,
  NoscoService,
} from '../src/main/nosco-service';
import { SettingsStore } from '../src/main/settings-store';
import {
  DEFAULT_TOOLCHAIN_MANIFEST,
  NOSCO_MODELS_VERSION,
  NOSCO_VERSION,
  ToolchainManager,
  type ToolchainManifest,
  validateExtractedTree,
} from '../src/main/toolchain-manager';
import type { ToolchainProgressEvent } from '../src/shared/ipc';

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
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('${versionLabel}');
else console.log(JSON.stringify({ ok: true, args }));
`;
}

async function createFullNoscoModelsArchive() {
  const files: Record<string, string> = {
    'lexicon.glex': 'lexicon',
    LICENSE: 'Apache-2.0',
    NOTICE: 'GROBID 0.9.1 notice',
  };
  for (const slug of NOSCO_ALL_MODELS) {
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

describe('ToolchainManager', () => {
  test('pins all supported platform assets and valid SHA-256 digests in the default manifest', () => {
    const platforms = [
      'darwin/arm64',
      'darwin/x64',
      'linux/x64',
      'linux/arm64',
      'win32/x64',
      'win32/arm64',
    ];
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoVersion).toBe('v0.2.4');
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModelsVersion).toBe('grobid-0.9.1');
    for (const key of platforms) {
      const noscoAsset = DEFAULT_TOOLCHAIN_MANIFEST.nosco[key];
      expect(noscoAsset).toBeDefined();
      expect(noscoAsset.url).toStartWith(
        `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/`,
      );
      expect(noscoAsset.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModels.url).toBe(
      `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/nosco-models-${NOSCO_MODELS_VERSION}.tar.gz`,
    );
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModels.sha256).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  test('rejects SHA-256 mismatch and removes temporary staging files', async () => {
    const noscoArchive = await createTarGz('nosco-bad', {
      nosco: makeFakeNoscoScript('nosco 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    const manifest: ToolchainManifest = {
      ...DEFAULT_TOOLCHAIN_MANIFEST,
      nosco: {
        [key]: {
          filename: 'nosco-bad.tar.gz',
          url: 'https://example.test/nosco-bad.tar.gz',
          sha256: '0'.repeat(64),
          format: 'tar.gz',
        },
      },
    };
    const events: ToolchainProgressEvent[] = [];
    const manager = new ToolchainManager(userDataDir, {
      manifest,
      onProgress: (event) => events.push(event),
      fetchImpl: (async () =>
        streamedResponse(noscoArchive.bytes)) as typeof fetch,
    });

    await expect(manager.install('nosco')).rejects.toThrow(
      /SHA-256 checksum mismatch/,
    );
    expect(await manager.getInstalledNoscoBinary()).toBeUndefined();
    expect(await readdir(manager.getToolsDir())).toEqual([]);
    expect(events.at(-1)).toMatchObject({ tool: 'nosco', stage: 'error' });
  });

  test('updates existing managed Nosco and resumes a partial update', async () => {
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
    const manifest: ToolchainManifest = {
      ...DEFAULT_TOOLCHAIN_MANIFEST,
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
    const manager = new ToolchainManager(userDataDir, {
      manifest,
      fetchImpl: (async (url: string | URL | Request) => {
        const target = String(url);
        requests.push(target);
        if (target.endsWith('nosco-test.tar.gz')) {
          return streamedResponse(noscoBinArchive.bytes);
        }
        if (failModelsOnce) {
          failModelsOnce = false;
          return new Response('boom', { status: 503 });
        }
        return streamedResponse(noscoModelsArchive.bytes);
      }) as typeof fetch,
    });

    expect(await manager.updateInstalledNosco()).toBe(false);
    expect(requests).toEqual([]);

    const previousDir = join(manager.getToolsDir(), 'nosco', 'v0.2.0');
    const previousBinary = join(
      previousDir,
      basename(manager.getNoscoBinaryPath()),
    );
    await mkdir(previousDir, { recursive: true });
    await writeFile(previousBinary, makeFakeNoscoScript('nosco 0.2.0'));
    expect(await manager.getInstalledNoscoBinary()).toBe(previousBinary);

    // The update installs the binary, then fails on the models download.
    await expect(manager.updateInstalledNosco()).rejects.toThrow(/HTTP 503/);
    expect(await manager.getInstalledNoscoBinary()).toBe(
      manager.getNoscoBinaryPath(),
    );
    expect(await manager.getInstalledNoscoModelsDir()).toBeUndefined();
    expect(requests).toEqual([
      'https://example.test/nosco-test.tar.gz',
      'https://example.test/nosco-models.tar.gz',
    ]);

    // Second attempt skips already-verified binary and only downloads models
    expect(await manager.updateInstalledNosco()).toBe(true);
    expect(await manager.updateInstalledNosco()).toBe(false);
    expect(requests).toEqual([
      'https://example.test/nosco-test.tar.gz',
      'https://example.test/nosco-models.tar.gz',
      'https://example.test/nosco-models.tar.gz',
    ]);
    expect(await manager.getInstalledNoscoBinary()).toBe(
      manager.getNoscoBinaryPath(),
    );
    expect(await manager.getInstalledNoscoModelsDir()).toBe(
      manager.getNoscoModelsDir(),
    );
    expect(await readFile(join(manager.getNoscoDir(), 'NOTICE'), 'utf8')).toBe(
      'Nosco notice',
    );
    expect(
      await readFile(join(manager.getNoscoModelsDir(), 'NOTICE'), 'utf8'),
    ).toBe('GROBID 0.9.1 notice');

    expect(await readFile(join(manager.getNoscoDir(), 'LICENSE'), 'utf8')).toBe(
      'Apache-2.0',
    );
    if (process.platform !== 'win32') {
      expect((await stat(manager.getNoscoBinaryPath())).mode & 0o111).toBe(
        0o111,
      );
    }
    expect(await readdir(manager.getToolsDir())).toEqual(['nosco']);

    await manager.uninstall('nosco');
    expect(await readdir(manager.getToolsDir())).toEqual([]);
    expect(await manager.getInstalledNoscoBinary()).toBeUndefined();
    expect(await manager.getInstalledNoscoModelsDir()).toBeUndefined();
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

    const managerMissing = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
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
    await expect(managerMissing.install('nosco')).rejects.toThrow(
      /missing from archive/,
    );
    expect(await managerMissing.getInstalledNoscoBinary()).toBeUndefined();

    const managerSymlink = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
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
    await expect(managerSymlink.install('nosco')).rejects.toThrow(
      /symbolic link/i,
    );
    expect(await managerSymlink.getInstalledNoscoBinary()).toBeUndefined();
  });

  test('deduplicates concurrent installs of the same tool and reports unsupported platforms clearly', async () => {
    const noscoArchive = await createTarGz('nosco-concurrent', {
      nosco: makeFakeNoscoScript('nosco 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    const modelsArchive = await createFullNoscoModelsArchive();
    let fetchCount = 0;
    const manager = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
        nosco: {
          [key]: {
            filename: 'nosco-concurrent.tar.gz',
            url: 'https://example.test/nosco-concurrent.tar.gz',
            sha256: noscoArchive.digest,
            format: 'tar.gz',
          },
        },
        noscoModels: {
          ...DEFAULT_TOOLCHAIN_MANIFEST.noscoModels,
          sha256: modelsArchive.digest,
        },
      },
      fetchImpl: (async (url: string) => {
        if (url.endsWith(DEFAULT_TOOLCHAIN_MANIFEST.noscoModels.filename))
          return streamedResponse(modelsArchive.bytes);
        fetchCount++;
        return streamedResponse(noscoArchive.bytes, 128, 10);
      }) as typeof fetch,
    });

    await Promise.all([manager.install('nosco'), manager.install('nosco')]);
    expect(fetchCount).toBe(1);

    const unsupported = new ToolchainManager(userDataDir, {
      platform: 'freebsd',
      arch: 'x64',
    });
    await expect(unsupported.install('nosco')).rejects.toThrow(
      /not supported on freebsd\/x64/,
    );
  });
});

describe('Discovery precedence with Ziegel-managed toolchains', () => {
  test('NoscoService prefers explicit settings and system PATH/models, falls back to Ziegel-managed, and upgrades header-only models to managed full models', async () => {
    const fakeHome = join(scratch, 'home');
    await mkdir(fakeHome, { recursive: true });

    const managedBinDir = join(userDataDir, 'tools', 'nosco', NOSCO_VERSION);
    const managedBinary = join(managedBinDir, 'nosco');
    await mkdir(managedBinDir, { recursive: true });
    await writeFile(
      managedBinary,
      makeFakeNoscoScript('nosco 0.1.0 (managed)'),
      { mode: 0o755 },
    );

    const managedModelsDir = join(
      userDataDir,
      'tools',
      'nosco',
      'models',
      NOSCO_MODELS_VERSION,
    );
    await mkdir(managedModelsDir, { recursive: true });
    await writeFile(join(managedModelsDir, 'lexicon.glex'), '');
    for (const slug of NOSCO_ALL_MODELS) {
      await writeFile(join(managedModelsDir, `${slug}.gcrf`), '');
    }

    const settings = new SettingsStore(userDataDir);

    // 1. No system nosco -> uses Ziegel-managed binary & models
    const managedNosco = new NoscoService({
      getSettings: () => settings.get(),
      getManagedBinary: () => managedBinary,
      getManagedModelsDir: () => managedModelsDir,
      homeDir: fakeHome,
      env: { ...process.env, PATH: '' },
    });
    expect(await managedNosco.checkAvailability()).toMatchObject({
      available: true,
      binaryFound: true,
      modelsFound: true,
      modelMode: 'full',
      version: 'nosco 0.1.0 (managed)',
      binaryPath: managedBinary,
      modelsPath: managedModelsDir,
      managed: true,
      managedBinary: true,
      managedModels: true,
    });

    // 2. System PATH nosco + header-only local models -> system binary + Ziegel-managed full models
    const sysBinDir = join(scratch, 'sysnosco');
    await mkdir(sysBinDir, { recursive: true });
    await writeFile(
      join(sysBinDir, 'nosco'),
      makeFakeNoscoScript('nosco 0.1.0 (system)'),
      { mode: 0o755 },
    );
    const headerOnlyDir = join(fakeHome, '.local', 'share', 'nosco', 'models');
    await mkdir(headerOnlyDir, { recursive: true });
    await writeFile(join(headerOnlyDir, 'lexicon.glex'), '');
    for (const slug of NOSCO_HEADER_MODELS) {
      await writeFile(join(headerOnlyDir, `${slug}.gcrf`), '');
    }

    const hybridNosco = new NoscoService({
      getSettings: () => settings.get(),
      getManagedBinary: () => managedBinary,
      getManagedModelsDir: () => managedModelsDir,
      homeDir: fakeHome,
      env: { ...process.env, PATH: sysBinDir },
    });
    expect(await hybridNosco.checkAvailability()).toMatchObject({
      available: true,
      version: 'nosco 0.1.0 (system)',
      binaryPath: 'nosco',
      modelsPath: managedModelsDir,
      modelMode: 'full',
      managed: true,
      managedBinary: false,
      managedModels: true,
    });

    // 3. Explicit user settings take precedence over managed
    const customBinary = join(scratch, 'custom-nosco');
    await writeFile(customBinary, makeFakeNoscoScript('nosco 0.9.9 (custom)'), {
      mode: 0o755,
    });
    await settings.update({
      noscoBinaryPath: customBinary,
      noscoModelsPath: headerOnlyDir,
    });
    expect(await managedNosco.checkAvailability()).toMatchObject({
      available: true,
      version: 'nosco 0.9.9 (custom)',
      binaryPath: customBinary,
      modelsPath: headerOnlyDir,
      modelMode: 'header',
      managed: false,
      managedBinary: false,
      managedModels: false,
    });
  });
});

test('embedding assets are pinned and independently verified on retry', async () => {
  const defaults = DEFAULT_TOOLCHAIN_MANIFEST;
  expect(Object.keys(defaults.embeddingsRuntime).sort()).toEqual([
    'darwin/arm64',
    'linux/x64',
  ]);
  expect(defaults.embeddingsRuntime['darwin/arm64'].sha256).toBe(
    '03278e8ea62d83d89c9be49f7058d4dbc8a73948a94b77ef6f489e246cba2ae0',
  );
  expect(defaults.embeddingsRuntime['linux/x64'].sha256).toBe(
    '372088458e55305e10989066b6f8f82541e96e4278539091b5a67f2223c4bbaf',
  );
  expect(defaults.embeddingsModel.sha256).toBe(
    '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
  );
  const archive = await createTarGz(
    'runtime',
    { 'llama-server': 'server', 'lib.so.1': 'lib' },
    (dir) => symlink('lib.so.1', join(dir, 'lib.so')),
  );
  const model = Buffer.from('GGUF fixture');
  let corrupt = true;
  let archives = 0;
  const manager = new ToolchainManager(userDataDir, {
    platform: 'linux',
    arch: 'x64',
    manifest: {
      ...defaults,
      embeddingsRuntime: {
        'linux/x64': {
          ...defaults.embeddingsRuntime['linux/x64'],
          sha256: archive.digest,
        },
      },
      embeddingsModel: { ...defaults.embeddingsModel, sha256: sha256(model) },
    },
    fetchImpl: (async (url) => {
      if (String(url).endsWith('.gguf'))
        return streamedResponse(corrupt ? Buffer.from('bad') : model);
      archives++;
      return streamedResponse(archive.bytes);
    }) as typeof fetch,
  });
  await expect(manager.install('embeddings')).rejects.toThrow(
    'checksum mismatch',
  );
  expect(await manager.getInstalledEmbeddingsModel()).toBeUndefined();
  corrupt = false;
  await manager.install('embeddings');
  expect(archives).toBe(1);
  expect(await readFile(manager.getEmbeddingsModelPath())).toEqual(model);
  await manager.uninstall('embeddings');
  expect(await manager.getInstalledEmbeddingsServerBinary()).toBeUndefined();
  expect(await manager.getInstalledEmbeddingsModel()).toBeUndefined();
});
test('internal symlinks must resolve to a file in the install root', async () => {
  const root = join(scratch, 'links');
  await mkdir(root);
  await writeFile(join(scratch, 'outside'), 'x');
  for (const target of [
    '../outside',
    join(scratch, 'outside'),
    '.',
    'missing',
  ]) {
    const link = join(root, 'lib.so');
    await symlink(target, link);
    await expect(
      validateExtractedTree(root, { allowInternalSymlinks: true }),
    ).rejects.toThrow();
    await rm(link);
  }
});
