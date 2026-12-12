import { syntaxTree } from '@codemirror/language';
import { SearchQuery, setSearchQuery } from '@codemirror/search';
import {
  EditorState,
  type Line,
  type Range,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
} from '@codemirror/view';
import { parseZiegelUrl, scanHighlightEmbeds } from '@ziegel/shared';
import { noteIdentityHeader } from '../../../../shared/note-links';
import {
  displayMathAtStart,
  displayMathNode,
  inlineMathAtStart,
  inlineMathNode,
} from '../../../../shared/note-math-syntax';
import { isHighlightDelimiter } from '../../../../shared/note-text-syntax';
import {
  findMarkdownCitations,
  inNonCitationMarkdown,
} from '../citations/markdown-citations';
import {
  highlightInsertion,
  highlightMime,
  transferredMarkdown,
} from './highlight-transfer';
import { type NoteContext, noteContext, remoteNote } from './note-context';
import { autoWrapSelection } from './note-formatting';
import {
  copyHighlightEmbeds,
  HighlightCardWidget,
  highlightIndex,
} from './note-highlights';
import { type NoteImageLoader, resolveNoteImagePath } from './note-images';
import {
  CitationParenWidget,
  CitationWidget,
  inCodeOrMath,
  isSafeExternalUrl,
  NoteLinkWidget,
  noteLinksAndCitations,
  PageLinkWidget,
  resolveCitationEntries,
  visibleNoteLinks,
} from './note-links-citations';
import {
  getSourceLookups,
  isLongMarkdownArrow,
  markdownArrowPattern,
  markdownArrows,
  matchArrowListLine,
  pageLabel,
  pageLinks,
  parseMarkdownTable,
  sourcePageLabel,
} from './note-markdown';
import { renderNoteMath } from './note-math';
import { noteTableExtensions, TableWidget } from './note-table-widget';

const LIST_BASE_EM = 0.25;
const LIST_STEP_EM = 1.75;
const LIST_SPACE_EM = 0.25;
const LIST_BULLET_MARKER_EM = 1.1;
const LIST_LONG_ARROW_MARKER_EM = 1.75;
const LIST_MAX_LEVEL = 8;
const BLOCKQUOTE_PREFIX = /^(?: {0,3}> ?)+/;

const lineFormatClasses: Readonly<Record<string, string>> = {
  '*': 'note-em',
  _: 'note-em',
  '**': 'note-strong',
  __: 'note-strong',
  '***': 'note-strong note-em',
  ___: 'note-strong note-em',
  '~~': 'note-strike',
  '==': 'note-highlight',
};

const inlineFormats: Readonly<
  Record<string, { marker: string; className: string }>
> = {
  Emphasis: { marker: 'EmphasisMark', className: 'note-em' },
  StrongEmphasis: { marker: 'EmphasisMark', className: 'note-strong' },
  Strikethrough: { marker: 'StrikethroughMark', className: 'note-strike' },
  Highlight: { marker: 'HighlightMark', className: 'note-highlight' },
  InlineCode: { marker: 'CodeMark', className: 'note-inline-code' },
};

interface ListLineDecoration {
  pad: number;
  hang: number;
  hideIndent?: Interval;
}

function measureListIndent(indent: string) {
  let spaces = 0;
  let tabs = 0;
  for (let i = 0; i < indent.length; i++) {
    const ch = indent[i];
    if (ch === '\t') tabs++;
    else if (ch === ' ') spaces++;
  }
  return {
    spaces,
    tabs,
    level: Math.min(tabs + spaces / 2, LIST_MAX_LEVEL),
  };
}

function listMarkerEm(markText: string, isTask: boolean, isBullet: boolean) {
  if (isTask) return 1.45;
  if (isBullet) return LIST_BULLET_MARKER_EM;
  return Math.max(1.05, (markText.length - 1) * 0.5 + 0.55);
}

function formatEm(value: number) {
  const rounded = Math.round(value * 1000) / 1000;
  return `${rounded === 0 ? 0 : rounded}em`;
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }

  toDOM() {
    const bullet = document.createElement('span');
    bullet.className = 'note-bullet';
    bullet.setAttribute('aria-hidden', 'true');
    bullet.textContent = '•';
    return bullet;
  }
}

class ArrowWidget extends WidgetType {
  constructor(
    readonly glyph: string,
    readonly role: 'inline' | 'list' = 'inline',
    readonly long = false,
  ) {
    super();
  }

  eq(widget: ArrowWidget) {
    return (
      widget.glyph === this.glyph &&
      widget.role === this.role &&
      widget.long === this.long
    );
  }

  ignoreEvent() {
    return false;
  }

  toDOM() {
    const arrow = document.createElement('span');
    arrow.className =
      this.role === 'list'
        ? this.long
          ? 'note-arrow note-list-arrow note-list-arrow-long'
          : 'note-arrow note-list-arrow'
        : 'note-arrow';
    arrow.textContent = this.glyph;
    return arrow;
  }
}

const NON_ARROW_NODES =
  /^(?:FencedCode|CodeBlock|InlineCode|CodeText|HTMLBlock|HTMLTag|Comment|CommentBlock|Autolink|URL|LinkReference|LinkTitle|Image|Escape|TableDelimiter|HeaderMark|ListMark|QuoteMark|CodeMark|EmphasisMark|StrikethroughMark|HighlightMark|LinkMark|TaskMarker)$/;

function inNonArrowMarkdown(
  tree: ReturnType<typeof syntaxTree>,
  from: number,
  to: number,
) {
  for (let pos = from; pos < to; pos++) {
    for (
      let node = tree.resolveInner(pos, 1);
      node.parent;
      node = node.parent
    ) {
      if (
        NON_ARROW_NODES.test(node.name) ||
        node.name === inlineMathNode ||
        node.name === displayMathNode
      ) {
        return true;
      }
    }
  }
  return false;
}

function isShortSetextHeading(
  node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>,
) {
  if (node.name !== 'SetextHeading1' && node.name !== 'SetextHeading2') {
    return false;
  }
  const headerMark = node.getChild('HeaderMark');
  return !headerMark || headerMark.to - headerMark.from < 3;
}

function enclosingParagraph(tree: ReturnType<typeof syntaxTree>, pos: number) {
  for (let node = tree.resolveInner(pos, 1); node.parent; node = node.parent) {
    if (node.name === 'Paragraph') return node;
    if (isShortSetextHeading(node)) {
      const headerMark = node.getChild('HeaderMark');
      return headerMark && pos < headerMark.from ? node : null;
    }
    if (
      NON_ARROW_NODES.test(node.name) ||
      node.name === inlineMathNode ||
      node.name === displayMathNode ||
      node.name === 'Table'
    ) {
      return null;
    }
  }
  return null;
}

