import { type SourceItem, scanHighlightEmbeds } from '@ziegel/shared';
import { formatApaAuthors, formatApaCitation } from '../citations/apa-format';
import { findMarkdownCitations } from '../citations/markdown-citations';
import { pageLinks as markdownPageLinks } from '../markdown/note-markdown';
import {
  displayMathNode,
  inlineMathNode,
  noteMarkdown,
} from '../markdown/syntax/note-math-syntax';
import {
  countWordsInText,
  ESCAPED_EMAIL_RE,
  extractTypstProseSpans,
  extractTypstWordStructure,
  spansOutside,
  type TextSpan,
  type TypstCitationRef,
  type TypstFileAnalysis,
  type TypstWordStructure,
} from '../typst/syntax/typst-analysis';

export {
  analyzeTypstFile,
  countWordsInText,
  extractTypstIncludes,
  extractTypstProseSpans,
  extractTypstWordStructure,
  resolveTypstDocumentLanguage,
  type TextSpan,
  type TypstCitationForm,
  type TypstCitationRef,
  type TypstCitationSpan,
  type TypstFileAnalysis,
  type TypstWordStructure,
} from '../typst/syntax/typst-analysis';

type Range = [number, number];

export type ProseMode = 'typst' | 'markdown';

export type CitationSourceInfo = Pick<
  SourceItem,
  'citekey' | 'authors' | 'year' | 'title'
>;

export interface WordCountBreakdown {
  /** Conservative body-text word count. */
  words: number;
  /** Estimated rendered words contributed by citations. */
  citationWords: number;
  /** Number of resolved citation instances. */
  citationCount: number;
  /** Words in non-body elements (headings, captions, footnotes, tables, titles, headers/footers). */
  otherWords: number;
  /** Combined total (`words + citationWords + otherWords`). */
  totalWords: number;
}

export interface FileWordCount extends WordCountBreakdown {
  path: string;
}

