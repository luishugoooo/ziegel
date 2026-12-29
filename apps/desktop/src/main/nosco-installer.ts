import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { NoscoInstallProgressEvent } from '../shared/ipc';
import { NoscoService } from './nosco-service';
import { isMissing } from './workspace-files';

const exec = promisify(execFile);

export const NOSCO_VERSION = 'v0.4.2';
export const NOSCO_MODELS_VERSION = 'grobid-0.9.1';

const MARKER_FILE = '.ziegel-toolchain.json';
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

type ArchiveFormat = 'tar.gz' | 'zip';

interface NoscoAsset {
  sizeBytes?: number;
  filename: string;
  url: string;
  sha256: string;
  format: ArchiveFormat;
}

export interface NoscoManifest {
  noscoVersion: string;
  noscoModelsVersion: string;
  nosco: Record<string, NoscoAsset>;
  noscoModels: NoscoAsset;
}

interface NoscoInstallerOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (event: NoscoInstallProgressEvent) => void;
  manifest?: NoscoManifest;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  downloadTimeoutMs?: number;
}

interface VerificationMarker {
  version: string;
  asset: string;
  sha256: string;
}

const NOSCO_BASE_URL = `https://github.com/luishugoooo/nosco/releases/download/${NOSCO_VERSION}`;

function asset(
  filename: string,
  sha256: string,
  sizeBytes: number,
): NoscoAsset {
  return {
    filename,
    url: `${NOSCO_BASE_URL}/${filename}`,
    sha256,
    sizeBytes,
    format: filename.endsWith('.zip') ? 'zip' : 'tar.gz',
  };
}

export const DEFAULT_NOSCO_MANIFEST: NoscoManifest = {
  noscoVersion: NOSCO_VERSION,
  noscoModelsVersion: NOSCO_MODELS_VERSION,
  nosco: {
    'darwin/arm64': asset(
      'nosco-aarch64-apple-darwin.tar.gz',
      '4bacd28296e4bf297dfa6af0512a2659ed8b5dfddde336fb32aeb32d5bceb3ec',
      2552401,
    ),
    'darwin/x64': asset(
      'nosco-x86_64-apple-darwin.tar.gz',
      'cfd3aaac3e945d8265b5dfce0266629316c43ec3879d4e35bd5cf69e56e636ce',
      2829379,
    ),
    'linux/x64': asset(
      'nosco-x86_64-unknown-linux-musl.tar.gz',
      'e6b73a045fe6545a573e4609d9585d5f46a2e1dd0f8a67ba1b9d7f1871ee470b',
      3134963,
    ),
    'linux/arm64': asset(
      'nosco-aarch64-unknown-linux-musl.tar.gz',
      '869cb4ed11660964b4ff1fad508da7f14560a798a72707ea11934291c83d4975',
      2921650,
    ),
    'win32/x64': asset(
      'nosco-x86_64-pc-windows-msvc.zip',
      '44aede2fb6e28163fab8efa18d4e5c10e8a869d830189865f226312e4b8a9766',
      2791918,
    ),
    'win32/arm64': asset(
      'nosco-aarch64-pc-windows-msvc.zip',
      '547d4d6f81703183b0a7bd45a7535e7997cbe27cec76adff406820903362b29c',
      2592301,
    ),
  },
  noscoModels: asset(
    'nosco-models-grobid-0.9.1.tar.gz',
    'ebb0dbb87762cb827fe2c23cc47b314326ffcecb8a28f344606c52d6303b4a18',
    9825580,
  ),
};

async function isRegularFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return Boolean(info?.isFile());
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

export class NoscoInstaller {
  private readonly toolsDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onProgress?: (event: NoscoInstallProgressEvent) => void;
  private readonly manifest: NoscoManifest;
  private readonly connectTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private inFlight?: Promise<void>;
  private selection?: Promise<{ binary: string; models: string }>;

  constructor(userDataDir: string, options: NoscoInstallerOptions = {}) {
    this.toolsDir = join(userDataDir, 'tools');
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onProgress = options.onProgress;
    this.manifest = options.manifest ?? DEFAULT_NOSCO_MANIFEST;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.downloadTimeoutMs =
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  }

  getToolsDir(): string {
    return this.toolsDir;
  }

  getDir(): string {
    return join(this.toolsDir, 'nosco', this.manifest.noscoVersion);
  }

  getBinaryPath(): string {
    return join(
      this.getDir(),
      this.platform === 'win32' ? 'nosco.exe' : 'nosco',
    );
  }

  getModelsDir(): string {
    return join(
      this.toolsDir,
      'nosco',
      'models',
      this.manifest.noscoModelsVersion,
    );
  }

  async getInstalledBinary(): Promise<string | undefined> {
    const path = this.getBinaryPath();
    if (await isRegularFile(path)) return path;
  }

  getSelection() {
    if (this.selection) return this.selection;
    const selection = this.resolveSelection().catch((error) => {
      if (this.selection === selection) this.selection = undefined;
      throw error;
    });
    this.selection = selection;
    return selection;
  }