function buildListItemLineDecoration(
  state: EditorState,
  indent: string,
  indentFrom: number,
  indentTo: number,
  markerWidth: number,
): { decoration: ListLineDecoration; textStart: number } {
  const { spaces, tabs, level } = measureListIndent(indent);
  const markerStart = LIST_BASE_EM + level * LIST_STEP_EM;
  const textStart = markerStart + markerWidth;
  if (tabs > 0) {
    if (!selectionTouchesRange(state, indentFrom, indentTo)) {
      return {
        decoration: {
          pad: textStart,
          hang: -markerWidth,
          hideIndent: { from: indentFrom, to: indentTo },
        },
        textStart,
      };
    }
    return {
      decoration: {
        pad: LIST_BASE_EM + spaces * (LIST_STEP_EM / 2 - LIST_SPACE_EM),
        hang: 0,
      },
      textStart,
    };
  }
  const rawLeading = spaces * LIST_SPACE_EM;
  const firstLineStart = Math.max(LIST_BASE_EM, markerStart - rawLeading);
  return {
    decoration: {
      pad: firstLineStart + rawLeading + markerWidth,
      hang: -(rawLeading + markerWidth),
    },
    textStart,
  };
}

function buildListContinuationLineDecoration(
  state: EditorState,
  indent: string,
  indentFrom: number,
  indentTo: number,
  textStart: number,
): ListLineDecoration {
  const { spaces, tabs } = measureListIndent(indent);
  if (tabs > 0) {
    if (!selectionTouchesRange(state, indentFrom, indentTo)) {
      return {
        pad: textStart,
        hang: 0,
        hideIndent: { from: indentFrom, to: indentTo },
      };
    }
    return { pad: LIST_BASE_EM, hang: 0 };
  }
  const rawLeading = spaces * LIST_SPACE_EM;
  const firstLineStart = Math.max(LIST_BASE_EM, textStart - rawLeading);
  return {
    pad: firstLineStart + rawLeading,
    hang: -rawLeading,
  };
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number,
  ) {
    super();
  }

  eq(widget: TaskCheckboxWidget) {
    return (
      widget.checked === this.checked &&
      widget.markerFrom === this.markerFrom &&
      widget.markerTo === this.markerTo
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'note-task-checkbox';
    input.checked = this.checked;
    input.setAttribute(
      'aria-label',
      this.checked ? 'Mark task incomplete' : 'Mark task complete',
    );
    input.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
    input.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = view.state.sliceDoc(this.markerFrom, this.markerTo);
      if (!/^\[[ xX]\]$/.test(current)) return;
      const next = current[1] === ' ' ? '[x]' : '[ ]';
      view.dispatch({
        changes: { from: this.markerFrom, to: this.markerTo, insert: next },
        userEvent: 'input',
      });
    });
    return input;
  }
}

class HorizontalRuleWidget extends WidgetType {
  eq() {
    return true;
  }

  toDOM() {
    const rule = document.createElement('span');
    rule.className = 'note-hr-inline';
    rule.setAttribute('aria-hidden', 'true');
    return rule;
  }
}

class CodeFenceWidget extends WidgetType {
  constructor(
    readonly kind: 'open' | 'close',
    readonly language: string,
  ) {
    super();
  }

  eq(widget: CodeFenceWidget) {
    return widget.kind === this.kind && widget.language === this.language;
  }

  toDOM() {
    const span = document.createElement('span');
    span.className =
      this.kind === 'open'
        ? 'note-codeblock-fence-label'
        : 'note-codeblock-fence-end';
    if (this.kind === 'open' && this.language) {
      span.textContent = this.language;
    }
    return span;
  }
}

class NoteImageWidget extends WidgetType {
  private cleanup?: () => void;

  constructor(
    readonly path: string,
    readonly label: string,
    readonly load: NoteImageLoader,
  ) {
    super();
  }

  eq(widget: NoteImageWidget) {
    return (
      widget.path === this.path &&
      widget.label === this.label &&
      widget.load === this.load
    );
  }

  toDOM() {
    const image = document.createElement('img');
    image.className = 'note-image';
    image.alt = this.label;
    image.draggable = false;
    this.cleanup = this.load(image, this.path);
    return image;
  }

  destroy() {
    this.cleanup?.();
  }

  ignoreEvent(event: Event) {
    return !/^(?:drag|drop)/.test(event.type);
  }
}

class ImageChipWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }

  eq(widget: ImageChipWidget) {
    return widget.label === this.label;
  }

  toDOM() {
    const chip = document.createElement('span');
    chip.className = 'note-image-chip';
    chip.innerHTML =
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1"/><path d="M2.5 11.5 6 8l2.5 2.5 2-2 3 3"/></svg>';
    const text = document.createElement('span');
    text.textContent = this.label;
    chip.append(text);
    return chip;
  }
}

const MAX_MEASURED_BLOCK_HEIGHTS = 256;
const measuredBlockHeights = new Map<string, number>();

function rememberBlockHeight(key: string, height: number) {
  if (height <= 0) return;
  measuredBlockHeights.delete(key);
  measuredBlockHeights.set(key, height);
  if (measuredBlockHeights.size > MAX_MEASURED_BLOCK_HEIGHTS) {
    const oldest = measuredBlockHeights.keys().next();
    if (!oldest.done) measuredBlockHeights.delete(oldest.value);
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly display: boolean,
  ) {
    super();
  }

  override get estimatedHeight(): number {
    return this.display
      ? (measuredBlockHeights.get(`math:${this.html}`) ?? -1)
      : -1;
  }

  eq(widget: MathWidget) {
    return widget.html === this.html && widget.display === this.display;
  }

  destroy(dom: HTMLElement) {
    if (this.display) {
      rememberBlockHeight(`math:${this.html}`, dom.offsetHeight);
    }
  }

  toDOM(view: EditorView) {
    const element: HTMLElement = document.createElement(
      this.display ? 'div' : 'span',
    );
    element.className = this.display
      ? 'note-math-widget note-math-display'
      : 'note-math-widget';
    element.innerHTML = this.html;
    element.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const pos = view.posAtDOM(element);
      const anchor = Math.min(
        view.state.doc.length,
        pos + (this.display ? 2 : 1),
      );
      view.dispatch({
        selection: { anchor },
        scrollIntoView: true,
      });
      view.focus();
    });
    return element;
  }
}

function selectionTouchesRange(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function unclosedLineFormats(tree: ReturnType<typeof syntaxTree>, line: Line) {
  const formats: (Interval & { className: string })[] = [];
  const text = line.text;
  for (const { 0: marker, index } of text.matchAll(/\*+|_+|~+|=+/g)) {
    const className = lineFormatClasses[marker];
    const before = text.charAt(index - 1);
    const after = text.charAt(index + marker.length);
    if (!className || !/\S/.test(after)) continue;
    if (marker === '==' && !isHighlightDelimiter(before, after)) continue;
    if (marker.startsWith('_') && /[\p{L}\p{N}]/u.test(before)) continue;

    const from = line.from + index;
    const to = from + marker.length;
    const start = tree.resolveInner(from, 1);
    let container = start;
    if (start.name === 'EmphasisMark' && start.parent && marker.length > 1) {
      if (start.parent.from !== from || start.to === to) continue;
      // Paired bold and italic are separate, nested nodes in the Markdown tree.
      if (marker.length === 3) {
        const inner = tree.resolveInner(start.to, 1);
        if (
          inner.name === 'EmphasisMark' &&
          inner.to === to &&
          inner.parent?.parent?.from === from
        )
          continue;
      }
      if (!start.parent.parent) continue;
      container = start.parent.parent;
    }
    if (
      container.name === 'Paragraph' ||
      container.name === 'Task' ||
      container.type.is('Heading') ||
      (container.name !== 'InlineCode' && inlineFormats[container.name])
    )
      formats.push({ from, to, className });
  }
  return formats;
}

function selectionTouchesLines(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  const startLine = state.doc.lineAt(from).number;
  const endLine = state.doc.lineAt(to).number;
  for (const range of state.selection.ranges) {
    const rStart = state.doc.lineAt(range.from).number;
    const rEnd = state.doc.lineAt(range.to).number;
    if (rStart <= endLine && rEnd >= startLine) return true;
  }
  return false;
}

interface Interval {
  from: number;
  to: number;
}

function firstEndingAfter(ranges: readonly Interval[], position: number) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].to <= position) low = middle + 1;
    else high = middle;
  }
  return low;
}

