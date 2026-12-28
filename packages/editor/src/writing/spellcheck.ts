import type { SourceItem } from '@ziegel/shared';
import { extractProseSpans, type ProseMode } from './prose';

export type WritingIssueKind =
  | 'spelling'
  | 'grammar'
  | 'repetition'
  | 'capitalization'
  | 'punctuation'
  | 'style';

export interface WritingIssue {
  kind: WritingIssueKind;
  rule: string;
  from: number;
  to: number;
  word: string;
  message: string;
  suggestions: string[];
}

export interface ProofreaderCheckRequest {
  docId: string;
  text: string;
  spans: Array<[number, number]>;
  cursorUtf16?: number | null;
  vocabulary?: string[];
  language?: string | null;
}

export type ProofreaderCheckResponse =
  | WritingIssue[]
  | {
      diagnostics: WritingIssue[];
      cancelled?: boolean;
    };

export interface ProofreaderBackend {
  check(request: ProofreaderCheckRequest): Promise<ProofreaderCheckResponse>;
  openDocument?(docId: string): Promise<void> | void;
  closeDocument?(docId: string): Promise<void> | void;
}

export interface CheckProseOptions {
  docId: string;
  mode: ProseMode;
  backend?: ProofreaderBackend | null;
  dictionaryWords?: ReadonlySet<string>;
  academicWords?: ReadonlySet<string>;
  ignoredWords?: ReadonlySet<string>;
  activeWordCursor?: number | null;
  language?: string | null;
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

function collectVocabulary(options: CheckProseOptions): string[] {
  const combined = new Set<string>();
  const addSet = (source?: ReadonlySet<string>) => {
    if (!source) return;
    for (const entry of source) {
      const cleaned = entry.trim().normalize('NFC');
      if (cleaned) combined.add(cleaned);
    }
  };
  addSet(options.ignoredWords);
  addSet(options.dictionaryWords);
  addSet(options.academicWords);
  return Array.from(combined);
}

export interface CheckProseResult {
  issues: WritingIssue[];
  cancelled: boolean;
}

export async function checkProseWithStatus(
  doc: string,
  options: CheckProseOptions,
): Promise<CheckProseResult> {
  const backend = options.backend;
  if (!backend || !doc) return { issues: [], cancelled: false };

  const spans: Array<[number, number]> = [];
  for (const span of extractProseSpans(doc, options.mode)) {
    if (!span.text.trim()) continue;
    spans.push([span.from, span.to]);
  }
  if (!spans.length) return { issues: [], cancelled: false };

  const raw = await backend.check({
    docId: options.docId,
    text: doc,
    spans,
    cursorUtf16: options.activeWordCursor ?? null,
    vocabulary: collectVocabulary(options),
    language: options.language ?? null,
  });

  if (!Array.isArray(raw) && raw.cancelled) {
    return { issues: [], cancelled: true };
  }
  const items = Array.isArray(raw) ? raw : raw.diagnostics;

  const issues: WritingIssue[] = [];
  for (const item of items) {
    if (
      !Number.isInteger(item.from) ||
      !Number.isInteger(item.to) ||
      item.from < 0 ||
      item.to <= item.from ||
      item.to > doc.length
    ) {
      continue;
    }
    const slice = doc.slice(item.from, item.to);
    if (item.word && slice !== item.word) continue;
    issues.push({
      kind: item.kind,
      rule: item.rule,
      from: item.from,
      to: item.to,
      word: slice,
      message: item.message,
      suggestions: Array.isArray(item.suggestions) ? item.suggestions : [],
    });
  }

  issues.sort((a, b) => a.from - b.from || a.to - b.to);
  return { issues, cancelled: false };
}

export async function checkProse(
  doc: string,
  options: CheckProseOptions,
): Promise<WritingIssue[]> {
  return (await checkProseWithStatus(doc, options)).issues;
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
