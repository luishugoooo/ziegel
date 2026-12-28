import { beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { SemanticPdfIndex } from '@ziegel/shared';
import {
  computeSnapshotScrollMetrics,
  evaluateAutoRead,
  IDLE_TIMEOUT_MS,
  isAutoReadSuppressed,
  loadReadProgress,
  ReadProgressTracker,
  readProgressKey,
  resolveEffectivePdfPageCount,
  saveReadProgress,
  setAutoReadSuppressed,
  startAutoReadTracking,
} from '../src/renderer/src/lib/auto-read';

import { flushAllStorage } from '../src/renderer/src/lib/storage';

function installMemoryStorage() {
  const map = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
    },
  });
}

import { noscoDocument, noscoIndex } from './fixtures/nosco-v2';

function makeIndex(
  overrides: Partial<SemanticPdfIndex['document']>,
): SemanticPdfIndex {
  return noscoIndex(
    'a'.repeat(64),
    noscoDocument(14, {
      header: { schema_version: 2, title: 'Paper' },
      ...overrides,
    }),
  );
}

describe('resolveEffectivePdfPageCount', () => {
  it('stops at the last body page when Nosco identifies trailing references/appendices', () => {
    const index = makeIndex({
      body: [
        {
          title: 'Introduction',
          elements: [
            {
              Paragraph: {
                text: 'Intro',
                bboxes: [{ page: 1, x: 0, y: 0, width: 1, height: 1 }],
              },
            },
          ],
        },
        {
          title: 'Conclusion',
          subsections: [
            {
              title: 'Summary',
              elements: [
                {
                  Paragraph: {
                    text: 'End',
                    bboxes: [{ page: 9, x: 0, y: 0, width: 1, height: 1 }],
                  },
                },
              ],
            },
          ],
        },
      ],
      references: [
        {
          title: 'Ref 1',
          bboxes: [{ page: 10, x: 0, y: 0, width: 1, height: 1 }],
        },
      ],
    });
    expect(resolveEffectivePdfPageCount(14, index)).toBe(9);
  });

  it('falls back to page before references when body bboxes are absent', () => {
    const index = makeIndex({
      references: [
        {
          title: 'Ref 1',
          bboxes: [{ page: 11, x: 0, y: 0, width: 1, height: 1 }],
        },
        {
          title: 'Ref 2',
          bboxes: [{ page: 12, x: 0, y: 0, width: 1, height: 1 }],
        },
      ],
    });
    expect(resolveEffectivePdfPageCount(14, index)).toBe(10);
  });

  it('falls back to totalPages when index is missing or body is trivially short', () => {
    expect(resolveEffectivePdfPageCount(12, null)).toBe(12);
    const tinyBody = makeIndex({
      body: [
        {
          elements: [
            {
              Paragraph: {
                text: 'Header only',
                bboxes: [{ page: 1, x: 0, y: 0, width: 1, height: 1 }],
              },
            },
          ],
        },
      ],
    });
    expect(resolveEffectivePdfPageCount(12, tinyBody)).toBe(12);
  });
});

describe('ReadProgressTracker (PDF)', () => {
  it('does not accumulate time before the user interacts with the reader', () => {
    const tracker = new ReadProgressTracker('pdf');
    const metrics = { kind: 'pdf' as const, effectivePages: 1 };
    for (let i = 1; i <= 20; i++) {
      expect(
        tracker.tick({
          now: i * 1_000,
          deltaMs: 1_000,
          active: true,
          unit: 1,
          progress: 1,
          metrics,
        }),
      ).toBe(false);
    }
    expect(tracker.getState().activeMs).toBe(0);
  });

  it('does not mark read on fast scroll-through without dwelling on pages', () => {
    let now = 1_000;
    const tracker = new ReadProgressTracker('pdf');
    const metrics = { kind: 'pdf' as const, effectivePages: 8 };

    for (let page = 1; page <= 8; page++) {
      now += 1_000;
      tracker.recordActivity(now);
      expect(
        tracker.tick({
          now,
          deltaMs: 1_000,
          active: true,
          unit: page,
          progress: page,
          metrics,
        }),
      ).toBe(false);
    }
    expect(tracker.getState().visitedUnits).toEqual([]);
  });

  it('does not mark read when jumping to a single citation page', () => {
    let now = 1_000;
    const tracker = new ReadProgressTracker('pdf');
    const metrics = { kind: 'pdf' as const, effectivePages: 8 };

    for (let i = 0; i < 45; i++) {
      now += 1_000;
      tracker.recordActivity(now);
      expect(
        tracker.tick({
          now,
          deltaMs: 1_000,
          active: true,
          unit: 7,
          progress: 7,
          metrics,
        }),
      ).toBe(false);
    }
    expect(tracker.getState().visitedUnits).toEqual([7]);
  });

  it('pauses accumulation while inactive or AFK', () => {
    let now = 1_000;
    const tracker = new ReadProgressTracker('pdf');
    const metrics = { kind: 'pdf' as const, effectivePages: 1 };
    tracker.recordActivity(now);

    for (let i = 0; i < 20; i++) {
      now += 1_000;
      expect(
        tracker.tick({
          now,
          deltaMs: 1_000,
          active: false,
          unit: 1,
          progress: 1,
          metrics,
        }),
      ).toBe(false);
    }
    expect(tracker.getState().activeMs).toBe(0);

    now += IDLE_TIMEOUT_MS + 5_000;
    expect(
      tracker.tick({
        now,
        deltaMs: 1_000,
        active: true,
        unit: 1,
        progress: 1,
        metrics,
      }),
    ).toBe(false);
    expect(tracker.getState().activeMs).toBe(0);
  });

  it('marks read after genuinely reading through body pages across sessions', () => {
    let now = 1_000;
    const metrics = { kind: 'pdf' as const, effectivePages: 6 };

    const session1 = new ReadProgressTracker('pdf');
    for (const page of [1, 2, 3]) {
      for (let s = 0; s < 5; s++) {
        now += 1_000;
        session1.recordActivity(now);
        expect(
          session1.tick({
            now,
            deltaMs: 1_000,
            active: true,
            unit: page,
            progress: page,
            metrics,
          }),
        ).toBe(false);
      }
    }
    const saved = session1.getState();
    expect(saved.visitedUnits).toEqual([1, 2, 3]);

    const session2 = new ReadProgressTracker('pdf', saved);
    let triggered = false;
    for (const page of [4, 5]) {
      for (let s = 0; s < 5; s++) {
        now += 1_000;
        session2.recordActivity(now);
        if (
          session2.tick({
            now,
            deltaMs: 1_000,
            active: true,
            unit: page,
            progress: page,
            metrics,
          })
        ) {
          triggered = true;
        }
      }
    }
    expect(triggered).toBe(true);
  });
});