function overlaps(ranges: readonly Interval[], from: number, to: number) {
  const range = ranges[firstEndingAfter(ranges, from)];
  return range !== undefined && range.from < to;
}

function blockCandidates(state: EditorState) {
  const markdown = state.doc.toString();
  const identity = noteIdentityHeader(markdown);
  const embeds = scanHighlightEmbeds(markdown);
  const candidates: Array<Interval & { kind: 'table' | 'math' }> = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === displayMathNode || node.name === 'Table') {
        candidates.push({
          from: node.from,
          to: node.to,
          kind: node.name === 'Table' ? 'table' : 'math',
        });
        return false;
      }
    },
  });
  return { identity, embeds, candidates };
}

function activeBlockKey(
  state: EditorState,
  candidates: readonly (Interval & { kind: 'table' | 'math' })[],
) {
  let key = '';
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (candidate.kind === 'table') continue;
    if (selectionTouchesRange(state, candidate.from, candidate.to)) {
      key += `${i},`;
    }
  }
  return key;
}

function decorateBlocks(
  state: EditorState,
  blocks: ReturnType<typeof blockCandidates>,
) {
  const context = state.field(noteContext);
  const activeKey = activeBlockKey(state, blocks.candidates);
  if (!context.livePreview)
    return { decorations: Decoration.none, ranges: [], activeKey };
  const ranged: Range<Decoration>[] = [];
  const { identity, embeds, candidates } = blocks;
  if (identity)
    ranged.push(
      Decoration.replace({ block: true }).range(0, identity.length - 1),
    );
  const index = embeds.length
    ? highlightIndex(context.sources)
    : new Map<string, never>();
  const sourcesById = embeds.length
    ? getSourceLookups(context.sources).byId
    : undefined;
  const embedRanges = embeds.map(({ start, end }) => ({
    from: start,
    to: end,
  }));
  for (const { id, start, end } of embeds) {
    const highlight = index.get(id);
    const label = highlight
      ? sourcePageLabel(
          undefined,
          context.linkedSourceId,
          context.pageLabels,
          sourcesById?.get(highlight.sourceId),
          highlight,
        )
      : '';
    ranged.push(
      Decoration.replace({
        block: true,
        widget: new HighlightCardWidget(
          id,
          highlight,
          label,
          state.readOnly,
          context.noteLinks,
        ),
      }).range(start, end),
    );
  }
  for (const { kind, from, to } of candidates) {
    if (from < identity.length || overlaps(embedRanges, from, to)) continue;
    if (kind === 'table') {
      const source = state.sliceDoc(from, to);
      if (!parseMarkdownTable(source, 0)) continue;
      ranged.push(
        Decoration.replace({
          block: true,
          widget: new TableWidget(
            source,
            context.sources,
            context.linkedSourceId,
            context.noteLinks,
            context.pageLabels,
            state.readOnly,
          ),
        }).range(from, to),
      );
    } else {
      if (selectionTouchesRange(state, from, to)) continue;
      const math = displayMathAtStart(
        state.sliceDoc(from, to).replace(/^ {0,3}> ?/gm, ''),
      );
      const html = math && renderNoteMath(math.tex, true);
      if (html)
        ranged.push(
          Decoration.replace({
            block: true,
            widget: new MathWidget(html, true),
          }).range(from, to),
        );
    }
  }
  ranged.sort((a, b) => a.from - b.from);
  return { decorations: Decoration.set(ranged), ranges: ranged, activeKey };
}

export const noteBlocks = StateField.define<
  ReturnType<typeof blockCandidates> & ReturnType<typeof decorateBlocks>
>({
  create(state) {
    const blocks = blockCandidates(state);
    return { ...blocks, ...decorateBlocks(state, blocks) };
  },
  update(value, transaction) {
    const { state, startState } = transaction;
    const parseChanged =
      transaction.docChanged || syntaxTree(state) !== syntaxTree(startState);
    const blocks = parseChanged ? blockCandidates(state) : value;
    const contextChanged =
      state.field(noteContext) !== startState.field(noteContext) ||
      state.readOnly !== startState.readOnly;
    if (parseChanged || contextChanged) {
      return { ...blocks, ...decorateBlocks(state, blocks) };
    }
    if (transaction.selection && blocks.candidates.length) {
      if (activeBlockKey(state, blocks.candidates) !== value.activeKey) {
        return { ...blocks, ...decorateBlocks(state, blocks) };
      }
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).decorations),
  ],
});

export function canInsertNoteImage(state: EditorState, pos: number) {
  const { identity, ranges } = state.field(noteBlocks);
  return pos >= identity.length && !overlaps(ranges, pos, pos);
}
export function decorateVisible(
  state: EditorState,
  visibleRanges: readonly Interval[],
) {
  const context = state.field(noteContext);
  const { ranges: blocks } = state.field(noteBlocks);
  const viewportLines: Interval[] = [];
  for (const range of visibleRanges) {
    const from = state.doc.lineAt(range.from).from;
    const to = state.doc.lineAt(range.to).to;
    const previous = viewportLines.at(-1);
    if (previous && from <= previous.to) previous.to = to;
    else viewportLines.push({ from, to });
  }
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  for (const { from, to } of viewportLines) {
    decorateInline(state, context, blocks, from, to, decorations, atomic);
  }
  return {
    decorations: Decoration.set(decorations, true),
    atomic: Decoration.set(atomic, true),
  };
}

