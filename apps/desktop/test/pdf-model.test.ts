import { describe, expect, it } from 'bun:test';
import {
  clampZoom,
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
