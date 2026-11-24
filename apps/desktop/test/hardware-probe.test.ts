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
  expect((await checkEmbeddingsHardware(options)).meetsFloor).toBe(true);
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
    expect(result.reasons).toHaveLength(1);
  }
});