function decorateInline(
  state: EditorState,
  context: NoteContext,
  blocks: readonly Interval[],
  offset: number,
  to: number,
  decorations: Range<Decoration>[],
  atomic: Range<Decoration>[],
) {
  const from = offset;
  const text = state.sliceDoc(from, to);
  const tree = syntaxTree(state);
  const live = context.livePreview;
  const firstLine = state.doc.lineAt(from).number;
  const lastLine = state.doc.lineAt(to).number;
  const replaced: Interval[] = [];

  const insideReplaced = (from: number, to: number) => {
    const block = blocks[firstEndingAfter(blocks, from)];
    const replacement = replaced[firstEndingAfter(replaced, from)];
    return (
      (block && block.from <= from && block.to >= to) ||
      (replacement && replacement.from <= from && replacement.to >= to)
    );
  };

  const addReplace = (
    from: number,
    to: number,
    spec: Parameters<typeof Decoration.replace>[0],
    makeAtomic = false,
  ) => {
    if (
      from >= to ||
      from < offset ||
      to > state.doc.line(lastLine).to ||
      overlaps(blocks, from, to)
    )
      return;
    const index = firstEndingAfter(replaced, from);
    if (replaced[index]?.from < to) return;
    const deco = Decoration.replace(spec).range(from, to);
    decorations.push(deco);
    if (makeAtomic) atomic.push(deco);
    replaced.splice(index, 0, deco);
  };

  const addMark = (
    from: number,
    to: number,
    spec: Parameters<typeof Decoration.mark>[0],
  ) => {
    const start = Math.max(from, offset);
    const end = Math.min(to, state.doc.line(lastLine).to);
    if (start >= end || insideReplaced(start, end)) return;
    decorations.push(Decoration.mark(spec).range(start, end));
  };

  const shorthandByLine = new Map<
    number,
    ReturnType<typeof unclosedLineFormats>
  >();
  const shorthandOnLine = (line: Line) => {
    let formats = shorthandByLine.get(line.number);
    if (!formats) {
      formats = unclosedLineFormats(tree, line);
      shorthandByLine.set(line.number, formats);
    }
    return formats;
  };

  for (let number = firstLine; number <= lastLine; number++) {
    const line = state.doc.line(number);
    for (const { from, to, className } of shorthandOnLine(line)) {
      addMark(to, line.to, { class: className });
      if (!live || selectionTouchesRange(state, from, line.to)) {
        addMark(from, to, { class: 'note-syntax' });
      } else {
        addReplace(from, to, {});
      }
    }
  }

  const ziegelLinks: Interval[] = [];
  for (const match of text.matchAll(pageLinks)) {
    const from = offset + match.index;
    const to = from + match[0].length;
    if (inCodeOrMath(state, from)) continue;
    const url = match[1] ?? match[2];
    const link = parseZiegelUrl(url);
    if (!link || overlaps(blocks, from, to)) continue;
    ziegelLinks.push({ from, to });
    if (live) {
      const label = pageLabel(
        link,
        context.sources,
        context.linkedSourceId,
        context.pageLabels,
      );
      addReplace(
        from,
        to,
        { widget: new PageLinkWidget(label, url, context.jump) },
        true,
      );
    } else {
      addMark(from, to, {
        class: 'note-link',
        attributes: { 'data-ziegel': url },
      });
    }
  }

  const wikiRanges = visibleNoteLinks(state, from, to);

  // Citations run before the inline Markdown AST walk so escapes (e.g. `S-\[1\]`)
  // and underscores in citekeys (e.g. `@a_b_c`) don't preempt citation widgets.
  const byCitekey = getSourceLookups(context.sources).byCitekey;
  const citationRanges: Interval[] = [];
  if (byCitekey.size > 0) {
    for (const citation of findMarkdownCitations(text, offset, byCitekey)) {
      const { from: citeFrom, to: citeTo, form, items } = citation;
      if (
        inNonCitationMarkdown(state, citeFrom) ||
        overlaps(ziegelLinks, citeFrom, citeTo) ||
        overlaps(wikiRanges, citeFrom, citeTo) ||
        overlaps(replaced, citeFrom, citeTo) ||
        overlaps(blocks, citeFrom, citeTo)
      )
        continue;
      const entries = resolveCitationEntries(
        form,
        items,
        byCitekey,
        context.pageLabels,
      );
      if (!entries) continue;
      citationRanges.push({ from: citeFrom, to: citeTo });
      const activeMenuHere =
        context.activeCitationFrom !== undefined &&
        context.activeCitationFrom >= citeFrom &&
        context.activeCitationFrom < citeTo;
      const editing =
        activeMenuHere ||
        state.selection.ranges.some(
          (range) => range.from < citeTo && range.to >= citeFrom,
        );
      if (live && !editing) {
        if (entries.length === 1) {
          addReplace(citeFrom, citeTo, {
            widget: new CitationWidget(
              entries[0],
              context.jump,
              context.openReader,
            ),
          });
        } else {
          addReplace(citeFrom, citeFrom + 1, {
            widget: new CitationParenWidget('('),
          });
          items.forEach((item, index) => {
            const entry = entries[index];
            if (!entry) return;
            addReplace(item.from, item.to, {
              widget: new CitationWidget(
                entry,
                context.jump,
                context.openReader,
              ),
            });
            const nextItem = items[index + 1];
            if (nextItem && item.to < nextItem.from) {
              addMark(item.to, nextItem.from, {
                class: 'note-citation-group',
              });
            }
          });
          addReplace(citeTo - 1, citeTo, {
            widget: new CitationParenWidget(')'),
          });
        }
      } else if (items.length === 1) {
        const entry = entries[0];
        addMark(citeFrom, citeTo, {
          class: 'note-citation',
          attributes: {
            'data-citekey': items[0].citekey,
            ...(entry.page !== undefined
              ? { 'data-page': String(entry.page) }
              : {}),
          },
        });
      } else {
        items.forEach((item, index) => {
          const entry = entries[index];
          addMark(item.keyFrom, item.keyTo, {
            class: 'note-citation',
            attributes: {
              'data-citekey': item.citekey,
              ...(entry?.page !== undefined
                ? { 'data-page': String(entry.page) }
                : {}),
            },
          });
        });
      }
    }
  }

  // 3. Markdown AST Live Preview & Syntax Styling
  const blockquoteLines = new Map<number, number>();
  const listLines = new Map<number, ListLineDecoration>();
  const standardListLines = new Set<number>();

  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.from < node.to && insideReplaced(node.from, node.to))
        return false;

      const display = node.name === displayMathNode;
      if (display) return false;
      if (node.name === inlineMathNode) {
        if (!live || selectionTouchesRange(state, node.from, node.to))
          return false;
        let raw = state.sliceDoc(node.from, node.to);
        for (const marker of node.node.getChildren('QuoteMark').reverse()) {
          raw =
            raw.slice(0, marker.from - node.from) +
            raw.slice(marker.to - node.from);
        }
        const math = (display ? displayMathAtStart : inlineMathAtStart)(raw);
        const html = math && renderNoteMath(math.tex, display);
        if (html) {
          addReplace(node.from, node.to, {
            widget: new MathWidget(html, display),
          });
        }
        return false;
      }

      // Fenced Code Blocks
      if (node.name === 'FencedCode') {
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        const codeInfoNode = node.node.getChild('CodeInfo');
        const language = codeInfoNode
          ? state.sliceDoc(codeInfoNode.from, codeInfoNode.to).trim()
          : '';
        const hasClosingFence =
          endLine.number > startLine.number &&
          /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(endLine.text);

        for (
          let ln = Math.max(startLine.number, firstLine);
          ln <= Math.min(endLine.number, lastLine);
          ln++
        ) {
          const line = state.doc.line(ln);
          const isOpen = ln === startLine.number;
          const isClose = hasClosingFence && ln === endLine.number;
          const active = selectionTouchesLines(state, line.from, line.to);
          const cls = [
            'note-codeblock-line',
            isOpen ? 'note-codeblock-first' : '',
            ln === endLine.number ? 'note-codeblock-last' : '',
            isOpen || isClose ? 'note-codeblock-fence' : '',
            live && !active && (isOpen || isClose)
              ? 'note-codeblock-fence-hidden'
              : '',
          ]
            .filter(Boolean)
            .join(' ');
          decorations.push(
            Decoration.line({ attributes: { class: cls } }).range(line.from),
          );

          if (isOpen || isClose) {
            if (live && !active && line.from < line.to) {
              addReplace(line.from, line.to, {
                widget: new CodeFenceWidget(
                  isOpen ? 'open' : 'close',
                  isOpen ? language : '',
                ),
              });
            } else if (line.from < line.to) {
              addMark(line.from, line.to, { class: 'note-syntax' });
            }
          }
        }
        return false;
      }

      // Indented Code Blocks
      if (node.name === 'CodeBlock') {
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        for (
          let ln = Math.max(startLine.number, firstLine);
          ln <= Math.min(endLine.number, lastLine);
          ln++
        ) {
          const line = state.doc.line(ln);
          const cls = [
            'note-codeblock-line',
            ln === startLine.number ? 'note-codeblock-first' : '',
            ln === endLine.number ? 'note-codeblock-last' : '',
          ]
            .filter(Boolean)
            .join(' ');
          decorations.push(
            Decoration.line({ attributes: { class: cls } }).range(line.from),
          );
        }
        return false;
      }

      const format = inlineFormats[node.name];
      if (format) {
        const code = node.name === 'InlineCode';
        const marks = node.node.getChildren(format.marker);
        if (marks.length) {
          const open = marks[0];
          if (format.marker === 'EmphasisMark') {
            const shorthand = shorthandOnLine(state.doc.lineAt(open.from));
            if (overlaps(shorthand, open.from, open.to)) return true;
          }

          const active =
            !live || selectionTouchesRange(state, node.from, node.to);
          addMark(open.to, marks[1]?.from ?? node.to, {
            class: format.className,
          });
          for (const mark of marks) {
            if (active) {
              addMark(mark.from, mark.to, {
                class: code
                  ? 'note-syntax note-inline-code-mark'
                  : 'note-syntax',
              });
            } else {
              addReplace(mark.from, mark.to, {});
            }
          }
        }
        return !code;
      }

      // GFM Tables
      if (node.name === 'Table') {
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        for (
          let ln = Math.max(startLine.number, firstLine);
          ln <= Math.min(endLine.number, lastLine);
          ln++
        ) {
          const line = state.doc.line(ln);
          decorations.push(
            Decoration.line({
              attributes: {
                class: `note-table-source${ln === startLine.number ? ' note-table-source-header' : ''}`,
              },
            }).range(line.from),
          );
        }
        return true;
      }

      if (node.name === 'TableDelimiter') {
        addMark(node.from, node.to, { class: 'note-syntax' });
        return false;
      }

      // ATX Headings (# to ######)
      if (/^ATXHeading([1-6])$/.test(node.name)) {
        const level = Number(node.name.slice(-1));
        const line = state.doc.lineAt(node.from);
        decorations.push(
          Decoration.line({
            attributes: { class: `note-heading note-h${level}` },
          }).range(line.from),
        );
        const marks = node.node.getChildren('HeaderMark');
        const openMark = marks[0];
        if (openMark) {
          let markEnd = openMark.to;
          while (
            markEnd < line.to &&
            (state.sliceDoc(markEnd, markEnd + 1) === ' ' ||
              state.sliceDoc(markEnd, markEnd + 1) === '\t')
          ) {
            markEnd++;
          }
          const hasText =
            line.text.slice(markEnd - line.from).trim().length > 0;
          const active =
            !live || selectionTouchesLines(state, line.from, line.to);
          if (active || !hasText) {
            addMark(openMark.from, markEnd, { class: 'note-heading-mark' });
          } else {
            addReplace(line.from, markEnd, {});
          }
        }
        if (marks.length > 1) {
          const closeMark = marks[marks.length - 1];
          const active =
            !live || selectionTouchesLines(state, line.from, line.to);
          if (active) {
            addMark(closeMark.from, closeMark.to, {
              class: 'note-heading-mark',
            });
          } else {
            let hideFrom = closeMark.from;
            while (
              hideFrom > line.from &&
              (state.sliceDoc(hideFrom - 1, hideFrom) === ' ' ||
                state.sliceDoc(hideFrom - 1, hideFrom) === '\t')
            ) {
              hideFrom--;
            }
            addReplace(hideFrom, closeMark.to, {});
          }
        }
        return true;
      }

      // Setext Headings (=== / ---)
      if (node.name === 'SetextHeading1' || node.name === 'SetextHeading2') {
        const headerMark = node.node.getChild('HeaderMark');
        if (!headerMark || headerMark.to - headerMark.from < 3) {
          return true;
        }
        const level = node.name.endsWith('1') ? 1 : 2;
        const startLine = state.doc.lineAt(node.from);
        const markLine = state.doc.lineAt(headerMark.from);
        for (
          let ln = Math.max(startLine.number, firstLine);
          ln <= Math.min(markLine.number - 1, lastLine);
          ln++
        ) {
          const line = state.doc.line(ln);
          decorations.push(
            Decoration.line({
              attributes: { class: `note-heading note-h${level}` },
            }).range(line.from),
          );
        }
        addMark(headerMark.from, headerMark.to, { class: 'note-syntax' });
        return true;
      }

      // Horizontal Rule (---, ***, ___)
      if (node.name === 'HorizontalRule') {
        const line = state.doc.lineAt(node.from);
        const active =
          !live || selectionTouchesLines(state, line.from, line.to);
        decorations.push(
          Decoration.line({
            attributes: { class: 'note-hr-line' },
          }).range(line.from),
        );
        if (active) {
          addMark(node.from, node.to, { class: 'note-syntax' });
        } else {
          addReplace(node.from, node.to, {
            widget: new HorizontalRuleWidget(),
          });
        }
        return false;
      }

      // Blockquotes
      if (node.name === 'Blockquote') {
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        for (
          let ln = Math.max(startLine.number, firstLine);
          ln <= Math.min(endLine.number, lastLine);
          ln++
        ) {
          blockquoteLines.set(ln, (blockquoteLines.get(ln) ?? 0) + 1);
        }
        return true;
      }

      if (node.name === 'QuoteMark') {
        const line = state.doc.lineAt(node.from);
        const active =
          !live || selectionTouchesLines(state, line.from, line.to);
        let markEnd = node.to;
        if (markEnd < line.to && state.sliceDoc(markEnd, markEnd + 1) === ' ')
          markEnd++;
        if (active) {
          addMark(node.from, markEnd, { class: 'note-syntax' });
        } else {
          addReplace(node.from, markEnd, {});
        }
        return false;
      }

      // List Items (Bullets, Ordered Lists, Interactive Task Checkboxes)
      if (node.name === 'ListItem') {
        const listMark = node.node.getChild('ListMark');
        if (!listMark) return true;
        const line = state.doc.lineAt(listMark.from);
        const task = node.node.getChild('Task');
        const taskMarker = task?.getChild('TaskMarker');
        const markText = state.sliceDoc(listMark.from, listMark.to);
        const isBullet =
          markText === '-' || markText === '*' || markText === '+';

        if (live) {
          standardListLines.add(line.number);
          const linePrefix = state.sliceDoc(line.from, listMark.from);
          const quotePrefix =
            BLOCKQUOTE_PREFIX.exec(linePrefix)?.[0].length ?? 0;
          const indentFrom = line.from + quotePrefix;
          const indentTo = listMark.from;
          const markerWidth = listMarkerEm(
            markText,
            Boolean(taskMarker),
            isBullet,
          );
          const { decoration, textStart } = buildListItemLineDecoration(
            state,
            linePrefix.slice(quotePrefix),
            indentFrom,
            indentTo,
            markerWidth,
          );
          if (line.number >= firstLine && line.number <= lastLine) {
            listLines.set(line.number, decoration);
          }

          const bodyNodes = task
            ? [task, ...node.node.getChildren('Paragraph')]
            : node.node.getChildren('Paragraph');
          for (const bodyNode of bodyNodes) {
            const startLn = Math.max(
              state.doc.lineAt(bodyNode.from).number,
              firstLine,
            );
            const endLn = Math.min(
              state.doc.lineAt(bodyNode.to).number,
              lastLine,
            );
            for (let ln = startLn; ln <= endLn; ln++) {
              if (ln === line.number) continue;
              const contLine = state.doc.line(ln);
              const contQuotePrefix =
                BLOCKQUOTE_PREFIX.exec(contLine.text)?.[0].length ?? 0;
              const contIndent =
                /^[ \t]*/.exec(contLine.text.slice(contQuotePrefix))?.[0] ?? '';
              const contFrom = contLine.from + contQuotePrefix;
              const contTo = contFrom + contIndent.length;
              listLines.set(
                ln,
                buildListContinuationLineDecoration(
                  state,
                  contIndent,
                  contFrom,
                  contTo,
                  textStart,
                ),
              );
            }
          }
        }

        if (taskMarker) {
          const markerText = state.sliceDoc(taskMarker.from, taskMarker.to);
          const checked = markerText[1] === 'x' || markerText[1] === 'X';
          const active =
            !live || selectionTouchesRange(state, listMark.from, taskMarker.to);
          if (active) {
            addMark(listMark.from, taskMarker.to, { class: 'note-syntax' });
          } else {
            addReplace(
              listMark.from,
              taskMarker.to,
              {
                widget: new TaskCheckboxWidget(
                  checked,
                  taskMarker.from,
                  taskMarker.to,
                ),
              },
              true,
            );
          }
          if (checked) {
            const textStart = Math.min(taskMarker.to + 1, line.to);
            if (textStart < line.to) {
              addMark(textStart, line.to, { class: 'note-task-done' });
            }
          }
          return true;
        }

        if (isBullet) {
          const active =
            !live || selectionTouchesRange(state, listMark.from, listMark.to);
          if (active) {
            addMark(listMark.from, listMark.to, {
              class: live
                ? 'note-list-mark note-list-mark-bullet'
                : 'note-list-mark',
            });
          } else {
            addReplace(listMark.from, listMark.to, {
              widget: new BulletWidget(),
            });
          }
        } else {
          addMark(listMark.from, listMark.to, { class: 'note-list-mark' });
        }
        return true;
      }

      // Escape (\*, \#, \[)
      if (node.name === 'Escape' && node.to - node.from === 2) {
        const active =
          !live || selectionTouchesRange(state, node.from, node.to);
        if (active) {
          addMark(node.from, node.from + 1, { class: 'note-syntax' });
        } else {
          addReplace(node.from, node.from + 1, {});
        }
        return false;
      }

      // Inline Links [label](url)
      if (node.name === 'Link') {
        if (overlaps(ziegelLinks, node.from, node.to)) return false;
        const urlNode = node.node.getChild('URL');
        const linkMarks = node.node.getChildren('LinkMark');
        if (!urlNode || linkMarks.length < 2) return true;
        const rawUrl = state.sliceDoc(urlNode.from, urlNode.to).trim();
        if (parseZiegelUrl(rawUrl)) return false;
        const openBracket = linkMarks[0];
        const closeBracket = linkMarks.find(
          (mark) =>
            mark.from > openBracket.to &&
            state.sliceDoc(mark.from, mark.to) === ']',
        );
        if (!closeBracket) return true;

        const labelFrom = openBracket.to;
        const labelTo = closeBracket.from;
        const active =
          !live || selectionTouchesRange(state, node.from, node.to);
        const safeHref = isSafeExternalUrl(rawUrl) ? rawUrl : undefined;

        if (labelFrom < labelTo) {
          addMark(labelFrom, labelTo, {
            class: 'note-link',
            attributes: safeHref ? { 'data-href': safeHref } : undefined,
          });
        }
        if (active) {
          addMark(openBracket.from, openBracket.to, { class: 'note-syntax' });
          addMark(closeBracket.from, node.to, { class: 'note-url' });
        } else {
          addReplace(openBracket.from, openBracket.to, {});
          addReplace(closeBracket.from, node.to, {});
        }
        return true;
      }

      // Autolinks (<https://...>)
      if (node.name === 'Autolink') {
        if (overlaps(ziegelLinks, node.from, node.to)) return false;
        const urlNode = node.node.getChild('URL');
        const rawUrl = urlNode
          ? state.sliceDoc(urlNode.from, urlNode.to).trim()
          : state.sliceDoc(node.from + 1, node.to - 1).trim();
        const safeHref = isSafeExternalUrl(rawUrl) ? rawUrl : undefined;
        const active =
          !live || selectionTouchesRange(state, node.from, node.to);
        if (urlNode) {
          addMark(urlNode.from, urlNode.to, {
            class: 'note-link',
            attributes: safeHref ? { 'data-href': safeHref } : undefined,
          });
          if (active) {
            addMark(node.from, urlNode.from, { class: 'note-syntax' });
            addMark(urlNode.to, node.to, { class: 'note-syntax' });
          } else {
            addReplace(node.from, urlNode.from, {});
            addReplace(urlNode.to, node.to, {});
          }
        }
        return false;
      }

      // Images ![alt](url)
      if (node.name === 'Image') {
        const active =
          !live || selectionTouchesRange(state, node.from, node.to);
        if (active) {
          addMark(node.from, node.to, { class: 'note-url' });
        } else {
          const url = node.node.getChild('URL');
          const target = url
            ? state.sliceDoc(url.from, url.to).replace(/^<|>$/g, '')
            : '';
          const alt = state
            .sliceDoc(node.from, url?.from ?? node.to)
            .match(/^!\[((?:\\.|[^\]\\])*)\]/)?.[1]
            ?.replace(/\\([[\]\\])/g, '$1');
          const label = alt?.trim() || target.split('/').at(-1) || 'Image';
          const path = resolveNoteImagePath(context.notePath, target);
          addReplace(node.from, node.to, {
            widget:
              path && context.loadImage
                ? new NoteImageWidget(path, label, context.loadImage)
                : new ImageChipWidget(label),
          });
        }
        return false;
      }

      return true;
    },
  });

  // Collect arrow-led list / sub-bullet items and their wrapped continuation lines
  const arrowListMarkers = new Map<
    number,
    { from: number; to: number; long: boolean }
  >();
  if (live) {
    let activeArrow:
      | { paraFrom: number; paraTo: number; textStart: number }
      | undefined;

    if (firstLine > 1) {
      const firstLineObj = state.doc.line(firstLine);
      const firstPara = enclosingParagraph(tree, firstLineObj.from);
      if (firstPara && firstPara.from < firstLineObj.from) {
        const paraStartLn = state.doc.lineAt(firstPara.from).number;
        for (let ln = firstLine - 1; ln >= paraStartLn; ln--) {
          const prevLine = state.doc.line(ln);
          const arrowMatch = matchArrowListLine(prevLine.text);
          if (arrowMatch) {
            const markerFrom = prevLine.from + arrowMatch.markerStart;
            const markerTo = prevLine.from + arrowMatch.markerEnd;
            if (!inNonArrowMarkdown(tree, markerFrom, markerTo)) {
              const markerWidth = isLongMarkdownArrow(arrowMatch.marker)
                ? LIST_LONG_ARROW_MARKER_EM
                : LIST_BULLET_MARKER_EM;
              const { level } = measureListIndent(arrowMatch.indent);
              activeArrow = {
                paraFrom: firstPara.from,
                paraTo: firstPara.to,
                textStart: LIST_BASE_EM + level * LIST_STEP_EM + markerWidth,
              };
            }
            break;
          }
        }
      }
    }

    for (let ln = firstLine; ln <= lastLine; ln++) {
      const line = state.doc.line(ln);
      if (
        standardListLines.has(ln) ||
        (line.from < line.to && insideReplaced(line.from, line.to))
      ) {
        activeArrow = undefined;
        continue;
      }

      const arrowMatch = matchArrowListLine(line.text);
      if (arrowMatch) {
        const markerFrom = line.from + arrowMatch.markerStart;
        const markerTo = line.from + arrowMatch.markerEnd;
        const para = enclosingParagraph(tree, markerFrom);
        if (para && !inNonArrowMarkdown(tree, markerFrom, markerTo)) {
          const long = isLongMarkdownArrow(arrowMatch.marker);
          const markerWidth = long
            ? LIST_LONG_ARROW_MARKER_EM
            : LIST_BULLET_MARKER_EM;
          const indentFrom = line.from + arrowMatch.quotePrefix.length;
          const { decoration, textStart } = buildListItemLineDecoration(
            state,
            arrowMatch.indent,
            indentFrom,
            markerFrom,
            markerWidth,
          );
          listLines.set(ln, decoration);
          arrowListMarkers.set(ln, { from: markerFrom, to: markerTo, long });
          activeArrow = {
            paraFrom: para.from,
            paraTo: para.to,
            textStart,
          };
          continue;
        }
      }

      if (activeArrow) {
        const contQuotePrefix =
          BLOCKQUOTE_PREFIX.exec(line.text)?.[0].length ?? 0;
        const contBody = line.text.slice(contQuotePrefix);
        const contIndent = /^[ \t]*/.exec(contBody)?.[0] ?? '';
        const contFrom = line.from + contQuotePrefix;
        const contTo = contFrom + contIndent.length;
        const para = contBody.trim() ? enclosingParagraph(tree, contTo) : null;
        if (
          para &&
          para.from === activeArrow.paraFrom &&
          para.to === activeArrow.paraTo
        ) {
          listLines.set(
            ln,
            buildListContinuationLineDecoration(
              state,
              contIndent,
              contFrom,
              contTo,
              activeArrow.textStart,
            ),
          );
        } else {
          activeArrow = undefined;
        }
      }
    }
  }

  // Apply collected blockquote line decorations once per line
  for (const [lineNumber, depth] of blockquoteLines) {
    const line = state.doc.line(lineNumber);
    if (line.from < line.to && insideReplaced(line.from, line.to)) continue;
    decorations.push(
      Decoration.line({
        attributes: {
          class: `note-blockquote${depth > 1 ? ' note-blockquote-nested' : ''}`,
        },
      }).range(line.from),
    );
  }

  // Apply collected list indentation line decorations once per line
  for (const [lineNumber, { pad, hang, hideIndent }] of listLines) {
    const line = state.doc.line(lineNumber);
    if (line.from < line.to && insideReplaced(line.from, line.to)) continue;
    if (hideIndent) {
      addReplace(hideIndent.from, hideIndent.to, {});
    }
    decorations.push(
      Decoration.line({
        attributes: {
          class: 'note-list-item',
          style: `--note-list-pad: ${formatEm(pad)}; --note-list-hang: ${formatEm(hang)};`,
        },
      }).range(line.from),
    );
  }

  for (const { from, to, link } of wikiRanges) {
    if (overlaps(replaced, from, to) || overlaps(blocks, from, to)) continue;
    const target = context.noteLinks?.resolve(link);
    const editing = state.selection.ranges.some(
      (range) => range.from < to && range.to >= from,
    );
    if (live && !editing) {
      addReplace(from, to, {
        widget: new NoteLinkWidget(target?.title ?? link.title, target?.path),
      });
    } else {
      addMark(from, to, {
        class: target ? 'wiki-link' : 'wiki-link-missing',
        attributes: target ? { 'data-note-edit-path': target.path } : undefined,
      });
    }
  }

  // 5. Typographic arrows (<-, ->, <->, =>, <=>, long arrows, |->)
  if (live) {
    const arrowRe = new RegExp(markdownArrowPattern.source, 'g');
    let match = arrowRe.exec(text);
    while (match !== null) {
      const raw = match[0];
      const matchFrom = offset + match.index;
      const matchTo = matchFrom + raw.length;
      if (inNonArrowMarkdown(tree, matchFrom, matchTo)) {
        if (
          raw === '|->' &&
          tree.resolveInner(matchFrom, 1).name === 'TableDelimiter'
        ) {
          arrowRe.lastIndex = match.index + 1;
        }
      } else if (
        !overlaps(ziegelLinks, matchFrom, matchTo) &&
        !overlaps(wikiRanges, matchFrom, matchTo) &&
        !overlaps(citationRanges, matchFrom, matchTo) &&
        !overlaps(replaced, matchFrom, matchTo) &&
        !overlaps(blocks, matchFrom, matchTo)
      ) {
        const listMarker = arrowListMarkers.get(
          state.doc.lineAt(matchFrom).number,
        );
        const isListMarker =
          listMarker !== undefined &&
          listMarker.from === matchFrom &&
          listMarker.to === matchTo;
        if (selectionTouchesRange(state, matchFrom, matchTo)) {
          if (isListMarker) {
            addMark(matchFrom, matchTo, { class: 'note-list-mark' });
          }
        } else {
          const glyph = markdownArrows[raw];
          if (glyph) {
            addReplace(matchFrom, matchTo, {
              widget: isListMarker
                ? new ArrowWidget(glyph, 'list', listMarker.long)
                : new ArrowWidget(glyph),
            });
          }
        }
      }
      match = arrowRe.exec(text);
    }
  }
}

