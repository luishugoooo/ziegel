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

function identities(source: SourceItem): string[] {
  const doi = extractDoi(source.doi ?? '')?.toLowerCase();
  const arxiv = extractArxivId(source.arxivId ?? '')
    ?.toLowerCase()
    .replace(/v\d+$/, '');
  const title = normalizeTitle(source.title);
  return [
    doi && `doi:${doi}`,
    arxiv && `arxiv:${arxiv}`,
    source.pdfSha256 && `pdf:${source.pdfSha256.toLowerCase()}`,
    title && `title:${title}`,
  ].filter((key): key is string => Boolean(key));
}

function union(values: string[]): string[] {
  return [...new Set(values)].sort();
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
  function root(index: number): number {
    while (index !== parents[index]) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  const matches = new Map<string, number>();
  for (const [index, source] of sources.entries()) {
    for (const identity of identities(source)) {
      const previous = matches.get(identity);
      if (previous === undefined) matches.set(identity, index);
      else {
        const left = root(previous);
        const right = root(index);
        parents[Math.max(left, right)] = Math.min(left, right);
      }
    }
  }
  const groups = new Map<number, SourceItem[]>();
  for (const [index, source] of sources.entries()) {
    const key = root(index);
    const group = groups.get(key) ?? [];
    group.push(source);
    groups.set(key, group);
  }

  const mergedNotes = new Map(notes);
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
    for (const path of paths) {
      const note = notes.get(path);
      if (!note) continue;
      let text = note.text;
      for (const source of group) {
        if (source.notePath !== path || source === first) continue;
        for (const highlight of source.highlights) {
          text = text.replaceAll(
            buildHighlightLink(source.id, highlight.page, highlight.id),
            buildHighlightLink(first.id, highlight.page, highlight.id),
          );
        }
      }
      noteTexts.push(text);
      noteCollectionIds.push(...note.noteCollectionIds);
      if (path !== notePath && pathOwners.get(path)?.size === 1) {
        mergedNotes.delete(path);
      }
    }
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
  return { sources: result, notes: mergedNotes, mergedSourceIds, renames };
}
