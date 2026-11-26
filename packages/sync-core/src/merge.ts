import {
  buildHighlightLink,
  extractArxivId,
  extractDoi,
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
  const pdf = source.pdfSha256?.toLowerCase() || undefined;
  return { doi, arxiv, pdf };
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
  const groupDois = sources.map((source) => {
    const { doi } = strongIdentities(source);
    return new Set(doi ? [doi] : []);
  });
  const groupArxivs = sources.map((source) => {
    const { arxiv } = strongIdentities(source);
    return new Set(arxiv ? [arxiv] : []);
  });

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
      setsConflict(groupDois[left], groupDois[right]) ||
      setsConflict(groupArxivs[left], groupArxivs[right])
    ) {
      return;
    }
    const target = Math.min(left, right);
    const merged = Math.max(left, right);
    parents[merged] = target;
    for (const doi of groupDois[merged]) groupDois[target].add(doi);
    for (const arxiv of groupArxivs[merged]) groupArxivs[target].add(arxiv);
  }

  // Pass 1: strong identifiers (DOI, arXiv ID, PDF SHA-256).
  const strongBuckets = new Map<string, number[]>();
  for (const [index, source] of sources.entries()) {
    const { doi, arxiv, pdf } = strongIdentities(source);
    for (const key of [
      doi && `doi:${doi}`,
      arxiv && `arxiv:${arxiv}`,
      pdf && `pdf:${pdf}`,
    ]) {
      if (!key) continue;
      const list = strongBuckets.get(key) ?? [];
      list.push(index);
      strongBuckets.set(key, list);
    }
  }
  for (const indices of strongBuckets.values()) {
    for (let i = 1; i < indices.length; i++) tryUnion(indices[0], indices[i]);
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
    // Only merge a title bucket if all distinct strong IDs in the bucket are compatible,
    // or pair compatible records deterministically without letting a title-only record
    // bridge two conflicting DOIs/arXiv IDs.
    const distinctDois = new Set<string>();
    const distinctArxivs = new Set<string>();
    for (const idx of indices) {
      for (const doi of groupDois[root(idx)]) distinctDois.add(doi);
      for (const arxiv of groupArxivs[root(idx)]) distinctArxivs.add(arxiv);
    }
    if (distinctDois.size > 1 || distinctArxivs.size > 1) continue;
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
    const pdf = group.find((source) => source.pdfPath);
    const merged: SourceItem = {
      ...first,
      pdfPath: pdf?.pdfPath,
      pdfSha256: pdf?.pdfSha256 ?? first.pdfSha256,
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
          const from = buildHighlightLink(
            source.id,
            highlight.page,
            highlight.id,
          );
          const to = buildHighlightLink(first.id, highlight.page, highlight.id);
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