function visibleSearchMatch(
  _match: string,
  state: EditorState,
  from: number,
  to: number,
) {
  let visible = true;
  state.field(noteBlocks).decorations.between(from, to, (start, end) => {
    if (from < end && (from === to ? from >= start : to > start)) {
      visible = false;
      return false;
    }
  });
  return visible;
}

// Keep CodeMirror's search panel and commands, but filter each new query
// against the source ranges replaced by the current note decorations.
const visibleNoteSearch = EditorState.transactionExtender.of((transaction) => {
  let query: SearchQuery | undefined;
  for (const effect of transaction.effects) {
    if (effect.is(setSearchQuery)) query = effect.value;
  }
  if (!query || query.test === visibleSearchMatch) return null;
  return {
    effects: setSearchQuery.of(
      new SearchQuery({ ...query, test: visibleSearchMatch }),
    ),
  };
});

const preserveNoteIdentity = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(remoteNote))
    return transaction;
  const context = transaction.startState.field(noteContext);
  const { identity } = transaction.startState.field(noteBlocks);
  if (
    !context.livePreview ||
    !identity ||
    transaction.newDoc.sliceString(0, identity.length) === identity
  )
    return transaction;

  // Selection across the hidden header can replace the entire note body.
  // Remove any surviving fragments of the old header and restore it at the top.
  const changes: { from: number; to?: number; insert?: string }[] = [
    { from: 0, insert: identity },
  ];
  transaction.changes.iterGaps((before, after, length) => {
    if (before < identity.length) {
      changes.push({
        from: after,
        to: after + Math.min(length, identity.length - before),
      });
    }
  });
  return [transaction, { changes, sequential: true }];
});

