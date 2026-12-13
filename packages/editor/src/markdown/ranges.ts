import type { EditorState } from '@codemirror/state';
export function selectionTouchesRange(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

export interface Interval {
  from: number;
  to: number;
}

export function firstEndingAfter(
  ranges: readonly Interval[],
  position: number,
) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].to <= position) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function overlaps(
  ranges: readonly Interval[],
  from: number,
  to: number,
) {
  const range = ranges[firstEndingAfter(ranges, from)];
  return range !== undefined && range.from < to;
}
