const paths = [
  'M 11.31 28.43 Q 10.00 27.70 11.31 26.97 L 34.19 14.23 Q 35.50 13.50 36.81 14.23 L 52.69 23.07 Q 54.00 23.80 52.69 24.53 L 29.81 37.27 Q 28.50 38.00 27.19 37.27 Z M 17.22 28.03 Q 16.65 27.71 17.22 27.39 L 20.92 25.33 Q 21.49 25.01 22.06 25.33 L 25.55 27.26 Q 26.12 27.58 25.55 27.90 L 21.84 29.96 Q 21.27 30.28 20.70 29.96 Z M 24.23 24.12 Q 23.66 23.80 24.23 23.48 L 27.93 21.43 Q 28.50 21.11 29.07 21.43 L 32.56 23.36 Q 33.13 23.68 32.56 24.00 L 28.85 26.06 Q 28.28 26.38 27.71 26.06 Z M 31.24 20.22 Q 30.67 19.90 31.24 19.58 L 34.95 17.52 Q 35.52 17.20 36.09 17.52 L 39.57 19.46 Q 40.14 19.78 39.57 20.10 L 35.87 22.15 Q 35.30 22.47 34.73 22.15 Z M 24.43 32.04 Q 23.86 31.72 24.43 31.40 L 28.14 29.35 Q 28.71 29.03 29.28 29.35 L 32.76 31.28 Q 33.33 31.60 32.76 31.92 L 29.06 33.98 Q 28.49 34.30 27.92 33.98 Z M 31.44 28.14 Q 30.87 27.82 31.44 27.50 L 35.15 25.44 Q 35.72 25.12 36.29 25.44 L 39.77 27.38 Q 40.34 27.70 39.77 28.02 L 36.07 30.07 Q 35.50 30.39 34.93 30.07 Z M 38.46 24.23 Q 37.89 23.91 38.46 23.59 L 42.16 21.54 Q 42.73 21.22 43.30 21.54 L 46.79 23.47 Q 47.36 23.79 46.79 24.11 L 43.08 26.17 Q 42.51 26.49 41.94 26.17 Z',
  'M 10.00 32.40 Q 10.00 30.90 11.31 31.63 L 25.53 39.54 Q 26.84 40.27 26.84 41.77 L 26.84 48.37 Q 26.84 49.87 25.53 49.14 L 11.31 41.23 Q 10.00 40.50 10.00 39.00 Z',
  'M 30.16 41.78 Q 30.16 40.28 31.47 39.55 L 52.69 27.73 Q 54.00 27.00 54.00 28.50 L 54.00 35.10 Q 54.00 36.60 52.69 37.33 L 31.47 49.15 Q 30.16 49.88 30.16 48.38 Z',
];

export const markSize = 64;
export const markSvgPaths = [
  `<path fill-rule="evenodd" d="${paths[0]}"/>`,
  ...paths.slice(1).map((path) => `<path d="${path}"/>`),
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

const shapes = paths.map(flattenPath);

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