const contractBulletArrow = EditorState.transactionFilter.of((transaction) => {
  if (
    !transaction.docChanged ||
    !transaction.isUserEvent('input.type') ||
    transaction.annotation(remoteNote)
  ) {
    return transaction;
  }
  const { startState } = transaction;
  if (!startState.field(noteContext).livePreview) return transaction;

  const tree = syntaxTree(startState);
  const replacements: { from: number; to: number; insert: string }[] = [];

  transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (fromA !== toA || inserted.toString() !== '>') return;
    const line = startState.doc.lineAt(fromA);
    if (fromA < line.from + 2) return;
    if (line.text.slice(fromA - line.from).trim().length > 0) return;

    const markFrom = fromA - 2;
    const markTo = fromA - 1;
    const marker = startState.sliceDoc(markFrom, markTo);
    const space = startState.sliceDoc(markTo, fromA);
    if (
      (marker !== '-' && marker !== '*' && marker !== '+') ||
      (space !== ' ' && space !== '\t')
    ) {
      return;
    }

    const markNode = tree.resolveInner(markFrom, 1);
    const isListBullet =
      markNode.name === 'ListMark' &&
      markNode.from === markFrom &&
      markNode.to === markTo &&
      markNode.parent?.name === 'ListItem';
    const isShortSetextDash =
      marker === '-' &&
      markNode.name === 'HeaderMark' &&
      markNode.from === markFrom &&
      markNode.to === markTo &&
      markNode.parent?.name === 'SetextHeading2';
    if (!isListBullet && !isShortSetextDash) {
      return;
    }

    replacements.push({ from: fromB - 2, to: toB, insert: '-> ' });
  });

  if (!replacements.length) return transaction;
  return [transaction, { changes: replacements, sequential: true }];
});

