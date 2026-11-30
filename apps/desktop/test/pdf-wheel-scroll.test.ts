import { describe, expect, it, mock } from 'bun:test';
import { createPdfWheelScroll } from '../src/renderer/src/components/pdf/pdf-wheel-scroll';

function reader() {
  const container = {
    scrollWidth: 1200,
    scrollHeight: 1800,
    clientWidth: 600,
    clientHeight: 800,
    scrollLeft: 100,
    scrollTop: 100,
    scrollTo({
      left = this.scrollLeft,
      top = this.scrollTop,
    }: ScrollToOptions) {
      this.scrollLeft = Math.round(left);
      this.scrollTop = Math.round(top);
    },
  };
  const handleWheel = createPdfWheelScroll(container as HTMLElement);

  function wheel(
    deltaX: number,
    deltaY: number,
    timeStamp: number,
    options: Partial<WheelEvent> = {},
  ) {
    const preventDefault = mock();
    handleWheel({
      DOM_DELTA_PIXEL: 0,
      deltaMode: 0,
      deltaX,
      deltaY,
      timeStamp,
      cancelable: true,
      preventDefault,
      ...options,
    } as WheelEvent);
    return preventDefault;
  }

  return { container, wheel };
}

describe('PDF wheel axis lock', () => {
  it('holds the initial axis through sideways drift and picks a new axis after a pause', () => {
    const { container, wheel } = reader();
    expect(wheel(0, 14, 0)).toHaveBeenCalled();
    expect(wheel(4, 16, 16)).toHaveBeenCalled();
    expect(wheel(9, 2, 32)).toHaveBeenCalled();
    expect(wheel(4, 0, 48)).toHaveBeenCalled();
    expect(container.scrollLeft).toBe(100);
    expect(container.scrollTop).toBe(132);

    expect(wheel(-15, 2, 200)).toHaveBeenCalled();
    expect(wheel(-8, 9, 216)).toHaveBeenCalled();
    expect(container.scrollLeft).toBe(77);
    expect(container.scrollTop).toBe(132);
  });

  it('leaves diagonal gestures, modifier gestures, and single-axis scrolling native', () => {
    const { container, wheel } = reader();
    expect(wheel(8, 9, 0)).not.toHaveBeenCalled();
    expect(wheel(2, 14, 16)).not.toHaveBeenCalled();
    expect(wheel(2, 14, 32, { ctrlKey: true })).not.toHaveBeenCalled();
    expect(wheel(0, 14, 48, { shiftKey: true })).not.toHaveBeenCalled();
    expect(wheel(0, 3, 64, { deltaMode: 1 })).not.toHaveBeenCalled();
    container.scrollWidth = container.clientWidth;
    expect(wheel(0, 14, 80)).not.toHaveBeenCalled();
  });

  it('carries subpixel deltas and clears outward motion at the scroll edge', () => {
    const { container, wheel } = reader();
    wheel(0, 0.4, 0);
    wheel(0, 0.4, 16);
    wheel(0, 0.4, 32);
    expect(container.scrollTop).toBe(101);

    wheel(0, -200, 48);
    expect(container.scrollTop).toBe(0);
    wheel(0, 1, 64);
    expect(container.scrollTop).toBe(1);
  });
});
