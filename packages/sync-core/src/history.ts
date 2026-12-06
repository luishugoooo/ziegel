import { type Change, LoroDoc, type PeerID, VersionVector } from 'loro-crdt';
import {
  applyTextDiffToLoroText,
  normalizeSyncText,
  type TextCrdtDoc,
} from './text-doc.js';

export { computeLineDiff, type DiffLine } from './diff.js';

export interface FileRevisionFrontier {
  peer: string;
  counter: number;
}

export interface FileRevisionAuthor {
  id: string;
  name: string;
}

export interface FileRevision {
  id: string;
  frontiers: FileRevisionFrontier[];
  timestamp: number | null;
  author?: FileRevisionAuthor;
  isRestore: boolean;
  changeCount: number;
}

const DEFAULT_GROUP_WINDOW_SECONDS = 300;

function toLoroDoc(doc: TextCrdtDoc | LoroDoc): LoroDoc {
  return doc instanceof LoroDoc ? doc : doc.loro;
}

function normalizeTimestamp(timestamp: unknown): number | null {
  return typeof timestamp === 'number' &&
    Number.isFinite(timestamp) &&
    timestamp > 0
    ? timestamp
    : null;
}

function compareChangesForOrdering(a: Change, b: Change): number {
  const tsA = normalizeTimestamp(a.timestamp);
  const tsB = normalizeTimestamp(b.timestamp);
  if (tsA !== null && tsB !== null && tsA !== tsB) {
    return tsA - tsB;
  }
  if (a.lamport !== b.lamport) {
    return a.lamport - b.lamport;
  }
  if (a.peer !== b.peer) {
    return a.peer < b.peer ? -1 : 1;
  }
  return a.counter - b.counter;
}

function orderChangesCausally(loro: LoroDoc): Change[] {
  const allByPeer = loro.getAllChanges();
  const nodes: Change[] = [];
  const peerLists = new Map<string, Array<{ index: number; change: Change }>>();

  for (const [peer, changes] of allByPeer.entries()) {
    const sorted = [...changes].sort((a, b) => a.counter - b.counter);
    const list: Array<{ index: number; change: Change }> = [];
    for (const change of sorted) {
      const index = nodes.length;
      nodes.push(change);
      list.push({ index, change });
    }
    peerLists.set(peer, list);
  }

  const count = nodes.length;
  if (count <= 1) return nodes;

  const findChangeIndex = (peer: string, counter: number): number => {
    const list = peerLists.get(peer);
    if (!list || list.length === 0) return -1;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const entry = list[mid];
      const start = entry.change.counter;
      const end = start + entry.change.length;
      if (counter < start) {
        hi = mid - 1;
      } else if (counter >= end) {
        lo = mid + 1;
      } else {
        return entry.index;
      }
    }
    return -1;
  };

  const inDegree = new Int32Array(count);
  const dependents: number[][] = Array.from({ length: count }, () => []);
  const addEdge = (from: number, to: number) => {
    if (from < 0 || from === to) return;
    dependents[from].push(to);
    inDegree[to] += 1;
  };

  for (const list of peerLists.values()) {
    for (let i = 1; i < list.length; i++) {
      addEdge(list[i - 1].index, list[i].index);
    }
  }

  for (let i = 0; i < count; i++) {
    const change = nodes[i];
    const seen = new Set<number>();
    for (const dep of change.deps) {
      const depIndex = findChangeIndex(dep.peer, dep.counter);
      if (depIndex >= 0 && depIndex !== i && !seen.has(depIndex)) {
        seen.add(depIndex);
        addEdge(depIndex, i);
      }
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < count; i++) {
    if (inDegree[i] === 0) ready.push(i);
  }
  ready.sort((a, b) => compareChangesForOrdering(nodes[a], nodes[b]));

  const ordered: Change[] = [];
  while (ready.length > 0) {
    const nextIdx = ready.shift();
    if (nextIdx === undefined) break;
    ordered.push(nodes[nextIdx]);
    for (const dep of dependents[nextIdx]) {
      inDegree[dep] -= 1;
      if (inDegree[dep] === 0) {
        // Insert into sorted ready list to maintain deterministic order.
        let lo = 0;
        let hi = ready.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (compareChangesForOrdering(nodes[dep], nodes[ready[mid]]) < 0) {
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }
        ready.splice(lo, 0, dep);
      }
    }
  }

  // Fallback in case of malformed cyclic deps (should never happen in Loro).
  if (ordered.length < count) {
    const included = new Set(ordered);
    const remaining = nodes
      .filter((change) => !included.has(change))
      .sort(compareChangesForOrdering);
    ordered.push(...remaining);
  }

  return ordered;
}

function revisionId(frontiers: readonly FileRevisionFrontier[]): string {
  return [...frontiers]
    .sort((a, b) =>
      a.peer !== b.peer ? (a.peer < b.peer ? -1 : 1) : a.counter - b.counter,
    )
    .map((f) => `${f.peer}:${f.counter}`)
    .join(',');
}