const inlinePreview = ViewPlugin.fromClass(
  class {
    rendered;

    constructor(view: EditorView) {
      this.rendered = decorateVisible(view.state, view.visibleRanges);
    }

    update(update: import('@codemirror/view').ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet ||
        syntaxTree(update.state) !== syntaxTree(update.startState) ||
        update.state.field(noteBlocks) !==
          update.startState.field(noteBlocks) ||
        update.state.field(noteContext) !== update.startState.field(noteContext)
      ) {
        this.rendered = decorateVisible(
          update.state,
          update.view.visibleRanges,
        );
      }
    }
  },
  { decorations: (plugin) => plugin.rendered.decorations },
);

export const noteLivePreview: import('@codemirror/state').Extension = [
  noteContext,
  noteBlocks,
  inlinePreview,
  EditorView.atomicRanges.of(
    (view) => view.plugin(inlinePreview)?.rendered.atomic ?? Decoration.none,
  ),
  visibleNoteSearch,
  preserveNoteIdentity,
  contractBulletArrow,
  EditorView.domEventHandlers({
    paste(event, view) {
      const { state } = view;
      if (state.readOnly || !event.clipboardData?.types.includes(highlightMime))
        return false;
      const markdown = transferredMarkdown(
        event.clipboardData,
        highlightIndex(state.field(noteContext).sources),
      );
      if (!markdown) return false;
      const { from, to } = state.selection.main;
      view.dispatch({
        ...highlightInsertion(state, from, to, markdown),
        userEvent: 'input.paste',
      });
      return true;
    },
    dragover(event, view) {
      if (
        view.state.readOnly ||
        !event.dataTransfer?.types.includes(highlightMime)
      )
        return false;
      event.dataTransfer.dropEffect = 'copy';
      event.preventDefault();
      return false;
    },
    drop(event, view) {
      const { state } = view;
      if (state.readOnly || !event.dataTransfer?.types.includes(highlightMime))
        return false;
      const markdown = transferredMarkdown(
        event.dataTransfer,
        highlightIndex(state.field(noteContext).sources),
      );
      if (!markdown) return false;
      // Drop blocks above or below the whole Markdown line, even when it wraps.
      const y = event.clientY - view.documentTop;
      const block = view.lineBlockAtHeight(y);
      const pos = y < block.top + block.height / 2 ? block.from : block.to;
      view.dispatch({
        ...highlightInsertion(state, pos, pos, markdown),
        userEvent: 'input.drop',
      });
      view.focus();
      return true;
    },
    copy(event, view) {
      const { state } = view;
      const { livePreview, sources } = state.field(noteContext);
      if (!livePreview || !event.clipboardData) return false;
      const selected = view.contentDOM.ownerDocument.getSelection();
      if (
        selected?.anchorNode &&
        !view.contentDOM.contains(selected.anchorNode)
      )
        return false;
      const text = copyHighlightEmbeds(
        state,
        state.field(noteBlocks).embeds,
        sources,
        event.clipboardData,
      );
      if (text === undefined) return false;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
      return true;
    },
  }),
  noteLinksAndCitations,
  noteTableExtensions,
  autoWrapSelection,
];
