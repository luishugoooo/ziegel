export interface DiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

const MAX_LCS_CELLS = 1_000_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.split(/\r\n|\r|\n/);
}

export function computeLineDiff(previous: string, next: string): DiffLine[] {
  const prevLines = splitLines(previous);
  const nextLines = splitLines(next);

  let prefix = 0;
  const minLen = Math.min(prevLines.length, nextLines.length);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < prevLines.length - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] ===
      nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    result.push({ kind: 'context', text: prevLines[i] });
  }

  const midPrev = prevLines.slice(prefix, prevLines.length - suffix);
  const midNext = nextLines.slice(prefix, nextLines.length - suffix);
  const m = midPrev.length;
  const n = midNext.length;

  if (m === 0) {
    for (const line of midNext) result.push({ kind: 'added', text: line });
  } else if (n === 0) {
    for (const line of midPrev) result.push({ kind: 'removed', text: line });
  } else if (m * n > MAX_LCS_CELLS) {
    for (const line of midPrev) result.push({ kind: 'removed', text: line });
    for (const line of midNext) result.push({ kind: 'added', text: line });
  } else {
    // Bottom-up LCS table so backtracking goes forward cleanly.
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (midPrev[i] === midNext[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = Math.max(down, right);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midPrev[i] === midNext[j]) {
        result.push({ kind: 'context', text: midPrev[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        result.push({ kind: 'removed', text: midPrev[i] });
        i += 1;
      } else {
        result.push({ kind: 'added', text: midNext[j] });
        j += 1;
      }
    }
    while (i < m) {
      result.push({ kind: 'removed', text: midPrev[i] });
      i += 1;
    }
    while (j < n) {
      result.push({ kind: 'added', text: midNext[j] });
      j += 1;
    }
  }

  for (let i = prevLines.length - suffix; i < prevLines.length; i++) {
    result.push({ kind: 'context', text: prevLines[i] });
  }

  return result;
}
