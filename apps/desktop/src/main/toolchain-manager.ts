import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { ToolchainId, ToolchainProgressEvent } from '../shared/ipc';
import { detectNoscoModels, NOSCO_ALL_MODELS } from './nosco-service';
import { isMissing } from './project-files';

const exec = promisify(execFile);

export const NOSCO_VERSION = 'v0.2.4';
export const NOSCO_MODELS_VERSION = 'grobid-0.9.1';

const MARKER_FILE = '.ziegel-toolchain.json';

export type ArchiveFormat = 'tar.gz' | 'zip' | 'file';

export interface ToolchainAsset {
  sizeBytes?: number;
  filename: string;
  url: string;
  sha256: string;
  format: ArchiveFormat;
}

export interface ToolchainManifest {
  embeddingsRuntimeVersion: string;
  embeddingsModelId: string;
  embeddingsRuntime: Record<string, ToolchainAsset>;
  embeddingsModel: ToolchainAsset;
  noscoVersion: string;
  noscoModelsVersion: string;
  nosco: Record<string, ToolchainAsset>;
  noscoModels: ToolchainAsset;
}

export interface ToolchainManagerOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (event: ToolchainProgressEvent) => void;
  manifest?: ToolchainManifest;
}

interface VerificationMarker {
  version: string;
  asset: string;
  sha256: string;
}

const NOSCO_BASE_URL = `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}`;

function asset(
  baseUrl: string,
  filename: string,
  sha256: string,
  format: ArchiveFormat,
): ToolchainAsset {
  return {
    filename,
    url: `${baseUrl}/${filename}`,
    sha256,
    format,
  };
}

export const DEFAULT_TOOLCHAIN_MANIFEST: ToolchainManifest = {
  embeddingsRuntimeVersion: 'b12655',
  embeddingsModelId: 'embeddinggemma-2-Q8_0',
  embeddingsRuntime: {
    'darwin/arm64': {
      ...asset(
        'https://github.com/ggml-org/llama.cpp/releases/download/b12655',
        'llama-b12655-bin-macos-arm64.tar.gz',
        '03278e8ea62d83d89c9be49f7058d4dbc8a73948a94b77ef6f489e246cba2ae0',
        'tar.gz',
      ),
      sizeBytes: 16646909,
    },
    'linux/x64': {
      ...asset(
        'https://github.com/ggml-org/llama.cpp/releases/download/b12655',
        'llama-b12655-bin-ubuntu-x64.tar.gz',
        '372088458e55305e10989066b6f8f82541e96e4278539091b5a67f2223c4bbaf',
        'tar.gz',
      ),
      sizeBytes: 23296898,
    },
  },
  embeddingsModel: {
    ...asset(
      'https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/main',
      'embeddinggemma-2-Q8_0.gguf',
      '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
      'file',
    ),
    sizeBytes: 309855456,
  },
  noscoVersion: NOSCO_VERSION,
  noscoModelsVersion: NOSCO_MODELS_VERSION,
  nosco: {
    'darwin/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-apple-darwin.tar.gz',
      '6f86bfc4d61208a338139cc671ae6a5fa49113f08283df51a96a5e2f16c28609',
      'tar.gz',
    ),
    'darwin/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-apple-darwin.tar.gz',
      '8f5d8e95a45346b8291228ea749c2e7310ddb1896873d8975b9a625aa4ced41e',
      'tar.gz',
    ),
    'linux/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-unknown-linux-musl.tar.gz',
      'dc25cf95bbb2a2a04d185b9fd3d5a6c43e0d89f144b7120559862cf3487e3afb',
      'tar.gz',
    ),
    'linux/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-unknown-linux-musl.tar.gz',
      'b82855afcc8f89f2e8f1fa54250a03d8fb13bee91c29458520828fec5852a6a5',
      'tar.gz',
    ),
    'win32/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-pc-windows-msvc.zip',
      '5555182e9e5ff455cb45c8787b4869bc845e0ef75226443eb35115626dff56f0',
      'zip',
    ),
    'win32/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-pc-windows-msvc.zip',
      'b7cda50e4f6d847ad40d878c008082db7bd9b2b47f0e87ca7f97f79b1f41310a',
      'zip',
    ),
  },
  noscoModels: asset(
    NOSCO_BASE_URL,
    'nosco-models-grobid-0.9.1.tar.gz',
    '0307514f8495eebba73c30a50ee176d45df67fe58a719306adcc425a7452bd80',
    'tar.gz',
  ),
};

async function isRegularFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return Boolean(info?.isFile());
}

async function isDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return Boolean(info?.isDirectory());
}

