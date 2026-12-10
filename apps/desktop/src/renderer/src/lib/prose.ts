import { scanHighlightEmbeds } from '@ziegel/shared';
import {
  displayMathNode,
  inlineMathNode,
  noteMarkdown,
} from '../../../shared/note-math-syntax';
import {
  countWordsInText,
  extractTypstProseSpans,
  spansOutside,
  type TextSpan,
} from '../../../shared/typst-analysis';
import { findMarkdownCitations } from '../components/citations/markdown-citations';
import { pageLinks as markdownPageLinks } from '../components/notes/note-markdown';

export {
  analyzeTypstFile,
  countWordsInText,
  extractTypstIncludes,
  extractTypstProseSpans,
  type TextSpan,
  type TypstFileAnalysis,
} from '../../../shared/typst-analysis';

type Range = [number, number];

export type ProseMode = 'typst' | 'markdown';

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

const MARKDOWN_NON_PROSE = new Set([
  inlineMathNode,
  displayMathNode,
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

export function extractMarkdownProseSpans(doc: string): TextSpan[] {
  const excluded: Range[] = [];

  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(doc);
  if (frontmatter) excluded.push([0, frontmatter[0].length]);

  noteMarkdown.language.parser.parse(doc).iterate({
    enter(node) {
      if (MARKDOWN_NON_PROSE.has(node.name)) {
        excluded.push([node.from, node.to]);
        return false;
      }
      return undefined;
    },
  });

  for (const { start, end } of scanHighlightEmbeds(doc))
    excluded.push([start, end]);

  for (const span of spansOutside(doc, excluded)) {
    for (const m of span.text.matchAll(markdownPageLinks)) {
      excluded.push([span.from + m.index, span.from + m.index + m[0].length]);
    }
    for (const citation of findMarkdownCitations(span.text, span.from)) {
      excluded.push([citation.from, citation.to]);
    }
  }

  return spansOutside(doc, excluded);
}

export function extractProseSpans(doc: string, mode: ProseMode): TextSpan[] {
  return mode === 'typst'
    ? extractTypstProseSpans(doc)
    : extractMarkdownProseSpans(doc);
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

const MAX_TYPST_SPAN_CACHE = 4;
const typstProseSpanCache = new Map<string, TextSpan[]>();

function cachedTypstProseSpans(doc: string): TextSpan[] {
  const cached = typstProseSpanCache.get(doc);
  if (cached) {
    typstProseSpanCache.delete(doc);
    typstProseSpanCache.set(doc, cached);
    return cached;
  }
  const spans = extractTypstProseSpans(doc);
  typstProseSpanCache.set(doc, spans);
  if (typstProseSpanCache.size > MAX_TYPST_SPAN_CACHE) {
    const oldest = typstProseSpanCache.keys().next();
    if (!oldest.done) typstProseSpanCache.delete(oldest.value);
  }
  return spans;
}

export function countTypstSelectedWords(
  doc: string,
  selection: { from: number; to: number },
): number {
  if (selection.to <= selection.from) return 0;
  let selectedWords = 0;
  for (const span of cachedTypstProseSpans(doc)) {
    if (span.to <= selection.from) continue;
    if (span.from >= selection.to) break;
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
