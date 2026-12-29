import { EditorState } from '@codemirror/state';
import {
  applyMarkdownCitationChoice,
  type CitationForm,
  formatApaCitation,
  formatMarkdownCitation,
  type MarkdownCitationContext,
  markdownCitationContext,
  rankSources,
  resolveLocatorPage,
} from '@ziegel/editor/citations';
import {
  annotationReferences,
  noteMarkdown,
} from '@ziegel/editor/markdown/syntax';
import { type SourceItem, sourceAttachments } from '@ziegel/shared';
import type { Position } from './workspace';

export interface TextSelection {
  start: number;
  end: number;
}

export interface ResolvedCommentSource {
  source: SourceItem;
  label: string;
  page?: number;
}

const NO_LEADING_SPACE_AFTER = /[\s([{“‘"'/–—-]/;
const TRAILING_SPACE_BEFORE = /[\p{L}\p{N}_@[]/u;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function lastOpenedAt(
  source: SourceItem,
  positions?: Readonly<Record<string, Position>>,
): number {
  if (!positions) return 0;
  let latest = 0;
  for (const file of sourceAttachments(source)) {
    if (file.kind !== 'pdf') continue;
    const at = positions[file.sha256]?.at ?? 0;
    if (at > latest) latest = at;
  }
  return latest;
}

/**
 * Detect whether the cursor sits inside an active `@query` citation mention in
 * an annotation comment, reusing Ziegel's Markdown citation syntax rules.
 */
export function activeCommentMention(
  text: string,
  selection: TextSelection,
): MarkdownCitationContext | null {
  const start = clamp(selection.start, 0, text.length);
  const end = clamp(selection.end, 0, text.length);
  if (start !== end) return null;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (!text.slice(lineStart, start).includes('@')) return null;
  const state = EditorState.create({
    doc: text,
    selection: { anchor: start },
    extensions: noteMarkdown,
  });
  return markdownCitationContext(state);
}

/**
 * Rank workspace papers for the annotation citation picker.
 * When the query is empty, recently read papers appear first (with other
 * papers ahead of the current paper being annotated) so cross-referencing
 * takes a single tap without typing.
 */
export function rankCommentSources(
  sources: readonly SourceItem[],
  query: string,
  options: {
    currentSourceId?: string;
    positions?: Readonly<Record<string, Position>>;
    limit?: number;
  } = {},
): SourceItem[] {
  const limit = options.limit ?? 50;
  const trimmed = query.trim();
  if (trimmed) {
    return rankSources([...sources], trimmed).slice(0, limit);
  }
  const { currentSourceId, positions } = options;
  return [...sources]
    .sort((a, b) => {
      const aCurrent = a.id === currentSourceId ? 1 : 0;
      const bCurrent = b.id === currentSourceId ? 1 : 0;
      if (aCurrent !== bCurrent) return aCurrent - bCurrent;
      const recency = lastOpenedAt(b, positions) - lastOpenedAt(a, positions);
      if (recency !== 0) return recency;
      return a.title.localeCompare(b.title);
    })
    .slice(0, limit);
}

/**
 * Estimate the new collapsed caret position right after a TextInput edit,
 * before React Native delivers the follow-up `onSelectionChange` event.
 */
export function estimateSelectionAfterEdit(
  previousText: string,
  nextText: string,
  previousSelection: TextSelection,
): TextSelection {
  const start = clamp(
    Math.min(previousSelection.start, previousSelection.end),
    0,
    previousText.length,
  );
  const end = clamp(
    Math.max(previousSelection.start, previousSelection.end),
    0,
    previousText.length,
  );
  const inserted = nextText.length - previousText.length + (end - start);
  const caret = clamp(start + inserted, 0, nextText.length);
  return { start: caret, end: caret };
}

/**
 * Insert a parenthetical (`[@key]`) or in-text (`@key`) paper citation into an
 * annotation comment, either replacing an active `@query` mention or inserting
 * cleanly at the current selection with surrounding spacing.
 */
export function insertCommentCitation(
  text: string,
  selection: TextSelection,
  citekey: string,
  form: CitationForm,
  activeMention?: MarkdownCitationContext | null,
): { text: string; caret: number } {
  if (activeMention) {
    const effectiveForm: CitationForm =
      activeMention.inGroup && form === 'intext' ? 'parenthetical' : form;
    const replacement = applyMarkdownCitationChoice(
      activeMention,
      citekey,
      effectiveForm,
    );
    if (replacement) {
      const next =
        text.slice(0, replacement.from) +
        replacement.insert +
        text.slice(replacement.to);
      return {
        text: next,
        caret: replacement.from + replacement.insert.length,
      };
    }
  }

  const from = clamp(Math.min(selection.start, selection.end), 0, text.length);
  const to = clamp(Math.max(selection.start, selection.end), 0, text.length);
  const citation = formatMarkdownCitation(citekey, form);
  const prev = from > 0 ? text[from - 1] : '';
  const next = to < text.length ? text[to] : '';

  const needsLeadingSpace =
    (Boolean(prev) && !NO_LEADING_SPACE_AFTER.test(prev)) ||
    (form === 'parenthetical' && (prev === '[' || prev === '!'));
  const needsTrailingSpace = Boolean(next) && TRAILING_SPACE_BEFORE.test(next);

  const prefix = needsLeadingSpace ? ' ' : '';
  const suffix = needsTrailingSpace ? ' ' : '';
  const updated =
    text.slice(0, from) + prefix + citation + suffix + text.slice(to);
  return {
    text: updated,
    caret: from + prefix.length + citation.length,
  };
}

/**
 * Resolve all workspace papers cited in an annotation comment so the mobile
 * annotation dialog can display clickable APA badges for quick verification
 * and navigation.
 */
export function resolvedCommentSources(
  text: string,
  sources: readonly SourceItem[],
  pageLabels?: ReadonlyMap<string, readonly string[] | null>,
): ResolvedCommentSource[] {
  if (!text.includes('@') || sources.length === 0) return [];
  const byCitekey = new Map<string, SourceItem>();
  for (const source of sources) {
    byCitekey.set(source.citekey, source);
  }
  const seen = new Set<string>();
  const resolved: ResolvedCommentSource[] = [];
  for (const ref of annotationReferences(text, byCitekey)) {
    if (!('items' in ref)) continue;
    for (const item of ref.items) {
      const source = byCitekey.get(item.citekey);
      if (!source) continue;
      const primary = sourceAttachments(source).find((f) => f.kind === 'pdf');
      const labels = primary
        ? (pageLabels?.get(primary.sha256) ?? primary.pageLabels)
        : undefined;
      const page = resolveLocatorPage(item.locator, labels);
      const dedupeKey = `${source.id}:${page ?? ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      resolved.push({
        source,
        label: formatApaCitation(source, 'intext', item.locator),
        page,
      });
    }
  }
  return resolved;
}
