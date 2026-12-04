import type { SourceItem } from '@ziegel/shared';
import { compareId } from './paths.js';

export interface CitekeyRename {
  sourceId: string;
  previous: string;
  next: string;
}

function suffix(index: number): string {
  let value = '';
  for (; index > 0; index = Math.floor((index - 1) / 26)) {
    value = String.fromCharCode(97 + ((index - 1) % 26)) + value;
  }
  return value;
}

export function resolveCitekeyCollisions(
  sources: readonly Pick<SourceItem, 'id' | 'citekey'>[],
): CitekeyRename[] {
  const reserved = new Set(sources.map((source) => source.citekey));
  const seen = new Set<string>();
  const renames: CitekeyRename[] = [];
  for (const { id, citekey } of [...sources].sort((a, b) =>
    compareId(a.id, b.id),
  )) {
    if (!seen.has(citekey)) {
      seen.add(citekey);
      continue;
    }
    let index = 0;
    let next: string;
    do {
      next = citekey + suffix(++index);
    } while (reserved.has(next));
    reserved.add(next);
    renames.push({ sourceId: id, previous: citekey, next });
  }
  return renames;
}
