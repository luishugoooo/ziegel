import { deflateSync } from 'node:zlib';
import { markPaths } from '../packages/ui/src/brand-mark';

export const markSvgPaths = [
  `<path fill-rule="evenodd" d="${markPaths[0]}"/>`,
  ...markPaths.slice(1).map((path) => `<path d="${path}"/>`),
];

type Point = [x: number, y: number];

function flattenPath(path: string): Point[][] {
  const tokens = path.split(' ');
  const contours: Point[][] = [];
  let contour: Point[] = [];
  let index = 0;
  const readPoint = (): Point => [
    Number(tokens[index++]),
    Number(tokens[index++]),
  ];

  while (index < tokens.length) {
    const command = tokens[index++];
    switch (command) {
      case 'M':
        contour = [readPoint()];
        break;
      case 'L':
        contour.push(readPoint());
        break;
      case 'Q': {
        const [x, y] = contour[contour.length - 1];
        const [cx, cy] = readPoint();
        const [endX, endY] = readPoint();
        const steps = 24;
        for (let step = 1; step <= steps; step++) {
          const t = step / steps;
          const u = 1 - t;
          contour.push([
            u * u * x + 2 * u * t * cx + t * t * endX,
            u * u * y + 2 * u * t * cy + t * t * endY,
          ]);
        }
        break;
      }
      case 'Z':
        contours.push(contour);
        break;
      default:
        throw new Error(`Unsupported brand mark path command: ${command}`);
    }
  }
  return contours;
}

const shapes = markPaths.map(flattenPath);

export function markSpans(y: number): [start: number, end: number][] {
  const spans: [number, number][] = [];
  for (const contours of shapes) {
    const crossings: number[] = [];
    for (const contour of contours) {
      for (let i = 0; i < contour.length; i++) {
        const [x1, y1] = contour[i];
        const [x2, y2] = contour[(i + 1) % contour.length];
        if (y1 > y !== y2 > y) {
          crossings.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
        }
      }
    }
    // Pair crossings within each path so the top face uses the even-odd rule.
    crossings.sort((a, b) => a - b);
    for (let i = 0; i < crossings.length; i += 2) {
      spans.push([crossings[i], crossings[i + 1]]);
    }
  }
  return spans;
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

export function encodePng(size: number, scanlines: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
