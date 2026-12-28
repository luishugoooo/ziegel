import type { NoscoSection, SemanticPdfIndex } from '@ziegel/shared';
import {
  readViewState,
  saveViewState,
  type WorkspaceViewKey,
  workspaceViewKey,
} from './view-state';

export type AutoReadKind = 'pdf' | 'snapshot' | 'epub';

export interface ReadProgressState {
  activeMs: number;
  visitedUnits: number[];
  maxProgress: number;
}

export type AutoReadMetrics =
  | { kind: 'pdf'; effectivePages: number }
  | { kind: 'snapshot'; bucketCount: number; textLength?: number }
  | { kind: 'epub'; sectionCount: number };

export const IDLE_TIMEOUT_MS = 45_000;
export const UNIT_DWELL_MS: Record<AutoReadKind, number> = {
  pdf: 2_500,
  snapshot: 2_000,
  epub: 3_000,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function maxSectionPage(sections: readonly NoscoSection[] | undefined): number {
  let maxPage = 0;
  for (const section of sections ?? []) {
    for (const element of section.elements ?? []) {
      const bboxes =
        'Paragraph' in element
          ? element.Paragraph.bboxes
          : 'Formula' in element
            ? element.Formula.bboxes
            : undefined;
      for (const box of bboxes ?? []) {
        if (Number.isInteger(box.page) && box.page > maxPage) {
          maxPage = box.page;
        }
      }
    }
    maxPage = Math.max(maxPage, maxSectionPage(section.subsections));
  }
  return maxPage;
}

/**
 * Resolves the last main-body page of a PDF when a Nosco semantic index is
 * available, so trailing References / Appendices do not block auto-read.
 */
export function resolveEffectivePdfPageCount(
  totalPages: number,
  semanticIndex?: SemanticPdfIndex | null,
): number {
  const safeTotal = Math.max(1, Math.floor(totalPages));
  const doc = semanticIndex?.document;
  if (!doc || safeTotal <= 1) return safeTotal;

  const bodyEndPage = maxSectionPage(doc.body);
  if (bodyEndPage >= Math.min(safeTotal, 2) && bodyEndPage <= safeTotal) {
    return bodyEndPage;
  }

  let firstRefPage = Number.POSITIVE_INFINITY;
  for (const ref of doc.references ?? []) {
    for (const box of ref.bboxes ?? []) {
      if (
        Number.isInteger(box.page) &&
        box.page >= 1 &&
        box.page < firstRefPage
      ) {
        firstRefPage = box.page;
      }
    }
  }
  const beforeRefs = firstRefPage - 1;
  if (
    Number.isFinite(firstRefPage) &&
    beforeRefs >= Math.max(2, Math.ceil(safeTotal * 0.3)) &&
    beforeRefs <= safeTotal
  ) {
    return beforeRefs;
  }

  return safeTotal;
}

export function computeSnapshotScrollMetrics(
  scrollY: number,
  scrollHeight: number,
  viewportHeight: number,
): { bucketCount: number; currentBucket: number; scrollFraction: number } {
  const bucketCount =
    Number.isFinite(scrollHeight) &&
    Number.isFinite(viewportHeight) &&
    viewportHeight > 0
      ? clamp(Math.ceil(scrollHeight / viewportHeight), 1, 10)
      : 1;
  const maxScroll = Math.max(0, scrollHeight - viewportHeight);
  if (maxScroll <= 1) {
    return { bucketCount: 1, currentBucket: 0, scrollFraction: 1 };
  }
  const scrollFraction = clamp(scrollY / maxScroll, 0, 1);
  const currentBucket = Math.min(
    bucketCount - 1,
    Math.floor(scrollFraction * bucketCount),
  );
  return { bucketCount, currentBucket, scrollFraction };
}

export function evaluateAutoRead(
  state: ReadProgressState,
  metrics: AutoReadMetrics,
): boolean {
  if (metrics.kind === 'pdf') {
    const effectivePages = Math.max(1, Math.floor(metrics.effectivePages));
    const visited = state.visitedUnits.filter(
      (page) => page >= 1 && page <= effectivePages,
    );
    const maxVisitedPage = visited.length ? Math.max(...visited) : 0;
    const requiredCoverage =
      effectivePages <= 2 ? 1 : effectivePages <= 15 ? 0.75 : 0.65;
    const minEndPage =
      effectivePages <= 2
        ? effectivePages
        : Math.max(1, Math.ceil(effectivePages * 0.8));
    const minActiveMs = clamp(effectivePages * 4_000, 12_000, 90_000);
    return (
      visited.length / effectivePages >= requiredCoverage &&
      maxVisitedPage >= minEndPage &&
      state.activeMs >= minActiveMs
    );
  }

  if (metrics.kind === 'snapshot') {
    const bucketCount = Math.max(1, Math.floor(metrics.bucketCount));
    const visited = state.visitedUnits.filter(
      (bucket) => bucket >= 0 && bucket < bucketCount,
    );
    const words = Math.max(0, Math.round((metrics.textLength ?? 0) / 5));
    const minActiveMs = clamp(words * 60, 10_000, 60_000);
    return (
      state.maxProgress >= 0.85 &&
      visited.length / bucketCount >= (bucketCount <= 2 ? 1 : 0.6) &&
      state.activeMs >= minActiveMs
    );
  }

  const sectionCount = Math.max(1, Math.floor(metrics.sectionCount));
  const visited = state.visitedUnits.filter(
    (section) => section >= 0 && section < sectionCount,
  );
  const maxVisitedSection = visited.length ? Math.max(...visited) : -1;
  const requiredCoverage = sectionCount <= 2 ? 1 : 0.75;
  const minEndSection =
    sectionCount <= 2 ? sectionCount - 1 : Math.floor((sectionCount - 1) * 0.8);
  const minActiveMs = clamp(sectionCount * 8_000, 15_000, 120_000);
  return (
    visited.length / sectionCount >= requiredCoverage &&
    maxVisitedSection >= minEndSection &&
    state.activeMs >= minActiveMs
  );
}

export function readProgressKey(
  workspaceId: string,
  readerKey: string,
  sourceId: string,
  attachmentSha256 = '',
): WorkspaceViewKey {
  return workspaceViewKey(
    workspaceId,
    'read-progress',
    readerKey,
    sourceId,
    attachmentSha256,
  );
}

export function readSuppressedKey(
  workspaceId: string,
  readerKey: string,
  sourceId: string,
  attachmentSha256 = '',
): WorkspaceViewKey {
  return workspaceViewKey(
    workspaceId,
    'read-suppressed',
    readerKey,
    sourceId,
    attachmentSha256,
  );
}

export function loadReadProgress(key: WorkspaceViewKey): ReadProgressState {
  const raw = readViewState(key);
  const activeMs =
    typeof raw.activeMs === 'number' &&
    Number.isFinite(raw.activeMs) &&
    raw.activeMs > 0
      ? Math.round(raw.activeMs)
      : 0;
  const visitedUnits = Array.isArray(raw.visitedUnits)
    ? [
        ...new Set(
          raw.visitedUnits.filter(
            (entry): entry is number =>
              typeof entry === 'number' &&
              Number.isInteger(entry) &&
              entry >= 0,
          ),
        ),
      ].sort((a, b) => a - b)
    : [];
  const maxProgress =
    typeof raw.maxProgress === 'number' &&
    Number.isFinite(raw.maxProgress) &&
    raw.maxProgress > 0
      ? raw.maxProgress
      : 0;
  return { activeMs, visitedUnits, maxProgress };
}

export function saveReadProgress(
  key: WorkspaceViewKey,
  state: ReadProgressState,
): void {
  saveViewState(key, {
    activeMs: Math.round(state.activeMs),
    visitedUnits: state.visitedUnits,
    maxProgress: state.maxProgress,
  });
}

export function isAutoReadSuppressed(
  workspaceId: string,
  readerKey: string,
  sourceId: string,
  attachmentSha256 = '',
): boolean {
  return (
    readViewState(
      readSuppressedKey(workspaceId, readerKey, sourceId, attachmentSha256),
    ).suppressed === true
  );
}

const suppressionListeners = new Set<
  (key: WorkspaceViewKey, suppressed: boolean) => void
>();

export function setAutoReadSuppressed(
  workspaceId: string,
  readerKey: string,
  sourceId: string,
  attachmentSha256: string | undefined,
  suppressed: boolean,
): void {
  const key = readSuppressedKey(
    workspaceId,
    readerKey,
    sourceId,
    attachmentSha256,
  );
  saveViewState(key, suppressed ? { suppressed: true } : {});
  for (const listener of suppressionListeners) listener(key, suppressed);
}

export interface TrackerTickInput {
  now: number;
  deltaMs: number;
  active: boolean;
  unit: number;
  progress: number;
  metrics: AutoReadMetrics;
}

export class ReadProgressTracker {
  private state: ReadProgressState;
  private visitedSet: Set<number>;
  private currentUnit: number | null = null;
  private currentUnitDwellMs = 0;
  private lastActivityAt: number | null = null;
  private dirty = false;

  constructor(
    private readonly kind: AutoReadKind,
    initial: ReadProgressState = {
      activeMs: 0,
      visitedUnits: [],
      maxProgress: 0,
    },
  ) {
    this.state = {
      ...initial,
      visitedUnits: [...initial.visitedUnits],
    };
    this.visitedSet = new Set(initial.visitedUnits);
  }

  getState(): ReadProgressState {
    return {
      ...this.state,
      visitedUnits: [...this.state.visitedUnits],
    };
  }

  isDirty(): boolean {
    return this.dirty;
  }

  markSaved(): void {
    this.dirty = false;
  }

  recordActivity(now: number): void {
    this.lastActivityAt = now;
  }

  tick(input: TrackerTickInput): boolean {
    if (!input.active || input.deltaMs <= 0 || this.lastActivityAt === null) {
      return false;
    }
    if (input.now - this.lastActivityAt > IDLE_TIMEOUT_MS) return false;

    const delta = Math.min(input.deltaMs, 5_000);
    this.state.activeMs += delta;
    this.dirty = true;

    if (input.progress > this.state.maxProgress) {
      this.state.maxProgress = input.progress;
    }

    if (this.currentUnit === input.unit) {
      this.currentUnitDwellMs += delta;
    } else {
      this.currentUnit = input.unit;
      this.currentUnitDwellMs = delta;
    }

    if (
      !this.visitedSet.has(input.unit) &&
      this.currentUnitDwellMs >= UNIT_DWELL_MS[this.kind]
    ) {
      this.visitedSet.add(input.unit);
      this.state.visitedUnits = [...this.visitedSet].sort((a, b) => a - b);
    }

    return evaluateAutoRead(this.state, input.metrics);
  }
}

export interface AutoReadSample {
  unit: number;
  progress: number;
  metrics: AutoReadMetrics;
}

export interface AutoReadTrackingOptions {
  kind: AutoReadKind;
  workspaceId: string;
  readerKey: string;
  sourceId: string;
  sha?: string;
  targets: readonly (EventTarget | null | undefined)[];
  scrollTargets?: readonly (EventTarget | null | undefined)[];
  selectionTargets?: readonly (EventTarget | null | undefined)[];
  isActive: () => boolean;
  sample: () => AutoReadSample | null;
  onMarkRead: () => Promise<boolean>;
}

/**
 * Unified reader lifecycle for auto-mark-as-read: attaches activity listeners,
 * ticks once per second while the reader pane is active, persists progress
 * separately from manual-unread suppression, and retries if marking fails.
 */
export function startAutoReadTracking(
  options: AutoReadTrackingOptions,
): () => void {
  const sha = options.sha ?? '';
  const { workspaceId, readerKey, sourceId } = options;
  const readSuppression = () =>
    isAutoReadSuppressed(workspaceId, readerKey, sourceId, sha);
  let suppressed = readSuppression();
  const onSuppression = (key: WorkspaceViewKey, value: boolean) => {
    if (
      key.workspaceId === workspaceId &&
      key.parts[0] === readerKey &&
      key.parts[1] === sourceId &&
      key.parts[2] === sha
    )
      suppressed = value;
  };
  const onStorage = () => {
    suppressed = readSuppression();
  };
  suppressionListeners.add(onSuppression);
  if (typeof window !== 'undefined')
    window.addEventListener('storage', onStorage);

  const progressKey = readProgressKey(
    options.workspaceId,
    options.readerKey,
    options.sourceId,
    sha,
  );
  const tracker = new ReadProgressTracker(
    options.kind,
    loadReadProgress(progressKey),
  );

  let lastTick = Date.now();
  let lastSave = lastTick;
  let inFlight = false;
  let marked = false;
  let stopped = false;

  const onActivity = () => tracker.recordActivity(Date.now());
  const pointerEvents = [
    'pointerdown',
    'pointermove',
    'wheel',
    'keydown',
  ] as const;
  const targets = options.targets.filter((target): target is EventTarget =>
    Boolean(target),
  );
  const scrollTargets = (options.scrollTargets ?? []).filter(
    (target): target is EventTarget => Boolean(target),
  );
  const selectionTargets = (options.selectionTargets ?? []).filter(
    (target): target is EventTarget => Boolean(target),
  );

  for (const target of targets) {
    for (const name of pointerEvents) {
      target.addEventListener(name, onActivity, { passive: true });
    }
  }
  for (const target of scrollTargets) {
    target.addEventListener('scroll', onActivity, { passive: true });
  }
  for (const target of selectionTargets) {
    target.addEventListener('selectionchange', onActivity);
  }

  const persist = () => {
    if (!tracker.isDirty()) return;
    saveReadProgress(progressKey, tracker.getState());
    tracker.markSaved();
  };

  const interval = setInterval(() => {
    if (stopped || marked || inFlight) return;
    const now = Date.now();
    const deltaMs = now - lastTick;
    lastTick = now;

    if (suppressed) return;

    const active = options.isActive();
    const sample = active ? options.sample() : null;
    const shouldMark = sample
      ? tracker.tick({
          now,
          deltaMs,
          active: true,
          unit: sample.unit,
          progress: sample.progress,
          metrics: sample.metrics,
        })
      : false;

    if (shouldMark) {
      persist();
      inFlight = true;
      void options
        .onMarkRead()
        .then((ok) => {
          if (ok) marked = true;
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    } else if (now - lastSave >= 5_000) {
      persist();
      lastSave = now;
    }
  }, 1_000);

  return () => {
    stopped = true;
    clearInterval(interval);
    suppressionListeners.delete(onSuppression);
    if (typeof window !== 'undefined')
      window.removeEventListener('storage', onStorage);
    for (const target of targets) {
      for (const name of pointerEvents) {
        target.removeEventListener(name, onActivity);
      }
    }
    for (const target of scrollTargets) {
      target.removeEventListener('scroll', onActivity);
    }
    for (const target of selectionTargets) {
      target.removeEventListener('selectionchange', onActivity);
    }
    persist();
  };
}
