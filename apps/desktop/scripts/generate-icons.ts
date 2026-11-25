import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { markSize, markSpans, markSvgPaths } from '../../../scripts/brand-mark';

const tile = [0xa7, 0x44, 0x30] as const;
const paper = [0xfb, 0xf9, 0xf5] as const;
const radius = 0.22;
const samples = 8;

function rasterize(size: number): Uint8Array {
  const stride = size * 4 + 1;
  const pixels = new Uint8Array(stride * size);
  for (let row = 0; row < size; row++) {
    const tileCoverage = new Float64Array(size);
    const markCoverage = new Float64Array(size);
    for (let subrow = 0; subrow < samples; subrow++) {
      const y = (row + (subrow + 0.5) / samples) / size;
      const cornerY = Math.max(radius - y, y - (1 - radius), 0);
      const inset = radius - Math.sqrt(radius ** 2 - cornerY ** 2);
      fillSpan(tileCoverage, inset * size, (1 - inset) * size);

      for (const [start, end] of markSpans(y * markSize)) {
        fillSpan(
          markCoverage,
          (start * size) / markSize,
          (end * size) / markSize,
        );
      }
    }

    for (let column = 0; column < size; column++) {
      const offset = row * stride + 1 + column * 4;
      const ink = markCoverage[column] / samples;
      for (let channel = 0; channel < 3; channel++) {
        pixels[offset + channel] = Math.round(
          tile[channel] + (paper[channel] - tile[channel]) * ink,
        );
      }
      pixels[offset + 3] = Math.round((255 * tileCoverage[column]) / samples);
    }
  }
  return pixels;
}

function fillSpan(coverage: Float64Array, start: number, end: number): void {
  for (let x = Math.floor(start); x < Math.ceil(end); x++) {
    coverage[x] += Math.min(x + 1, end) - Math.max(x, start);
  }
}

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const buffer = new Uint8Array(12 + data.length);
  const view = new DataView(buffer.buffer);
  view.setUint32(0, data.length);
  buffer.set(new TextEncoder().encode(type), 4);
  buffer.set(data, 8);
  view.setUint32(8 + data.length, crc32(buffer.subarray(4, 8 + data.length)));
  return buffer;
}

function encodePng(size: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rasterize(size))),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icnsEntries = [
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
] as const;

function encodeIco(images: Map<number, Buffer>): Buffer {
  const directory = Buffer.alloc(6 + 16 * icoSizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(icoSizes.length, 4);
  let offset = directory.length;
  const entries = icoSizes.map((size, index) => {
    const image = getImage(images, size);
    const entry = 6 + index * 16;
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(image.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += image.length;
    return image;
  });
  return Buffer.concat([directory, ...entries]);
}

function encodeIcns(images: Map<number, Buffer>): Buffer {
  const entries = icnsEntries.flatMap(([type, size]) => {
    const png = getImage(images, size);
    return [icnsHeader(type, png.length + 8), png];
  });
  const size = 8 + entries.reduce((sum, entry) => sum + entry.length, 0);
  return Buffer.concat([icnsHeader('icns', size), ...entries]);
}

function icnsHeader(type: string, size: number): Buffer {
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32BE(size, 4);
  return header;
}

function getImage(images: Map<number, Buffer>, size: number): Buffer {
  const image = images.get(size);
  if (!image) throw new Error(`Missing ${size}px icon`);
  return image;
}

export async function generateIcons(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const sizes = new Set([...icoSizes, ...icnsEntries.map(([, size]) => size)]);
  const images = new Map([...sizes].map((size) => [size, encodePng(size)]));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" rx="225.28" fill="#a74430"/>
  <g transform="scale(16)" fill="#fbf9f5">
${markSvgPaths.map((path) => `    ${path}`).join('\n')}
  </g>
</svg>
`;
  await Promise.all([
    Bun.write(join(directory, 'icon.svg'), svg),
    Bun.write(join(directory, 'icon.png'), getImage(images, 1024)),
    Bun.write(join(directory, 'icon.ico'), encodeIco(images)),
    Bun.write(join(directory, 'icon.icns'), encodeIcns(images)),
  ]);
}

if (import.meta.main) await generateIcons(join(import.meta.dir, '../build'));
