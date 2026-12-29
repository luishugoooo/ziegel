import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { markSize } from '@ziegel/ui/brand-mark';

import { encodePng, markSpans } from '../../../scripts/brand-mark';

const tile = [0xa7, 0x44, 0x30] as const;
const paper = [0xfb, 0xf9, 0xf5] as const;
const samples = 8;

function rasterizeOpaque(size: number): Uint8Array {
  const stride = size * 4 + 1;
  const pixels = new Uint8Array(stride * size);
  for (let row = 0; row < size; row++) {
    const markCoverage = new Float64Array(size);
    for (let subrow = 0; subrow < samples; subrow++) {
      const y = (row + (subrow + 0.5) / samples) / size;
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
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

function fillSpan(coverage: Float64Array, start: number, end: number): void {
  for (let x = Math.floor(start); x < Math.ceil(end); x++) {
    coverage[x] += Math.min(x + 1, end) - Math.max(x, start);
  }
}

export async function generateMobileIcon(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Bun.write(
    join(directory, 'icon.png'),
    encodePng(1024, rasterizeOpaque(1024)),
  );
}

if (import.meta.main) {
  await generateMobileIcon(join(import.meta.dir, '../assets'));
}