function digestMatches(actualHex: string, expectedHex: string): boolean {
  const normalizedActual = actualHex.trim().toLowerCase();
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (
    !/^[a-f0-9]{64}$/.test(normalizedActual) ||
    !/^[a-f0-9]{64}$/.test(normalizedExpected)
  ) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(normalizedActual, 'hex'),
    Buffer.from(normalizedExpected, 'hex'),
  );
}

function validateArchiveEntryPath(entry: string) {
  const cleaned = entry.replace(/\r$/, '');
  if (!cleaned) return;
  if (
    cleaned.startsWith('/') ||
    cleaned.startsWith('\\') ||
    /^[A-Za-z]:/.test(cleaned) ||
    Array.from(cleaned).some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new Error(`Unsafe archive entry path: ${cleaned}`);
  }
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`Archive entry attempts path traversal: ${cleaned}`);
  }
}

export async function validateExtractedTree(
  rootDir: string,
  options: { allowInternalSymlinks?: boolean } = {},
) {
  const resolvedRoot = await realpath(rootDir);
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const entries = await readdir(current);
    for (const entry of entries) {
      const target = resolve(current, entry);
      if (!target.startsWith(`${resolvedRoot}${sep}`)) {
        throw new Error(`Extracted file escaped staging directory: ${entry}`);
      }
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        if (options.allowInternalSymlinks) {
          const link = await readlink(target);
          const destination = await realpath(target).catch(() => undefined);
          if (
            !win32.isAbsolute(link) &&
            !Array.from(link).some(
              (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
            ) &&
            destination?.startsWith(resolvedRoot + sep) &&
            (await isRegularFile(destination))
          )
            continue;
        }
        throw new Error(`Archive contains unsupported symbolic link: ${entry}`);
      }
      if (info.isDirectory()) {
        stack.push(target);
      } else if (!info.isFile()) {
        throw new Error(`Archive contains unsupported entry type: ${entry}`);
      }
    }
  }
}

async function unwrapSingleRootDirectory(extractDir: string): Promise<string> {
  const entries = await readdir(extractDir);
  if (entries.length === 1) {
    const candidate = join(extractDir, entries[0]);
    const info = await lstat(candidate);
    if (info.isDirectory()) return candidate;
  }
  return extractDir;
}

async function replaceDirectoryAtomically(sourceDir: string, finalDir: string) {
  await mkdir(dirname(finalDir), { recursive: true });
  let backupDir: string | undefined;
  const existing = await lstat(finalDir).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (existing) {
    backupDir = join(dirname(finalDir), `.ziegel-backup-${randomUUID()}`);
    await rename(finalDir, backupDir);
  }
  try {
    await rename(sourceDir, finalDir);
  } catch (error) {
    if (backupDir) {
      await rename(backupDir, finalDir).catch(() => undefined);
    }
    throw error;
  }
  if (backupDir) {
    await rm(backupDir, { recursive: true, force: true });
  }
}

export class ToolchainManager {
  private readonly toolsDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onProgress?: (event: ToolchainProgressEvent) => void;
  private readonly manifest: ToolchainManifest;
  private readonly inFlight = new Map<ToolchainId, Promise<void>>();

  constructor(userDataDir: string, options: ToolchainManagerOptions = {}) {
    this.toolsDir = join(userDataDir, 'tools');
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onProgress = options.onProgress;
    this.manifest = options.manifest ?? DEFAULT_TOOLCHAIN_MANIFEST;
  }

  getToolsDir(): string {
    return this.toolsDir;
  }

  getNoscoDir(): string {
    return join(this.toolsDir, 'nosco', this.manifest.noscoVersion);
  }

  getNoscoBinaryPath(): string {
    return join(
      this.getNoscoDir(),
      this.platform === 'win32' ? 'nosco.exe' : 'nosco',
    );
  }

  getNoscoModelsDir(): string {
    return join(
      this.toolsDir,
      'nosco',
      'models',
      this.manifest.noscoModelsVersion,
    );
  }

  async getInstalledNoscoBinary(): Promise<string | undefined> {
    const path = this.getNoscoBinaryPath();
    return (await isRegularFile(path)) ? path : this.getOlderNoscoBinary();
  }

