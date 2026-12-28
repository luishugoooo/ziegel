import { describe, expect, it } from 'bun:test';
import {
  clampZoom,
  FREEHAND_STROKE_WIDTHS,
  freehandPathLength,
  highlightLineRects,
  hitTestFreehandHighlight,
  isPdfRenderCancelled,
  MAX_ZOOM,
  MIN_ZOOM,
  pdfPageLabel,
  resolvePdfPageInput,
  rotatePoint,
  simplifyFreehandPoints,
  stepZoom,
  strokeSvgPath,
  strokesBoundingRect,
  zoomFromWheel,
} from '../src/renderer/src/components/pdf/pdf-model';

describe('PDF page labels', () => {
  const labels = ['Cover', 'iv', '1', 'S-1', '1', ''];

  it('displays embedded labels and falls back to the PDF position', () => {
    expect(pdfPageLabel(2, labels)).toBe('iv');
    expect(pdfPageLabel(3, labels)).toBe('1');
    expect(pdfPageLabel(6, labels)).toBe('6');
    expect(pdfPageLabel(2, null)).toBe('2');
  });

  it('resolves labels, including duplicate labels and explicit PDF positions', () => {
    expect(resolvePdfPageInput('1', 2, labels.length, labels)).toBe(3);
    expect(resolvePdfPageInput('1', 5, labels.length, labels)).toBe(5);
    expect(resolvePdfPageInput('#1', 5, labels.length, labels)).toBe(1);
    expect(resolvePdfPageInput(' S-1 ', 2, labels.length, labels)).toBe(4);
    expect(resolvePdfPageInput('2', 3, labels.length, labels)).toBe(2);
    expect(resolvePdfPageInput('6', 3, labels.length, labels)).toBe(6);
    expect(resolvePdfPageInput('2', 3, labels.length, null)).toBe(2);
    expect(resolvePdfPageInput('7', 3, labels.length, labels)).toBeUndefined();
  });
});

describe('pdf-model zoom helpers', () => {
  it('clamps zoom to supported bounds', () => {
    expect(clampZoom(10)).toBe(MIN_ZOOM);
    expect(clampZoom(125)).toBe(125);
    expect(clampZoom(999)).toBe(MAX_ZOOM);
  });

  it('scales smoothly on touchpad pinch wheel events and stays clamped', () => {
    const zoomedIn = zoomFromWheel(100, -10);
    expect(zoomedIn).toBeGreaterThan(100);
    expect(zoomedIn).toBeLessThan(120);

    const zoomedOut = zoomFromWheel(zoomedIn, 10);
    expect(zoomedOut).toBeCloseTo(100, 6);

    // Line-mode and page-mode wheel deltas scale proportionally without jumping to bounds
    expect(zoomFromWheel(100, -1, 1)).toBeGreaterThan(100);
    expect(zoomFromWheel(100, 1, 2)).toBeLessThan(100);

    // Huge spikes are bounded per event and overall zoom respects MIN_ZOOM/MAX_ZOOM
    expect(zoomFromWheel(100, -5000)).toBeLessThan(140);
    expect(zoomFromWheel(MAX_ZOOM, -50)).toBe(MAX_ZOOM);
    expect(zoomFromWheel(MIN_ZOOM, 50)).toBe(MIN_ZOOM);
  });

  it('steps across discrete preset zoom stops', () => {
    expect(stepZoom(100, 1)).toBe(110);
    expect(stepZoom(100, -1)).toBe(90);
    expect(stepZoom(112, 1)).toBe(125);
    expect(stepZoom(112, -1)).toBe(110);
  });
});

describe('PDF highlight geometry', () => {
  function rect(x: number, y: number, width: number, height: number) {
    return {
      x: x / 1000,
      y: y / 1600,
      width: width / 1000,
      height: height / 1600,
    };
  }

  it('joins word gaps and overlapping span and glyph boxes on the same line', () => {
    const start = rect(108, 850, 64, 29);
    const span = rect(172, 852, 15, 25);
    const glyphs = rect(172, 850, 15, 29);
    const end = rect(189, 850, 98, 29);
    const lines = highlightLineRects([start, span, glyphs, end], 1.6);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ x: start.x, y: start.y });
    expect(lines[0].width).toBeCloseTo(0.179, 10);
    expect(lines[0].height).toBeCloseTo(start.height, 10);
    expect(start).toEqual(rect(108, 850, 64, 29));
  });

  it('keeps separate columns and adjacent lines in selection order', () => {
    const right = rect(500, 850, 90, 29);
    const left = rect(108, 850, 90, 29);
    const nextLine = rect(100, 880, 180, 29);

    expect(highlightLineRects([right, left, nextLine], 1.6)).toEqual([
      right,
      left,
      nextLine,
    ]);
  });
});

