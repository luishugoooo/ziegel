import { describe, expect, it } from 'bun:test';
import {
  isSameReadingPosition,
  isSignificantJump,
  MAX_JUMP_HISTORY,
  type PdfJumpOrigin,
  type PdfReadingPosition,
  scrollForPdfJump,
} from '../src/renderer/src/components/pdf/pdf-jump';

function createReaderHarness() {
  const container = {
    scrollHeight: 6000,
    clientHeight: 600,
    scrollWidth: 1200,
    clientWidth: 800,
    scrollTop: 140,
    scrollLeft: 80,
    scrollTo({ top, left }: ScrollToOptions) {
      this.scrollTop = Math.round(top ?? this.scrollTop);
      this.scrollLeft = Math.round(left ?? this.scrollLeft);
    },
  };
  const history: PdfJumpOrigin[] = [];
  const readingPosition = (): PdfReadingPosition => ({
    page: 1 + Math.floor(container.scrollTop / 1000),
    offset: (container.scrollTop % 1000) / 1000,
    left: container.scrollLeft,
  });

  function jump(
    sequence: number,
    top: number,
    options: {
      page?: number;
      left?: number;
      recordHistory?: boolean;
      origin?: { position: PdfReadingPosition; hidden?: boolean };
      destinationOffset?: number;
    } = {},
  ) {
    const page = options.page ?? 1 + Math.floor(Math.max(0, top) / 1000);
    return scrollForPdfJump(
      container as unknown as HTMLElement,
      { sequence, page, top, ...options },
      history,
      readingPosition,
    );
  }

  return { container, history, jump };
}

describe('PDF jump history', () => {
  it('records the position before each significant jump, including same-page and horizontal moves', () => {
    const { container, history, jump } = createReaderHarness();
    jump(1, 420);
    container.scrollTop = 500;
    jump(2, 500, { page: 1, left: 260 });
    jump(3, 2100);
    expect(history).toEqual([
      { sequence: 1, page: 1, offset: 0.14, left: 80 },
      { sequence: 2, page: 1, offset: 0.5, left: 80 },
      { sequence: 3, page: 1, offset: 0.5, left: 260 },
    ]);
  });

  it('keeps a single origin across multi-step jumps and consecutive Find steps sharing a sequence', () => {
    const { container, history, jump } = createReaderHarness();
    jump(1, 2000);
    jump(1, 2240);
    jump(1, 4300);
    expect(container.scrollTop).toBe(4300);
    expect(history).toEqual([{ sequence: 1, page: 1, offset: 0.14, left: 80 }]);
  });

  it('skips clamped no-ops and small same-page nudges without losing a later move', () => {
    const { container, history, jump } = createReaderHarness();
    container.scrollTop = 0;
    jump(1, -70, { page: 1 });
    jump(1, 40, { page: 1 });
    expect(history).toHaveLength(0);

    jump(1, 2500);
    jump(2, 5500);
    jump(3, 5600, { page: 6 });
    expect(container.scrollTop).toBe(5400);
    expect(history).toEqual([
      { sequence: 1, page: 1, offset: 0.04, left: 80 },
      { sequence: 2, page: 3, offset: 0.5, left: 80 },
    ]);
  });

  it('skips history recording when recordHistory is false', () => {
    const { history, jump } = createReaderHarness();
    jump(1, 3200, { recordHistory: false });
    expect(history).toEqual([]);
  });

  it('uses the cached origin when jumping into a previously hidden tab', () => {
    const { history, jump } = createReaderHarness();
    jump(1, 3200, {
      page: 4,
      origin: { position: { page: 2, offset: 0.45, left: 10 }, hidden: true },
      destinationOffset: 0.2,
    });
    expect(history).toEqual([{ sequence: 1, page: 2, offset: 0.45, left: 10 }]);
  });

  it('deduplicates consecutive near-identical origins and enforces max history depth', () => {
    const { container, history, jump } = createReaderHarness();
    jump(1, 2100);
    container.scrollTop = 160;
    jump(2, 3100);
    expect(history).toEqual([{ sequence: 2, page: 1, offset: 0.16, left: 80 }]);

    for (let i = 0; i < MAX_JUMP_HISTORY + 10; i++) {
      container.scrollTop = (i % 5) * 1000 + 200;
      jump(10 + i, ((i + 2) % 5) * 1000 + 200);
    }
    expect(history).toHaveLength(MAX_JUMP_HISTORY);
    expect(history.at(-1)?.sequence).toBe(10 + MAX_JUMP_HISTORY + 9);
  });

  it('compares reading positions and significance thresholds accurately', () => {
    const base = { page: 4, offset: 0.5, left: 100 };
    expect(
      isSameReadingPosition(base, { page: 4, offset: 0.55, left: 115 }),
    ).toBe(true);
    expect(
      isSameReadingPosition(base, { page: 5, offset: 0.5, left: 100 }),
    ).toBe(false);
    expect(
      isSameReadingPosition(base, { page: 4, offset: 0.65, left: 100 }),
    ).toBe(false);

    expect(
      isSignificantJump(
        { page: 3, scrollTop: 1200, scrollLeft: 0 },
        { page: 8, scrollTop: 5200, scrollLeft: 0 },
        800,
      ),
    ).toBe(true);
    expect(
      isSignificantJump(
        { page: 5, scrollTop: 2000, scrollLeft: 0 },
        { page: 5, scrollTop: 2070, scrollLeft: 0 },
        800,
      ),
    ).toBe(false);
    expect(
      isSignificantJump(
        { page: 5, scrollTop: 2000, scrollLeft: 0 },
        { page: 5, scrollTop: 2020, scrollLeft: 200 },
        800,
      ),
    ).toBe(true);
  });
});
