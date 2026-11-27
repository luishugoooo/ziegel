import { markdownLanguage } from '@codemirror/lang-markdown';
import {
  highlightBlocks,
  citations as markdownCitations,
  pageLinks as markdownPageLinks,
} from '../components/notes/note-markdown';
import { typstLanguage } from '../components/typst/typst-language';

export type ProseMode = 'typst' | 'markdown';

export interface TextSpan {
  from: number;
  to: number;
  text: string;
}

export interface FileWordCount {
  path: string;
  words: number;
}

export interface WordStats {
  words: number;
  fileWords: number;
  files: FileWordCount[];
  selectedWords?: number;
}

export interface TypstFileAnalysis {
  words: number;
  includes: string[];
  language?: string;
}

type Range = [number, number];

const TYPST_NON_PROSE = new Set([
  'lineComment',
  'blockComment',
  'monospace',
  'string',
  'string.special',
  'url',
  'escape',
  'keyword',
  'variableName',
  'variableName.function',
  'number',
  'labelName',
  'tagName',
  'tagName_atom',
  'heading',
  'punctuation_bracket',
  'punctuation_operator',
]);

const MARKDOWN_NON_PROSE = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'URL',
  'Autolink',
  'LinkTitle',
  'HTMLTag',
  'HTMLBlock',
  'Comment',
  'CommentBlock',
  'LinkReference',
]);

