import { cpus } from 'node:os';
import type { Example } from './corpus';

interface Issue {
  from: number;
  to: number;
  suggestions: string[];
  rule: string;
}

export interface Report {
  cases: Example[];
  stress: string[];
  words: number;
  raw: {
    engine: string;
    label?: string;
    version: string;
    dictionaries?: string[];
    results: Issue[][];
    edits: number[];
    full: number[];
    load?: number;
  };
}

export function score(c: Example, bad: Issue[], good: Issue[]) {
  const hits = bad.filter((i) => i.from < c.to && i.to > c.from);
  const ranks = hits
    .map(
      (i) =>
        i.suggestions
          .slice(0, 5)
          .findIndex(
            (s) => c.bad.slice(0, i.from) + s + c.bad.slice(i.to) === c.good,
          ) + 1,
    )
    .filter((rank) => rank > 0);
  return {
    hit: hits.length > 0,
    rank: ranks.length ? Math.min(...ranks) : 0,
    alarm: good.length > 0,
  };
}

export function percentile(times: number[], fraction: number) {
  const values = [...times].sort((a, b) => a - b);
  return values[Math.ceil(values.length * fraction) - 1].toFixed(2);
}

export function summarize(reports: Report[]) {
  const details = [
    'language\tengine\tcase\tkind\tdetected\tfix_rank\tclean_flagged\tinput\treference\tinput_diagnostics\tclean_diagnostics',
  ];
  const quality = [
    '| Language | Checker | Spelling /30 | Grammar /55 | Mechanics /15 | Detected /100 | First fix /100 | Top 5 /100 | Clean FP /100 | Stress FP /30 |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  const speed = [
    '| Language | Checker | Words | Load ms | Full median | Edit median | Edit p95 |',
    '|---|---|---:|---:|---:|---:|---:|',
  ];
  const versions = new Set<string>();
  const dictionaries = new Set<string>();
  for (const { cases, stress, words, raw } of reports) {
    const name =
      raw.label ??
      (raw.engine === 'ziegel'
        ? 'Ziegel'
        : raw.engine === 'electron'
          ? 'Electron'
          : 'Harper');
    if (raw.version !== 'local' && raw.version !== 'legacy')
      versions.add(`${name} ${raw.version}`);
    for (const dict of raw.dictionaries ?? []) dictionaries.add(dict);
    const results = cases.map((c, index) => {
      const bad = raw.results[index * 2];
      const good = raw.results[index * 2 + 1];
      const result = score(c, bad, good);
      details.push(
        [
          c.language,
          name,
          index + 1,
          c.kind,
          Number(result.hit),
          result.rank,
          Number(result.alarm),
          c.bad,
          c.good,
          JSON.stringify(bad),
          JSON.stringify(good),
        ].join('\t'),
      );
      return { ...result, kind: c.kind };
    });
    const stressOffset = cases.length * 2;
    let stressFlagged = 0;
    for (let i = 0; i < stress.length; i++) {
      const diags = raw.results[stressOffset + i] ?? [];
      const flagged = diags.length > 0;
      if (flagged) stressFlagged++;
      details.push(
        [
          cases[0].language,
          name,
          cases.length + i + 1,
          'stress-clean',
          0,
          0,
          Number(flagged),
          stress[i],
          stress[i],
          '[]',
          JSON.stringify(diags),
        ].join('\t'),
      );
    }
    const counts = ['spelling', 'grammar', 'mechanics'].map(
      (kind) => results.filter((r) => r.kind === kind && r.hit).length,
    );
    const row = [
      cases[0].language,
      name,
      ...counts,
      results.filter((r) => r.hit).length,
      results.filter((r) => r.rank === 1).length,
      results.filter((r) => r.rank > 0).length,
      results.filter((r) => r.alarm).length,
      stressFlagged,
    ];
    quality.push(`| ${row.join(' | ')} |`);
    const loadStr = raw.load === undefined ? '—' : raw.load.toFixed(1);
    speed.push(
      `| ${cases[0].language} | ${name} | ${words} | ${loadStr} | ${percentile(raw.full, 0.5)} | ${percentile(raw.edits, 0.5)} | ${percentile(raw.edits, 0.95)} |`,
    );
  }
  const markdown = `${[
    '# Proofreading comparison',
    `Measured on ${process.platform} ${process.arch}, ${cpus().length} logical CPUs (${cpus()[0].model}). ${[...versions].join(', ')}. Electron dictionaries were ${[...dictionaries].join(', ')}.`,
    '## Quality',
    'Counts on 100 paired examples plus 30 multi-sentence clean academic stress paragraphs per language. Lower is better for Clean FP and Stress FP. All other columns reward higher counts.',
    quality.join('\n'),
    '## Latency in milliseconds',
    'Each document contains 30 academic paragraphs (691–796 words). Medians use 11 scans with fresh document caches and 25 year changes with persistent caches. See [edits with fresh typos](academic.md#latency-when-typing-errors) for the cost of ranking new suggestions. Electron defers spelling suggestions until the menu opens.',
    speed.join('\n'),
    'See [method](README.md), [paired cases](cases.txt), and [clean stress paragraphs](stress.txt).',
  ].join('\n\n')}\n`;
  return { markdown, rows: `${details.join('\n')}\n` };
}
