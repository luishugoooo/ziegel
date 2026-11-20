import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

// Vertices of the design spec §5 path, in its 16 × 16 viewBox.
const leaf = [
  [8, 0.5],
  [9.5, 3.5],
  [11, 2.75],
  [10.25, 6.75],
  [13.25, 4.25],
  [13.5, 5.75],
  [15.5, 5.5],
  [13.75, 8.5],
  [14.75, 9.25],
  [11.25, 11],
  [11.75, 12.25],
  [8.625, 11.5],
  [8.625, 15.25],
  [7.375, 15.25],
  [7.375, 11.5],
  [4.25, 12.25],
  [4.75, 11],
  [1.25, 9.25],
  [2.25, 8.5],
  [0.5, 5.5],
  [2.5, 5.75],
  [2.75, 4.25],
  [5.75, 6.75],
  [5, 2.75],
  [6.5, 3.5],
] as const;

const rgb = [0xc5, 0x5c, 0x46] as const;
const samples = 8;

function rasterize(size: number): Float32Array {
  const coverage = new Float32Array(size * size);
  const scale = 16 / (size * samples);
  // Evaluate polygon intersections once per subpixel row, then fill spans in pairs.
  for (let y = 0; y < size * samples; y++) {
    const sampleY = (y + 0.5) * scale;
    const crossings: number[] = [];
    for (let i = 0; i < leaf.length; i++) {
      const [x1, y1] = leaf[i];
      const [x2, y2] = leaf[(i + 1) % leaf.length];
      if (y1 > sampleY !== y2 > sampleY) {
        crossings.push(x1 + ((sampleY - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    crossings.sort((a, b) => a - b);
    const row = Math.floor(y / samples) * size;
    for (let i = 0; i < crossings.length; i += 2) {
      const start = Math.ceil(crossings[i] / scale - 0.5);
      const end = Math.ceil(crossings[i + 1] / scale - 0.5);
      for (let x = start; x < end; x++) {
        coverage[row + Math.floor(x / samples)] += 1 / (samples * samples);
      }
    }
  }
  return coverage;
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

function encodePng(
  size: number,
  coverage: Float32Array,
  opacity: number,
): Blob {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 6], 8); // 8 bits per channel, RGBA.

  // Each scanline starts with a zero byte for the PNG "None" filter.
  const stride = size * 4 + 1;
  const pixels = new Uint8Array(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = y * stride + 1 + x * 4;
      pixels.set(rgb, offset);
      pixels[offset + 3] = Math.round(255 * opacity * coverage[y * size + x]);
    }
  }

  return new Blob([
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

export async function generateIcons(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Promise.all(
    [16, 32, 48, 128].flatMap((size) => {
      const coverage = rasterize(size);
      return [
        Bun.write(
          join(directory, `maple-${size}.png`),
          encodePng(size, coverage, 1),
        ),
        Bun.write(
          join(directory, `maple-dim-${size}.png`),
          encodePng(size, coverage, 0.45),
        ),
      ];
    }),
  );
}
