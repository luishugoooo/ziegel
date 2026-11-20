import type { HighlightColor, HighlightRect } from '@maple/shared';

export const colors: HighlightColor[] = ['amber', 'maple', 'sage', 'slate'];
export const zoomSteps = [
  50, 67, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400,
];

export function stepZoom(percent: number, direction: number) {
  return direction > 0
    ? (zoomSteps.find((step) => step > percent + 0.5) ?? 400)
    : (zoomSteps.filter((step) => step < percent - 0.5).at(-1) ?? 50);
}

export function normalizedRects(
  rects: DOMRectList,
  page: DOMRect,
): HighlightRect[] {
  return Array.from(rects).flatMap((rect) => {
    const left = Math.max(page.left, rect.left);
    const top = Math.max(page.top, rect.top);
    const right = Math.min(page.right, rect.right);
    const bottom = Math.min(page.bottom, rect.bottom);
    if (right - left < 0.5 || bottom - top < 0.5) return [];
    return [
      {
        x: (left - page.left) / page.width,
        y: (top - page.top) / page.height,
        width: (right - left) / page.width,
        height: (bottom - top) / page.height,
      },
    ];
  });
}

export function rotateRect(
  rect: HighlightRect,
  rotation: number,
): HighlightRect {
  const { x, y, width, height } = rect;
  switch ((rotation + 360) % 360) {
    case 90:
      return {
        x: Math.max(0, 1 - (y + height)),
        y: x,
        width: height,
        height: width,
      };
    case 180:
      return {
        x: Math.max(0, 1 - (x + width)),
        y: Math.max(0, 1 - (y + height)),
        width,
        height,
      };
    case 270:
      return {
        x: y,
        y: Math.max(0, 1 - (x + width)),
        width: height,
        height: width,
      };
    default:
      return rect;
  }
}

export function rectStyle({ x, y, width, height }: HighlightRect) {
  return `left:${x * 100}%;top:${y * 100}%;width:${width * 100}%;height:${height * 100}%`;
}

export function observeNear(
  node: HTMLElement,
  callback: (visible: boolean) => void,
) {
  const observer = new IntersectionObserver(
    ([entry]) => callback(entry.isIntersecting),
    {
      root: node.closest('[data-pdf-scroll]'),
      rootMargin: '600px 0px',
    },
  );
  observer.observe(node);
  return { destroy: () => observer.disconnect() };
}

export interface FindHit {
  page: number;
  start: number;
  end: number;
}
