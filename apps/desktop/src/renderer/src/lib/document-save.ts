import { ChangeSet, Text } from '@codemirror/state';

type SaveStatus = 'saved' | 'pending' | 'saving' | 'error';

function equalsText(left: string | Text, right: string | Text): boolean {
  if (left === right) return true;
  if (typeof left === 'string' && typeof right === 'string')
    return left === right;
  if (typeof left !== 'string' && typeof right !== 'string')
    return left.eq(right);
  if (left.length !== right.length) return false;
  return left.toString() === right.toString();
}

function asString(value: string | Text): string {
  return typeof value === 'string' ? value : value.toString();
}

export function documentSave(
  write: (content: string, previous: string) => Promise<string> | Promise<void>,
  onStatus: (status: SaveStatus) => void,
  onError: (error: unknown) => void,
) {
  let saved = '';
  let savedDoc: Text | undefined;
  let draftSource: string | Text = '';
  let writing: string | undefined;
  let pending: { content: string; result: Promise<boolean> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let discarded = false;
  let acceptVersion = 0;
  let writeVersion = 0;

  function draftMatchesSaved(): boolean {
    if (typeof draftSource === 'string') return draftSource === saved;
    if (savedDoc) return draftSource.eq(savedDoc);
    if (draftSource.length !== saved.length) return false;
    return draftSource.toString() === saved;
  }

  function draftMatchesTarget(target: string): boolean {
    if (typeof draftSource === 'string') return draftSource === target;
    if (target === saved && savedDoc) return draftSource.eq(savedDoc);
    if (draftSource.length !== target.length) return false;
    return draftSource.toString() === target;
  }

  function setSaved(content: string, doc?: Text) {
    saved = content;
    savedDoc = doc;
  }

  function status() {
    if (!closed)
      onStatus(
        writing !== undefined
          ? 'saving'
          : draftMatchesSaved()
            ? 'saved'
            : 'pending',
      );
  }

  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (!draftMatchesTarget(writing ?? saved)) timer = setTimeout(flush, 600);
  }

  async function flush(): Promise<boolean> {
    clearTimeout(timer);
    timer = undefined;
    if (discarded) return false;
    if (pending) {
      const { content, result } = pending;
      return ((await result) || !draftMatchesTarget(content)) && flush();
    }
    if (draftMatchesSaved()) return true;
    const currentSource = draftSource;
    const current = asString(currentSource);
    const currentDoc =
      typeof currentSource === 'string' ? undefined : currentSource;
    const previous = saved;
    writeVersion = acceptVersion;
    writing = current;
    let finish!: (value: boolean) => void;
    // Install the promise before callbacks can schedule another flush,
    // and invoke write() synchronously so close() writes precede any immediate read().
    const currentPending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    pending = { content: current, result: currentPending };
    status();
    void (async () => {
      let ok = false;
      try {
        const persisted = (await write(current, previous)) ?? current;
        if (acceptVersion === writeVersion) {
          setSaved(persisted, persisted === current ? currentDoc : undefined);
        }
        writing = undefined;
        ok = true;
        status();
      } catch (error) {
        writing = undefined;
        if (!draftMatchesTarget(current)) {
          status();
        } else if (!discarded) {
          if (!closed) onStatus('error');
          onError(error);
        }
      } finally {
        pending = undefined;
        finish(ok);
      }
    })();
    const result = await currentPending;
    if (
      (result || !draftMatchesTarget(current)) &&
      !closed &&
      timer === undefined
    )
      schedule();
    return result;
  }

  return {
    edit(content: string | Text) {
      draftSource = content;
      status();
      schedule();
    },
    accept(
      content: string,
      merge: (base: string, draft: string, incoming: string) => string,
    ) {
      if (content === writing || content === saved)
        return asString(draftSource);
      acceptVersion++;
      draftSource = draftMatchesSaved()
        ? content
        : merge(saved, asString(draftSource), content);
      setSaved(content);
      status();
      schedule();
      return asString(draftSource);
    },
    markWriting(content: string) {
      if (writing !== undefined) {
        writing = content;
        writeVersion = acceptVersion;
      }
    },
    flush,
    async flushLatest() {
      while (!discarded) {
        const current = draftSource;
        const previous = saved;
        const ok = await flush();
        if (discarded) return false;
        if (!pending && draftMatchesSaved()) return true;
        if (equalsText(draftSource, current) && (!ok || saved === previous))
          return false;
      }
      return false;
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
    discard() {
      discarded = true;
      clearTimeout(timer);
      timer = undefined;
      closed = true;
    },
    close() {
      closed = true;
      void flush();
    },
  };
}

function splitLinesWithEndings(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (
    i > 0 &&
    i < a.length &&
    i < b.length &&
    isHighSurrogate(a.charCodeAt(i - 1)) &&
    (isLowSurrogate(a.charCodeAt(i)) || isLowSurrogate(b.charCodeAt(i)))
  ) {
    i--;
  }
  return i;
}

function commonSuffixLength(a: string, b: string, prefix: number): number {
  const max = Math.min(a.length, b.length) - prefix;
  let i = 0;
  while (
    i < max &&
    a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)
  ) {
    i++;
  }
  if (
    i > 0 &&
    i < max &&
    isLowSurrogate(a.charCodeAt(a.length - i)) &&
    (isHighSurrogate(a.charCodeAt(a.length - 1 - i)) ||
      isHighSurrogate(b.charCodeAt(b.length - 1 - i)))
  ) {
    i--;
  }
  return i;
}

