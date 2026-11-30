const GESTURE_GAP_MS = 120;
const AXIS_DOMINANCE = 1.5;

export function createPdfWheelScroll(container: HTMLElement) {
  let lastWheelAt = -Infinity;
  let axis: 'x' | 'y' | undefined;
  let remainder = 0;

  return (event: WheelEvent) => {
    const { deltaMode, deltaX, deltaY, timeStamp } = event;
    if (
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey ||
      deltaMode !== event.DOM_DELTA_PIXEL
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
