import { extractProseSpans } from '../../editor/src/writing/prose';

interface ElectronSpellcheckBackend {
  isWordMisspelled(word: string): boolean;
  getWordSuggestions(word: string): string[];
}

interface Input {
  cases: string[];
  document: string;
  edits: string[];
  rounds: number;
}

declare global {
  interface Window {
    spellcheck: ElectronSpellcheckBackend;
    benchmark: (input: Input) => unknown;
  }
}

const PROSE_WORD_RE = /\p{L}\p{M}*(?:['’-]\p{L}\p{M}*|\p{L}\p{M}*)*/gu;
const SINGLE_BREAK_SPACE_RE = /^[ \t]*(?:\r?\n[ \t]*)?$/;
const ALLOWED_REPEATED = new Set(['had', 'that', 'is', 'her', 'his']);

function normalizeLookup(word: string): string {
  return word.normalize('NFC').replace(/’/g, "'");
}

function analyzeElectronBaseline(
  doc: string,
  spellcheck: ElectronSpellcheckBackend,
  cache: Map<string, boolean>,
) {
  const issues: Array<{
    from: number;
    to: number;
    kind: 'spelling' | 'repeated-word';
    word: string;
    replacement?: string;
  }> = [];

  const isMisspelled = (word: string) => {
    const cached = cache.get(word);
    if (cached !== undefined) return cached;
    const result = spellcheck.isWordMisspelled(word);
    cache.set(word, result);
    return result;
  };

  for (const span of extractProseSpans(doc, 'markdown')) {
    if (!span.text.trim()) continue;
    let prev: {
      raw: string;
      lower: string;
      start: number;
      end: number;
    } | null = null;
    PROSE_WORD_RE.lastIndex = 0;
    for (const match of span.text.matchAll(PROSE_WORD_RE)) {
      const raw = match[0];
      const start = match.index;
      const end = start + raw.length;
      const docFrom = span.from + start;
      const docTo = span.from + end;
      const normalized = normalizeLookup(raw);
      const lower = normalized.toLowerCase();
      if (normalized.length < 2) {
        prev = null;
        continue;
      }
      if (prev && prev.lower === lower && !ALLOWED_REPEATED.has(lower)) {
        const between = span.text.slice(prev.end, start);
        if (between.length > 0 && SINGLE_BREAK_SPACE_RE.test(between)) {
          issues.push({
            from: span.from + prev.start,
            to: docTo,
            kind: 'repeated-word',
            word: span.text.slice(prev.start, end),
            replacement: prev.raw,
          });
        }
      }
      prev = { raw, lower, start, end };
      if (!/^[\p{Lu}]{2,}s?$/u.test(normalized) && isMisspelled(normalized)) {
        issues.push({ from: docFrom, to: docTo, kind: 'spelling', word: raw });
      }
    }
  }
  return issues;
}

// Historical Electron spellcheck baseline for benchmarking against ziegel-proofreader.
window.benchmark = (input) => {
  const spellcheck = window.spellcheck;
  const check = (text: string, cache = new Map<string, boolean>()) =>
    analyzeElectronBaseline(text, spellcheck, cache);
  const flags = new Map<string, boolean>();
  const suggestions = new Map<string, string[]>();
  const suggest = (word: string) => {
    const key = normalizeLookup(word);
    let result = suggestions.get(key);
    if (!result) {
      result = spellcheck.getWordSuggestions(key).slice(0, 5);
      suggestions.set(key, result);
    }
    return result;
  };
  const results = input.cases.map((text) =>
    check(text, flags).map(({ from, to, kind, word, replacement }) => ({
      from,
      to,
      rule: kind,
      suggestions: replacement === undefined ? suggest(word) : [replacement],
    })),
  );
  const measure = (text: string, cache?: Map<string, boolean>) => {
    const before = performance.now();
    check(text, cache);
    return performance.now() - before;
  };
  const full = Array.from({ length: input.rounds }, () =>
    measure(input.document),
  );
  const cache = new Map<string, boolean>();
  check(input.document, cache);
  const edits = input.edits.map((doc) => measure(doc, cache));
  return { results, full, edits };
};
