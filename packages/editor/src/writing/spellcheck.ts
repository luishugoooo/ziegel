import type { SourceItem } from '@ziegel/shared';
import { extractProseSpans, type ProseMode, type TextSpan } from './prose';

export type WritingIssueKind = 'spelling' | 'repeated-word';

export interface WritingIssue {
  kind: WritingIssueKind;
  from: number;
  to: number;
  word: string;
  message: string;
  replacement?: string;
}

export interface SpellcheckBackend {
  isWordMisspelled(word: string): boolean;
  getWordSuggestions(word: string): string[];
}

export interface AnalyzeProseOptions {
  mode: ProseMode;
  spellcheck?: SpellcheckBackend | null;
  dictionaryWords?: ReadonlySet<string>;
  academicWords?: ReadonlySet<string>;
  ignoredWords?: ReadonlySet<string>;
  activeWordCursor?: number | null;
  cache?: Map<string, boolean>;
}

const ACADEMIC_ABBREVIATIONS = new Set([
  'al',
  'approx',
  'bzw',
  'ca',
  'cf',
  'ch',
  'chap',
  'ed',
  'eds',
  'eg',
  'eq',
  'eqs',
  'et',
  'etc',
  'fig',
  'figs',
  'fn',
  'ibid',
  'ie',
  'incl',
  'mr',
  'mrs',
  'ms',
  'no',
  'nos',
  'op',
  'pp',
  'prof',
  'ref',
  'refs',
  'resp',
  'sec',
  'secs',
  'seq',
  'tab',
  'usw',
  'vgl',
  'vol',
  'vols',
  'vs',
]);

