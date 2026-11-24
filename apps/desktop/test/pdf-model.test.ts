import { describe, expect, it } from 'bun:test';
import {
  clampZoom,
  highlightLineRects,
  MAX_ZOOM,
  MIN_ZOOM,
  stepZoom,
  zoomFromWheel,
} from '../src/renderer/src/components/pdf/pdf-model';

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
