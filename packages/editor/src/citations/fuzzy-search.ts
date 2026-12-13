// Inputs are normalized by the caller. A negative score means no match.
export function fuzzy(query: string, field: string, maxGaps = Infinity) {
  if (field === query) return 100;
  const start = field.indexOf(query);
  if (start >= 0) return 75 - Math.min(start, 40);
  // In a passage the first occurrence of a letter may be paragraphs away
  // from the match. Retry from the next occurrence when the span is too wide.
  const span = query.length + maxGaps;
  for (
    let first = field.indexOf(query[0]);
    first >= 0;
    first = field.indexOf(query[0], first + 1)
  ) {
    let at = first;
    let i = 1;
    for (; i < query.length; i++) {
      at = field.indexOf(query[i], at + 1);
      if (at < 0) return -1;
      if (at - first >= span) break;
    }
    if (i === query.length)
      return 25 - Math.min(25, at - first - query.length + 1);
  }
  return -1;
}

function normalize(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

export function rankFuzzy<T>(
  rows: Iterable<T>,
  filter: string,
  fields: (row: T) => (string | undefined)[],
  limit: number,
): T[] {
  const query = normalize(filter.trim());
  const terms = query.split(/\s+/);
  const matches: { row: T; score: number }[] = [];
  for (const row of rows) {
    if (!query) {
      matches.push({ row, score: 0 });
      if (matches.length === limit) break;
      continue;
    }
    const values = fields(row).map((value) => value && normalize(value));
    let score = 0;
    for (const term of terms) {
      let best = -1;
      for (const value of values) {
        if (value) best = Math.max(best, fuzzy(term, value, term.length * 2));
      }
      if (best < 0) {
        score = -1;
        break;
      }
      score += best;
    }
    if (score < 0) continue;
    if (terms.length > 1 && values.some((value) => value?.includes(query)))
      score += 75 * terms.length;
    matches.push({ row, score });
  }
  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ row }) => row);
}
