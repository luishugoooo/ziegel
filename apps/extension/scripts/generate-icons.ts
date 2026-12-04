import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { markSize } from '@ziegel/ui/brand-mark';

import { encodePng, markSpans } from '../../../scripts/brand-mark';

const rgb = [0xc5, 0x5c, 0x46] as const;
const samples = 8;

function rasterize(size: number): Float32Array {
  const coverage = new Float32Array(size * size);
  const scale = markSize / (size * samples);
  // Evaluate polygon intersections once per subpixel row, then fill spans in pairs.
  for (let y = 0; y < size * samples; y++) {
    const sampleY = (y + 0.5) * scale;
    const row = Math.floor(y / samples) * size;
    for (const [from, to] of markSpans(sampleY)) {
      const start = Math.ceil(from / scale - 0.5);
      const end = Math.ceil(to / scale - 0.5);
      for (let x = start; x < end; x++) {
        coverage[row + Math.floor(x / samples)] += 1 / (samples * samples);
      }
    }
  }
  return coverage;
}

function rgbaScanlines(
  size: number,
  coverage: Float32Array,
  opacity: number,
): Uint8Array {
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

  return pixels;
}

export async function generateIcons(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Promise.all(
    [16, 32, 48, 128].flatMap((size) => {
      const coverage = rasterize(size);
      return [
        Bun.write(
          join(directory, `ziegel-${size}.png`),
          encodePng(size, rgbaScanlines(size, coverage, 1)),
        ),
        Bun.write(
          join(directory, `ziegel-dim-${size}.png`),
          encodePng(size, rgbaScanlines(size, coverage, 0.45)),
        ),
      ];
    }),
  );
}