export interface WordStats extends WordCountBreakdown {
  /** Conservative body-text word count of the active file. */
  fileWords: number;
  files: FileWordCount[];
  /** Conservative body-text word count of the active selection. */
  selectedWords?: number;
  /** Breakdown of the active selection when text is selected. */
  selection?: WordCountBreakdown;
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

const CROSS_REF_PREFIX_RE =
  /^(?:sec|subsec|fig|tbl|tab|eq|eqn|lst|alg|ch|chap|app|fn|def|thm|lem|prop|cor|rem|ex|part|item|line)[-_:.]/i;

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
    for (const m of span.text.matchAll(ESCAPED_EMAIL_RE)) {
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

function isResolvedTypstCitation(
  ref: TypstCitationRef,
  sourcesByCitekey?: ReadonlyMap<string, CitationSourceInfo>,
  documentLabels?: ReadonlySet<string>,
): boolean {
  if (ref.kind === 'cite') return true;
  if (documentLabels?.has(ref.key)) return false;
  if (sourcesByCitekey?.has(ref.key)) return true;
  // Explicit references can target arbitrary document labels.
  if (ref.kind === 'ref') return false;
  if (CROSS_REF_PREFIX_RE.test(ref.key)) return false;
  return true;
}

export function estimateTypstCitationWords(
  ref: TypstCitationRef,
  source?: CitationSourceInfo,
): number {
  const form = ref.form ?? 'normal';
  let baseWords: number;
  if (source) {
    if (form === 'year') {
      baseWords = 1;
    } else if (form === 'author') {
      baseWords = countWordsInText(formatApaAuthors(source, 'intext'));
    } else if (form === 'prose') {
      baseWords = countWordsInText(formatApaCitation(source, 'intext'));
    } else if (form === 'full') {
      const citationText = formatApaCitation(source, 'parenthetical');
      const titleWords = source.title ? countWordsInText(source.title) : 0;
      baseWords = countWordsInText(citationText) + titleWords;
    } else {
      baseWords = countWordsInText(formatApaCitation(source, 'parenthetical'));
    }
  } else {
    baseWords = form === 'author' || form === 'year' ? 1 : 2;
  }
  return baseWords + ref.supplementWords;
}

export function summarizeTypstFileWords(
  path: string,
  analysis: Pick<TypstFileAnalysis, 'words' | 'otherWords' | 'citations'>,
  sourcesByCitekey?: ReadonlyMap<string, CitationSourceInfo>,
  documentLabels?: ReadonlySet<string>,
): FileWordCount {
  let citationWords = 0;
  let citationCount = 0;
  for (const ref of analysis.citations) {
    if (!isResolvedTypstCitation(ref, sourcesByCitekey, documentLabels)) {
      continue;
    }
    citationCount++;
    citationWords += estimateTypstCitationWords(
      ref,
      sourcesByCitekey?.get(ref.key),
    );
  }
  const words = analysis.words;
  const otherWords = analysis.otherWords;
  return {
    path,
    words,
    citationWords,
    citationCount,
    otherWords,
    totalWords: words + citationWords + otherWords,
  };
}

const MAX_TYPST_STRUCTURE_CACHE = 4;
const typstStructureCache = new Map<string, TypstWordStructure>();

function cachedTypstWordStructure(doc: string): TypstWordStructure {
  const cached = typstStructureCache.get(doc);
  if (cached) {
    typstStructureCache.delete(doc);
    typstStructureCache.set(doc, cached);
    return cached;
  }
  const structure = extractTypstWordStructure(doc);
  typstStructureCache.set(doc, structure);
  if (typstStructureCache.size > MAX_TYPST_STRUCTURE_CACHE) {
    const oldest = typstStructureCache.keys().next();
    if (!oldest.done) typstStructureCache.delete(oldest.value);
  }
  return structure;
}

function countWordsInSelectedSpans(
  spans: readonly TextSpan[],
  selection: { from: number; to: number },
): number {
  let words = 0;
  for (const span of spans) {
    if (span.to <= selection.from) continue;
    if (span.from >= selection.to) break;
    const from = Math.max(span.from, selection.from);
    const to = Math.min(span.to, selection.to);
    if (to > from) {
      const startOffset = from - span.from;
      const endOffset = to - span.from;
      words += countWordsInText(span.text.slice(startOffset, endOffset));
    }
  }
  return words;
}

export function countTypstSelectionWords(
  doc: string,
  selection: { from: number; to: number },
  sourcesByCitekey?: ReadonlyMap<string, CitationSourceInfo>,
  documentLabels?: ReadonlySet<string>,
): WordCountBreakdown {
  if (selection.to <= selection.from) {
    return {
      words: 0,
      citationWords: 0,
      citationCount: 0,
      otherWords: 0,
      totalWords: 0,
    };
  }
  const structure = cachedTypstWordStructure(doc);
  const labels = documentLabels ?? new Set(structure.labels);
  const words = countWordsInSelectedSpans(structure.bodySpans, selection);
  const otherWords = countWordsInSelectedSpans(structure.otherSpans, selection);
  let citationWords = 0;
  let citationCount = 0;
  for (const ref of structure.citations) {
    if (ref.to <= selection.from) continue;
    if (ref.from >= selection.to) break;
    if (!isResolvedTypstCitation(ref, sourcesByCitekey, labels)) continue;
    citationCount++;
    citationWords += estimateTypstCitationWords(
      ref,
      sourcesByCitekey?.get(ref.key),
    );
  }
  return {
    words,
    citationWords,
    citationCount,
    otherWords,
    totalWords: words + citationWords + otherWords,
  };
}

export function countTypstSelectedWords(
  doc: string,
  selection: { from: number; to: number },
): number {
  return countTypstSelectionWords(doc, selection).words;
}

export function computeTypstWordStats(
  filePath: string,
  fileBreakdown: WordCountBreakdown,
  files: readonly FileWordCount[],
  selection?: WordCountBreakdown,
): WordStats {
  const entries = files.length
    ? [...files]
    : [{ path: filePath, ...fileBreakdown }];
  let words = 0;
  let citationWords = 0;
  let citationCount = 0;
  let otherWords = 0;
  for (const entry of entries) {
    words += entry.words;
    citationWords += entry.citationWords;
    citationCount += entry.citationCount;
    otherWords += entry.otherWords;
  }
  return {
    words,
    citationWords,
    citationCount,
    otherWords,
    totalWords: words + citationWords + otherWords,
    fileWords: fileBreakdown.words,
    files: entries,
    ...(selection ? { selectedWords: selection.words, selection } : {}),
  };
}

const numberFormat = new Intl.NumberFormat();

export function displayTypstPath(path: string): string {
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
  const body = `${numberFormat.format(stats.words)} ${stats.words === 1 ? 'word' : 'words'}`;
  const prefix =
    stats.selectedWords !== undefined
      ? `${numberFormat.format(stats.selectedWords)} selected · `
      : '';
  const header =
    stats.files.length > 1
      ? `${prefix}${body} (${stats.files.length} files)`
      : `${prefix}${body}`;
  const citationLine =
    stats.citationCount > 0
      ? `Citations (${numberFormat.format(stats.citationCount)}): ~${numberFormat.format(stats.citationWords)}`
      : 'Citations: 0';
  const totalLine =
    stats.citationWords > 0
      ? `Total: ~${numberFormat.format(stats.totalWords)}`
      : `Total: ${numberFormat.format(stats.totalWords)}`;
  const lines = [
    header,
    `Body text: ${numberFormat.format(stats.words)}`,
    citationLine,
    `Other: ${numberFormat.format(stats.otherWords)}`,
    totalLine,
  ];
  if (stats.files.length > 1) {
    for (const entry of stats.files) {
      lines.push(
        `${displayTypstPath(entry.path)}: ${numberFormat.format(entry.words)}`,
      );
    }
  }
  return lines.join('\n');
}