function mergeRanges(ranges: Range[], max: number): Range[] {
  if (!ranges.length) return [];
  const sorted = ranges
    .map(
      ([from, to]): Range => [
        Math.max(0, Math.min(max, from)),
        Math.max(0, Math.min(max, to)),
      ],
    )
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!sorted.length) return [];
  const merged: Range[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const [from, to] = sorted[i];
    const last = merged[merged.length - 1];
    if (from <= last[1]) {
      if (to > last[1]) last[1] = to;
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

function spansOutside(doc: string, excluded: Range[]): TextSpan[] {
  const merged = mergeRanges(excluded, doc.length);
  const spans: TextSpan[] = [];
  let cursor = 0;
  for (const [from, to] of merged) {
    if (from > cursor) {
      spans.push({ from: cursor, to: from, text: doc.slice(cursor, from) });
    }
    cursor = to;
  }
  if (cursor < doc.length) {
    spans.push({ from: cursor, to: doc.length, text: doc.slice(cursor) });
  }
  return spans;
}

function unquoteTypstString(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

interface TypstToken {
  name: string;
  text: string;
}

function collectTypstTokens(doc: string): {
  tokens: TypstToken[];
  excluded: Range[];
} {
  const tokens: TypstToken[] = [];
  const excluded: Range[] = [];
  typstLanguage.parser.parse(doc).iterate({
    enter(node) {
      if (node.name === 'Document' || node.from === node.to) return;
      if (TYPST_NON_PROSE.has(node.name)) excluded.push([node.from, node.to]);
      if (node.name === 'lineComment' || node.name === 'blockComment') return;
      tokens.push({ name: node.name, text: doc.slice(node.from, node.to) });
    },
  });
  return { tokens, excluded };
}

function detectTypstLanguageFromTokens(
  tokens: readonly TypstToken[],
): string | undefined {
  for (let i = 0; i < tokens.length - 2; i++) {
    const kw = tokens[i];
    if (kw.name !== 'keyword' || (kw.text !== '#set' && kw.text !== 'set')) {
      continue;
    }
    const fn = tokens[i + 1];
    const open = tokens[i + 2];
    if (
      fn.name !== 'variableName.function' ||
      fn.text !== 'text' ||
      open.text !== '('
    ) {
      continue;
    }

    let depth = 1;
    let lang: string | undefined;
    let region: string | undefined;
    for (let j = i + 3; j < tokens.length && depth > 0; j++) {
      const tok = tokens[j];
      if (tok.text === '(') {
        depth++;
        continue;
      }
      if (tok.text === ')') {
        depth--;
        continue;
      }
      if (
        depth === 1 &&
        tok.name === 'variableName' &&
        (tok.text === 'lang' || tok.text === 'region') &&
        tokens[j + 1]?.text === ':' &&
        tokens[j + 2]?.name === 'string'
      ) {
        const value = unquoteTypstString(tokens[j + 2].text);
        if (tok.text === 'lang' && value) lang = value;
        if (tok.text === 'region' && value) region = value;
        j += 2;
      }
    }

    if (lang && /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,4})?$/.test(lang)) {
      return region &&
        /^[a-zA-Z]{2}$/.test(region) &&
        !lang.includes('-') &&
        !lang.includes('_')
        ? `${lang.toLowerCase()}-${region.toUpperCase()}`
        : lang.replace(/_/g, '-');
    }
  }
  return undefined;
}

function resolvePosixPath(baseFile: string, target: string): string {
  // Leading `/` resolves against the project root (matching Tinymist `--root`).
  const parts = target.startsWith('/') ? [] : baseFile.split('/').slice(0, -1);
  for (const segment of target.replace(/^\//, '').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function extractTypstIncludesFromTokens(
  filePath: string,
  tokens: readonly TypstToken[],
  knownFiles?: ReadonlySet<string>,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const kw = tokens[i];
    if (
      kw.name !== 'keyword' ||
      (kw.text !== '#include' &&
        kw.text !== 'include' &&
        kw.text !== '#import' &&
        kw.text !== 'import')
    ) {
      continue;
    }
    const next = tokens[i + 1];
    if (next.name !== 'string') continue;
    const raw = unquoteTypstString(next.text)?.trim();
    if (!raw || raw.startsWith('@')) continue;
    const resolved = resolvePosixPath(filePath, raw);
    if (knownFiles && !knownFiles.has(resolved)) continue;
    if (!resolved.endsWith('.typ') || seen.has(resolved)) continue;
    seen.add(resolved);
    found.push(resolved);
  }
  return found;
}

export function extractTypstProseSpans(doc: string): TextSpan[] {
  return spansOutside(doc, collectTypstTokens(doc).excluded);
}

export function extractMarkdownProseSpans(doc: string): TextSpan[] {
  const excluded: Range[] = [];

  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(doc);
  if (frontmatter) excluded.push([0, frontmatter[0].length]);

  markdownLanguage.parser.parse(doc).iterate({
    enter(node) {
      if (MARKDOWN_NON_PROSE.has(node.name)) {
        excluded.push([node.from, node.to]);
        return false;
      }
      return undefined;
    },
  });

  for (const block of highlightBlocks(doc)) {
    excluded.push([block.start, block.metaEnd]);
    excluded.push([block.bodyEnd, block.end]);
  }

  for (const span of spansOutside(doc, excluded)) {
    for (const m of span.text.matchAll(/\$\$[\s\S]*?\$\$/g)) {
      excluded.push([span.from + m.index, span.from + m.index + m[0].length]);
    }
    for (const m of span.text.matchAll(
      /(?<!\\)\$(?!\s|\d+(?:[.,]\d+)?(?:\s|$))([^$\n]+?)(?<!\s|\\)\$/g,
    )) {
      excluded.push([span.from + m.index, span.from + m.index + m[0].length]);
    }
    for (const m of span.text.matchAll(markdownPageLinks)) {
      excluded.push([span.from + m.index, span.from + m.index + m[0].length]);
    }
    for (const m of span.text.matchAll(markdownCitations)) {
      excluded.push([span.from + m.index, span.from + m.index + m[0].length]);
    }
  }

  return spansOutside(doc, excluded);
}

export function extractProseSpans(doc: string, mode: ProseMode): TextSpan[] {
  return mode === 'typst'
    ? extractTypstProseSpans(doc)
    : extractMarkdownProseSpans(doc);
}

export function detectTypstLanguage(doc: string): string | undefined {
  return detectTypstLanguageFromTokens(collectTypstTokens(doc).tokens);
}

export function extractTypstIncludes(
  filePath: string,
  doc: string,
  knownFiles?: ReadonlySet<string>,
): string[] {
  return extractTypstIncludesFromTokens(
    filePath,
    collectTypstTokens(doc).tokens,
    knownFiles,
  );
}

/**
 * Single-pass Typst file analysis (word count, raw local includes, and `#set text(lang: ...)`).
 */
export function analyzeTypstFile(
  filePath: string,
  doc: string,
): TypstFileAnalysis {
  const { tokens, excluded } = collectTypstTokens(doc);
  let words = 0;
  for (const span of spansOutside(doc, excluded)) {
    words += countWordsInText(span.text);
  }
  return {
    words,
    includes: extractTypstIncludesFromTokens(filePath, tokens),
    language: detectTypstLanguageFromTokens(tokens),
  };
}

/**
 * Resolve the connected multi-file Typst document containing `currentPath` via pre-extracted includes.
 */
export function resolveTypstDocumentGraph(
  currentPath: string,
  includesByPath: ReadonlyMap<string, readonly string[]>,
): { root: string; files: string[] } {
  const known = new Set(includesByPath.keys());
  known.add(currentPath);
  const deps = new Map<string, string[]>();
  const parents = new Map<string, string[]>();

  for (const [path, rawTargets] of includesByPath) {
    const targets = rawTargets.filter((target) => known.has(target));
    deps.set(path, targets);
    for (const target of targets) {
      const list = parents.get(target) ?? [];
      list.push(path);
      parents.set(target, list);
    }
  }

  const seenUp = new Set<string>([currentPath]);
  const roots: string[] = [];
  const queue = [currentPath];
  while (queue.length) {
    const node = queue.shift();
    if (!node) continue;
    const incoming = parents.get(node) ?? [];
    if (!incoming.length) {
      roots.push(node);
      continue;
    }
    for (const parent of incoming) {
      if (!seenUp.has(parent)) {
        seenUp.add(parent);
        queue.push(parent);
      }
    }
  }

  const root = roots.includes('typst/main.typ')
    ? 'typst/main.typ'
    : (roots[0] ?? currentPath);

  const files: string[] = [];
  const visited = new Set<string>();
  const walk = (node: string) => {
    if (visited.has(node)) return;
    visited.add(node);
    files.push(node);
    for (const child of deps.get(node) ?? []) walk(child);
  };
  walk(root);
  if (!visited.has(currentPath)) files.push(currentPath);

  return { root, files };
}

export function resolveTypstDocumentFiles(
  currentPath: string,
  filesByPath: ReadonlyMap<string, string>,
): { root: string; files: string[] } {
  const includesByPath = new Map<string, string[]>();
  for (const [path, content] of filesByPath) {
    includesByPath.set(path, extractTypstIncludes(path, content));
  }
  return resolveTypstDocumentGraph(currentPath, includesByPath);
}

const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_TOKEN_RE =
  /[\p{L}\p{N}]\p{M}*(?:['’-][\p{L}\p{N}]\p{M}*|[\p{L}\p{N}]\p{M}*)*/gu;
const segmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

export function countWordsInText(text: string): number {
  if (!text) return 0;
  if (segmenter && CJK_RE.test(text)) {
    let count = 0;
    for (const part of segmenter.segment(text)) {
      if (part.isWordLike) count++;
    }
    return count;
  }
  let count = 0;
  WORD_TOKEN_RE.lastIndex = 0;
  while (WORD_TOKEN_RE.exec(text) !== null) count++;
  return count;
}

export function countTypstSelectedWords(
  doc: string,
  selection: { from: number; to: number },
): number {
  if (selection.to <= selection.from) return 0;
  let selectedWords = 0;
  for (const span of extractTypstProseSpans(doc)) {
    const from = Math.max(span.from, selection.from);
    const to = Math.min(span.to, selection.to);
    if (to > from) {
      selectedWords += countWordsInText(doc.slice(from, to));
    }
  }
  return selectedWords;
}

export function computeTypstWordStats(
  filePath: string,
  fileWords: number,
  files: readonly FileWordCount[],
  selectedWords?: number,
): WordStats {
  const entries = files.length
    ? [...files]
    : [{ path: filePath, words: fileWords }];
  let words = 0;
  for (const entry of entries) words += entry.words;
  return {
    words,
    fileWords,
    files: entries,
    ...(selectedWords !== undefined ? { selectedWords } : {}),
  };
}

const numberFormat = new Intl.NumberFormat();

function displayTypstPath(path: string): string {
  return path.startsWith('typst/') ? path.slice('typst/'.length) : path;
}

export function formatWordCountLabel(stats: WordStats): string {
  const total = numberFormat.format(stats.words);
  if (stats.selectedWords !== undefined) {
    return `${numberFormat.format(stats.selectedWords)} / ${total} words`;
  }
  return `${total} ${stats.words === 1 ? 'word' : 'words'}`;
}

export function formatWordCountTooltip(stats: WordStats): string {
  const total = `${numberFormat.format(stats.words)} ${stats.words === 1 ? 'word' : 'words'}`;
  const prefix =
    stats.selectedWords !== undefined
      ? `${numberFormat.format(stats.selectedWords)} selected · `
      : '';
  if (stats.files.length <= 1) {
    return `${prefix}${total}`;
  }
  const header = `${prefix}${total} (${stats.files.length} files)`;
  const breakdown = stats.files
    .map(
      (entry) =>
        `${displayTypstPath(entry.path)}: ${numberFormat.format(entry.words)}`,
    )
    .join('\n');
  return `${header}\n${breakdown}`;
}