const ALLOWED_REPEATED_WORDS = new Set(['had', 'that', 'is', 'her', 'his']);
const PROSE_WORD_RE = /\p{L}\p{M}*(?:['’-]\p{L}\p{M}*|\p{L}\p{M}*)*/gu;
const SINGLE_BREAK_SPACE_RE = /^[ \t]*(?:\r?\n[ \t]*)?$/;

function normalizeLookup(word: string): string {
  return word.normalize('NFC').replace(/’/g, "'");
}

export function buildAcademicAllowlist(
  sources: readonly SourceItem[],
): Set<string> {
  const words = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim().normalize('NFC');
    if (!trimmed) return;
    words.add(trimmed.toLowerCase());
    for (const part of trimmed.split(/[\s\-_'’.,/:;()[\]]+/)) {
      if (part.length >= 2) words.add(part.toLowerCase());
    }
  };
  for (const source of sources) {
    add(source.citekey);
    for (const author of source.authors) {
      if (author.kind === 'org') add(author.name);
      else {
        add(author.first);
        add(author.last);
      }
    }
  }
  return words;
}

function shouldSkipWord(
  raw: string,
  normalized: string,
  spanText: string,
  start: number,
  end: number,
): boolean {
  if (normalized.length < 2) return true;
  const prev = start > 0 ? spanText[start - 1] : '';
  const next = end < spanText.length ? spanText[end] : '';
  if (
    /[\d_@/\\]/.test(prev) ||
    /[\d_@/\\]/.test(next) ||
    (next === '.' &&
      end + 1 < spanText.length &&
      /[\p{L}\p{N}]/u.test(spanText[end + 1])) ||
    (prev === '.' && start >= 2 && /[\p{L}\p{N}]/u.test(spanText[start - 2]))
  ) {
    return true;
  }
  if (/^[\p{Lu}]{2,}s?$/u.test(normalized) || /[a-z][A-Z]/.test(raw)) {
    return true;
  }
  return next === '.' && ACADEMIC_ABBREVIATIONS.has(normalized.toLowerCase());
}

function isAllowed(normalized: string, options: AnalyzeProseOptions): boolean {
  const lower = normalized.toLowerCase();
  const has = (word: string) =>
    Boolean(
      options.dictionaryWords?.has(word) ||
        options.academicWords?.has(word) ||
        options.ignoredWords?.has(word),
    );
  if (has(lower)) return true;
  return lower.endsWith("'s") && lower.length > 3 && has(lower.slice(0, -2));
}

function isMisspelled(
  word: string,
  backend: SpellcheckBackend,
  cache?: Map<string, boolean>,
): boolean {
  const cached = cache?.get(word);
  if (cached !== undefined) return cached;
  const result = backend.isWordMisspelled(word);
  cache?.set(word, result);
  return result;
}

function isUnderCursor(
  from: number,
  to: number,
  cursor: number | null | undefined,
): boolean {
  return cursor != null && cursor >= from && cursor <= to;
}

function checkSpan(
  span: TextSpan,
  options: AnalyzeProseOptions,
  issues: WritingIssue[],
) {
  const backend = options.spellcheck;
  let prev: {
    raw: string;
    lower: string;
    start: number;
    end: number;
    skipped: boolean;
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
    const skipped = shouldSkipWord(raw, normalized, span.text, start, end);

    // Repeated adjacent complete-word tokens separated by spaces or a single line break.
    if (prev && !prev.skipped && !skipped && normalized.length >= 2) {
      const between = span.text.slice(prev.end, start);
      if (
        between.length > 0 &&
        SINGLE_BREAK_SPACE_RE.test(between) &&
        prev.lower === lower &&
        !ALLOWED_REPEATED_WORDS.has(lower)
      ) {
        const repFrom = span.from + prev.start;
        if (!isUnderCursor(repFrom, docTo, options.activeWordCursor)) {
          const phrase = span.text.slice(prev.start, end);
          issues.push({
            kind: 'repeated-word',
            from: repFrom,
            to: docTo,
            word: phrase,
            message: `Repeated word: “${phrase}”`,
            replacement: prev.raw,
          });
        }
      }
    }
    prev = { raw, lower, start, end, skipped };

    if (!backend || skipped) continue;
    if (isUnderCursor(docFrom, docTo, options.activeWordCursor)) continue;
    if (
      isAllowed(normalized, options) ||
      !isMisspelled(normalized, backend, options.cache)
    ) {
      continue;
    }

    if (normalized.includes('-')) {
      let offset = 0;
      let flagged = false;
      let allValid = true;
      for (const part of raw.split('-')) {
        const partFrom = docFrom + offset;
        const partTo = partFrom + part.length;
        offset += part.length + 1;
        const partNorm = normalizeLookup(part);
        if (partNorm.length < 2) continue;
        if (
          /^[\p{Lu}]{2,}s?$/u.test(partNorm) ||
          isAllowed(partNorm, options) ||
          !isMisspelled(partNorm, backend, options.cache)
        ) {
          continue;
        }
        allValid = false;
        if (isUnderCursor(partFrom, partTo, options.activeWordCursor)) continue;
        flagged = true;
        issues.push({
          kind: 'spelling',
          from: partFrom,
          to: partTo,
          word: part,
          message: `Possible spelling mistake: “${part}”`,
        });
      }
      if (allValid || flagged) continue;
    }

    issues.push({
      kind: 'spelling',
      from: docFrom,
      to: docTo,
      word: raw,
      message: `Possible spelling mistake: “${raw}”`,
    });
  }
}

export function analyzeProse(
  doc: string,
  options: AnalyzeProseOptions,
): WritingIssue[] {
  const issues: WritingIssue[] = [];
  for (const span of extractProseSpans(doc, options.mode)) {
    if (!span.text.trim()) continue;
    checkSpan(span, options, issues);
  }
  issues.sort((a, b) => a.from - b.from || a.to - b.to);
  return issues;
}

const displayNames =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null;

export function formatLanguageLabel(code: string): string {
  try {
    const label = displayNames?.of(code);
    if (label && label.toLowerCase() !== code.toLowerCase()) {
      return `${label} (${code})`;
    }
  } catch {
    // Fall through to raw code.
  }
  return code;
}
