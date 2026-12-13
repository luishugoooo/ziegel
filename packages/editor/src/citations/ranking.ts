import { authorSortKey, type SourceItem } from '@ziegel/shared';
import { fuzzy } from './fuzzy-search';
export function matchRanges(term: string, text: string) {
  const query = term.toLowerCase().trim();
  if (!query) return [];
  const field = text.toLowerCase();
  const start = field.indexOf(query);
  if (start >= 0) return [{ from: start, to: start + query.length }];
  const matches: { from: number; to: number }[] = [];
  let offset = 0;
  for (const character of query) {
    const at = field.indexOf(character, offset);
    if (at < 0) return [];
    offset = at + character.length;
    const previous = matches.at(-1);
    if (previous?.to === at) previous.to = offset;
    else matches.push({ from: at, to: offset });
  }
  return matches;
}

export function referenceAuthors(source: SourceItem) {
  return source.authors.map(authorSortKey).join(', ');
}

export function rankSources(sources: SourceItem[], term: string) {
  const query = term.toLowerCase().trim();
  if (!query) return sources;
  return sources
    .map((source) => ({
      source,
      score: Math.max(
        fuzzy(query, source.citekey.toLowerCase()) * 1.2,
        ...[source.title, referenceAuthors(source), source.year ?? ''].map(
          (field) => fuzzy(query, field.toLowerCase()),
        ),
      ),
    }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score)
    .map(({ source }) => source);
}
