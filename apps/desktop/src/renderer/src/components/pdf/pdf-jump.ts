export interface PdfReadingPosition {
  page: number;
  offset: number;
  left: number;
}

export interface PdfJumpOrigin extends PdfReadingPosition {
  sequence: number;
}

export const MAX_JUMP_HISTORY = 50;

const MIN_SCROLL_DELTA_PX = 16;
const SAME_PAGE_MIN_DELTA_PX = 48;
const SAME_PAGE_MAX_DELTA_PX = 160;
const SAME_PAGE_HORIZONTAL_DELTA_PX = 120;
const SAME_POSITION_OFFSET_TOLERANCE = 0.08;
const SAME_POSITION_LEFT_TOLERANCE_PX = 24;

export function isSameReadingPosition(
  a: PdfReadingPosition,
  b: PdfReadingPosition,
): boolean {
  return (
    a.page === b.page &&
    Math.abs(a.offset - b.offset) < SAME_POSITION_OFFSET_TOLERANCE &&
    Math.abs(a.left - b.left) < SAME_POSITION_LEFT_TOLERANCE_PX
  );
}

export function isSignificantJump(
  from: { page: number; scrollTop: number; scrollLeft: number },
  to: { page: number; scrollTop: number; scrollLeft: number },
  viewportHeight: number,
): boolean {
  const deltaY = Math.abs(to.scrollTop - from.scrollTop);
  const deltaX = Math.abs(to.scrollLeft - from.scrollLeft);
  if (deltaY < MIN_SCROLL_DELTA_PX && deltaX < MIN_SCROLL_DELTA_PX) {
    return false;
  }
  if (from.page !== to.page) return true;
  const verticalThreshold = Math.min(
    SAME_PAGE_MAX_DELTA_PX,
    Math.max(SAME_PAGE_MIN_DELTA_PX, viewportHeight * 0.25),
  );
  return deltaY >= verticalThreshold || deltaX >= SAME_PAGE_HORIZONTAL_DELTA_PX;
}

export function scrollForPdfJump(
  container: HTMLElement,
  target: {
    sequence: number;
    page: number;
    top: number;
    left?: number;
    animate?: boolean;
    recordHistory?: boolean;
    origin?: { position: PdfReadingPosition; hidden?: boolean };
    destinationOffset?: number;
  },
  history: PdfJumpOrigin[],
  readingPosition: () => PdfReadingPosition | undefined,
  maxEntries = MAX_JUMP_HISTORY,
): boolean {
  const { sequence, page, left: rawLeft = container.scrollLeft } = target;
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
  const top = Math.max(0, Math.min(maxTop, target.top));
  const left = Math.max(0, Math.min(maxLeft, rawLeft));
  const distance = Math.abs(top - container.scrollTop);

  // A search or snippet jump may first reveal a page, then refine the same jump
  // once its text layer renders; consecutive Find steps also share a sequence.
  let recorded = false;
  if (target.recordHistory !== false && history.at(-1)?.sequence !== sequence) {
    const origin = target.origin?.position ?? readingPosition();
    if (origin) {
      const shouldRecord = target.origin?.hidden
        ? !isSameReadingPosition(origin, {
            page,
            offset: target.destinationOffset ?? 0,
            left,
          })
        : isSignificantJump(
            {
              page: origin.page,
              scrollTop: container.scrollTop,
              scrollLeft: container.scrollLeft,
            },
            { page, scrollTop: top, scrollLeft: left },
            container.clientHeight,
          );
      if (shouldRecord) {
        const entry: PdfJumpOrigin = {
          page: origin.page,
          offset: Number.isFinite(origin.offset) ? origin.offset : 0,
          left: Number.isFinite(origin.left) ? Math.max(0, origin.left) : 0,
          sequence,
        };
        const last = history.at(-1);
        if (last && isSameReadingPosition(last, entry)) {
          history[history.length - 1] = entry;
        } else {
          history.push(entry);
          if (history.length > maxEntries) {
            history.splice(0, history.length - maxEntries);
          }
        }
        recorded = true;
      }
    }
  }

  const nearby = distance < container.clientHeight * 1.5;
  container.scrollTo({
    top,
    left,
    behavior:
      target.animate &&
      nearby &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'smooth'
        : 'instant',
  });
  return recorded;
}