function isValidFrontierList(
  frontiers: readonly FileRevisionFrontier[],
): boolean {
  if (!Array.isArray(frontiers)) return false;
  return frontiers.every(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.peer === 'string' &&
      /^\d+$/.test(entry.peer) &&
      typeof entry.counter === 'number' &&
      Number.isInteger(entry.counter) &&
      entry.counter >= 0,
  );
}

export function readTextRevision(
  doc: TextCrdtDoc | LoroDoc,
  frontiers: readonly FileRevisionFrontier[],
): string {
  if (!isValidFrontierList(frontiers)) {
    throw new Error('Invalid revision frontier.');
  }
  const loro = toLoroDoc(doc);
  try {
    const fork = loro.forkAt(
      frontiers.map((entry) => ({
        peer: entry.peer as PeerID,
        counter: entry.counter,
      })),
    );
    const text = fork.getText('text');
    try {
      return normalizeSyncText(text.toString());
    } finally {
      text.free();
      fork.free();
    }
  } catch {
    throw new Error('Revision frontier could not be found in document.');
  }
}

export function listTextRevisions(
  doc: TextCrdtDoc | LoroDoc,
  peerAuthors?: Readonly<Record<string, FileRevisionAuthor>>,
  options?: { groupWindowSeconds?: number },
): FileRevision[] {
  const loro = toLoroDoc(doc);
  const groupWindowSeconds =
    options?.groupWindowSeconds ?? DEFAULT_GROUP_WINDOW_SECONDS;
  const orderedChanges = orderChangesCausally(loro);
  if (orderedChanges.length === 0) return [];

  interface PendingGroup {
    frontiers: FileRevisionFrontier[];
    timestamp: number | null;
    lastTimestamp: number | null;
    author?: FileRevisionAuthor;
    authorKey: string;
    isRestore: boolean;
    changeCount: number;
  }

  const vvMap = new Map<PeerID, number>();
  const groups: PendingGroup[] = [];
  const finalizeFrontiers = (group: PendingGroup) => {
    const vv = new VersionVector(vvMap);
    try {
      group.frontiers = loro.vvToFrontiers(vv).map((entry) => ({
        peer: String(entry.peer),
        counter: entry.counter,
      }));
    } finally {
      vv.free();
    }
  };

  for (const change of orderedChanges) {
    const timestamp = normalizeTimestamp(change.timestamp);
    const author = peerAuthors?.[change.peer];
    const authorKey = author?.id ?? change.peer;
    const isRestore = change.message === 'restore';

    const previous = groups.at(-1);
    const canMerge =
      previous !== undefined &&
      !isRestore &&
      !previous.isRestore &&
      previous.authorKey === authorKey &&
      timestamp !== null &&
      previous.lastTimestamp !== null &&
      Math.abs(timestamp - previous.lastTimestamp) <= groupWindowSeconds;

    if (!canMerge && previous) {
      finalizeFrontiers(previous);
    }

    const nextCounter = change.counter + change.length;
    const prevCounter = vvMap.get(change.peer) ?? 0;
    if (nextCounter > prevCounter) {
      vvMap.set(change.peer, nextCounter);
    }

    if (canMerge && previous) {
      previous.lastTimestamp = timestamp;
      previous.timestamp = timestamp;
      previous.changeCount += 1;
    } else {
      groups.push({
        frontiers: [],
        timestamp,
        lastTimestamp: timestamp,
        author,
        authorKey,
        isRestore,
        changeCount: 1,
      });
    }
  }
  const lastGroup = groups.at(-1);
  if (lastGroup) finalizeFrontiers(lastGroup);

  const revisions: FileRevision[] = [];
  const cursor = loro.fork();
  const cursorText = cursor.getText('text');
  let previousText: string | undefined;

  try {
    for (const group of groups) {
      cursor.checkout(
        group.frontiers.map((entry) => ({
          peer: entry.peer as PeerID,
          counter: entry.counter,
        })),
      );
      const text = cursorText.toString();
      if (previousText !== undefined && text === previousText) {
        continue;
      }
      previousText = text;
      revisions.push({
        id: revisionId(group.frontiers),
        frontiers: group.frontiers,
        timestamp: group.timestamp,
        ...(group.author ? { author: group.author } : {}),
        isRestore: group.isRestore,
        changeCount: group.changeCount,
      });
    }
  } finally {
    cursorText.free();
    cursor.free();
  }

  revisions.reverse();
  return revisions;
}

export function restoreTextRevision(
  doc: TextCrdtDoc,
  frontiers: readonly FileRevisionFrontier[],
): { changed: boolean; content: string } {
  const target = readTextRevision(doc, frontiers);
  if (doc.text.toString() === target) {
    return { changed: false, content: target };
  }
  applyTextDiffToLoroText(doc.text, target);
  doc.loro.commit({ message: 'restore' });
  return { changed: true, content: target };
}