type LineDiffOp =
  | { kind: 'equal'; count: number }
  | { kind: 'delete'; count: number }
  | { kind: 'insert'; count: number };

const MAX_MYERS_EDIT_DISTANCE = 1024;

function myersDiffLines(a: string[], b: string[]): LineDiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const n = a.length - prefix - suffix;
  const m = b.length - prefix - suffix;
  const result: LineDiffOp[] = [];
  if (prefix > 0) result.push({ kind: 'equal', count: prefix });

  const middleOps = (): LineDiffOp[] => {
    if (n === 0 && m === 0) return [];
    if (n === 0) return [{ kind: 'insert', count: m }];
    if (m === 0) return [{ kind: 'delete', count: n }];

    const max = n + m;
    const maxD = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];

    for (let d = 0; d <= maxD; d++) {
      // Store only the active diagonal window [-d..d] (2d + 1 entries).
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < n && y < m && a[prefix + x] === b[prefix + y]) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) {
          const reversed: LineDiffOp[] = [];
          let cx = n;
          let cy = m;
          const pushOp = (kind: LineDiffOp['kind'], count: number) => {
            if (count <= 0) return;
            const prev = reversed[reversed.length - 1];
            if (prev && prev.kind === kind) prev.count += count;
            else reversed.push({ kind, count });
          };
          for (let step = d; step > 0; step--) {
            const prevV = trace[step];
            const ck = cx - cy;
            const prevK =
              ck === -step ||
              (ck !== step && prevV[step + ck - 1] < prevV[step + ck + 1])
                ? ck + 1
                : ck - 1;
            const prevX = prevV[step + prevK];
            const prevY = prevX - prevK;
            while (cx > prevX && cy > prevY) {
              pushOp('equal', 1);
              cx--;
              cy--;
            }
            if (cx === prevX) {
              pushOp('insert', 1);
              cy--;
            } else {
              pushOp('delete', 1);
              cx--;
            }
          }
          while (cx > 0 && cy > 0) {
            pushOp('equal', 1);
            cx--;
            cy--;
          }
          return reversed.reverse();
        }
      }
    }
    return [
      { kind: 'delete', count: n },
      { kind: 'insert', count: m },
    ];
  };

  result.push(...middleOps());
  if (suffix > 0) result.push({ kind: 'equal', count: suffix });
  return result;
}

function diffToChangeSet(base: string, target: string): ChangeSet {
  if (base === target) return ChangeSet.empty(base.length);
  const baseLines = splitLinesWithEndings(base);
  const targetLines = splitLinesWithEndings(target);
  const ops = myersDiffLines(baseLines, targetLines);
  const edits: { from: number; to: number; insert: string }[] = [];
  let basePos = 0;
  let aIdx = 0;
  let bIdx = 0;
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.kind === 'equal') {
      for (let c = 0; c < op.count; c++) {
        basePos += baseLines[aIdx + c].length;
      }
      aIdx += op.count;
      bIdx += op.count;
      i++;
      continue;
    }
    let delText = '';
    let insText = '';
    while (i < ops.length && ops[i].kind !== 'equal') {
      const cur = ops[i];
      if (cur.kind === 'delete') {
        for (let c = 0; c < cur.count; c++) delText += baseLines[aIdx + c];
        aIdx += cur.count;
      } else {
        for (let c = 0; c < cur.count; c++) insText += targetLines[bIdx + c];
        bIdx += cur.count;
      }
      i++;
    }
    const prefix = commonPrefixLength(delText, insText);
    const suffix = commonSuffixLength(delText, insText, prefix);
    const from = basePos + prefix;
    const to = basePos + delText.length - suffix;
    const insert = insText.slice(prefix, insText.length - suffix);
    if (from !== to || insert.length > 0) {
      edits.push({ from, to, insert });
    }
    basePos += delText.length;
  }
  return ChangeSet.of(edits, base.length);
}

export function mergeDocumentText(
  base: string,
  draft: string,
  incoming: string,
) {
  if (draft === base || draft === incoming) return incoming;
  if (incoming === base) return draft;
  return diffToChangeSet(base, draft)
    .map(diffToChangeSet(base, incoming))
    .apply(Text.of(incoming.split('\n')))
    .toString();
}
