import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { EmbeddingsHardwareCheck } from '../shared/ipc';
import {
  DEFAULT_TOOLCHAIN_MANIFEST,
  type ToolchainManifest,
} from './toolchain-manager';
export const EMBEDDINGS_MIN_RAM_BYTES = Math.floor(7.25 * 1024 ** 3);
export const EMBEDDINGS_MIN_CORES = 4;
export const EMBEDDINGS_MIN_TOOLS_DISK_BYTES = 1024 ** 3;
export const EMBEDDINGS_MIN_PROJECT_DISK_BYTES = 256 * 1024 ** 2;
type DiskStat = (path: string) => Promise<{ bavail: number; bsize: number }>;
async function freeBytes(path: string, getStat: DiskStat) {
  let current = resolve(path);
  while (true) {
    try {
      const { bavail, bsize } = await getStat(current);
      return bavail * bsize;
    } catch (error) {
      const parent = dirname(current);
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        parent === current
      )
        return undefined;
      current = parent;
    }
  }
}
async function simd(platform: NodeJS.Platform, arch: string) {
  if (arch === 'arm64') return true;
  if (arch !== 'x64') return false;
  if (platform === 'linux')
    return readFile('/proc/cpuinfo', 'utf8').then(
      (s) => /\bavx2\b/i.test(s),
      () => false,
    );
  if (platform === 'darwin')
    return promisify(execFile)('sysctl', ['-n', 'hw.optional.avx2_0']).then(
      (r) => r.stdout.trim() === '1',
      () => false,
    );
  return platform === 'win32';
}
export async function checkEmbeddingsHardware(options: {
  userDataDir: string;
  projectDir?: string;
  manifest?: ToolchainManifest;
  platform?: NodeJS.Platform;
  arch?: string;
  totalMemoryBytes?: number;
  cpuCores?: number;
  hasSimd?: boolean;
  statfsImpl?: DiskStat;
}): Promise<EmbeddingsHardwareCheck> {
  const {
    platform = process.platform,
    arch = process.arch,
    totalMemoryBytes = totalmem(),
    cpuCores = cpus().length,
    manifest = DEFAULT_TOOLCHAIN_MANIFEST,
    statfsImpl = statfs,
  } = options;
  const key = `${platform}/${arch}`;
  const runtime = manifest.embeddingsRuntime[key];
  const [toolsDiskFreeBytes, projectDiskFreeBytes, hasSimd] = await Promise.all(
    [
      freeBytes(options.userDataDir, statfsImpl),
      options.projectDir
        ? freeBytes(options.projectDir, statfsImpl)
        : undefined,
      options.hasSimd ?? simd(platform, arch),
    ],
  );
  const reasons: string[] = [];
  if (!runtime) reasons.push(`No verified runtime for ${key}`);
  if (totalMemoryBytes < EMBEDDINGS_MIN_RAM_BYTES)
    reasons.push('Requires 7.25 GiB of usable RAM');
  if (cpuCores < EMBEDDINGS_MIN_CORES) reasons.push('Requires four CPU cores');
  if (!hasSimd) reasons.push('Required SIMD instructions unavailable');
  if ((toolsDiskFreeBytes ?? 0) < EMBEDDINGS_MIN_TOOLS_DISK_BYTES)
    reasons.push('Requires 1 GiB free for tools');
  if (
    options.projectDir &&
    (projectDiskFreeBytes ?? 0) < EMBEDDINGS_MIN_PROJECT_DISK_BYTES
  )
    reasons.push('Requires 256 MiB free for project');
  return {
    supported: Boolean(runtime),
    meetsFloor: !reasons.length,
    platform: key,
    totalMemoryBytes,
    cpuCores,
    hasSimd,
    toolsDiskFreeBytes,
    projectDiskFreeBytes,
    downloadBytes:
      runtime?.sizeBytes !== undefined &&
      manifest.embeddingsModel.sizeBytes !== undefined
        ? runtime.sizeBytes + manifest.embeddingsModel.sizeBytes
        : undefined,
    reasons,
  };
}
