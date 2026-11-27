import {
  buildHighlightLink,
  extractArxivId,
  extractDoi,
  extractIsbn,
  normalizeTitle,
  type SourceItem,
} from '@ziegel/shared';
import { compareId } from './paths.js';

export interface LinkedNote {
  text: string;
  noteCollectionIds: string[];
}
export interface CitekeyRename {
  sourceId: string;
  previous: string;
  next: string;
}

function strongIdentities(source: SourceItem) {
  const doi = extractDoi(source.doi ?? '')?.toLowerCase();
  const arxiv = extractArxivId(source.arxivId ?? '')
    ?.toLowerCase()
    .replace(/v\d+$/, '');
  const isbn = extractIsbn(source.isbn ?? '') ?? undefined;
  const attachment = source.attachment?.sha256?.toLowerCase() || undefined;
  return { doi, arxiv, isbn, attachment };
}

function titleIdentity(source: SourceItem): string | undefined {
  const title = normalizeTitle(source.title);
  if (!title || title.length < 4 || title === 'untitled') return undefined;
  return `title:${title}`;
}

function union(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function setsConflict(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (!left.size || !right.size) return false;
  for (const value of left) if (right.has(value)) return false;
  return true;
}

function suffix(index: number): string {
  let value = '';
  for (; index > 0; index = Math.floor((index - 1) / 26)) {
    value = String.fromCharCode(97 + ((index - 1) % 26)) + value;
  }
  return value;
}

export function mergeOfflineSources(
  input: readonly SourceItem[],
  notes: ReadonlyMap<string, LinkedNote> = new Map(),
) {
  const sources = [...input].sort((a, b) => compareId(a.id, b.id));
  const parents = sources.map((_, index) => index);
  const identities = sources.map(strongIdentities);
  const groupsByIdentity = identities.map(
    ({ doi, arxiv, isbn, attachment }) => ({
      doi: new Set(doi ? [doi] : []),
      arxiv: new Set(arxiv ? [arxiv] : []),
      isbn: new Set(isbn ? [isbn] : []),
      attachment: new Set(attachment ? [attachment] : []),
    }),
  );
  const identityKinds = ['doi', 'arxiv', 'isbn', 'attachment'] as const;

  function root(index: number): number {
    while (index !== parents[index]) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  function tryUnion(a: number, b: number): void {
    const left = root(a);
    const right = root(b);
    if (left === right) return;
    if (
      identityKinds.some((kind) =>
        setsConflict(
          groupsByIdentity[left][kind],
          groupsByIdentity[right][kind],
        ),
      )
    )
      return;
    const target = Math.min(left, right);
    const merged = Math.max(left, right);
    parents[merged] = target;
    for (const kind of identityKinds)
      for (const value of groupsByIdentity[merged][kind])
        groupsByIdentity[target][kind].add(value);
  }

  const strongBuckets = new Map<string, number[]>();
  for (const [index, identity] of identities.entries()) {
    for (const kind of identityKinds) {
      const value = identity[kind];
      if (!value) continue;
      const key = `${kind}:${value}`;
      const list = strongBuckets.get(key) ?? [];
      list.push(index);
      strongBuckets.set(key, list);
    }
  }
  for (const indices of strongBuckets.values()) {
    const hashes = new Set(
      indices.flatMap((index) => [...groupsByIdentity[root(index)].attachment]),
    );
    // Keep attachmentless records separate when this identifier matches multiple blobs.
    const candidates = new Map<string | undefined, number[]>();
    for (const index of indices) {
      const hash =
        hashes.size > 1
          ? groupsByIdentity[root(index)].attachment.values().next().value
          : undefined;
      const group = candidates.get(hash) ?? [];
      group.push(index);
      candidates.set(hash, group);
    }
    for (const group of candidates.values()) {
      for (const [position, index] of group.entries()) {
        for (let previous = 0; previous < position; previous++) {
          tryUnion(group[previous], index);
          if (root(group[previous]) === root(index)) break;
        }
      }
    }
  }

  // Pass 2: normalized title, only when strong identifiers across groups do not conflict.
  const titleBuckets = new Map<string, number[]>();
  for (const [index, source] of sources.entries()) {
    const key = titleIdentity(source);
    if (!key) continue;
    const list = titleBuckets.get(key) ?? [];
    list.push(index);
    titleBuckets.set(key, list);
  }
  for (const indices of titleBuckets.values()) {
    if (
      identityKinds.some(
        (kind) =>
          new Set(
            indices.flatMap((index) => [
              ...groupsByIdentity[root(index)][kind],
            ]),
          ).size > 1,
      )
    )
      continue;
    for (let i = 1; i < indices.length; i++) tryUnion(indices[0], indices[i]);
  }
  const groups = new Map<number, SourceItem[]>();
  for (const [index, source] of sources.entries()) {
    const key = root(index);
    const group = groups.get(key) ?? [];
    group.push(source);
    groups.set(key, group);
  }

  const mergedNotes = new Map(notes);
  const appendedNotes = new Map<
    string,
    Array<{ sourcePath: string; text: string }>
  >();
  const linkRewrites = new Map<string, Array<{ from: string; to: string }>>();
  const mergedSourceIds = new Map<string, string>();
  const result: SourceItem[] = [];
  const pathOwners = new Map<string, Set<number>>();
  for (const [key, group] of groups) {
    for (const { notePath } of group) {
      if (!notePath) continue;
      const owners = pathOwners.get(notePath) ?? new Set<number>();
      owners.add(key);
      pathOwners.set(notePath, owners);
    }
  }
  for (const group of groups.values()) {
    const [first] = group;
    if (group.length === 1) {
      result.push({ ...first });
      continue;
    }
    const highlights = new Map<string, SourceItem['highlights'][number]>();
    for (const source of group) {
      if (source !== first) mergedSourceIds.set(source.id, first.id);
      for (const highlight of source.highlights) {
        const previous = highlights.get(highlight.id);
        if (!previous || highlight.updatedAt > previous.updatedAt) {
          highlights.set(highlight.id, { ...highlight, sourceId: first.id });
        }
      }
    }
    const notePath = group.find((source) => source.notePath)?.notePath;
    const attachment = group.find((source) => source.attachment)?.attachment;
    const merged: SourceItem = {
      ...first,
      attachment,
      notePath,
      highlights: [...highlights.values()].sort((a, b) =>
        compareId(a.id, b.id),
      ),
      tags: union(group.flatMap((source) => source.tags)),
      collectionIds: union(group.flatMap((source) => source.collectionIds)),
      updatedAt:
        group
          .map((source) => source.updatedAt)
          .sort()
          .at(-1) ?? first.updatedAt,
    };
    result.push(merged);
    if (!notePath) continue;
    const paths = [
      ...new Set(
        group.flatMap((source) => (source.notePath ? [source.notePath] : [])),
      ),
    ];
    const noteTexts: string[] = [];
    const noteCollectionIds: string[] = [];
    const appended: Array<{ sourcePath: string; text: string }> = [];
    for (const path of paths) {
      const note = notes.get(path);
      if (!note) continue;
      let text = note.text;
      const rewrites: Array<{ from: string; to: string }> = [];
      for (const source of group) {
        if (source.notePath !== path || source === first) continue;
        for (const highlight of source.highlights) {
          const from = buildHighlightLink(source.id, highlight.id);
          const to = buildHighlightLink(first.id, highlight.id);
          if (from !== to && text.includes(from)) {
            rewrites.push({ from, to });
            text = text.replaceAll(from, to);
          }
        }
      }
      noteTexts.push(text);
      noteCollectionIds.push(...note.noteCollectionIds);
      if (path === notePath) {
        if (rewrites.length) {
          const existing = linkRewrites.get(notePath) ?? [];
          existing.push(...rewrites);
          linkRewrites.set(notePath, existing);
        }
      } else {
        appended.push({ sourcePath: path, text });
        if (pathOwners.get(path)?.size === 1) mergedNotes.delete(path);
      }
    }
    if (appended.length) appendedNotes.set(notePath, appended);
    if (noteTexts.length)
      mergedNotes.set(notePath, {
        text: noteTexts.join('\n\n'),
        noteCollectionIds: union(noteCollectionIds),
      });
  }

  const reserved = new Set(result.map((source) => source.citekey));
  const seen = new Set<string>();
  const renames: CitekeyRename[] = [];
  for (const source of result) {
    if (!seen.has(source.citekey)) {
      seen.add(source.citekey);
      continue;
    }
    const previous = source.citekey;
    let index = 1;
    do {
      source.citekey = previous + suffix(++index);
    } while (reserved.has(source.citekey));
    reserved.add(source.citekey);
    renames.push({ sourceId: source.id, previous, next: source.citekey });
  }
  return {
    sources: result,
    notes: mergedNotes,
    appendedNotes,
    linkRewrites,
    mergedSourceIds,
    renames,
  };
}
