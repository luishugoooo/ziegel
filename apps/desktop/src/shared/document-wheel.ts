export const MIN_ZOOM = 50;
export const MAX_ZOOM = 400;
export const READING_LINE = 0.28;

// The main process also embeds these functions in the Tinymist iframe.
// Keep them self-contained and independent of browser globals.
export function wheelZoomFactor(deltaY: number, deltaMode = 0) {
  const pixels =
    deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 100 : deltaY;
  const clampedDelta = Math.max(-25, Math.min(25, pixels));
  return Math.exp(-clampedDelta * 0.01);
}

interface ScrollWheelEvent {
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  timeStamp: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

export function createWheelScroll(container: {
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  scrollLeft: number;
  scrollTop: number;
  scrollTo(options: { left?: number; top?: number; behavior: 'instant' }): void;
}) {
  const GESTURE_GAP_MS = 120;
  const AXIS_DOMINANCE = 1.5;
  let lastWheelAt = -Infinity;
  let axis: 'x' | 'y' | undefined;
  let remainder = 0;

  return (event: ScrollWheelEvent) => {
    const { deltaMode, deltaX, deltaY, timeStamp } = event;
    if (
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey ||
      deltaMode !== 0
    ) {
      lastWheelAt = -Infinity;
      return;
    }
    if (!event.cancelable || event.defaultPrevented || (!deltaX && !deltaY))
      return;
    const maxLeft = container.scrollWidth - container.clientWidth;
    const maxTop = container.scrollHeight - container.clientHeight;
    if (maxLeft <= 0 || maxTop <= 0) {
      lastWheelAt = -Infinity;
      return;
    }

    // Hold the initial axis through the swipe and its momentum.
    if (timeStamp - lastWheelAt >= GESTURE_GAP_MS) {
      remainder = 0;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);
      axis =
        horizontal >= vertical * AXIS_DOMINANCE
          ? 'x'
          : vertical >= horizontal * AXIS_DOMINANCE
            ? 'y'
            : undefined;
    }
    lastWheelAt = timeStamp;
    if (!axis) return;

    event.preventDefault();
    const horizontal = axis === 'x';
    const delta = horizontal ? deltaX : deltaY;
    if (!delta) return;

    const offset = horizontal ? container.scrollLeft : container.scrollTop;
    const limit = horizontal ? maxLeft : maxTop;
    const target = Math.max(0, Math.min(limit, offset + delta + remainder));
    container.scrollTo({
      [horizontal ? 'left' : 'top']: target,
      behavior: 'instant',
    });
    // Scroll offsets can round to device pixels. Carry the unsent fraction forward.
    remainder =
      target - (horizontal ? container.scrollLeft : container.scrollTop);
  };
}