describe('ReadProgressTracker (Snapshot & EPUB)', () => {
  it('scales snapshot dwell time and requires scroll coverage', () => {
    expect(computeSnapshotScrollMetrics(0, 600, 800)).toEqual({
      bucketCount: 1,
      currentBucket: 0,
      scrollFraction: 1,
    });

    expect(
      evaluateAutoRead(
        { activeMs: 30_000, visitedUnits: [4], maxProgress: 1 },
        { kind: 'snapshot', bucketCount: 5, textLength: 2_500 },
      ),
    ).toBe(false);

    expect(
      evaluateAutoRead(
        { activeMs: 35_000, visitedUnits: [0, 2, 4], maxProgress: 0.92 },
        { kind: 'snapshot', bucketCount: 5, textLength: 2_500 },
      ),
    ).toBe(true);
  });

  it('marks EPUB read after covering sections and dwelling', () => {
    expect(
      evaluateAutoRead(
        { activeMs: 40_000, visitedUnits: [0, 1, 2, 3], maxProgress: 3 },
        { kind: 'epub', sectionCount: 5 },
      ),
    ).toBe(true);
    expect(
      evaluateAutoRead(
        { activeMs: 10_000, visitedUnits: [0, 1, 2, 3], maxProgress: 3 },
        { kind: 'epub', sectionCount: 5 },
      ),
    ).toBe(false);
  });
});

describe('suppression & per-user storage isolation', () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it('keeps manual unread suppression isolated from progress writes and across users', () => {
    const sha = 'b'.repeat(64);
    const aliceProgressKey = readProgressKey('proj-1', 'alice', 'src-1', sha);
    const bobProgressKey = readProgressKey('proj-1', 'bob', 'src-1', sha);

    // Simulate Alice manually marking unread while a dirty tracker flushes progress on teardown.
    setAutoReadSuppressed('proj-1', 'alice', 'src-1', sha, true);
    saveReadProgress(aliceProgressKey, {
      activeMs: 25_000,
      visitedUnits: [1, 2, 3],
      maxProgress: 3,
    });

    expect(isAutoReadSuppressed('proj-1', 'alice', 'src-1', sha)).toBe(true);
    expect(isAutoReadSuppressed('proj-1', 'bob', 'src-1', sha)).toBe(false);
    expect(loadReadProgress(aliceProgressKey).activeMs).toBe(25_000);
    expect(loadReadProgress(bobProgressKey).activeMs).toBe(0);

    setAutoReadSuppressed('proj-1', 'alice', 'src-1', sha, false);
    expect(isAutoReadSuppressed('proj-1', 'alice', 'src-1', sha)).toBe(false);
  });
});

it('ticks without reading storage and reacts immediately to suppression changes', () => {
  installMemoryStorage();
  let tick = () => {};
  const timer = spyOn(globalThis, 'setInterval').mockImplementation(
    (callback: () => void) => {
      tick = callback;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
  );
  const reads = spyOn(localStorage, 'getItem');
  let samples = 0;
  const stop = startAutoReadTracking({
    kind: 'pdf',
    workspaceId: 'ticks',
    readerKey: 'reader',
    sourceId: 'src',
    targets: [],
    isActive: () => true,
    sample: () => {
      samples++;
      return null;
    },
    onMarkRead: async () => true,
  });
  try {
    flushAllStorage();
    reads.mockClear();
    tick();
    tick();
    expect(reads).not.toHaveBeenCalled();
    setAutoReadSuppressed('ticks', 'reader', 'src', undefined, true);
    tick();
    expect(samples).toBe(2);
    setAutoReadSuppressed('ticks', 'reader', 'src', undefined, false);
    tick();
    expect(samples).toBe(3);
    flushAllStorage();
    expect(
      JSON.parse(localStorage.getItem('ziegel:v1:view:ticks') ?? '{}')
        .readSuppressed,
    ).toBeUndefined();
  } finally {
    stop();
    timer.mockRestore();
    reads.mockRestore();
  }
});
