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
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  NOSCO_ALL_MODELS,
  NOSCO_HEADER_MODELS,
  NoscoService,
} from '../src/main/nosco-service';
import { ProjectManager } from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import {
  DEFAULT_TOOLCHAIN_MANIFEST,
  NOSCO_MODELS_VERSION,
  NOSCO_VERSION,
  ToolchainManager,
  type ToolchainManifest,
  TYPST_VERSION,
} from '../src/main/toolchain-manager';
import { TypstService } from '../src/main/typst-service';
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

function makeFakeTypstScript(versionLabel: string): string {
  return `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('${versionLabel}');
} else if (args[0] === 'compile') {
  const output = args[args.length - 1].replace('{p}', '1');
  writeFileSync(output, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>');
}
`;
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
  scratch = await mkdtemp(join(tmpdir(), 'maple-toolchain-test-'));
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
    expect(DEFAULT_TOOLCHAIN_MANIFEST.typstVersion).toBe('v0.15.1');
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoVersion).toBe('v0.1.0');
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModelsVersion).toBe('grobid-0.9.1');
    for (const key of platforms) {
      const typstAsset = DEFAULT_TOOLCHAIN_MANIFEST.typst[key];
      const noscoAsset = DEFAULT_TOOLCHAIN_MANIFEST.nosco[key];
      expect(typstAsset).toBeDefined();
      expect(noscoAsset).toBeDefined();
      expect(typstAsset.url).toStartWith(
        `https://github.com/typst/typst/releases/download/${TYPST_VERSION}/`,
      );
      expect(noscoAsset.url).toStartWith(
        `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/`,
      );
      expect(typstAsset.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(noscoAsset.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModels.url).toBe(
      `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}/nosco-models-${NOSCO_MODELS_VERSION}.tar.gz`,
    );
    expect(DEFAULT_TOOLCHAIN_MANIFEST.noscoModels.sha256).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  test('verifies SHA-256, extracts typst archive, preserves legal notices, sets executable mode, and cleans up on uninstall', async () => {
    const typstArchive = await createTarGz('typst-x86_64-unknown-linux-musl', {
      typst: makeFakeTypstScript('typst 0.15.1 (managed)'),
      LICENSE: 'Apache-2.0',
      NOTICE: 'Typst notices',
    });
    const key = `${process.platform}/${process.arch}`;
    const manifest: ToolchainManifest = {
      ...DEFAULT_TOOLCHAIN_MANIFEST,
      typst: {
        [key]: {
          filename: 'typst-test.tar.gz',
          url: 'https://example.test/typst-test.tar.gz',
          sha256: typstArchive.digest,
          format: 'tar.gz',
        },
      },
    };
    const events: ToolchainProgressEvent[] = [];
    const manager = new ToolchainManager(userDataDir, {
      manifest,
      onProgress: (event) => events.push(event),
      fetchImpl: (async (url: string | URL | Request) => {
        expect(String(url)).toBe('https://example.test/typst-test.tar.gz');
        return streamedResponse(typstArchive.bytes, 256);
      }) as typeof fetch,
    });

    await manager.install('typst');

    const installedBinary = await manager.getInstalledTypstBinary();
    expect(installedBinary).toBe(manager.getTypstBinaryPath());
    expect(installedBinary).toBe(
      join(
        userDataDir,
        'tools',
        'typst',
        TYPST_VERSION,
        process.platform === 'win32' ? 'typst.exe' : 'typst',
      ),
    );
    expect(await readFile(join(manager.getTypstDir(), 'LICENSE'), 'utf8')).toBe(
      'Apache-2.0',
    );
    expect(await readFile(join(manager.getTypstDir(), 'NOTICE'), 'utf8')).toBe(
      'Typst notices',
    );
    if (process.platform !== 'win32') {
      const info = await stat(manager.getTypstBinaryPath());
      expect(info.mode & 0o111).toBe(0o111);
    }

    // Verify progress event sequence
    const stages = events.map((event) => event.stage);
    expect(stages[0]).toBe('downloading');
    expect(stages).toContain('verifying');
    expect(stages).toContain('extracting');
    expect(stages.at(-1)).toBe('done');
    const finalDownload = [...events]
      .reverse()
      .find((event) => event.stage === 'downloading');
    expect(finalDownload?.receivedBytes).toBe(typstArchive.bytes.byteLength);
    expect(finalDownload?.totalBytes).toBe(typstArchive.bytes.byteLength);

    // No staging leftovers
    expect(await readdir(manager.getToolsDir())).toEqual(['typst']);

    // Uninstall removes everything cleanly
    await manager.uninstall('typst');
    expect(await manager.getInstalledTypstBinary()).toBeUndefined();
    expect(await readdir(manager.getToolsDir())).toEqual([]);
  });

  test('rejects SHA-256 mismatch and removes temporary staging files', async () => {
    const typstArchive = await createTarGz('typst-bad', {
      typst: makeFakeTypstScript('typst 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    const manifest: ToolchainManifest = {
      ...DEFAULT_TOOLCHAIN_MANIFEST,
      typst: {
        [key]: {
          filename: 'typst-bad.tar.gz',
          url: 'https://example.test/typst-bad.tar.gz',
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
        streamedResponse(typstArchive.bytes)) as typeof fetch,
    });

    await expect(manager.install('typst')).rejects.toThrow(
      /SHA-256 checksum mismatch/,
    );
    expect(await manager.getInstalledTypstBinary()).toBeUndefined();
    expect(await readdir(manager.getToolsDir())).toEqual([]);
    expect(events.at(-1)).toMatchObject({ tool: 'typst', stage: 'error' });
  });

  test('installs Nosco binary and full GROBID 0.9.1 models in one call and skips already-verified parts on retry', async () => {
    const noscoBinArchive = await createTarGz(
      'nosco-x86_64-unknown-linux-musl',
      {
        nosco: makeFakeNoscoScript('nosco 0.1.0'),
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

    // First attempt installs binary, then fails on models download
    await expect(manager.install('nosco')).rejects.toThrow(/HTTP 503/);
    expect(await manager.getInstalledNoscoBinary()).toBe(
      manager.getNoscoBinaryPath(),
    );
    expect(await manager.getInstalledNoscoModelsDir()).toBeUndefined();
    expect(requests).toEqual([
      'https://example.test/nosco-test.tar.gz',
      'https://example.test/nosco-models.tar.gz',
    ]);

    // Second attempt skips already-verified binary and only downloads models
    await manager.install('nosco');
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

    await manager.uninstall('nosco');
    expect(await manager.getInstalledNoscoBinary()).toBeUndefined();
    expect(await manager.getInstalledNoscoModelsDir()).toBeUndefined();
  });

  test('rejects archives missing expected files or containing symbolic links', async () => {
    const missingBinArchive = await createTarGz('typst-empty', {
      LICENSE: 'Apache-2.0',
    });
    const symlinkArchive = await createTarGz(
      'typst-symlink',
      { typst: makeFakeTypstScript('typst 0.15.1') },
      async (folder) => {
        await symlink('/etc/passwd', join(folder, 'evil-link'));
      },
    );
    const key = `${process.platform}/${process.arch}`;

    const managerMissing = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
        typst: {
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
    await expect(managerMissing.install('typst')).rejects.toThrow(
      /missing from archive/,
    );
    expect(await managerMissing.getInstalledTypstBinary()).toBeUndefined();

    const managerSymlink = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
        typst: {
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
    await expect(managerSymlink.install('typst')).rejects.toThrow(
      /symbolic link/i,
    );
    expect(await managerSymlink.getInstalledTypstBinary()).toBeUndefined();
  });

  test('deduplicates concurrent installs of the same tool and reports unsupported platforms clearly', async () => {
    const typstArchive = await createTarGz('typst-concurrent', {
      typst: makeFakeTypstScript('typst 0.15.1'),
    });
    const key = `${process.platform}/${process.arch}`;
    let fetchCount = 0;
    const manager = new ToolchainManager(userDataDir, {
      manifest: {
        ...DEFAULT_TOOLCHAIN_MANIFEST,
        typst: {
          [key]: {
            filename: 'typst-concurrent.tar.gz',
            url: 'https://example.test/typst-concurrent.tar.gz',
            sha256: typstArchive.digest,
            format: 'tar.gz',
          },
        },
      },
      fetchImpl: (async () => {
        fetchCount++;
        return streamedResponse(typstArchive.bytes, 128, 10);
      }) as typeof fetch,
    });

    await Promise.all([manager.install('typst'), manager.install('typst')]);
    expect(fetchCount).toBe(1);

    const unsupported = new ToolchainManager(userDataDir, {
      platform: 'freebsd',
      arch: 'x64',
    });
    await expect(unsupported.install('typst')).rejects.toThrow(
      /not supported on freebsd\/x64/,
    );
    await expect(unsupported.install('nosco')).rejects.toThrow(
      /not supported on freebsd\/x64/,
    );
  });
});

describe('Discovery precedence with Maple-managed toolchains', () => {
  test('TypstService prefers explicit binary, then system PATH, then Maple-managed fallback', async () => {
    const projectRoot = join(scratch, 'project');
    const projects = new ProjectManager({
      registryDir: join(scratch, 'registry'),
    });
    await projects.createProject(projectRoot, 'Paper');

    const managedDir = join(userDataDir, 'tools', 'typst', TYPST_VERSION);
    const managedBinary = join(managedDir, 'typst');
    await mkdir(managedDir, { recursive: true });
    await writeFile(
      managedBinary,
      makeFakeTypstScript('typst 0.15.1 (managed)'),
      { mode: 0o755 },
    );

    const systemBinDir = join(scratch, 'sysbin');
    await mkdir(systemBinDir, { recursive: true });
    const systemBinary = join(systemBinDir, 'typst');
    await writeFile(
      systemBinary,
      makeFakeTypstScript('typst 0.14.0 (system)'),
      {
        mode: 0o755,
      },
    );

    const explicitBinary = join(scratch, 'explicit-typst');
    await writeFile(
      explicitBinary,
      makeFakeTypstScript('typst 0.13.0 (explicit)'),
      { mode: 0o755 },
    );

    // 1. Explicit constructor override beats system PATH and managed
    const explicitService = new TypstService(
      () => projects.getActivePath(),
      explicitBinary,
      {
        getManagedBinary: () => managedBinary,
        env: { ...process.env, PATH: systemBinDir },
      },
    );
    expect(await explicitService.checkAvailability()).toMatchObject({
      available: true,
      version: 'typst 0.13.0 (explicit)',
      binaryPath: explicitBinary,
      managed: false,
    });

    // 2. System PATH beats Maple-managed
    const pathService = new TypstService(
      () => projects.getActivePath(),
      'typst',
      {
        getManagedBinary: () => managedBinary,
        env: { ...process.env, PATH: systemBinDir },
      },
    );
    expect(await pathService.checkAvailability()).toMatchObject({
      available: true,
      version: 'typst 0.14.0 (system)',
      binaryPath: 'typst',
      managed: false,
    });

    // 3. Falls back to Maple-managed when typst is absent from PATH and compiles successfully
    const managedService = new TypstService(
      () => projects.getActivePath(),
      'typst',
      {
        getManagedBinary: () => managedBinary,
        env: { ...process.env, PATH: '' },
      },
    );
    expect(await managedService.checkAvailability()).toMatchObject({
      available: true,
      version: 'typst 0.15.1 (managed)',
      binaryPath: managedBinary,
      managed: true,
    });
    const compiled = await managedService.compile('typst/main.typ');
    expect(compiled.success).toBe(true);
    expect(compiled.pages).toHaveLength(1);
    expect(compiled.pages[0]).toContain('<svg');
  });

  test('NoscoService prefers explicit settings and system PATH/models, falls back to Maple-managed, and upgrades header-only models to managed full models', async () => {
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

    // 1. No system nosco -> uses Maple-managed binary & models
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

    // 2. System PATH nosco + header-only local models -> system binary + Maple-managed full models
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
