import { describe, expect, test } from 'bun:test';
import {
  clampSplitPct,
  computeDraggedSplitPct,
  DEFAULT_SPLIT_PCT,
  dividerCenterX,
  dividerHitFrame,
  MAX_SPLIT_PCT,
  MIN_PANE_WIDTH,
  MIN_SPLIT_PCT,
  resolvePaneVisibility,
  SPLIT_DIVIDER_HIT_WIDTH,
  SPLIT_SNAP_PCT,
  sidebarWidthForWindow,
  splitPctBounds,
} from '../src/workspace/splitLayout';

describe('splitPctBounds & clampSplitPct', () => {
  test('uses percentage bounds on wide iPad displays', () => {
    const bounds = splitPctBounds(1366);
    expect(bounds).toEqual({ min: MIN_SPLIT_PCT, max: MAX_SPLIT_PCT });
    expect(clampSplitPct(10, 1366)).toBe(MIN_SPLIT_PCT);
    expect(clampSplitPct(90, 1366)).toBe(MAX_SPLIT_PCT);
    expect(clampSplitPct(42, 1366)).toBe(42);
  });

  test('enforces 320pt minimum pane width on narrower split containers', () => {
    // 1024pt iPad with 248pt docked sidebar -> 776pt panes container
    const width = 776;
    const bounds = splitPctBounds(width);
    const minPx = (bounds.min / 100) * width;
    const maxRightPx = (bounds.max / 100) * width;
    expect(minPx).toBeCloseTo(MIN_PANE_WIDTH, 1);
    expect(width - maxRightPx).toBeCloseTo(MIN_PANE_WIDTH, 1);
    expect(clampSplitPct(20, width)).toBe(bounds.min);
    expect(clampSplitPct(85, width)).toBe(bounds.max);
  });

  test('never inverts min/max bounds even below 2 * MIN_PANE_WIDTH', () => {
    const bounds = splitPctBounds(500);
    expect(bounds.min).toBe(45);
    expect(bounds.max).toBe(55);
    expect(bounds.min).toBeLessThan(bounds.max);
  });

  test('handles non-finite or zero widths gracefully', () => {
    expect(splitPctBounds(0)).toEqual({
      min: MIN_SPLIT_PCT,
      max: MAX_SPLIT_PCT,
    });
    expect(clampSplitPct(Number.NaN, 1200)).toBe(DEFAULT_SPLIT_PCT);
  });
});

describe('computeDraggedSplitPct', () => {
  test('dragging left widens the right pane and dragging right widens the left pane', () => {
    const width = 1400;
    const leftDrag = computeDraggedSplitPct(40, -210, width, { snap: false });
    expect(leftDrag.pct).toBeCloseTo(55, 5);
    expect(leftDrag.snapped).toBe(false);

    const rightDrag = computeDraggedSplitPct(40, 140, width, { snap: false });
    expect(rightDrag.pct).toBeCloseTo(30, 5);
    expect(rightDrag.snapped).toBe(false);
  });

  test('magnetically snaps to 50/50 within threshold and releases cleanly outside it', () => {
    const width = 1000;
    // Start at 42% (seam at 580px). Dragging -72px moves right pane to 49.2% (8px from 50%).
    const nearCenter = computeDraggedSplitPct(42, -72, width);
    expect(nearCenter).toEqual({ pct: SPLIT_SNAP_PCT, snapped: true });

    // Dragging -200px moves right pane to 62%, well outside snap threshold.
    const farFromCenter = computeDraggedSplitPct(42, -200, width);
    expect(farFromCenter.pct).toBeCloseTo(62, 5);
    expect(farFromCenter.snapped).toBe(false);
  });

  test('clamps extreme drags to valid bounds', () => {
    const width = 1100;
    const bounds = splitPctBounds(width);
    expect(computeDraggedSplitPct(42, -900, width).pct).toBe(bounds.max);
    expect(computeDraggedSplitPct(42, 900, width).pct).toBe(bounds.min);
  });
});

describe('dividerCenterX & dividerHitFrame', () => {
  test('centers a >=44pt hitbox directly over the pane seam', () => {
    expect(SPLIT_DIVIDER_HIT_WIDTH).toBeGreaterThanOrEqual(44);
    const width = 1200;
    const center = dividerCenterX(40, width);
    expect(center).toBeCloseTo(720, 5);

    const frame = dividerHitFrame(40, width);
    expect(frame.width).toBe(SPLIT_DIVIDER_HIT_WIDTH);
    expect(frame.left + frame.width / 2).toBeCloseTo(center, 5);
    expect(frame.left).toBeGreaterThanOrEqual(0);
    expect(frame.left + frame.width).toBeLessThanOrEqual(width);
  });

  test('keeps hitbox inside container bounds on narrow widths', () => {
    const frame = dividerHitFrame(50, 30);
    expect(frame.left).toBe(0);
    expect(frame.width).toBe(30);
  });
});

describe('resolvePaneVisibility & sidebarWidthForWindow', () => {
  test('shows both panes and split divider in landscape when both are open', () => {
    expect(
      resolvePaneVisibility({
        hasPdf: true,
        hasNote: true,
        compact: false,
        compactFocus: 'pdf',
      }),
    ).toEqual({ showPdf: true, showNote: true, showSplit: true });
  });

  test('shows only focused pane without split divider in compact/portrait when both are open', () => {
    expect(
      resolvePaneVisibility({
        hasPdf: true,
        hasNote: true,
        compact: true,
        compactFocus: 'note',
      }),
    ).toEqual({ showPdf: false, showNote: true, showSplit: false });

    expect(
      resolvePaneVisibility({
        hasPdf: true,
        hasNote: true,
        compact: true,
        compactFocus: 'pdf',
      }),
    ).toEqual({ showPdf: true, showNote: false, showSplit: false });
  });

  test('scales docked sidebar responsively between 248pt and 288pt', () => {
    expect(sidebarWidthForWindow(960)).toBe(248);
    expect(sidebarWidthForWindow(1100)).toBe(264);
    expect(sidebarWidthForWindow(1366)).toBe(288);
  });
});
