export interface Example {
  language: string;
  kind: string;
  bad: string;
  good: string;
  from: number;
  to: number;
}

export function parseCorpus(text: string): Example[] {
  const cases: Example[] = [];
  let language = '';
  let kind = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const header =
      /^\[([a-z]{2}-[A-Z]{2}) (spelling|grammar|mechanics)\]$/.exec(line);
    if (header) {
      [, language, kind] = header;
      continue;
    }
    const match = /^([^{}]*)\{([^|{}]+)\|([^|{}]*)\}([^{}]*)$/.exec(line);
    if (!match || match[2] === match[3] || !language)
      throw new Error(`Invalid case ${line}`);
    const [, prefix, error, fix, suffix] = match;
    cases.push({
      language,
      kind,
      bad: prefix + error + suffix,
      good: prefix + fix + suffix,
      from: prefix.length,
      to: prefix.length + error.length,
    });
  }
  return cases;
}

export function parseStress(text: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let language = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([a-z]{2}-[A-Z]{2})\]$/.exec(line);
    if (header) {
      language = header[1];
      if (!map.has(language)) map.set(language, []);
      continue;
    }
    if (!language) throw new Error(`Missing language header before: ${line}`);
    map.get(language)?.push(line);
  }
  return map;
}

export function inputFor(cases: Example[], stress: string[]) {
  // Build a realistic ~30-paragraph academic document (~800-1000 words) from
  // the stress paragraphs plus 6 realistic error sentences interleaved across paragraphs.
  const dirty = [0, 7, 30, 42, 60, 86];
  const paragraphs = stress.map((p, idx) => {
    const slot = dirty.indexOf(idx * 3);
    if (slot >= 0 && cases[dirty[slot]]) {
      return `${p} ${cases[dirty[slot]].bad}`;
    }
    return p;
  });
  // Ensure we mix in errors at fixed indices even when stress has 30 entries.
  const injected = [
    [2, cases[1]?.bad],
    [8, cases[12]?.bad],
    [14, cases[31]?.bad],
    [18, cases[46]?.bad],
    [22, cases[61]?.bad],
    [26, cases[85]?.bad],
  ] as const;
  for (const [pIdx, sentence] of injected) {
    if (sentence && paragraphs[pIdx]) {
      paragraphs[pIdx] = `${paragraphs[pIdx]} ${sentence}`;
    }
  }
  const doc = (year: number) =>
    paragraphs.map((p, i) => (i === 15 ? `${p} (${year})` : p)).join('\n\n');
  return {
    language: cases[0].language,
    cases: [...cases.flatMap((c) => [c.bad, c.good]), ...stress],
    document: doc(2000),
    edits: Array.from({ length: 25 }, (_, i) => doc(2001 + i)),
    rounds: 11,
  };
}
