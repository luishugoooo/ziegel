export const DEFAULT_SPLIT_PCT = 42;
export const MIN_SPLIT_PCT = 25;
export const MAX_SPLIT_PCT = 75;
export const MIN_PANE_WIDTH = 320;
export const SPLIT_DIVIDER_HIT_WIDTH = 44;
export const SPLIT_SNAP_PCT = 50;
export const SPLIT_SNAP_THRESHOLD_PX = 14;
export const DOUBLE_TAP_WINDOW_MS = 300;
export const PANE_HEADER_HEIGHT = 48;

export interface SplitBounds {
  min: number;
  max: number;
}

/**
 * Computes valid right-pane percentage bounds for a split container width,
 * respecting both percentage limits and minimum pane width (320pt per spec).
 */
export function splitPctBounds(containerWidth: number): SplitBounds {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { min: MIN_SPLIT_PCT, max: MAX_SPLIT_PCT };
  }
  const minFromPx = (MIN_PANE_WIDTH / containerWidth) * 100;
  const min = Math.min(45, Math.max(MIN_SPLIT_PCT, minFromPx));
  return { min, max: 100 - min };
}

/** Clamps a right-pane split percentage to valid bounds for the container width. */
export function clampSplitPct(pct: number, containerWidth: number): number {
  const { min, max } = splitPctBounds(containerWidth);
  if (!Number.isFinite(pct)) {
    return Math.min(max, Math.max(min, DEFAULT_SPLIT_PCT));
  }
  return Math.min(max, Math.max(min, pct));
}

/**
 * Computes the next right-pane split percentage from a drag start percentage
 * and horizontal gesture delta (`dx`). Dragging left (`dx < 0`) widens the
 * right pane; dragging right (`dx > 0`) widens the left pane.
 */
export function computeDraggedSplitPct(
  startPct: number,
  dx: number,
  containerWidth: number,
  options?: { snap?: boolean },
): { pct: number; snapped: boolean } {
  const safeWidth =
    Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 1;
  const deltaPct = (-dx / safeWidth) * 100;
  const clamped = clampSplitPct(startPct + deltaPct, containerWidth);
  if (
    options?.snap !== false &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0
  ) {
    const snapThresholdPct = (SPLIT_SNAP_THRESHOLD_PX / containerWidth) * 100;
    if (Math.abs(clamped - SPLIT_SNAP_PCT) <= snapThresholdPct) {
      return { pct: SPLIT_SNAP_PCT, snapped: true };
    }
  }
  return { pct: clamped, snapped: false };
}

/** Returns the pixel X coordinate of the seam between the left and right panes. */
export function dividerCenterX(
  rightPanePct: number,
  containerWidth: number,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 0;
  const clamped = clampSplitPct(rightPanePct, containerWidth);
  return ((100 - clamped) / 100) * containerWidth;
}

/**
 * Returns the left offset and width of the split divider's interactive hitbox,
 * centered on the seam and kept within the container bounds.
 */
export function dividerHitFrame(
  rightPanePct: number,
  containerWidth: number,
  hitWidth = SPLIT_DIVIDER_HIT_WIDTH,
): { left: number; width: number } {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { left: 0, width: hitWidth };
  }
  const width = Math.min(hitWidth, containerWidth);
  const center = dividerCenterX(rightPanePct, containerWidth);
  const left = Math.min(
    Math.max(0, center - width / 2),
    Math.max(0, containerWidth - width),
  );
  return { left, width };
}

/**
 * Determines which panes and split chrome are visible for landscape split-screen
 * vs compact/portrait layouts without discarding either open document on rotation.
 */
export function resolvePaneVisibility({
  hasPdf,
  hasNote,
  compact,
  compactFocus,
}: {
  hasPdf: boolean;
  hasNote: boolean;
  compact: boolean;
  compactFocus: 'pdf' | 'note';
}): { showPdf: boolean; showNote: boolean; showSplit: boolean } {
  if (!compact) {
    return {
      showPdf: hasPdf,
      showNote: hasNote,
      showSplit: hasPdf && hasNote,
    };
  }
  if (hasPdf && hasNote) {
    return {
      showPdf: compactFocus === 'pdf',
      showNote: compactFocus === 'note',
      showSplit: false,
    };
  }
  return {
    showPdf: hasPdf,
    showNote: hasNote,
    showSplit: false,
  };
}

/** Responsive docked sidebar width that gives smaller iPads more pane space. */
export function sidebarWidthForWindow(winWidth: number): number {
  if (!Number.isFinite(winWidth) || winWidth <= 0) return 264;
  return Math.min(288, Math.max(248, Math.round(winWidth * 0.24)));
}
