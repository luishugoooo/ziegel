import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ToolchainId, ToolchainProgressEvent } from '../shared/ipc';
import { detectNoscoModels, NOSCO_ALL_MODELS } from './nosco-service';
import { isMissing } from './project-files';

const exec = promisify(execFile);

export const TYPST_VERSION = 'v0.15.1';
export const NOSCO_VERSION = 'v0.2.0';
export const NOSCO_MODELS_VERSION = 'grobid-0.9.1';

const MARKER_FILE = '.maple-toolchain.json';

export type ArchiveFormat = 'tar.xz' | 'tar.gz' | 'zip';

export interface ToolchainAsset {
  filename: string;
  url: string;
  sha256: string;
  format: ArchiveFormat;
}

export interface ToolchainManifest {
  typstVersion: string;
  noscoVersion: string;
  noscoModelsVersion: string;
  typst: Record<string, ToolchainAsset>;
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

const TYPST_BASE_URL = `https://github.com/typst/typst/releases/download/${TYPST_VERSION}`;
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
  typstVersion: TYPST_VERSION,
  noscoVersion: NOSCO_VERSION,
  noscoModelsVersion: NOSCO_MODELS_VERSION,
  typst: {
    'darwin/arm64': asset(
      TYPST_BASE_URL,
      'typst-aarch64-apple-darwin.tar.xz',
      '48f62ed034aa3a7978309579ac6ca00045e2ef0da73114e8af27cfd8e74dc05a',
      'tar.xz',
    ),
    'darwin/x64': asset(
      TYPST_BASE_URL,
      'typst-x86_64-apple-darwin.tar.xz',
      '7f9fdd9584866245de9a79e0add8f9236fae6f40a8a45e2c4771ccc14db4e0fa',
      'tar.xz',
    ),
    'linux/x64': asset(
      TYPST_BASE_URL,
      'typst-x86_64-unknown-linux-musl.tar.xz',
      'a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c',
      'tar.xz',
    ),
    'linux/arm64': asset(
      TYPST_BASE_URL,
      'typst-aarch64-unknown-linux-musl.tar.xz',
      '5aa8d74a3d906e60ea12a66ac2f37f8eef1b14cbad7182a745e393a10c23dcee',
      'tar.xz',
    ),
    'win32/x64': asset(
      TYPST_BASE_URL,
      'typst-x86_64-pc-windows-msvc.zip',
      '19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736',
      'zip',
    ),
    'win32/arm64': asset(
      TYPST_BASE_URL,
      'typst-aarch64-pc-windows-msvc.zip',
      '4ab28e1b71ec3184d38d580ab797f499b6770d952b6b19167be5cea5c2662e14',
      'zip',
    ),
  },
  nosco: {
    'darwin/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-apple-darwin.tar.gz',
      'c4189c9298499e0defd5e966a69d1f7a374241985a194f93d1a6dbb2c4c008e7',
      'tar.gz',
    ),
    'darwin/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-apple-darwin.tar.gz',
      '0f8f7bd70c3e6ce1b9d5ac4011b2ba5ddad04939b6c08fc0175068b8e038711e',
      'tar.gz',
    ),
    'linux/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-unknown-linux-musl.tar.gz',
      '0c96630645b056c1e7a084a1f073c143aa0fdb2f188b80da48b0207ee7bc635e',
      'tar.gz',
    ),
    'linux/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-unknown-linux-musl.tar.gz',
      '8fdf774527d7ec9b99016c82ccef8c556cdbea71b042fa1e4f7e6f7b41151c65',
      'tar.gz',
    ),
    'win32/x64': asset(
      NOSCO_BASE_URL,
      'nosco-x86_64-pc-windows-msvc.zip',
      '085af7722ede8318c57521d3d4af1af77f008747a57d7ee6c07b0f5f499f6b6b',
      'zip',
    ),
    'win32/arm64': asset(
      NOSCO_BASE_URL,
      'nosco-aarch64-pc-windows-msvc.zip',
      'ea2c3f1778d7ad8c273c253a8a07c778365cd4d2cb4b590729044665abe3255d',
      'zip',
    ),
  },
  noscoModels: asset(
    NOSCO_BASE_URL,
    'nosco-models-grobid-0.9.1.tar.gz',
    'e834d8107c0f10dd2e4b4bffede12d90db9ad5828eb8a2c475e54b92f1339563',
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

async function validateExtractedTree(rootDir: string) {
  const resolvedRoot = resolve(rootDir);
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
    backupDir = join(dirname(finalDir), `.maple-backup-${randomUUID()}`);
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

  getTypstDir(): string {
    return join(this.toolsDir, 'typst', this.manifest.typstVersion);
  }

  getTypstBinaryPath(): string {
    return join(
      this.getTypstDir(),
      this.platform === 'win32' ? 'typst.exe' : 'typst',
    );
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

  async getInstalledTypstBinary(): Promise<string | undefined> {
    const path = this.getTypstBinaryPath();
    return (await isRegularFile(path)) ? path : undefined;
  }

  async getInstalledNoscoBinary(): Promise<string | undefined> {
    const path = this.getNoscoBinaryPath();
    return (await isRegularFile(path)) ? path : undefined;
  }

  async getInstalledNoscoModelsDir(): Promise<string | undefined> {
    const dir = this.getNoscoModelsDir();
    if (!(await isDirectory(dir))) return undefined;
    return (await detectNoscoModels(dir)) !== 'none' ? dir : undefined;
  }

  private getPlatformAsset(tool: ToolchainId): ToolchainAsset {
    const key = `${this.platform}/${this.arch}`;
    const entry =
      tool === 'typst' ? this.manifest.typst[key] : this.manifest.nosco[key];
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

  install(tool: ToolchainId): Promise<void> {
    const existing = this.inFlight.get(tool);
    if (existing) return existing;

    const pending = (async () => {
      try {
        if (tool === 'typst') {
          await this.installTypst();
        } else {
          await this.installNosco();
        }
        this.emit({ tool, stage: 'done', message: 'Installed' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emit({ tool, stage: 'error', message });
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

  private async installTypst(): Promise<void> {
    const targetAsset = this.getPlatformAsset('typst');
    const finalDir = this.getTypstDir();
    const binaryName = this.platform === 'win32' ? 'typst.exe' : 'typst';
    if (
      (await isRegularFile(this.getTypstBinaryPath())) &&
      (await this.hasVerifiedMarker(
        finalDir,
        this.manifest.typstVersion,
        targetAsset,
      ))
    ) {
      return;
    }
    await this.downloadAndInstallAsset({
      tool: 'typst',
      label: 'Typst',
      version: this.manifest.typstVersion,
      targetAsset,
      finalDir,
      verifyContent: async (contentDir) => {
        const binaryPath = join(contentDir, binaryName);
        if (!(await isRegularFile(binaryPath))) {
          throw new Error(
            `Expected Typst binary (${binaryName}) was missing from archive.`,
          );
        }
        if (this.platform !== 'win32') {
          await chmod(binaryPath, 0o755);
        }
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
      await this.extractArchive(archivePath, targetAsset.format, extractDir);
      await validateExtractedTree(extractDir);

      const contentDir = await unwrapSingleRootDirectory(extractDir);
      await verifyContent(contentDir);

      const marker: VerificationMarker = {
        version,
        asset: targetAsset.filename,
        sha256: targetAsset.sha256.toLowerCase(),
      };
      await writeFile(
        join(contentDir, MARKER_FILE),
        `${JSON.stringify(marker, null, 2)}\n`,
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

    if (format === 'tar.gz' || format === 'tar.xz') {
      const listFlag = format === 'tar.xz' ? '-tJf' : '-tzf';
      const extractFlag = format === 'tar.xz' ? '-xJf' : '-xzf';
      const { stdout } = await exec('tar', [listFlag, archivePath], options);
      for (const line of stdout.split('\n')) {
        validateArchiveEntryPath(line);
      }
      await exec('tar', [extractFlag, archivePath, '-C', extractDir], options);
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
            'Expand-Archive -LiteralPath $env:MAPLE_ARCHIVE_SRC -DestinationPath $env:MAPLE_ARCHIVE_DST -Force',
          ],
          {
            ...options,
            env: {
              ...process.env,
              MAPLE_ARCHIVE_SRC: archivePath,
              MAPLE_ARCHIVE_DST: extractDir,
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