  private async getOlderNoscoBinary(): Promise<string | undefined> {
    const root = join(this.toolsDir, 'nosco');
    const entries = await readdir(root, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      },
    );
    const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
    const versions = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          /^v\d+\.\d+\.\d+$/.test(entry.name) &&
          compareVersions(entry.name, this.manifest.noscoVersion) < 0,
      )
      .map((entry) => entry.name)
      .sort((a, b) => compareVersions(b, a));
    for (const version of versions) {
      const path = join(root, version, basename(this.getNoscoBinaryPath()));
      if (await isRegularFile(path)) return path;
    }
  }

  async updateInstalledNosco(): Promise<boolean> {
    if (!(await this.getOlderNoscoBinary())) return false;
    if (
      (await isRegularFile(this.getNoscoBinaryPath())) &&
      (await detectNoscoModels(this.getNoscoModelsDir())) === 'full'
    )
      return false;
    await this.install('nosco');
    return true;
  }

  async getInstalledNoscoModelsDir(): Promise<string | undefined> {
    const dir = this.getNoscoModelsDir();
    if (!(await isDirectory(dir))) return undefined;
    return (await detectNoscoModels(dir)) !== 'none' ? dir : undefined;
  }

  private getPlatformAsset(tool: ToolchainId): ToolchainAsset {
    const key = `${this.platform}/${this.arch}`;
    const entry = (
      tool === 'nosco' ? this.manifest.nosco : this.manifest.embeddingsRuntime
    )[key];
    if (!entry) {
      throw new Error(
        `Automatic installation for ${tool} is not supported on ${this.platform}/${this.arch}.`,
      );
    }
    return entry;
  }

  private emit(event: ToolchainProgressEvent) {
    this.onProgress?.(event);
  }

  private async hasVerifiedMarker(
    dir: string,
    version: string,
    expectedAsset: ToolchainAsset,
  ): Promise<boolean> {
    try {
      const raw = await readFile(join(dir, MARKER_FILE), 'utf8');
      const parsed = JSON.parse(raw) as Partial<VerificationMarker>;
      return (
        parsed.version === version &&
        parsed.asset === expectedAsset.filename &&
        typeof parsed.sha256 === 'string' &&
        digestMatches(parsed.sha256, expectedAsset.sha256)
      );
    } catch {
      return false;
    }
  }

  install(
    tool: ToolchainId,
    options: { emitTerminal?: boolean } = {},
  ): Promise<void> {
    const existing = this.inFlight.get(tool);
    if (existing) return existing;

    const pending = (async () => {
      try {
        if (tool === 'embeddings') await this.installEmbeddings();
        else await this.installNosco();
        if (options.emitTerminal !== false) {
          this.emit({ tool, stage: 'done', message: 'Installed' });
        }
      } catch (error) {
        if (options.emitTerminal !== false) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.emit({ tool, stage: 'error', message });
        }
        throw error;
      }
    })().finally(() => {
      this.inFlight.delete(tool);
    });

    this.inFlight.set(tool, pending);
    return pending;
  }

  async uninstall(tool: ToolchainId): Promise<void> {
    if (this.inFlight.has(tool)) {
      throw new Error(
        `Cannot remove ${tool} while installation is in progress.`,
      );
    }
    await rm(join(this.toolsDir, tool), { recursive: true, force: true });
  }

  getEmbeddingsDir() {
    return join(this.toolsDir, 'embeddings');
  }
  getEmbeddingsRuntimeVersion() {
    return this.manifest.embeddingsRuntimeVersion;
  }
  getEmbeddingsModelId() {
    return this.manifest.embeddingsModelId;
  }
  getEmbeddingsRuntimeDir() {
    return join(
      this.getEmbeddingsDir(),
      'runtime',
      this.manifest.embeddingsRuntimeVersion,
    );
  }
  getEmbeddingsServerBinaryPath() {
    return join(this.getEmbeddingsRuntimeDir(), 'llama-server');
  }
  getEmbeddingsModelDir() {
    return join(
      this.getEmbeddingsDir(),
      'models',
      this.manifest.embeddingsModelId,
    );
  }
  getEmbeddingsModelPath() {
    return join(
      this.getEmbeddingsModelDir(),
      this.manifest.embeddingsModel.filename,
    );
  }
  hasEmbeddingsPlatformSupport() {
    return Boolean(
      this.manifest.embeddingsRuntime[`${this.platform}/${this.arch}`],
    );
  }
  async getInstalledEmbeddingsServerBinary() {
    const path = this.getEmbeddingsServerBinaryPath();
    return this.hasEmbeddingsPlatformSupport() &&
      (await isRegularFile(path)) &&
      (await this.hasVerifiedMarker(
        dirname(path),
        this.manifest.embeddingsRuntimeVersion,
        this.getPlatformAsset('embeddings'),
      ))
      ? path
      : undefined;
  }
  async getInstalledEmbeddingsModel() {
    const path = this.getEmbeddingsModelPath();
    return (await isRegularFile(path)) &&
      (await this.hasVerifiedMarker(
        dirname(path),
        this.manifest.embeddingsModelId,
        this.manifest.embeddingsModel,
      ))
      ? path
      : undefined;
  }
  private async installEmbeddings() {
    const runtime = this.getPlatformAsset('embeddings');
    if (!(await this.getInstalledEmbeddingsServerBinary()))
      await this.downloadAndInstallAsset({
        tool: 'embeddings',
        label: 'llama-server',
        version: this.manifest.embeddingsRuntimeVersion,
        targetAsset: runtime,
        finalDir: this.getEmbeddingsRuntimeDir(),
        verifyContent: async (dir) => {
          const path = join(dir, 'llama-server');
          if (!(await isRegularFile(path)))
            throw new Error('Missing llama-server executable');
          await chmod(path, 0o755);
        },
      });
    if (!(await this.getInstalledEmbeddingsModel()))
      await this.downloadAndInstallAsset({
        tool: 'embeddings',
        label: 'EmbeddingGemma model',
        version: this.manifest.embeddingsModelId,
        targetAsset: this.manifest.embeddingsModel,
        finalDir: this.getEmbeddingsModelDir(),
        verifyContent: async (dir) => {
          if (
            !(await isRegularFile(
              join(dir, this.manifest.embeddingsModel.filename),
            ))
          )
            throw new Error('Missing GGUF model');
        },
      });
  }
  private async installNosco(): Promise<void> {
    const binaryAsset = this.getPlatformAsset('nosco');
    const modelsAsset = this.manifest.noscoModels;
    const binaryDir = this.getNoscoDir();
    const modelsDir = this.getNoscoModelsDir();
    const binaryName = this.platform === 'win32' ? 'nosco.exe' : 'nosco';

    const binaryInstalled =
      (await isRegularFile(this.getNoscoBinaryPath())) &&
      (await this.hasVerifiedMarker(
        binaryDir,
        this.manifest.noscoVersion,
        binaryAsset,
      ));

    if (!binaryInstalled) {
      await this.downloadAndInstallAsset({
        tool: 'nosco',
        label: 'Nosco',
        version: this.manifest.noscoVersion,
        targetAsset: binaryAsset,
        finalDir: binaryDir,
        verifyContent: async (contentDir) => {
          const binaryPath = join(contentDir, binaryName);
          if (!(await isRegularFile(binaryPath))) {
            throw new Error(
              `Expected Nosco binary (${binaryName}) was missing from archive.`,
            );
          }
          if (this.platform !== 'win32') {
            await chmod(binaryPath, 0o755);
          }
        },
      });
    }

    const modelsInstalled =
      (await detectNoscoModels(modelsDir)) === 'full' &&
      (await this.hasVerifiedMarker(
        modelsDir,
        this.manifest.noscoModelsVersion,
        modelsAsset,
      ));

    if (!modelsInstalled) {
      await this.downloadAndInstallAsset({
        tool: 'nosco',
        label: 'PDF models',
        version: this.manifest.noscoModelsVersion,
        targetAsset: modelsAsset,
        finalDir: modelsDir,
        verifyContent: async (contentDir) => {
          const expectedFiles = [
            'lexicon.glex',
            ...NOSCO_ALL_MODELS.map((slug) => `${slug}.gcrf`),
          ];
          for (const filename of expectedFiles) {
            if (!(await isRegularFile(join(contentDir, filename)))) {
              throw new Error(
                `Expected Nosco model file (${filename}) was missing from archive.`,
              );
            }
          }
        },
      });
    }
  }

  private async downloadAndInstallAsset(params: {
    tool: ToolchainId;
    label: string;
    version: string;
    targetAsset: ToolchainAsset;
    finalDir: string;
    verifyContent: (contentDir: string) => Promise<void>;
  }): Promise<void> {
    const { tool, label, version, targetAsset, finalDir, verifyContent } =
      params;
    await mkdir(this.toolsDir, { recursive: true });
    const stagingDir = join(this.toolsDir, `.staging-${randomUUID()}`);
    const archivePath = join(stagingDir, basename(targetAsset.filename));
    const extractDir = join(stagingDir, 'extracted');

    await mkdir(extractDir, { recursive: true });
    try {
      const actualSha256 = await this.downloadArchive(
        tool,
        label,
        targetAsset,
        archivePath,
      );

      this.emit({
        tool,
        stage: 'verifying',
        message: `Verifying ${label}…`,
      });
      if (!digestMatches(actualSha256, targetAsset.sha256)) {
        throw new Error(
          `SHA-256 checksum mismatch for ${targetAsset.filename}: expected ${targetAsset.sha256}, got ${actualSha256}.`,
        );
      }

      this.emit({
        tool,
        stage: 'extracting',
        message: `Extracting ${label}…`,
      });
      if (targetAsset.format === 'file')
        await rename(
          archivePath,
          join(extractDir, basename(targetAsset.filename)),
        );
      else
        await this.extractArchive(archivePath, targetAsset.format, extractDir);

      const contentDir = await unwrapSingleRootDirectory(extractDir);
      await validateExtractedTree(contentDir, {
        allowInternalSymlinks:
          tool === 'embeddings' && targetAsset.format !== 'file',
      });
      await verifyContent(contentDir);

      const marker: VerificationMarker = {
        version,
        asset: targetAsset.filename,
        sha256: targetAsset.sha256.toLowerCase(),
      };
      await writeFile(
        join(contentDir, MARKER_FILE),
        `${JSON.stringify(marker, null, 2)}\n`,
        { flag: 'wx' },
      );

      await replaceDirectoryAtomically(contentDir, finalDir);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }

  private async downloadArchive(
    tool: ToolchainId,
    label: string,
    targetAsset: ToolchainAsset,
    archivePath: string,
  ): Promise<string> {
    this.emit({
      tool,
      stage: 'downloading',
      receivedBytes: 0,
      message: `Downloading ${label}…`,
    });

    const response = await this.fetchImpl(targetAsset.url, {
      redirect: 'follow',
    });
    if (!response.ok) {
      throw new Error(
        `Failed to download ${targetAsset.filename} (HTTP ${response.status}).`,
      );
    }

    const contentLengthHeader = response.headers.get('content-length');
    const parsedLength = contentLengthHeader
      ? Number.parseInt(contentLengthHeader, 10)
      : Number.NaN;
    const totalBytes =
      Number.isFinite(parsedLength) && parsedLength > 0
        ? parsedLength
        : undefined;

    const hash = createHash('sha256');
    const file = await open(archivePath, 'wx');
    let receivedBytes = 0;
    let lastEmit = 0;

    const writeAll = async (chunk: Uint8Array) => {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await file.write(
          chunk,
          offset,
          chunk.byteLength - offset,
        );
        if (bytesWritten <= 0) {
          throw new Error(
            `Failed to write downloaded bytes for ${targetAsset.filename}.`,
          );
        }
        offset += bytesWritten;
      }
    };

    try {
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          await writeAll(value);
          hash.update(value);
          receivedBytes += value.byteLength;

          const now = Date.now();
          if (
            now - lastEmit >= 50 ||
            (totalBytes !== undefined && receivedBytes >= totalBytes)
          ) {
            lastEmit = now;
            this.emit({
              tool,
              stage: 'downloading',
              receivedBytes,
              totalBytes,
              message: `Downloading ${label}…`,
            });
          }
        }
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > 0) {
          await writeAll(bytes);
          hash.update(bytes);
          receivedBytes = bytes.byteLength;
        }
      }

      this.emit({
        tool,
        stage: 'downloading',
        receivedBytes,
        totalBytes: totalBytes ?? receivedBytes,
        message: `Downloading ${label}…`,
      });
    } finally {
      await file.close();
    }

    return hash.digest('hex');
  }

  private async extractArchive(
    archivePath: string,
    format: ArchiveFormat,
    extractDir: string,
  ): Promise<void> {
    const options = {
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    };

    if (format === 'tar.gz') {
      const { stdout } = await exec('tar', ['-tzf', archivePath], options);
      for (const line of stdout.split('\n')) {
        validateArchiveEntryPath(line);
      }
      await exec('tar', ['-xzf', archivePath, '-C', extractDir], options);
      return;
    }

    // Zip archive (Windows releases)
    if (process.platform === 'win32') {
      try {
        await exec('tar', ['-xf', archivePath, '-C', extractDir], options);
        return;
      } catch {
        await exec(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Expand-Archive -LiteralPath $env:ZIEGEL_ARCHIVE_SRC -DestinationPath $env:ZIEGEL_ARCHIVE_DST -Force',
          ],
          {
            ...options,
            env: {
              ...process.env,
              ZIEGEL_ARCHIVE_SRC: archivePath,
              ZIEGEL_ARCHIVE_DST: extractDir,
            },
          },
        );
        return;
      }
    }

    try {
      await exec('tar', ['-xf', archivePath, '-C', extractDir], options);
    } catch {
      await exec('unzip', ['-q', archivePath, '-d', extractDir], options);
    }
  }
}
