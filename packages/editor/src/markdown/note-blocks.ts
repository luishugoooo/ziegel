import { syntaxTree } from '@codemirror/language';
import {
  type ChangeDesc,
  type EditorState,
  type Range,
  StateField,
  type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { scanHighlightEmbeds } from '@ziegel/shared';
import { type NoteContext, noteContext, previewOptions } from './note-context';
import { HighlightCardWidget, highlightIndex } from './note-highlights';
import {
  getSourceLookups,
  parseMarkdownTable,
  sourcePageLabel,
} from './note-markdown';
import { TableWidget } from './note-table-widget';
import { type Interval, overlaps, selectionTouchesRange } from './ranges';
import { noteIdentityHeader } from './syntax/note-links';
import { displayMathAtStart, displayMathNode } from './syntax/note-math-syntax';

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

export class MathWidget extends WidgetType {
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
    element.addEventListener('click', (event) => {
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
  const options = state.facet(previewOptions);
  const { identity, candidates } = blocks;
  const embeds = options.highlightEmbeds === false ? [] : blocks.embeds;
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
          context,
        ),
      }).range(start, end),
    );
  }
  for (const { kind, from, to } of candidates) {
    if (from < identity.length || overlaps(embedRanges, from, to)) continue;
    if (kind === 'table') {
      if (options.tables === 'source') continue;
      const source = state.sliceDoc(from, to);
      if (!parseMarkdownTable(source, 0)) continue;
      ranged.push(
        Decoration.replace({
          block: true,
          widget: new TableWidget(
            source,
            context.sources,
            context.noteLinks,
            context.pageLabels,
            state.readOnly || options.tables === 'rendered',
            options.renderMath,
          ),
        }).range(from, to),
      );
    } else {
      if (selectionTouchesRange(state, from, to)) continue;
      const math = displayMathAtStart(
        state.sliceDoc(from, to).replace(/^ {0,3}> ?/gm, ''),
      );
      const html = math && options.renderMath?.(math.tex, true);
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

const BLOCK_SYNTAX_RE = /```|~~~|!\[\[|\$\$|\||<!--/;

function blockContextChanged(prev: NoteContext, next: NoteContext): boolean {
  if (prev === next) return false;
  return (
    prev.livePreview !== next.livePreview ||
    prev.sources !== next.sources ||
    prev.highlights !== next.highlights ||
    prev.copyHighlight !== next.copyHighlight ||
    prev.notePath !== next.notePath ||
    prev.noteLinks !== next.noteLinks ||
    prev.pageLabels !== next.pageLabels ||
    prev.openNote !== next.openNote ||
    prev.jump !== next.jump ||
    prev.openReader !== next.openReader ||
    prev.openExternal !== next.openExternal ||
    prev.onNotify !== next.onNotify ||
    prev.flush !== next.flush
  );
}

function canMapBlocksThroughChanges(
  transaction: Transaction,
  value: ReturnType<typeof blockCandidates>,
): boolean {
  const { startState, state, changes } = transaction;
  let safe = true;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    const oldStart = startState.doc.lineAt(fromA);
    const oldEnd = startState.doc.lineAt(toA);
    if (oldStart.number === 1) {
      safe = false;
      return;
    }
    const oldPrevLine =
      oldStart.number > 1 ? startState.doc.line(oldStart.number - 1).from : 0;
    const oldNextLine =
      oldEnd.number < startState.doc.lines
        ? startState.doc.line(oldEnd.number + 1).to
        : startState.doc.length;
    const padFromA = oldPrevLine;
    const padToA = oldNextLine;
    if (value.identity.length > 0 && padFromA < value.identity.length) {
      safe = false;
      return;
    }
    for (const embed of value.embeds) {
      if (padFromA <= embed.end && padToA >= embed.start) {
        safe = false;
        return;
      }
    }
    for (const candidate of value.candidates) {
      if (padFromA <= candidate.to && padToA >= candidate.from) {
        safe = false;
        return;
      }
    }
    if (BLOCK_SYNTAX_RE.test(startState.doc.sliceString(padFromA, padToA))) {
      safe = false;
      return;
    }
    const newStart = state.doc.lineAt(fromB);
    const newEnd = state.doc.lineAt(toB);
    const padFromB =
      newStart.number > 1 ? state.doc.line(newStart.number - 1).from : 0;
    const padToB =
      newEnd.number < state.doc.lines
        ? state.doc.line(newEnd.number + 1).to
        : state.doc.length;
    if (BLOCK_SYNTAX_RE.test(state.doc.sliceString(padFromB, padToB))) {
      safe = false;
    }
  });
  return safe;
}

function mapBlocks(
  value: ReturnType<typeof blockCandidates> & ReturnType<typeof decorateBlocks>,
  changes: ChangeDesc,
  state: EditorState,
) {
  const identity = value.identity;
  const embeds = value.embeds.map((embed) => ({
    ...embed,
    start: changes.mapPos(embed.start, 1),
    end: changes.mapPos(embed.end, -1),
  }));
  const candidates = value.candidates.map((candidate) => ({
    ...candidate,
    from: changes.mapPos(candidate.from, 1),
    to: changes.mapPos(candidate.to, -1),
  }));
  const activeKey = activeBlockKey(state, candidates);
  if (activeKey !== value.activeKey) {
    const blocks = { identity, embeds, candidates };
    return { ...blocks, ...decorateBlocks(state, blocks) };
  }
  const ranges = value.ranges.map((range) =>
    range.value.range(
      changes.mapPos(range.from, 1),
      changes.mapPos(range.to, -1),
    ),
  );
  return {
    identity,
    embeds,
    candidates,
    decorations: value.decorations.map(changes),
    ranges,
    activeKey,
  };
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
    const prevContext = startState.field(noteContext);
    const nextContext = state.field(noteContext);
    const contextChanged =
      blockContextChanged(prevContext, nextContext) ||
      state.readOnly !== startState.readOnly ||
      state.facet(previewOptions) !== startState.facet(previewOptions);
    if (
      transaction.docChanged &&
      !contextChanged &&
      canMapBlocksThroughChanges(transaction, value)
    ) {
      return mapBlocks(value, transaction.changes, state);
    }
    const parseChanged =
      transaction.docChanged || syntaxTree(state) !== syntaxTree(startState);
    const blocks = parseChanged ? blockCandidates(state) : value;
    if (
      parseChanged ||
      (contextChanged &&
        (prevContext.livePreview !== nextContext.livePreview ||
          blocks.embeds.length > 0 ||
          blocks.candidates.length > 0 ||
          blocks.identity.length > 0))
    ) {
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
  const blocks = state.field(noteBlocks, false);
  if (!blocks) return false;
  const { identity, ranges } = blocks;
  return pos >= identity.length && !overlaps(ranges, pos, pos);
}

export function revealNoteHighlight(
  view: EditorView,
  id: string,
  occurrence = 0,
) {
  const embed = view.state
    .field(noteBlocks)
    .embeds.filter((item) => item.id === id)[occurrence];
  if (!embed) return false;
  view.dispatch({
    effects: EditorView.scrollIntoView(embed.start, { y: 'center' }),
  });
  requestAnimationFrame(() => {
    if (
      !view.dom.isConnected ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    const card = Array.from(
      view.dom.querySelectorAll<HTMLElement>('.note-highlight-card'),
    ).find((node) => view.posAtDOM(node) === embed.start);
    card?.animate(
      [
        { backgroundColor: 'var(--accent)' },
        { backgroundColor: getComputedStyle(card).backgroundColor },
      ],
      { duration: 700, iterations: 2 },
    );
  });
  return true;
}
