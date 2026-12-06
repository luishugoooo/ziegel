import { expect, test } from 'bun:test';
import { checkEmbeddingsHardware } from '../src/main/hardware-probe';

test('checks memory, cores, SIMD, platform and each disk independently', async () => {
  const options = {
    platform: 'linux' as const,
    arch: 'x64',
    userDataDir: '/tools',
    projectDir: '/project',
    cpuCores: 4,
    hasSimd: true,
    totalMemoryBytes: 7.5 * 1024 ** 3,
    statfsImpl: async () => ({ bsize: 1024 ** 3, bavail: 1 }),
  };
  const floorOnly = await checkEmbeddingsHardware(options);
  expect(floorOnly.meetsFloor).toBe(true);
  expect(floorOnly.recommended).toBe(false);
  expect(
    (
      await checkEmbeddingsHardware({
        ...options,
        totalMemoryBytes: 16 * 1024 ** 3,
      })
    ).meetsFloor,
  ).toBe(true);
  for (const override of [
    { totalMemoryBytes: 7 * 1024 ** 3 },
    { cpuCores: 3 },
    { hasSimd: false },
    { arch: 'arm64' },
    ...['/tools', '/project'].map((dir) => ({
      statfsImpl: async (path: string) => ({
        bsize: 1024 ** 3,
        bavail: Number(path !== dir),
      }),
    })),
  ]) {
    const result = await checkEmbeddingsHardware({ ...options, ...override });
    expect(result.meetsFloor).toBe(false);
    expect(result.recommended).toBe(false);
    expect(result.reasons).toHaveLength(1);
  }
});

test('computes recommended tier for macOS ARM64, Linux x64, and Windows', async () => {
  const disk = (gib: number) => async () => ({ bsize: 1024 ** 3, bavail: gib });

  // Apple Silicon recommends embeddings starting at 8 GB RAM / 4 cores / 2 GiB disk
  const macRecommended = await checkEmbeddingsHardware({
    platform: 'darwin',
    arch: 'arm64',
    userDataDir: '/tools',
    cpuCores: 4,
    hasSimd: true,
    totalMemoryBytes: 7.5 * 1024 ** 3,
    statfsImpl: disk(2),
  });
  expect(macRecommended.supported).toBe(true);
  expect(macRecommended.meetsFloor).toBe(true);
  expect(macRecommended.recommended).toBe(true);

  const macLowDisk = await checkEmbeddingsHardware({
    platform: 'darwin',
    arch: 'arm64',
    userDataDir: '/tools',
    cpuCores: 8,
    hasSimd: true,
    totalMemoryBytes: 16 * 1024 ** 3,
    statfsImpl: disk(1),
  });
  expect(macLowDisk.meetsFloor).toBe(true);
  expect(macLowDisk.recommended).toBe(false);

  // Linux x64 and Windows (x64 & arm64) share the CPU recommended floor: >=14.5 GiB RAM, >=8 cores, >=2 GiB disk
  for (const target of [
    { platform: 'linux' as const, arch: 'x64' },
    { platform: 'win32' as const, arch: 'x64' },
    { platform: 'win32' as const, arch: 'arm64' },
  ]) {
    const base = {
      ...target,
      userDataDir: '/tools',
      cpuCores: 8,
      hasSimd: true,
      totalMemoryBytes: 15 * 1024 ** 3,
      statfsImpl: disk(2),
    };
    const recommended = await checkEmbeddingsHardware(base);
    expect(recommended.supported).toBe(true);
    expect(recommended.meetsFloor).toBe(true);
    expect(recommended.recommended).toBe(true);
    expect(recommended.downloadBytes).toBeGreaterThan(300_000_000);

    for (const belowRecommended of [
      { totalMemoryBytes: 14 * 1024 ** 3 },
      { cpuCores: 4 },
      { statfsImpl: disk(1) },
    ]) {
      const result = await checkEmbeddingsHardware({
        ...base,
        ...belowRecommended,
      });
      expect(result.meetsFloor).toBe(true);
      expect(result.recommended).toBe(false);
    }
  }
});