describe('freehand highlight geometry', () => {
  it('rotates normalized points and inverts cleanly across quarter turns', () => {
    const point = { x: 0.25, y: 0.7 };
    for (const angle of [0, 90, 180, 270]) {
      const rotated = rotatePoint(point, angle);
      const restored = rotatePoint(rotated, -angle);
      expect(restored.x).toBeCloseTo(point.x, 6);
      expect(restored.y).toBeCloseTo(point.y, 6);
    }
    expect(rotatePoint({ x: 0.2, y: 0.3 }, 90)).toEqual({ x: 0.7, y: 0.2 });
  });

  it('simplifies collinear points while keeping sharp corners', () => {
    const straight = [
      { x: 0.1, y: 0.2 },
      { x: 0.2, y: 0.2 },
      { x: 0.3, y: 0.2001 },
      { x: 0.4, y: 0.2 },
      { x: 0.5, y: 0.2 },
    ];
    expect(simplifyFreehandPoints(straight, 0.0012, 1.4)).toEqual([
      { x: 0.1, y: 0.2 },
      { x: 0.5, y: 0.2 },
    ]);

    const corner = [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.5, y: 0.1 },
      { x: 0.5, y: 0.5 },
    ];
    expect(simplifyFreehandPoints(corner, 0.0012, 1.4)).toEqual([
      { x: 0.1, y: 0.1 },
      { x: 0.5, y: 0.1 },
      { x: 0.5, y: 0.5 },
    ]);
  });

  it('computes clamped bounding rects and smooth SVG paths', () => {
    const stroke = {
      points: [
        { x: 0.01, y: 0.5 },
        { x: 0.5, y: 0.5 },
        { x: 0.99, y: 0.5 },
      ],
      width: FREEHAND_STROKE_WIDTHS.highlighter,
      style: 'highlighter' as const,
    };
    const bounds = strokesBoundingRect([stroke], 1.4);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1);
    expect(bounds.y).toBeLessThan(0.5);
    expect(bounds.y + bounds.height).toBeGreaterThan(0.5);

    const path = strokeSvgPath(stroke.points, 0, 600, 840);
    expect(path).toContain('M 6 420');
    expect(path).toContain('Q 300 420');
    expect(path).toContain('L 594 420');
    expect(freehandPathLength(stroke.points, 600, 840, 0)).toBeCloseTo(588, 1);
  });

  it('hit-tests stroke paths accurately without matching empty interiors', () => {
    const squareLoop = {
      kind: 'pdf' as const,
      page: 1,
      rects: [],
      strokes: [
        {
          points: [
            { x: 0.2, y: 0.2 },
            { x: 0.8, y: 0.2 },
            { x: 0.8, y: 0.8 },
            { x: 0.2, y: 0.8 },
            { x: 0.2, y: 0.2 },
          ],
          width: FREEHAND_STROKE_WIDTHS.pen,
          style: 'pen' as const,
        },
      ],
    };

    // On top edge (x=500, y=200 on 1000x1000 viewport)
    expect(hitTestFreehandHighlight(500, 200, squareLoop, 0, 1000, 1000)).toBe(
      true,
    );
    // Inside empty center (x=500, y=500) must NOT match
    expect(hitTestFreehandHighlight(500, 500, squareLoop, 0, 1000, 1000)).toBe(
      false,
    );
    // Rotated 90deg clockwise: original top edge y=0.2 moves to right edge x=0.8
    expect(hitTestFreehandHighlight(800, 500, squareLoop, 90, 1000, 1000)).toBe(
      true,
    );
  });
});

describe('isPdfRenderCancelled', () => {
  it('recognizes PDF.js cancellation exceptions and ignores real render errors', () => {
    const cancelled = new Error('Rendering cancelled, page 4');
    cancelled.name = 'RenderingCancelledException';
    expect(isPdfRenderCancelled(cancelled)).toBe(true);

    const aborted = new Error('TextLayer task cancelled.');
    aborted.name = 'AbortException';
    expect(isPdfRenderCancelled(aborted)).toBe(true);

    expect(isPdfRenderCancelled({ name: 'RenderingCancelledException' })).toBe(
      true,
    );
    expect(isPdfRenderCancelled(new Error('Corrupt font stream'))).toBe(false);
    expect(isPdfRenderCancelled(null)).toBe(false);
    expect(isPdfRenderCancelled(undefined)).toBe(false);
    expect(isPdfRenderCancelled('RenderingCancelledException')).toBe(false);
  });
});