  private async isCurrentInstallVerified(): Promise<boolean> {
    const asset = this.manifest.nosco[`${this.platform}/${this.arch}`];
    if (!asset) return false;
    if (!(await this.getInstalledBinary())) return false;
    const [binaryVerified, modelsVerified] = await Promise.all([
      this.hasVerifiedMarker(this.getDir(), this.manifest.noscoVersion, asset),
      this.hasVerifiedMarker(
        this.getModelsDir(),
        this.manifest.noscoModelsVersion,
        this.manifest.noscoModels,
      ),
    ]);
    return binaryVerified && modelsVerified;
  }

  private async hasAnyInstallation(): Promise<boolean> {
    return (
      (await this.getInstalledBinary()) !== undefined ||
      (await this.getOlderBinary()) !== undefined
    );
  }

  private async resolveSelection() {
    const binary = this.getBinaryPath();
    const models = this.getModelsDir();
    if (await this.isCurrentInstallVerified()) {
      return { binary, models };
    }
    return {
      binary: (await this.getOlderBinary()) ?? binary,
      models: (await this.getOlderModelsDir()) ?? models,
    };
  }

  private async getOlderModelsDir(): Promise<string | undefined> {
    const root = join(this.toolsDir, 'nosco', 'models');
    const entries = await readdir(root, { withFileTypes: true }).catch(
      (error) => {
        if (isMissing(error)) return [];
        throw error;
      },
    );
    const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
    const candidates = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          entry.name !== this.manifest.noscoModelsVersion,
      )
      .map(({ name }) => name)
      .sort((a, b) => compareVersions(b, a));
    for (const version of candidates) {
      const dir = join(root, version);
      if (
        (await isRegularFile(join(dir, 'header.gcrf'))) ||
        (await isRegularFile(join(dir, MARKER_FILE)))
      ) {
        return dir;
      }
    }
  }

  private async getOlderBinary() {
    const root = join(this.toolsDir, 'nosco');
    const entries = await readdir(root, { withFileTypes: true }).catch(
      (error) => {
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
      .map(({ name }) => name)
      .sort((a, b) => compareVersions(b, a));
    for (const version of versions) {
      const binary = join(root, version, basename(this.getBinaryPath()));
      if (await isRegularFile(binary)) return binary;
    }
  }

  async updateInstalled(): Promise<boolean> {
    if (await this.isCurrentInstallVerified()) return false;
    if (!(await this.hasAnyInstallation())) return false;
    await this.install();
    return true;
  }

  getDownloadBytes(options?: { modelsOnly?: boolean }): number | undefined {
    const modelsSize = this.manifest.noscoModels.sizeBytes;
    if (options?.modelsOnly) return modelsSize;
    const binarySize =
      this.manifest.nosco[`${this.platform}/${this.arch}`]?.sizeBytes;
    if (binarySize === undefined || modelsSize === undefined) return undefined;
    return binarySize + modelsSize;
  }

  private getPlatformAsset(): NoscoAsset {
    const entry = this.manifest.nosco[`${this.platform}/${this.arch}`];
    if (!entry) {
      throw new Error(
        `Automatic installation for Nosco is not supported on ${this.platform}/${this.arch}.`,
      );
    }
    return entry;
  }

  private emit(event: NoscoInstallProgressEvent) {
    this.onProgress?.(event);
  }

  private async hasVerifiedMarker(
    dir: string,
    version: string,
    expectedAsset: NoscoAsset,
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

  install(): Promise<void> {
    this.inFlight ??= this.installNosco()
      .then(() => {
        this.selection = undefined;
        this.emit({ stage: 'done', message: 'Installed' });
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.emit({ stage: 'error', message });
        throw error;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  async uninstall(): Promise<void> {
    if (this.inFlight) {
      throw new Error(
        'Cannot remove the PDF engine while installation is in progress.',
      );
    }
    await rm(join(this.toolsDir, 'nosco'), { recursive: true, force: true });
    this.selection = undefined;
  }

  private async installNosco(): Promise<void> {
    const binaryAsset = this.getPlatformAsset();
    const modelsAsset = this.manifest.noscoModels;
    const binaryDir = this.getDir();
    const modelsDir = this.getModelsDir();
    const binaryPath = this.getBinaryPath();
    const binaryName = basename(binaryPath);

    const capabilities = (binary: string, models: string) =>
      new NoscoService({
        getSettings: () => ({ noscoSource: 'managed' }),
        managed: { binary, models },
      }).getCapabilities();
    const hasFulltext = async (binary: string, models: string) =>
      (await capabilities(binary, models)).operations.some(
        ({ operation, available }) => operation === 'fulltext' && available,
      );

    const binaryInstalled =
      (await isRegularFile(binaryPath)) &&
      (await this.hasVerifiedMarker(
        binaryDir,
        this.manifest.noscoVersion,
        binaryAsset,
      ));

    if (!binaryInstalled) {
      await this.downloadAndInstallAsset({
        label: 'PDF engine',
        version: this.manifest.noscoVersion,
        targetAsset: binaryAsset,
        finalDir: binaryDir,
        verifyContent: async (contentDir) => {
          const stagedBinary = join(contentDir, binaryName);
          if (!(await isRegularFile(stagedBinary))) {
            throw new Error(
              `Expected Nosco binary (${binaryName}) was missing from archive.`,
            );
          }
          if (this.platform !== 'win32') {
            await chmod(stagedBinary, 0o755);
          }
          await capabilities(stagedBinary, modelsDir);
        },
      });
    }

    const fulltextAvailable = await hasFulltext(binaryPath, modelsDir);
    const modelsInstalled =
      fulltextAvailable &&
      (await this.hasVerifiedMarker(
        modelsDir,
        this.manifest.noscoModelsVersion,
        modelsAsset,
      ));

    if (!modelsInstalled) {
      await this.downloadAndInstallAsset({
        label: 'PDF models',
        version: this.manifest.noscoModelsVersion,
        targetAsset: modelsAsset,
        finalDir: modelsDir,
        verifyContent: async (contentDir) => {
          if (!(await hasFulltext(binaryPath, contentDir)))
            throw new Error(
              'The downloaded Nosco model pack does not support full-text extraction.',
            );
        },
      });
    }
  }

  private async downloadAndInstallAsset(params: {
    label: string;
    version: string;
    targetAsset: NoscoAsset;
    finalDir: string;
    verifyContent: (contentDir: string) => Promise<void>;
  }): Promise<void> {
    const { label, version, targetAsset, finalDir, verifyContent } = params;
    await mkdir(this.toolsDir, { recursive: true });
    const stagingDir = join(this.toolsDir, `.staging-${randomUUID()}`);
    const archivePath = join(stagingDir, basename(targetAsset.filename));
    const extractDir = join(stagingDir, 'extracted');

    await mkdir(extractDir, { recursive: true });
    try {
      const actualSha256 = await this.downloadArchive(
        label,
        targetAsset,
        archivePath,
      );

      this.emit({
        stage: 'verifying',
        message: `Verifying ${label}…`,
      });
      if (!digestMatches(actualSha256, targetAsset.sha256)) {
        throw new Error(
          `SHA-256 checksum mismatch for ${targetAsset.filename}: expected ${targetAsset.sha256}, got ${actualSha256}.`,
        );
      }

      this.emit({
        stage: 'extracting',
        message: `Extracting ${label}…`,
      });
      await this.extractArchive(archivePath, targetAsset.format, extractDir);

      const contentDir = await unwrapSingleRootDirectory(extractDir);
      await validateExtractedTree(contentDir);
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
    label: string,
    targetAsset: NoscoAsset,
    archivePath: string,
  ): Promise<string> {
    this.emit({
      stage: 'downloading',
      receivedBytes: 0,
      message: `Downloading ${label}…`,
    });

    const controller = new AbortController();
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let stepTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: ((error: Error) => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    // Prevent unhandled rejections if a timer fires during teardown.
    abortPromise.catch(() => undefined);

    const failTimeout = (reason: string) => {
      const error = new Error(
        `Timed out downloading ${targetAsset.filename} (${reason}).`,
      );
      controller.abort(error);
      rejectAbort?.(error);
    };

    const resetStepTimer = (ms: number, reason: string) => {
      if (stepTimer !== undefined) clearTimeout(stepTimer);
      stepTimer = setTimeout(() => failTimeout(reason), ms);
    };

    totalTimer = setTimeout(
      () => failTimeout('download timeout'),
      this.downloadTimeoutMs,
    );
    resetStepTimer(this.connectTimeoutMs, 'connection timeout');

    let cancelReader: (() => Promise<void>) | undefined;
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const response = await Promise.race([
        this.fetchImpl(targetAsset.url, {
          redirect: 'follow',
          signal: controller.signal,
        }),
        abortPromise,
      ]);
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
      const handle = await open(archivePath, 'wx');
      file = handle;
      let receivedBytes = 0;
      let lastEmit = 0;

      const writeAll = async (chunk: Uint8Array) => {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(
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

      if (response.body) {
        const streamReader = response.body.getReader();
        cancelReader = () => streamReader.cancel();
        while (true) {
          resetStepTimer(this.idleTimeoutMs, 'stream stalled');
          const { done, value } = await Promise.race([
            streamReader.read(),
            abortPromise,
          ]);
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
              stage: 'downloading',
              receivedBytes,
              totalBytes,
              message: `Downloading ${label}…`,
            });
          }
        }
      } else {
        resetStepTimer(this.idleTimeoutMs, 'response body timeout');
        const bytes = new Uint8Array(
          await Promise.race([response.arrayBuffer(), abortPromise]),
        );
        if (bytes.byteLength > 0) {
          await writeAll(bytes);
          hash.update(bytes);
          receivedBytes = bytes.byteLength;
        }
      }

      this.emit({
        stage: 'downloading',
        receivedBytes,
        totalBytes: totalBytes ?? receivedBytes,
        message: `Downloading ${label}…`,
      });

      return hash.digest('hex');
    } finally {
      if (stepTimer !== undefined) clearTimeout(stepTimer);
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      if (controller.signal.aborted && cancelReader) {
        void cancelReader().catch(() => undefined);
      }
      await file?.close();
    }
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
