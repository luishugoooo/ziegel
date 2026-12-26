import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIcons } from '../scripts/generate-icons';
import {
  digestMatches,
  isTinymistInstalled,
  TINYMIST_MARKER,
} from '../scripts/setup-tinymist';
import {
  TINYMIST_ASSETS,
  TINYMIST_VERSION,
} from '../src/shared/tinymist-manifest';

test('pins six supported Tinymist release assets', () => {
  expect(TINYMIST_VERSION).toBe('v0.15.12');
  expect(Object.keys(TINYMIST_ASSETS).sort()).toEqual([
    'darwin/arm64',
    'darwin/x64',
    'linux/arm64',
    'linux/x64',
    'win32/arm64',
    'win32/x64',
  ]);
  for (const [target, asset] of Object.entries(TINYMIST_ASSETS)) {
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(asset.format).toBe(target.startsWith('win32/') ? 'zip' : 'tar.gz');
    expect(asset.filename).toEndWith(`.${asset.format}`);
  }
});

test('compares valid SHA-256 digests and rejects malformed or mismatched digests', () => {
  const digest = (input: string) =>
    createHash('sha256').update(input).digest('hex');
  const sha = digest('release');
  expect(digestMatches(sha, sha.toUpperCase())).toBe(true);
  expect(digestMatches(digest('corruption'), sha)).toBe(false);
  expect(digestMatches(sha.slice(1), sha)).toBe(false);
  expect(digestMatches('z'.repeat(64), sha)).toBe(false);
});

test('requires a pinned marker and complete staged bundle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ziegel-tinymist-test-'));
  const target = 'linux/x64';
  const expected = {
    version: TINYMIST_VERSION,
    target,
    sha256: TINYMIST_ASSETS[target].sha256,
  };
  const marker = join(directory, TINYMIST_MARKER);
  const binary = join(directory, 'tinymist');
  try {
    await Bun.write(binary, 'test binary');
    if (process.platform !== 'win32') await chmod(binary, 0o755);
    await Bun.write(join(directory, 'LICENSE'), 'test license');
    await Bun.write(join(directory, 'NOTICE'), 'test notice');
    for (const invalid of [
      '',
      '{',
      '{}',
      ...[
        { ...expected, version: 'v0.0.0' },
        { ...expected, target: 'linux/arm64' },
        { ...expected, sha256: '0'.repeat(64) },
      ].map((value) => JSON.stringify(value)),
    ]) {
      await Bun.write(marker, invalid);
      expect(await isTinymistInstalled(directory, target)).toBe(false);
    }
    await Bun.write(marker, JSON.stringify(expected));
    expect(await isTinymistInstalled(directory, target)).toBe(true);
    expect(await isTinymistInstalled(directory, 'linux/arm64')).toBe(false);
    await rm(binary);
    expect(await isTinymistInstalled(directory, target)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function expectPng(buffer: Buffer, size: number) {
  expect(buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(buffer.toString('ascii', 12, 16)).toBe('IHDR');
  expect(buffer.readUInt32BE(16)).toBe(size);
  expect(buffer.readUInt32BE(20)).toBe(size);
  expect(buffer[24]).toBe(8);
  expect(buffer[25]).toBe(6);
}

test('local packaging generates only the host icon', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ziegel-local-icons-'));
  try {
    for (const [platform, file] of [
      ['darwin', 'icon.icns'],
      ['linux', 'icon.png'],
      ['win32', 'icon.ico'],
    ] as const) {
      const output = join(directory, platform);
      await generateIcons(output, platform);
      expect(await readdir(output)).toEqual([file]);
      expect(Bun.file(join(output, file)).size).toBeGreaterThan(0);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('generates a 1024px PNG and correctly sized PNG entries in ICO and ICNS', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ziegel-icons-test-'));
  const readIcon = async (extension: string) =>
    Buffer.from(await Bun.file(join(directory, `icon.${extension}`)).bytes());
  try {
    await generateIcons(directory);
    expect((await readIcon('svg')).toString()).toContain(
      'viewBox="0 0 1024 1024"',
    );
    expectPng(await readIcon('png'), 1024);

    const ico = await readIcon('ico');
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(7);
    let icoOffset = 6 + 7 * 16;
    for (const [index, size] of [16, 24, 32, 48, 64, 128, 256].entries()) {
      const entry = 6 + index * 16;
      const length = ico.readUInt32LE(entry + 8);
      expect(ico[entry]).toBe(size % 256);
      expect(ico[entry + 1]).toBe(size % 256);
      expect(ico.readUInt32LE(entry + 12)).toBe(icoOffset);
      expectPng(ico.subarray(icoOffset, icoOffset + length), size);
      icoOffset += length;
    }
    expect(icoOffset).toBe(ico.length);

    const icns = await readIcon('icns');
    expect(icns.toString('ascii', 0, 4)).toBe('icns');
    expect(icns.readUInt32BE(4)).toBe(icns.length);
    let offset = 8;
    for (const [type, size] of [
      ['icp4', 16],
      ['icp5', 32],
      ['icp6', 64],
      ['ic07', 128],
      ['ic08', 256],
      ['ic09', 512],
      ['ic10', 1024],
      ['ic11', 32],
      ['ic12', 64],
      ['ic13', 256],
      ['ic14', 512],
    ] as const) {
      const length = icns.readUInt32BE(offset + 4);
      expect(icns.toString('ascii', offset, offset + 4)).toBe(type);
      expectPng(icns.subarray(offset + 8, offset + length), size);
      offset += length;
    }
    expect(offset).toBe(icns.length);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
