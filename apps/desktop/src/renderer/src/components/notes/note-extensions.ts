import {
  autocompletion,
  type Completion,
  type CompletionContext,
  pickedCompletion,
  startCompletion,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { SearchQuery, setSearchQuery } from '@codemirror/search';
import {
  Annotation,
  EditorSelection,
  EditorState,
  type Line,
  type Range,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  type KeyBinding,
  WidgetType,
} from '@codemirror/view';
import {
  type HighlightColor,
  type NoteSummary,
  parseZiegelLink,
  type SourceItem,
} from '@ziegel/shared';
import {
  type createNoteLinkIndex,
  findNoteLinks,
  formatNoteLink,
  inLiteralMarkdown,
  noteIdentityHeader,
  noteLinkQuery,
  noteTitleKey,
} from '../../../../shared/note-links';
import {
  displayMathAtStart,
  displayMathNode,
  inlineMathAtStart,
  inlineMathNode,
} from '../../../../shared/note-math-syntax';
import { type NoteImageLoader, resolveNoteImagePath } from './note-images';
import {
  byline,
  citations,
  type HighlightBlock,
  highlightActions,
  highlightBlocks,
  highlightColors,
  type NotePageLabels,
  pageLabel,
  pageLinks,
  parseMarkdownTable,
  renderInlineNote,
} from './note-markdown';
import { renderNoteMath } from './note-math';

export interface NoteContext {
  sources: SourceItem[];
  notePath?: string;
  loadImage?: NoteImageLoader;
  linkedSourceId?: string;
  noteLinks?: ReturnType<typeof createNoteLinkIndex>;
  pageLabels?: NotePageLabels;
  noteOptions?: { note: NoteSummary; detail: string }[];
  openNote?: (path: string) => void;
  livePreview: boolean;
  jump: (
    sourceId: string,
    page: number | undefined,
    highlightId?: string,
    inCurrentPane?: boolean,
  ) => void;
  openReader: (sourceId: string, inCurrentPane?: boolean) => void;
  openExternal: (url: string) => void;
}

export const configureNote = StateEffect.define<NoteContext>();
export const remoteNote = Annotation.define<boolean>();
export const noteInternalEdit = Annotation.define<boolean>();
export const noteEphemeralEdit = Annotation.define<boolean>();

class PageLinkWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly url: string,
    readonly jump: NoteContext['jump'],
    readonly orphan: boolean,
  ) {
    super();
  }

  eq(widget: PageLinkWidget) {
    return (
      widget.url === this.url &&
      widget.label === this.label &&
      widget.orphan === this.orphan &&
      widget.jump === this.jump
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM() {
    if (this.orphan) {
      const label = document.createElement('span');
      label.className = 'note-orphan-label';
      label.textContent = 'Highlight removed';
      return label;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-link';
    button.textContent = this.label;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const link = parseZiegelLink(this.url);
      if (link)
        this.jump(
          link.sourceId,
          link.page,
          link.highlightId,
          event.metaKey || event.ctrlKey,
        );
    });
    return button;
  }
}

class NoteLinkWidget extends WidgetType {
  constructor(
    readonly title: string,
    readonly path?: string,
  ) {
    super();
  }

  eq(widget: NoteLinkWidget) {
    return widget.title === this.title && widget.path === this.path;
  }

  toDOM() {
    if (!this.path) {
      const label = document.createElement('span');
      label.className = 'wiki-link-missing';
      label.title = 'Note link unresolved';
      label.textContent = `[[${this.title}]]`;
      return label;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wiki-link';
    button.dataset.notePath = this.path;
    button.textContent = this.title;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    return button;
  }
}

interface HighlightLayout {
  block: HighlightBlock;
  openLine: Line;
  closeLine: Line;
  metaEndLine: Line;
  separatorLine: Line | null;
  comment: { from: number; to: number; startLine: Line; endLine: Line } | null;
  beforePos: number | null;
  afterPos: number | null;
}

function highlightLayout(
  doc: EditorState['doc'],
  block: HighlightBlock,
): HighlightLayout {
  const openLine = doc.lineAt(block.start);
  const closeLine = doc.lineAt(block.end);
  const metaEndLine = doc.lineAt(block.metaEnd);

  let separatorLine: Line | null = null;
  let comment: HighlightLayout['comment'] = null;
  if (closeLine.number > metaEndLine.number + 1) {
    const firstAfterMeta = doc.line(metaEndLine.number + 1);
    if (!firstAfterMeta.text.trim()) {
      if (firstAfterMeta.number + 1 < closeLine.number) {
        separatorLine = firstAfterMeta;
        const startLine = doc.line(firstAfterMeta.number + 1);
        const endLine = doc.line(closeLine.number - 1);
        comment = { from: startLine.from, to: endLine.to, startLine, endLine };
      }
    } else {
      const endLine = doc.line(closeLine.number - 1);
      comment = {
        from: firstAfterMeta.from,
        to: endLine.to,
        startLine: firstAfterMeta,
        endLine,
      };
    }
  }

  const beforePos =
    openLine.number > 1 ? doc.line(openLine.number - 1).to : null;
  const afterPos =
    closeLine.number < doc.lines ? doc.line(closeLine.number + 1).from : null;

  return {
    block,
    openLine,
    closeLine,
    metaEndLine,
    separatorLine,
    comment,
    beforePos,
    afterPos,
  };
}

function highlightLayouts(
  doc: EditorState['doc'],
  blocks: HighlightBlock[],
): HighlightLayout[] {
  return blocks.map((block) => highlightLayout(doc, block));
}

function activeCommentFor(
  state: EditorState,
  layout: HighlightLayout,
): HighlightLayout['comment'] {
  if (!layout.comment) return null;
  if (layout.block.annotation.length > 0) return layout.comment;
  return selectionTouchesRange(state, layout.comment.from, layout.comment.to)
    ? layout.comment
    : null;
}

export function activeHighlightCommentBlockId(
  state: EditorState,
): string | null {
  const { blocks } = state.field(noteState);
  if (!blocks.length) return null;
  for (const block of blocks) {
    const layout = highlightLayout(state.doc, block);
    if (!layout.comment) continue;
    if (selectionTouchesRange(state, layout.comment.from, layout.comment.to)) {
      return block.id;
    }
  }
  return null;
}

export function clampSelectionOutOfProtected(
  state: EditorState,
): number | null {
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return null;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return null;
  }
  const head = state.selection.main.head;
  const layouts = highlightLayouts(state.doc, blocks);
  const landed = layouts.find((candidate) =>
    isProtectedPos(state, candidate, head),
  );
  if (!landed) return null;
  return (
    findEditableFromLine(state.doc, layouts, landed.closeLine.number + 1, 1) ??
    findEditableFromLine(state.doc, layouts, landed.openLine.number - 1, -1)
  );
}

function emptyCommentCollapseChanges(
  blocks: HighlightBlock[],
  excludeId?: string,
) {
  return blocks
    .filter(
      (block) =>
        block.id !== excludeId &&
        block.annotation.length === 0 &&
        block.bodyEnd > block.metaEnd + 1,
    )
    .map((block) => ({
      from: block.metaEnd,
      to: block.bodyEnd,
      insert: '\n',
    }));
}

function isProtectedPos(
  state: EditorState,
  layout: HighlightLayout,
  pos: number,
): boolean {
  if (pos < layout.block.start || pos > layout.block.end) return false;
  const active = activeCommentFor(state, layout);
  return !(active && pos >= active.from && pos <= active.to);
}

function findEditableFromLine(
  doc: EditorState['doc'],
  layouts: HighlightLayout[],
  startLineNum: number,
  direction: 1 | -1,
  goalColumn?: number,
): number | null {
  let ln = startLineNum;
  while (ln >= 1 && ln <= doc.lines) {
    const layout = layouts.find(
      (candidate) =>
        ln >= candidate.openLine.number && ln <= candidate.closeLine.number,
    );
    if (!layout) {
      const line = doc.line(ln);
      if (goalColumn !== undefined) {
        return Math.min(line.to, line.from + Math.max(0, goalColumn));
      }
      return direction > 0 ? line.from : line.to;
    }
    const enterable =
      layout.comment && layout.block.annotation.length > 0
        ? layout.comment
        : null;
    if (
      enterable &&
      ln >= enterable.startLine.number &&
      ln <= enterable.endLine.number
    ) {
      const line = doc.line(ln);
      if (goalColumn !== undefined) {
        return Math.min(line.to, line.from + Math.max(0, goalColumn));
      }
      return direction > 0 ? line.from : line.to;
    }
    if (direction > 0) {
      if (enterable && ln < enterable.startLine.number) {
        ln = enterable.startLine.number;
      } else {
        ln = layout.closeLine.number + 1;
      }
    } else if (enterable && ln > enterable.endLine.number) {
      ln = enterable.endLine.number;
    } else {
      ln = layout.openLine.number - 1;
    }
  }
  return null;
}

function lineInsideLayout(
  layouts: HighlightLayout[],
  lineNumber: number,
): boolean {
  return layouts.some(
    (candidate) =>
      lineNumber >= candidate.openLine.number &&
      lineNumber <= candidate.closeLine.number,
  );
}

export function focusBeforeHighlight(view: EditorView, blockId: string) {
  const { blocks } = view.state.field(noteState);
  const layouts = highlightLayouts(view.state.doc, blocks);
  const layout = layouts.find((candidate) => candidate.block.id === blockId);
  if (!layout) return;
  const prevLineNum = layout.openLine.number - 1;
  if (prevLineNum >= 1 && !lineInsideLayout(layouts, prevLineNum)) {
    const target = view.state.doc.line(prevLineNum).to;
    dispatchMoveOutOfHighlight(view, layout, target);
  } else {
    const collapses = emptyCommentCollapseChanges(blocks);
    const changes = [
      ...collapses,
      { from: layout.block.start, to: layout.block.start, insert: '\n' },
    ];
    const anchor = view.state.changes(changes).mapPos(layout.block.start, -1);
    view.dispatch({
      changes,
      selection: { anchor },
      annotations: noteInternalEdit.of(true),
      scrollIntoView: true,
    });
  }
  view.focus();
}

export function focusAfterHighlight(view: EditorView, blockId: string) {
  const { blocks } = view.state.field(noteState);
  const layouts = highlightLayouts(view.state.doc, blocks);
  const layout = layouts.find((candidate) => candidate.block.id === blockId);
  if (!layout) return;
  const nextLineNum = layout.closeLine.number + 1;
  if (
    nextLineNum <= view.state.doc.lines &&
    !lineInsideLayout(layouts, nextLineNum)
  ) {
    const target = view.state.doc.line(nextLineNum).from;
    dispatchMoveOutOfHighlight(view, layout, target);
  } else {
    const collapses = emptyCommentCollapseChanges(blocks);
    const changes = [
      ...collapses,
      { from: layout.block.end, to: layout.block.end, insert: '\n' },
    ];
    const anchor = view.state.changes(changes).mapPos(layout.block.end, 1);
    view.dispatch({
      changes,
      selection: { anchor },
      annotations: noteInternalEdit.of(true),
      scrollIntoView: true,
    });
  }
  view.focus();
}

export function openHighlightComment(view: EditorView, blockId: string) {
  const blocks = view.state.field(noteState).blocks;
  const block = blocks.find((candidate) => candidate.id === blockId);
  if (!block) return;
  const layout = highlightLayout(view.state.doc, block);
  const otherCollapses = emptyCommentCollapseChanges(blocks, blockId);
  const ephemeralAnnotations = [
    noteInternalEdit.of(true),
    noteEphemeralEdit.of(true),
    Transaction.addToHistory.of(false),
  ];

  if (layout.comment) {
    if (otherCollapses.length) {
      const anchor = view.state
        .changes(otherCollapses)
        .mapPos(layout.comment.to);
      view.dispatch({
        changes: otherCollapses,
        selection: { anchor },
        annotations: ephemeralAnnotations,
        scrollIntoView: true,
      });
    } else {
      view.dispatch({
        selection: { anchor: layout.comment.to },
        scrollIntoView: true,
      });
    }
    view.focus();
    return;
  }
  const insertAt = block.metaEnd;
  const existingBetween = view.state.sliceDoc(insertAt, block.bodyEnd);
  const leadingNewlines = existingBetween.match(/^\n*/)?.[0].length ?? 0;
  if (leadingNewlines >= 3) {
    const target = Math.min(
      insertAt + 2,
      Math.max(insertAt, block.bodyEnd - 1),
    );
    if (otherCollapses.length) {
      const anchor = view.state.changes(otherCollapses).mapPos(target);
      view.dispatch({
        changes: otherCollapses,
        selection: { anchor },
        annotations: ephemeralAnnotations,
        scrollIntoView: true,
      });
    } else {
      view.dispatch({
        selection: { anchor: target },
        scrollIntoView: true,
      });
    }
    view.focus();
    return;
  }
  const needed = '\n'.repeat(3 - leadingNewlines);
  const changes = [
    ...otherCollapses,
    { from: insertAt, to: insertAt, insert: needed },
  ];
  const mappedMetaEnd = view.state.changes(changes).mapPos(insertAt, -1);
  view.dispatch({
    changes,
    selection: { anchor: mappedMetaEnd + 2 },
    annotations: ephemeralAnnotations,
    scrollIntoView: true,
  });
  view.focus();
}

class HighlightCapWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly color: HighlightColor | undefined,
    readonly showOrphanBadge: boolean,
  ) {
    super();
  }

  eq(widget: HighlightCapWidget) {
    return (
      widget.id === this.id &&
      widget.color === this.color &&
      widget.showOrphanBadge === this.showOrphanBadge
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'hl-cap-wrap';
    const cap = document.createElement('div');
    cap.className = 'hl-cap';
    if (this.color) {
      cap.dataset.color = this.color;
    } else {
      cap.setAttribute('data-orphan', '');
      if (this.showOrphanBadge) {
        const badge = document.createElement('span');
        badge.className = 'note-orphan-label';
        badge.textContent = 'Highlight removed';
        cap.append(badge);
      }
    }
    cap.insertAdjacentHTML('beforeend', highlightActions(this.id, this.color));
    wrap.append(cap);
    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      if ((event.target as Element | null)?.closest('.note-block-actions')) {
        return;
      }
      event.preventDefault();
      focusBeforeHighlight(view, this.id);
    });
    return wrap;
  }
}

class HighlightFooterWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly color: HighlightColor | undefined,
    readonly hasAnnotation: boolean,
    readonly metaEnd: number,
  ) {
    super();
  }

  eq(widget: HighlightFooterWidget) {
    return (
      widget.id === this.id &&
      widget.color === this.color &&
      widget.hasAnnotation === this.hasAnnotation &&
      widget.metaEnd === this.metaEnd
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'hl-foot-wrap';
    const foot = document.createElement('div');
    foot.className = 'hl-foot';
    if (this.color) foot.dataset.color = this.color;
    else foot.setAttribute('data-orphan', '');

    if (!this.hasAnnotation) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'hl-add-note';
      button.textContent = 'Add a note…';
      button.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openHighlightComment(view, this.id);
      });
      foot.append(button);
    }
    wrap.append(foot);

    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      if (target?.closest('.hl-add-note')) return;
      event.preventDefault();
      if (target?.closest('.hl-foot')) {
        openHighlightComment(view, this.id);
      } else {
        focusAfterHighlight(view, this.id);
      }
    });
    return wrap;
  }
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

class MathWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly display: boolean,
    readonly from: number,
  ) {
    super();
  }

  eq(widget: MathWidget) {
    return (
      widget.html === this.html &&
      widget.display === this.display &&
      widget.from === this.from
    );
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
      view.dispatch({
        selection: { anchor: this.from + (this.display ? 2 : 1) },
        scrollIntoView: true,
      });
      view.focus();
    });
    return element;
  }
}

class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly tableFrom: number,
    readonly sources: SourceItem[],
    readonly linkedSourceId: string | undefined,
    readonly noteLinks: NoteContext['noteLinks'],
    readonly pageLabels: NotePageLabels | undefined,
  ) {
    super();
  }

  eq(widget: TableWidget) {
    return (
      widget.source === this.source &&
      widget.tableFrom === this.tableFrom &&
      widget.sources === this.sources &&
      widget.linkedSourceId === this.linkedSourceId &&
      widget.noteLinks === this.noteLinks &&
      widget.pageLabels === this.pageLabels
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const outer = document.createElement('div');
    outer.className = 'note-table-widget';
    const wrap = document.createElement('div');
    wrap.className = 'note-table-wrap';
    outer.append(wrap);
    const parsed = parseMarkdownTable(this.source, this.tableFrom);
    if (!parsed) {
      wrap.textContent = this.source;
      return outer;
    }
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    parsed.headers.forEach((cell, colIndex) => {
      const th = document.createElement('th');
      const align = parsed.alignments[colIndex];
      if (align) th.style.textAlign = align;
      th.dataset.cellPos = String(cell.to);
      th.innerHTML = renderInlineNote(
        cell.text,
        this.sources,
        this.linkedSourceId,
        this.noteLinks,
        this.pageLabels,
      );
      headerRow.append(th);
    });
    thead.append(headerRow);
    table.append(thead);

    const tbody = document.createElement('tbody');
    for (const row of parsed.rows) {
      const tr = document.createElement('tr');
      row.forEach((cell, colIndex) => {
        const td = document.createElement('td');
        const align = parsed.alignments[colIndex];
        if (align) td.style.textAlign = align;
        td.dataset.cellPos = String(cell.to);
        td.innerHTML = renderInlineNote(
          cell.text,
          this.sources,
          this.linkedSourceId,
          this.noteLinks,
          this.pageLabels,
        );
        tr.append(td);
      });
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);

    outer.addEventListener('mousedown', (event) => {
      if (!(event.target instanceof Element)) return;
      if (
        event.target.closest(
          'a, button, [data-ziegel], [data-source], [data-external]',
        )
      )
        return;
      event.preventDefault();
      const cell = event.target.closest<HTMLElement>('[data-cell-pos]');
      const pos = cell?.dataset.cellPos
        ? Number(cell.dataset.cellPos)
        : this.tableFrom;
      const clamped = Math.max(0, Math.min(view.state.doc.length, pos));
      view.dispatch({
        selection: { anchor: clamped },
        scrollIntoView: true,
      });
      view.focus();
    });
    return outer;
  }
}

function inCodeOrMath(state: EditorState, position: number) {
  for (
    let node = syntaxTree(state).resolveInner(position, 1);
    node.parent;
    node = node.parent
  ) {
    if (
      /^(?:FencedCode|CodeBlock|InlineCode|CodeText)$/.test(node.name) ||
      node.name === inlineMathNode ||
      node.name === displayMathNode
    )
      return true;
  }
  return false;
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

function isSafeExternalUrl(url: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(url.trim());
}

function decorate(state: EditorState, context: NoteContext) {
  const doc = state.doc.toString();
  const colors = highlightColors(context.sources);
  const blocks = highlightBlocks(doc);
  const live = context.livePreview;
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const replaced: Range<Decoration>[] = [];

  const overlapsReplaced = (from: number, to: number) =>
    replaced.some((r) => from < r.to && to > r.from);

  const insideReplaced = (from: number, to: number) =>
    replaced.some((r) => r.from <= from && r.to >= to);

  const addReplace = (
    from: number,
    to: number,
    spec: Parameters<typeof Decoration.replace>[0],
    makeAtomic = false,
  ) => {
    if (from >= to || overlapsReplaced(from, to)) return false;
    const deco = Decoration.replace(spec).range(from, to);
    decorations.push(deco);
    if (makeAtomic) atomic.push(deco);
    replaced.push(deco);
    return true;
  };

  const addMark = (
    from: number,
    to: number,
    spec: Parameters<typeof Decoration.mark>[0],
  ) => {
    if (from >= to || insideReplaced(from, to)) return;
    decorations.push(Decoration.mark(spec).range(from, to));
  };

  const identity = noteIdentityHeader(doc);
  if (live && identity) {
    addReplace(0, identity.length - 1, { block: true }, true);
  }

  // Track highlight quote ranges so generic blockquote styling doesn't double-border them.
  const highlightQuoteLines = new Set<number>();

  // 1. Synced Highlight Blocks
  for (const block of blocks) {
    const color = colors.get(block.id);
    const layout = highlightLayout(state.doc, block);
    const { openLine, closeLine, metaEndLine, separatorLine } = layout;
    const quoteEndLine = state.doc.lineAt(block.quoteEnd);
    const hasQuote = block.quoteEnd > block.bodyStart;
    const hasCommentArea = activeCommentFor(state, layout) !== null;

    if (live) {
      addReplace(
        openLine.from,
        openLine.to,
        {
          widget: new HighlightCapWidget(
            block.id,
            color,
            !color && block.metaEnd <= block.quoteEnd,
          ),
          block: true,
        },
        true,
      );
      addReplace(
        closeLine.from,
        closeLine.to,
        {
          widget: new HighlightFooterWidget(
            block.id,
            color,
            hasCommentArea,
            block.metaEnd,
          ),
          block: true,
        },
        true,
      );
    }

    for (
      let lineNumber = openLine.number;
      lineNumber <= closeLine.number;
      lineNumber++
    ) {
      const line = state.doc.line(lineNumber);
      const isMarker =
        lineNumber === openLine.number || lineNumber === closeLine.number;
      if (live && isMarker) continue;

      let roleClass: string;
      if (isMarker) {
        roleClass = 'hl-marker';
      } else if (hasQuote && lineNumber <= quoteEndLine.number) {
        roleClass = 'hl-quote';
        highlightQuoteLines.add(lineNumber);
        if (live) {
          const quotePrefix = /^[ \t]*>[ \t]?/.exec(line.text);
          if (quotePrefix) {
            addReplace(line.from, line.from + quotePrefix[0].length, {});
          }
        }
      } else if (lineNumber < metaEndLine.number && !line.text.trim()) {
        roleClass = 'hl-spacer';
      } else if (lineNumber <= metaEndLine.number) {
        roleClass = 'hl-meta';
      } else if (
        live &&
        (lineNumber === separatorLine?.number ||
          (!hasCommentArea && !line.text.trim()))
      ) {
        roleClass = 'hl-spacer';
      } else {
        roleClass = line.text.trim()
          ? 'hl-comment'
          : 'hl-comment hl-comment-empty';
      }

      const extraClasses = [
        'hl-block',
        roleClass,
        !live ? 'hl-source' : '',
        !live && lineNumber === openLine.number ? 'hl-source-first' : '',
        !live && lineNumber === closeLine.number ? 'hl-source-last' : '',
      ]
        .filter(Boolean)
        .join(' ');

      decorations.push(
        Decoration.line({
          attributes: {
            class: extraClasses,
            ...(color ? { 'data-color': color } : { 'data-orphan': '' }),
          },
        }).range(line.from),
      );
    }
  }

  const tree = syntaxTree(state);

  // 2. Ziegel page-jump links
  let blockIndex = 0;
  const ziegelLinks: { start: number; end: number }[] = [];
  for (const match of doc.matchAll(pageLinks)) {
    const from = match.index ?? 0;
    if (inCodeOrMath(state, from)) continue;
    const url = match[1] ?? match[2];
    const link = parseZiegelLink(url);
    if (!link) continue;
    const to = from + match[0].length;
    while (blocks[blockIndex] && blocks[blockIndex].end < from) blockIndex++;
    const block = blocks[blockIndex];
    const orphan = Boolean(
      block && block.start <= from && !colors.has(block.id),
    );
    ziegelLinks.push({ start: from, end: to });

    if (live) {
      addReplace(
        from,
        to,
        {
          widget: new PageLinkWidget(
            pageLabel(
              link,
              context.sources,
              context.linkedSourceId,
              context.pageLabels,
            ),
            url,
            context.jump,
            orphan,
          ),
        },
        true,
      );
    } else {
      addMark(from, to, {
        class: orphan ? 'note-orphan-label' : 'note-link',
        attributes: { 'data-ziegel': url },
      });
    }
  }

  const overlapsZiegelLink = (from: number, to: number) =>
    ziegelLinks.some((link) => from < link.end && to > link.start);

  // 3. Markdown AST Live Preview & Syntax Styling
  const blockquoteLines = new Map<number, number>();

  tree.iterate({
    enter(node) {
      if (node.from < node.to && insideReplaced(node.from, node.to))
        return false;

      const display = node.name === displayMathNode;
      if (display || node.name === inlineMathNode) {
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
            block: display,
            widget: new MathWidget(html, display, node.from),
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

        for (let ln = startLine.number; ln <= endLine.number; ln++) {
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
        for (let ln = startLine.number; ln <= endLine.number; ln++) {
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

      // Inline Code
      if (node.name === 'InlineCode') {
        const marks = node.node.getChildren('CodeMark');
        if (marks.length >= 2) {
          const open = marks[0];
          const close = marks[marks.length - 1];
          const active =
            !live || selectionTouchesRange(state, node.from, node.to);
          if (open.to < close.from) {
            addMark(open.to, close.from, { class: 'note-inline-code' });
          }
          if (active) {
            addMark(open.from, open.to, {
              class: 'note-syntax note-inline-code-mark',
            });
            addMark(close.from, close.to, {
              class: 'note-syntax note-inline-code-mark',
            });
          } else {
            addReplace(open.from, open.to, {});
            addReplace(close.from, close.to, {});
          }
        }
        return false;
      }

      // GFM Tables
      if (node.name === 'Table') {
        const active =
          !live || selectionTouchesLines(state, node.from, node.to);
        if (!active) {
          const source = state.sliceDoc(node.from, node.to);
          if (parseMarkdownTable(source, node.from)) {
            addReplace(
              node.from,
              node.to,
              {
                widget: new TableWidget(
                  source,
                  node.from,
                  context.sources,
                  context.linkedSourceId,
                  context.noteLinks,
                  context.pageLabels,
                ),
                block: true,
              },
              true,
            );
            return false;
          }
        }
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        for (let ln = startLine.number; ln <= endLine.number; ln++) {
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
            (doc[markEnd] === ' ' || doc[markEnd] === '\t')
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
              (doc[hideFrom - 1] === ' ' || doc[hideFrom - 1] === '\t')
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
        const level = node.name.endsWith('1') ? 1 : 2;
        const headerMark = node.node.getChild('HeaderMark');
        const startLine = state.doc.lineAt(node.from);
        const markLine = headerMark
          ? state.doc.lineAt(headerMark.from)
          : state.doc.lineAt(node.to);
        for (let ln = startLine.number; ln < markLine.number; ln++) {
          const line = state.doc.line(ln);
          decorations.push(
            Decoration.line({
              attributes: { class: `note-heading note-h${level}` },
            }).range(line.from),
          );
        }
        if (headerMark) {
          addMark(headerMark.from, headerMark.to, { class: 'note-syntax' });
        }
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

      // Blockquotes (outside synced highlight quote blocks)
      if (node.name === 'Blockquote') {
        const startLine = state.doc.lineAt(node.from);
        const endLine = state.doc.lineAt(node.to);
        for (let ln = startLine.number; ln <= endLine.number; ln++) {
          if (highlightQuoteLines.has(ln)) continue;
          blockquoteLines.set(ln, (blockquoteLines.get(ln) ?? 0) + 1);
        }
        return true;
      }

      if (node.name === 'QuoteMark') {
        const line = state.doc.lineAt(node.from);
        if (highlightQuoteLines.has(line.number)) return false;
        const active =
          !live || selectionTouchesLines(state, line.from, line.to);
        let markEnd = node.to;
        if (markEnd < line.to && doc[markEnd] === ' ') markEnd++;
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

        const markText = state.sliceDoc(listMark.from, listMark.to);
        const isBullet =
          markText === '-' || markText === '*' || markText === '+';
        if (isBullet) {
          const active =
            !live ||
            selectionTouchesRange(
              state,
              listMark.from,
              Math.min(listMark.to + 1, line.to),
            );
          if (active) {
            addMark(listMark.from, listMark.to, { class: 'note-list-mark' });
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

      // Strong Emphasis (**bold** / __bold__)
      if (node.name === 'StrongEmphasis') {
        const marks = node.node.getChildren('EmphasisMark');
        if (marks.length >= 2) {
          const open = marks[0];
          const close = marks[marks.length - 1];
          const active =
            !live || selectionTouchesRange(state, node.from, node.to);
          if (open.to < close.from) {
            addMark(open.to, close.from, { class: 'note-strong' });
          }
          if (active) {
            addMark(open.from, open.to, { class: 'note-syntax' });
            addMark(close.from, close.to, { class: 'note-syntax' });
          } else {
            addReplace(open.from, open.to, {});
            addReplace(close.from, close.to, {});
          }
        }
        return true;
      }

      // Emphasis (*italic* / _italic_)
      if (node.name === 'Emphasis') {
        const marks = node.node.getChildren('EmphasisMark');
        if (marks.length >= 2) {
          const open = marks[0];
          const close = marks[marks.length - 1];
          const active =
            !live || selectionTouchesRange(state, node.from, node.to);
          if (open.to < close.from) {
            addMark(open.to, close.from, { class: 'note-em' });
          }
          if (active) {
            addMark(open.from, open.to, { class: 'note-syntax' });
            addMark(close.from, close.to, { class: 'note-syntax' });
          } else {
            addReplace(open.from, open.to, {});
            addReplace(close.from, close.to, {});
          }
        }
        return true;
      }

      // Strikethrough (~~text~~)
      if (node.name === 'Strikethrough') {
        const marks = node.node.getChildren('StrikethroughMark');
        if (marks.length >= 2) {
          const open = marks[0];
          const close = marks[marks.length - 1];
          const active =
            !live || selectionTouchesRange(state, node.from, node.to);
          if (open.to < close.from) {
            addMark(open.to, close.from, { class: 'note-strike' });
          }
          if (active) {
            addMark(open.from, open.to, { class: 'note-syntax' });
            addMark(close.from, close.to, { class: 'note-syntax' });
          } else {
            addReplace(open.from, open.to, {});
            addReplace(close.from, close.to, {});
          }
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
        if (overlapsZiegelLink(node.from, node.to)) return false;
        const urlNode = node.node.getChild('URL');
        const linkMarks = node.node.getChildren('LinkMark');
        if (!urlNode || linkMarks.length < 2) return true;
        const rawUrl = state.sliceDoc(urlNode.from, urlNode.to).trim();
        if (parseZiegelLink(rawUrl)) return false;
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
        if (overlapsZiegelLink(node.from, node.to)) return false;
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

  const wikiRanges = findNoteLinks(doc, tree);
  for (const { from, to, link } of wikiRanges) {
    if (overlapsReplaced(from, to)) continue;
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

  // 4. @citekey citations
  for (const match of doc.matchAll(citations)) {
    const from = match.index ?? 0;
    const to = from + match[0].length;
    if (
      inCodeOrMath(state, from) ||
      overlapsZiegelLink(from, to) ||
      wikiRanges.some((link) => from < link.to && to > link.from) ||
      overlapsReplaced(from, to)
    )
      continue;
    addMark(from, to, {
      class: 'note-citation',
      attributes: { 'data-citekey': match[1] },
    });
  }

  return {
    decorations: Decoration.set(decorations, true),
    atomic: Decoration.set(atomic, true),
    replacements: Decoration.set(replaced, true),
    blocks,
    identity,
  };
}

export const noteState = StateField.define<{
  context: NoteContext;
  decorations: DecorationSet;
  atomic: DecorationSet;
  replacements: DecorationSet;
  blocks: HighlightBlock[];
  identity: string;
}>({
  create: (state) => {
    const context: NoteContext = {
      sources: [],
      livePreview: true,
      jump: () => {},
      openReader: () => {},
      openExternal: () => {},
    };
    return { context, ...decorate(state, context) };
  },
  update(value, transaction) {
    const context =
      transaction.effects.find((effect) => effect.is(configureNote))?.value ??
      value.context;
    const treeChanged =
      syntaxTree(transaction.startState) !== syntaxTree(transaction.state);
    return transaction.docChanged ||
      transaction.selection ||
      treeChanged ||
      context !== value.context
      ? { context, ...decorate(transaction.state, context) }
      : value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
  ],
});

function visibleSearchMatch(
  _match: string,
  state: EditorState,
  from: number,
  to: number,
) {
  let visible = true;
  state.field(noteState).replacements.between(from, to, (start, end) => {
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

interface SlashCommand {
  label: string;
  detail: string;
  apply: (
    view: EditorView,
    completion: Completion,
    from: number,
    to: number,
  ) => void;
}

function insertSnippet(
  snippet: string,
  cursorOffset = snippet.length,
  triggerCompletion = false,
) {
  return (
    view: EditorView,
    _completion: Completion,
    from: number,
    to: number,
  ) => {
    const start = from - 1;
    view.dispatch({
      changes: { from: start, to, insert: snippet },
      selection: { anchor: start + cursorOffset },
      userEvent: 'input.complete',
    });
    if (triggerCompletion) {
      queueMicrotask(() => startCompletion(view));
    }
  };
}

const slashCommands: SlashCommand[] = [
  { label: 'Heading 1', detail: '#', apply: insertSnippet('# ') },
  { label: 'Heading 2', detail: '##', apply: insertSnippet('## ') },
  { label: 'Heading 3', detail: '###', apply: insertSnippet('### ') },
  { label: 'Bullet list', detail: '-', apply: insertSnippet('- ') },
  { label: 'Numbered list', detail: '1.', apply: insertSnippet('1. ') },
  { label: 'Task list', detail: '[ ]', apply: insertSnippet('- [ ] ') },
  { label: 'Quote', detail: '>', apply: insertSnippet('> ') },
  { label: 'Code block', detail: '```', apply: insertSnippet('```\n\n```', 4) },
  {
    label: 'Table',
    detail: '| |',
    apply: insertSnippet('| Column 1 | Column 2 |\n| --- | --- |\n|  |  |', 2),
  },
  { label: 'Divider', detail: '---', apply: insertSnippet('---\n') },
  { label: 'Citation', detail: '@', apply: insertSnippet('@', 1, true) },
];

function complete(context: CompletionContext) {
  const line = context.state.doc.lineAt(context.pos);
  const wiki = noteLinkQuery(context.state.sliceDoc(line.from, context.pos));
  if (wiki) {
    const open = line.from + wiki.from;
    if (
      context.state.readOnly ||
      inLiteralMarkdown(syntaxTree(context.state), open)
    )
      return null;
    const query = noteTitleKey(wiki.query);
    const options = context.state.field(noteState).context.noteOptions ?? [];
    return {
      from: open + 2,
      filter: false,
      options: options
        .filter(
          ({ note, detail }) =>
            noteTitleKey(note.title).includes(query) ||
            noteTitleKey(detail).includes(query),
        )
        .map(({ note, detail }) => ({
          label: note.title,
          detail,
          apply(
            view: EditorView,
            completion: Completion,
            from: number,
            to: number,
          ) {
            const line = view.state.doc.lineAt(to);
            const tail = line.text.slice(to - line.from);
            const closing = /^[^[\]]*\]\]/.exec(tail);
            const insert = formatNoteLink(note);
            view.dispatch({
              changes: {
                from: from - 2,
                to: to + (closing?.[0].length ?? 0),
                insert,
              },
              selection: { anchor: from - 2 + insert.length },
              annotations: pickedCompletion.of(completion),
              userEvent: 'input.complete',
            });
          },
        })),
    };
  }
  const slash = context.matchBefore(/(?:^|\s)\/[a-zA-Z0-9 ]*/);
  if (
    slash &&
    !inCodeOrMath(context.state, slash.from) &&
    /^\s*\//.test(slash.text) &&
    /^(?:\s|>)*$/.test(line.text.slice(0, slash.from - line.from))
  ) {
    return {
      from: slash.from + slash.text.indexOf('/') + 1,
      options: slashCommands.map((command) => ({
        label: command.label,
        detail: command.detail,
        apply: command.apply,
      })),
    };
  }

  const cite = context.matchBefore(/@[\p{L}\p{N}_:.+/-]*/u);
  if (!cite || inCodeOrMath(context.state, cite.from)) return null;
  const charBefore =
    cite.from > line.from
      ? context.state.sliceDoc(cite.from - 1, cite.from)
      : '';
  if (charBefore && /[\p{L}\p{N}_.@]/u.test(charBefore)) return null;

  const query = cite.text.slice(1).toLowerCase();
  const sources = context.state.field(noteState).context.sources;
  const matched = sources.filter((source) => {
    if (!query) return true;
    const haystack = [source.citekey, source.title, byline(source)]
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });

  return {
    from: cite.from + 1,
    filter: false,
    options: matched.map((source) => ({
      label: source.citekey,
      detail: [byline(source), source.title].filter(Boolean).join(' · '),
      type: 'reference',
      apply: source.citekey,
    })),
  };
}

export function toggleWrap(marker: string) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const len = marker.length;
    const changes: { from: number; to: number; insert: string }[] = [];
    let delta = 0;
    const nextRanges: { anchor: number; head: number }[] = [];

    for (const range of state.selection.ranges) {
      let from = range.from;
      let to = range.to;
      let expandedWord = false;
      if (from === to) {
        const word = state.wordAt(from);
        if (word) {
          from = word.from;
          to = word.to;
          expandedWord = true;
        }
      }

      const before = state.sliceDoc(Math.max(0, from - len), from);
      const after = state.sliceDoc(to, Math.min(state.doc.length, to + len));
      const selected = state.sliceDoc(from, to);

      if (
        before === marker &&
        after === marker &&
        (from < to || expandedWord)
      ) {
        changes.push({ from: from - len, to: from, insert: '' });
        changes.push({ from: to, to: to + len, insert: '' });
        if (expandedWord) {
          const cursor = range.head - len + delta;
          nextRanges.push({ anchor: cursor, head: cursor });
        } else {
          nextRanges.push({
            anchor: from - len + delta,
            head: to - len + delta,
          });
        }
        delta -= len * 2;
      } else if (
        !expandedWord &&
        selected.length >= len * 2 &&
        selected.startsWith(marker) &&
        selected.endsWith(marker)
      ) {
        const inner = selected.slice(len, -len);
        changes.push({ from, to, insert: inner });
        nextRanges.push({
          anchor: from + delta,
          head: from + inner.length + delta,
        });
        delta -= len * 2;
      } else if (from === to) {
        changes.push({ from, to, insert: marker + marker });
        const cursor = from + len + delta;
        nextRanges.push({ anchor: cursor, head: cursor });
        delta += len * 2;
      } else {
        changes.push({ from, to, insert: `${marker}${selected}${marker}` });
        if (expandedWord) {
          const cursor = range.head + len + delta;
          nextRanges.push({ anchor: cursor, head: cursor });
        } else {
          nextRanges.push({
            anchor: from + len + delta,
            head: to + len + delta,
          });
        }
        delta += len * 2;
      }
    }

    view.dispatch({
      changes,
      selection: EditorSelection.create(
        nextRanges.map((r) => EditorSelection.range(r.anchor, r.head)),
        state.selection.mainIndex,
      ),
      userEvent: 'input',
    });
    return true;
  };
}

export function insertMarkdownLink(view: EditorView): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  if (selected && isSafeExternalUrl(selected)) {
    const insert = `[](${selected})`;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + 1 },
      userEvent: 'input',
    });
    return true;
  }
  if (selected) {
    const insert = `[${selected}](https://)`;
    const urlStart = from + selected.length + 3;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: urlStart, head: urlStart + 8 },
      userEvent: 'input',
    });
    return true;
  }
  const insert = '[](https://)';
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + 1 },
    userEvent: 'input',
  });
  return true;
}

const listLinePattern = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

export function indentListItem(view: EditorView): boolean {
  const { state } = view;
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number;
    const end = state.doc.lineAt(range.to).number;
    for (let ln = start; ln <= end; ln++) lines.add(ln);
  }
  const listLines = [...lines]
    .map((ln) => state.doc.line(ln))
    .filter((line) => listLinePattern.test(line.text));
  if (!listLines.length) return false;
  view.dispatch({
    changes: listLines.map((line) => ({ from: line.from, insert: '  ' })),
    userEvent: 'input.indent',
  });
  return true;
}

export function outdentListItem(view: EditorView): boolean {
  const { state } = view;
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number;
    const end = state.doc.lineAt(range.to).number;
    for (let ln = start; ln <= end; ln++) lines.add(ln);
  }
  const changes: { from: number; to: number }[] = [];
  for (const ln of lines) {
    const line = state.doc.line(ln);
    const indent = /^(?: {1,2}|\t)/.exec(line.text);
    if (indent) {
      changes.push({ from: line.from, to: line.from + indent[0].length });
    }
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: 'delete.dedent' });
  return true;
}

function dispatchMoveOutOfHighlight(
  view: EditorView,
  currentLayout: HighlightLayout | null,
  target: number,
) {
  const { blocks } = view.state.field(noteState);
  const collapses = emptyCommentCollapseChanges(blocks).filter((change) => {
    const owner = blocks.find((b) => b.metaEnd === change.from);
    return owner ? target < owner.start || target > owner.end : true;
  });
  if (collapses.length) {
    const mapped = view.state.changes(collapses).mapPos(target);
    view.dispatch({
      changes: collapses,
      selection: { anchor: mapped },
      annotations: [
        noteInternalEdit.of(true),
        noteEphemeralEdit.of(true),
        Transaction.addToHistory.of(false),
      ],
      scrollIntoView: true,
    });
    return;
  }
  if (
    currentLayout &&
    currentLayout.block.annotation.length === 0 &&
    currentLayout.block.bodyEnd > currentLayout.block.metaEnd + 1 &&
    (target < currentLayout.block.start || target > currentLayout.block.end)
  ) {
    const changeSpec = {
      from: currentLayout.block.metaEnd,
      to: currentLayout.block.bodyEnd,
      insert: '\n',
    };
    const mapped = view.state.changes(changeSpec).mapPos(target);
    view.dispatch({
      changes: changeSpec,
      selection: { anchor: mapped },
      annotations: [
        noteInternalEdit.of(true),
        noteEphemeralEdit.of(true),
        Transaction.addToHistory.of(false),
      ],
      scrollIntoView: true,
    });
    return;
  }
  view.dispatch({
    selection: { anchor: target },
    scrollIntoView: true,
  });
}

export function moveHighlightVertically(forward: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const { context, blocks } = state.field(noteState);
    if (!context.livePreview || !blocks.length) return false;
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
      return false;
    }

    const range = state.selection.main;
    const head = range.head;
    const doc = state.doc;
    const layouts = highlightLayouts(doc, blocks);
    const currentLine = doc.lineAt(head);
    const currentLayout = layouts.find(
      (candidate) =>
        head >= candidate.block.start && head <= candidate.block.end,
    );

    let nextHead: number | null = null;
    if (typeof view.moveVertically === 'function') {
      try {
        nextHead = view.moveVertically(range, forward).head;
      } catch {
        nextHead = null;
      }
    }
    if (nextHead === null) {
      const targetLineNum = currentLine.number + (forward ? 1 : -1);
      if (targetLineNum >= 1 && targetLineNum <= doc.lines) {
        const nextLine = doc.line(targetLineNum);
        nextHead = Math.min(
          nextLine.to,
          nextLine.from + (head - currentLine.from),
        );
      } else {
        nextHead = head;
      }
    }

    const currentProtected = currentLayout
      ? isProtectedPos(state, currentLayout, head)
      : false;
    const nextLayout = layouts.find((candidate) =>
      isProtectedPos(state, candidate, nextHead),
    );
    const activeComment = currentLayout
      ? activeCommentFor(state, currentLayout)
      : null;
    const leavingComment =
      activeComment !== null &&
      currentLayout !== undefined &&
      ((forward &&
        currentLine.number === activeComment.endLine.number &&
        (nextHead >= currentLayout.closeLine.from || nextHead === head)) ||
        (!forward &&
          currentLine.number === activeComment.startLine.number &&
          (nextHead < activeComment.from || nextHead === head)));

    if (!currentProtected && !nextLayout && !leavingComment) {
      return false;
    }

    const direction: 1 | -1 = forward ? 1 : -1;
    let visualCol = head - currentLine.from;
    if (typeof view.moveToLineBoundary === 'function') {
      try {
        const visualStart = view.moveToLineBoundary(range, false).head;
        visualCol = Math.max(0, head - visualStart);
      } catch {
        visualCol = head - currentLine.from;
      }
    }
    const startLineNum = currentProtected
      ? currentLine.number
      : leavingComment && currentLayout
        ? forward
          ? currentLayout.closeLine.number + 1
          : currentLayout.openLine.number - 1
        : doc.lineAt(nextHead).number;

    let target = findEditableFromLine(
      doc,
      layouts,
      startLineNum,
      direction,
      visualCol,
    );
    if (target === null) return true;

    // When entering a wrapped line from below with ArrowUp, land on its last visual line.
    if (!forward && typeof view.moveToLineBoundary === 'function') {
      try {
        const targetLine = doc.lineAt(target);
        const lastVisualStart = view.moveToLineBoundary(
          EditorSelection.cursor(targetLine.to),
          false,
        ).head;
        if (lastVisualStart > targetLine.from) {
          target = Math.min(targetLine.to, lastVisualStart + visualCol);
        }
      } catch {
        // Fallback to logical line offset when layout measurement is unavailable.
      }
    }

    dispatchMoveOutOfHighlight(view, currentLayout ?? null, target);
    return true;
  };
}

export function moveHighlightHorizontally(forward: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const { context, blocks } = state.field(noteState);
    if (!context.livePreview || !blocks.length) return false;
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
      return false;
    }

    const head = state.selection.main.head;
    const doc = state.doc;
    const layouts = highlightLayouts(doc, blocks);
    const currentLayout = layouts.find(
      (candidate) =>
        head >= candidate.block.start && head <= candidate.block.end,
    );
    const currentProtected = currentLayout
      ? isProtectedPos(state, currentLayout, head)
      : false;

    const step = forward
      ? Math.min(doc.length, head + 1)
      : Math.max(0, head - 1);
    const nextLayout = layouts.find((candidate) =>
      isProtectedPos(state, candidate, step),
    );
    const activeComment = currentLayout
      ? activeCommentFor(state, currentLayout)
      : null;
    const leavingComment =
      activeComment !== null &&
      ((forward && head === activeComment.to) ||
        (!forward && head === activeComment.from));

    if (!currentProtected && !nextLayout && !leavingComment) {
      return false;
    }

    const direction: 1 | -1 = forward ? 1 : -1;
    let target: number | null;
    if (leavingComment && currentLayout) {
      target = findEditableFromLine(
        doc,
        layouts,
        forward
          ? currentLayout.closeLine.number + 1
          : currentLayout.openLine.number - 1,
        direction,
      );
    } else if (currentProtected && currentLayout) {
      const enterable =
        currentLayout.comment && currentLayout.block.annotation.length > 0
          ? currentLayout.comment
          : null;
      if (forward && enterable && head < enterable.from) {
        target = enterable.from;
      } else if (!forward && enterable && head > enterable.to) {
        target = enterable.to;
      } else {
        target = findEditableFromLine(
          doc,
          layouts,
          forward
            ? currentLayout.closeLine.number + 1
            : currentLayout.openLine.number - 1,
          direction,
        );
      }
    } else if (nextLayout) {
      const enterable =
        nextLayout.comment && nextLayout.block.annotation.length > 0
          ? nextLayout.comment
          : null;
      if (forward) {
        target =
          enterable && step < enterable.from
            ? enterable.from
            : findEditableFromLine(
                doc,
                layouts,
                nextLayout.closeLine.number + 1,
                1,
              );
      } else {
        target =
          enterable && step > enterable.to
            ? enterable.to
            : findEditableFromLine(
                doc,
                layouts,
                nextLayout.openLine.number - 1,
                -1,
              );
      }
    } else {
      return false;
    }

    if (target === null) return true;
    dispatchMoveOutOfHighlight(view, currentLayout ?? null, target);
    return true;
  };
}

export function backspaceInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);

  for (const layout of layouts) {
    const active = activeCommentFor(state, layout);
    if (active && head === active.from) {
      if (layout.block.annotation.length === 0) {
        const target =
          findEditableFromLine(doc, layouts, layout.closeLine.number + 1, 1) ??
          findEditableFromLine(doc, layouts, layout.openLine.number - 1, -1);
        if (target !== null) {
          dispatchMoveOutOfHighlight(view, layout, target);
        } else {
          view.dispatch({
            changes: {
              from: layout.block.metaEnd,
              to: layout.block.bodyEnd,
              insert: '\n',
            },
            selection: { anchor: layout.block.metaEnd + 1 },
            annotations: [
              noteInternalEdit.of(true),
              noteEphemeralEdit.of(true),
              Transaction.addToHistory.of(false),
            ],
          });
        }
      }
      return true;
    }

    if (head === layout.closeLine.to + 1) {
      const nextLine = doc.line(layout.closeLine.number + 1);
      // Allow deleting an extra blank line when another line follows, but never merge into <!-- /ziegel:hl:... -->.
      if (!nextLine.text && nextLine.number < doc.lines) return false;
      return true;
    }
  }
  return false;
}

export function deleteWordBackwardInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);

  for (const layout of layouts) {
    const active = activeCommentFor(state, layout);
    if (active) {
      if (head === active.from) return backspaceInHighlight(view);
      if (
        head > active.from &&
        head <= active.startLine.to &&
        !state.sliceDoc(active.from, head).trim()
      ) {
        view.dispatch({
          changes: { from: active.from, to: head, insert: '' },
          selection: { anchor: active.from },
          userEvent: 'delete.backward',
        });
        return true;
      }
    }
    if (head === layout.closeLine.to + 1) {
      return true;
    }
  }
  return false;
}

export function deleteInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);

  for (const layout of layouts) {
    const active = activeCommentFor(state, layout);
    if (active && head === active.to) {
      return true;
    }
    if (layout.openLine.number > 1 && head === layout.openLine.from - 1) {
      const prevLine = doc.line(layout.openLine.number - 1);
      // Allow deleting an empty blank line above the block, but never merge text into <!-- ziegel:hl:... -->.
      if (!prevLine.text) return false;
      return true;
    }
  }
  return false;
}

export function deleteWordForwardInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);

  for (const layout of layouts) {
    const active = activeCommentFor(state, layout);
    if (active) {
      if (head === active.to) return true;
      if (
        head >= active.endLine.from &&
        head < active.to &&
        !state.sliceDoc(head, active.to).trim()
      ) {
        view.dispatch({
          changes: { from: head, to: active.to, insert: '' },
          selection: { anchor: head },
          userEvent: 'delete.forward',
        });
        return true;
      }
    }
    if (layout.openLine.number > 1 && head === layout.openLine.from - 1) {
      return true;
    }
  }
  return false;
}

export function selectAllInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1) return false;
  const sel = state.selection.main;
  const layouts = highlightLayouts(state.doc, blocks);
  for (const layout of layouts) {
    const active = activeCommentFor(state, layout);
    if (!active || active.from >= active.to) continue;
    if (sel.from >= active.from && sel.to <= active.to) {
      if (sel.from === active.from && sel.to === active.to) return false;
      view.dispatch({
        selection: EditorSelection.range(active.from, active.to),
        userEvent: 'select',
      });
      return true;
    }
  }
  return false;
}

export function enterInHighlight(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const layouts = highlightLayouts(state.doc, blocks);
  const layout = layouts.find(
    (candidate) => head >= candidate.block.start && head <= candidate.block.end,
  );
  if (!layout) return false;

  if (head === layout.block.start) {
    view.dispatch({
      changes: { from: head, to: head, insert: '\n' },
      selection: { anchor: head },
      annotations: noteInternalEdit.of(true),
      scrollIntoView: true,
    });
    return true;
  }
  if (head === layout.block.end) {
    view.dispatch({
      changes: { from: head, to: head, insert: '\n' },
      selection: { anchor: head + 1 },
      annotations: noteInternalEdit.of(true),
      scrollIntoView: true,
    });
    return true;
  }
  return false;
}

export function exitHighlightBlock(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);
  const layout = layouts.find(
    (candidate) => head >= candidate.block.start && head <= candidate.block.end,
  );
  if (!layout) return false;

  const target = findEditableFromLine(
    doc,
    layouts,
    layout.closeLine.number + 1,
    1,
  );
  if (target !== null) {
    dispatchMoveOutOfHighlight(view, layout, target);
    return true;
  }

  const collapseEmpty =
    layout.block.annotation.length === 0 &&
    layout.block.bodyEnd > layout.block.metaEnd + 1;
  const changes = collapseEmpty
    ? [
        { from: layout.block.metaEnd, to: layout.block.bodyEnd, insert: '\n' },
        { from: layout.block.end, to: layout.block.end, insert: '\n\n' },
      ]
    : [{ from: layout.block.end, to: layout.block.end, insert: '\n\n' }];
  const changeSet = state.changes(changes);
  const endPos = changeSet.newLength;
  view.dispatch({
    changes,
    selection: { anchor: endPos },
    annotations: noteInternalEdit.of(true),
    scrollIntoView: true,
  });
  return true;
}

export function escapeHighlightBlock(view: EditorView): boolean {
  const { state } = view;
  const { context, blocks } = state.field(noteState);
  if (!context.livePreview || !blocks.length) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
    return false;
  }

  const head = state.selection.main.head;
  const doc = state.doc;
  const layouts = highlightLayouts(doc, blocks);
  const layout = layouts.find(
    (candidate) => head >= candidate.block.start && head <= candidate.block.end,
  );
  if (!layout || layout.block.annotation.length > 0) return false;
  const active = activeCommentFor(state, layout);
  if (!active || head < active.from || head > active.to) return false;

  const target =
    findEditableFromLine(doc, layouts, layout.closeLine.number + 1, 1) ??
    findEditableFromLine(doc, layouts, layout.openLine.number - 1, -1);
  if (target !== null) {
    dispatchMoveOutOfHighlight(view, layout, target);
    return true;
  }

  const changes = [
    { from: layout.block.metaEnd, to: layout.block.bodyEnd, insert: '\n' },
    { from: layout.block.end, to: layout.block.end, insert: '\n' },
  ];
  const endPos = state.changes(changes).newLength;
  view.dispatch({
    changes,
    selection: { anchor: endPos },
    annotations: noteInternalEdit.of(true),
    scrollIntoView: true,
  });
  return true;
}

export const noteFormattingKeymap: KeyBinding[] = [
  { key: 'ArrowDown', run: moveHighlightVertically(true) },
  { key: 'ArrowUp', run: moveHighlightVertically(false) },
  { key: 'ArrowRight', run: moveHighlightHorizontally(true) },
  { key: 'ArrowLeft', run: moveHighlightHorizontally(false) },
  { key: 'Backspace', run: backspaceInHighlight },
  { key: 'Mod-Backspace', run: deleteWordBackwardInHighlight },
  { key: 'Ctrl-Backspace', run: deleteWordBackwardInHighlight },
  { key: 'Alt-Backspace', run: deleteWordBackwardInHighlight },
  { key: 'Delete', run: deleteInHighlight },
  { key: 'Mod-Delete', run: deleteWordForwardInHighlight },
  { key: 'Ctrl-Delete', run: deleteWordForwardInHighlight },
  { key: 'Alt-Delete', run: deleteWordForwardInHighlight },
  { key: 'Mod-a', run: selectAllInHighlight },
  { key: 'Enter', run: enterInHighlight },
  { key: 'Mod-Enter', run: exitHighlightBlock },
  { key: 'Escape', run: escapeHighlightBlock },
  { key: 'Mod-Shift-b', run: toggleWrap('**') },
  { key: 'Mod-i', run: toggleWrap('*') },
  { key: 'Mod-Shift-x', run: toggleWrap('~~') },
  { key: 'Mod-`', run: toggleWrap('`') },
  { key: 'Mod-Shift-k', run: insertMarkdownLink },
  { key: 'Tab', run: indentListItem },
  { key: 'Shift-Tab', run: outdentListItem },
];

const wrapPairs: Record<string, [string, string]> = {
  '*': ['*', '*'],
  _: ['_', '_'],
  '`': ['`', '`'],
  '~': ['~', '~'],
  '(': ['(', ')'],
  '[': ['[', ']'],
};

const autoWrapSelection = EditorView.inputHandler.of((view, from, to, text) => {
  if (from >= to || text.length !== 1) return false;
  const pair = wrapPairs[text];
  if (!pair) return false;
  const [open, close] = pair;
  const selected = view.state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: open + selected + close },
    selection: { anchor: from + open.length, head: to + open.length },
    userEvent: 'input.type',
  });
  return true;
});

export function refreshNotes(view: EditorView, context: NoteContext) {
  view.dispatch({ effects: configureNote.of(context) });
}

function flashHighlightBlock(view: EditorView, pos: number) {
  const blocks = view.state.field(noteState).blocks;
  const block = blocks.find((b) => pos >= b.start && pos <= b.end);
  if (!block) return;
  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const duration = reducedMotion ? 0 : 300;
  const probe = Math.min(view.state.doc.length, Math.max(block.bodyStart, pos));
  const { node } = view.domAtPos(probe);
  const el = (node instanceof Element ? node : node.parentElement)?.closest(
    '.hl-block',
  );
  el?.animate(
    [{ borderLeftColor: 'var(--primary)' }, { borderLeftColor: 'var(--hl)' }],
    { duration },
  );
}

const highlightMarkerPattern = /<!-- \/?ziegel:hl:.*? -->/;

export function canInsertNoteImage(state: EditorState, pos: number) {
  const { blocks, identity } = state.field(noteState);
  return (
    pos >= identity.length &&
    !isProtectedChange(
      state.doc,
      blocks,
      pos,
      pos,
      '\n![Image](assets/image.png)\n',
    )
  );
}

function isProtectedChange(
  doc: EditorState['doc'],
  blocks: HighlightBlock[],
  fromA: number,
  toA: number,
  inserted: string,
): boolean {
  for (const block of blocks) {
    // 0. Prevent pasting/inserting highlight markers inside a highlight block
    if (
      fromA >= block.start &&
      toA <= block.end &&
      highlightMarkerPattern.test(inserted)
    ) {
      return true;
    }

    const layout = highlightLayout(doc, block);
    const protectedHeaderEnd = layout.comment
      ? layout.comment.from
      : block.metaEnd;

    // 1. Opening marker, quote, spacer, page link, and structural comment separator [block.start, protectedHeaderEnd)
    if (fromA === toA) {
      if (fromA === block.start && !inserted.endsWith('\n')) return true;
      if (fromA > block.start && fromA < block.metaEnd) return true;
      if (fromA === block.metaEnd && !inserted.startsWith('\n')) return true;
      if (
        layout.comment &&
        fromA > block.metaEnd &&
        fromA < layout.comment.from
      ) {
        return true;
      }
    } else {
      if (fromA < protectedHeaderEnd && toA > block.start) return true;
      // Prevent merging preceding line text onto <!-- ziegel:hl:... -->
      if (
        toA === block.start &&
        block.start > 0 &&
        doc.sliceString(block.start - 1, block.start) === '\n' &&
        !inserted.endsWith('\n') &&
        (inserted.length > 0 || doc.lineAt(fromA).from < fromA)
      ) {
        return true;
      }
    }

    // 2. Closing marker [block.bodyEnd, block.end]
    if (fromA === toA) {
      if (fromA === block.bodyEnd && !inserted.endsWith('\n')) return true;
      if (fromA > block.bodyEnd && fromA < block.end) return true;
      if (fromA === block.end && !inserted.startsWith('\n')) return true;
    } else {
      if (fromA < block.end && toA > block.bodyEnd) return true;
      // Prevent forward-deleting the newline immediately before <!-- /ziegel:hl:... -->
      if (
        fromA < block.bodyEnd &&
        toA === block.bodyEnd &&
        block.bodyEnd > 0 &&
        doc.sliceString(block.bodyEnd - 1, block.bodyEnd) === '\n' &&
        !inserted.endsWith('\n')
      ) {
        return true;
      }
      // Prevent merging following line text onto <!-- /ziegel:hl:... --> or removing its trailing line at EOF
      if (
        fromA === block.end &&
        toA > block.end &&
        block.end < doc.length &&
        doc.sliceString(block.end, block.end + 1) === '\n' &&
        !inserted.startsWith('\n') &&
        !(
          inserted.length === 0 &&
          toA < doc.length &&
          doc.sliceString(toA, toA + 1) === '\n'
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function protectHighlightQuotes() {
  return EditorState.transactionFilter.of((transaction) => {
    if (
      !transaction.docChanged ||
      transaction.annotation(remoteNote) ||
      transaction.annotation(noteInternalEdit)
    )
      return transaction;
    const blocks = transaction.startState.field(noteState).blocks;
    if (!blocks.length) return transaction;
    let blocked = false;
    transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (
        !blocked &&
        isProtectedChange(
          transaction.startState.doc,
          blocks,
          fromA,
          toA,
          inserted.toString(),
        )
      ) {
        blocked = true;
      }
    });
    return blocked ? [] : transaction;
  });
}

function guardHighlightSelection() {
  return EditorState.transactionFilter.of((transaction) => {
    if (
      transaction.docChanged ||
      !transaction.selection ||
      !transaction.isUserEvent('select') ||
      transaction.isUserEvent('select.pointer') ||
      transaction.isUserEvent('select.search')
    ) {
      return transaction;
    }
    const { context, blocks } = transaction.startState.field(noteState);
    if (!context.livePreview || !blocks.length) return transaction;
    if (transaction.selection.ranges.length !== 1) {
      return transaction;
    }

    const doc = transaction.startState.doc;
    const layouts = highlightLayouts(doc, blocks);
    const oldRange = transaction.startState.selection.main;
    const newRange = transaction.selection.main;

    if (!newRange.empty) {
      // Clamp keyboard Shift-selections that start inside an active comment so they stay editable.
      const anchorLayout = layouts.find(
        (candidate) =>
          oldRange.anchor >= candidate.block.start &&
          oldRange.anchor <= candidate.block.end,
      );
      const active = anchorLayout
        ? activeCommentFor(transaction.startState, anchorLayout)
        : null;
      if (
        active &&
        oldRange.anchor >= active.from &&
        oldRange.anchor <= active.to &&
        (newRange.head < active.from || newRange.head > active.to)
      ) {
        const clampedHead = Math.max(
          active.from,
          Math.min(active.to, newRange.head),
        );
        if (
          clampedHead === oldRange.head &&
          newRange.anchor === oldRange.anchor
        ) {
          return [];
        }
        return {
          selection: EditorSelection.range(newRange.anchor, clampedHead),
          scrollIntoView: true,
          userEvent: 'select',
        };
      }
      return transaction;
    }

    const oldHead = oldRange.head;
    const newHead = newRange.head;
    if (newHead === oldHead) return transaction;

    const landed = layouts.find((candidate) =>
      isProtectedPos(transaction.startState, candidate, newHead),
    );
    if (!landed) return transaction;

    const direction: 1 | -1 = newHead > oldHead ? 1 : -1;
    const target = findEditableFromLine(
      doc,
      layouts,
      doc.lineAt(newHead).number,
      direction,
    );
    if (target === null) return [];
    return {
      selection: EditorSelection.cursor(target),
      scrollIntoView: true,
      userEvent: 'select',
    };
  });
}

function collapseEmptyHighlightOnLeave() {
  return EditorView.updateListener.of((update) => {
    if (!update.selectionSet || update.docChanged) return;
    const prevState = update.startState;
    const nextState = update.state;
    const { context, blocks } = nextState.field(noteState);
    if (!context.livePreview || !blocks.length) return;
    const prevBlocks = prevState.field(noteState).blocks;
    if (!prevBlocks.length) return;

    const changes: { from: number; to: number; insert: string }[] = [];
    for (const block of prevBlocks) {
      if (block.annotation.length > 0) continue;
      if (block.bodyEnd <= block.metaEnd + 1) continue;
      if (selectionTouchesRange(nextState, block.start, block.end)) continue;
      changes.push({
        from: block.metaEnd,
        to: block.bodyEnd,
        insert: '\n',
      });
    }
    if (!changes.length) return;
    const mappedSelection = nextState.selection.map(nextState.changes(changes));
    update.view.dispatch({
      changes,
      selection: mappedSelection,
      annotations: [
        noteInternalEdit.of(true),
        noteEphemeralEdit.of(true),
        Transaction.addToHistory.of(false),
      ],
    });
  });
}

const preserveNoteIdentity = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(remoteNote))
    return transaction;
  const { context, identity } = transaction.startState.field(noteState);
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

const bindTypedNoteLinks = EditorState.transactionFilter.of((transaction) => {
  if (
    !transaction.docChanged ||
    !(
      transaction.isUserEvent('input.type') ||
      transaction.isUserEvent('input.paste')
    )
  )
    return transaction;
  const index = transaction.startState.field(noteState).context.noteLinks;
  if (!index) return transaction;
  const inserted: { from: number; to: number }[] = [];
  transaction.changes.iterChangedRanges((_fromA, _toA, from, to) => {
    if (from < to) inserted.push({ from, to });
  });
  if (
    !inserted.some(({ from, to }) =>
      transaction.newDoc.sliceString(from, to).includes(']'),
    )
  )
    return transaction;
  const changes = findNoteLinks(transaction.newDoc.toString()).flatMap(
    ({ from, to, link }) => {
      if (
        link.id ||
        !inserted.some((range) => to > range.from && to <= range.to)
      )
        return [];
      const target = index.resolve(link);
      return target
        ? [{ from, to, insert: formatNoteLink(target, link.title) }]
        : [];
    },
  );
  return changes.length
    ? [transaction, { changes, sequential: true }]
    : transaction;
});

export const noteExtensions = [
  noteState,
  visibleNoteSearch,
  bindTypedNoteLinks,
  preserveNoteIdentity,
  autocompletion({ override: [complete], icons: false }),
  autoWrapSelection,
  protectHighlightQuotes(),
  guardHighlightSelection(),
  collapseEmptyHighlightOnLeave(),
  EditorView.domEventHandlers({
    beforeinput(_event, view) {
      const head = view.state.selection.main.head;
      const blocks = view.state.field(noteState).blocks;
      if (
        blocks.some(
          (block) =>
            (head >= block.start && head <= block.metaEnd) ||
            (head >= block.bodyEnd && head <= block.end),
        )
      ) {
        flashHighlightBlock(view, head);
      }
    },
    mousedown(event, view) {
      if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
      if (!(event.target instanceof Element)) return false;
      const { context } = view.state.field(noteState);

      const notePath = event.target.closest<HTMLElement>(
        '[data-note-edit-path]',
      )?.dataset.noteEditPath;
      if (notePath && context.openNote) {
        event.preventDefault();
        context.openNote(notePath);
        return true;
      }

      const ziegelEl = event.target.closest<HTMLElement>('[data-ziegel]');
      if (ziegelEl?.dataset.ziegel) {
        const link = parseZiegelLink(ziegelEl.dataset.ziegel);
        if (link) {
          event.preventDefault();
          context.jump(link.sourceId, link.page, link.highlightId, false);
          return true;
        }
      }

      const citeEl = event.target.closest<HTMLElement>('[data-citekey]');
      if (citeEl?.dataset.citekey) {
        const source = context.sources.find(
          (candidate) => candidate.citekey === citeEl.dataset.citekey,
        );
        if (source) {
          event.preventDefault();
          context.openReader(source.id, false);
          return true;
        }
      }

      const hrefEl = event.target.closest<HTMLElement>('[data-href]');
      if (hrefEl?.dataset.href && isSafeExternalUrl(hrefEl.dataset.href)) {
        event.preventDefault();
        context.openExternal(hrefEl.dataset.href);
        return true;
      }
      return false;
    },
    mouseup(event, view) {
      if (event.button !== 0) return false;
      const eventEl = event.target instanceof Element ? event.target : null;
      if (
        eventEl?.closest(
          '.note-block-actions, .page-link, .hl-add-note, .hl-cap-wrap, .hl-foot-wrap, .hl-cap, .hl-foot',
        )
      ) {
        return false;
      }
      const { state } = view;
      const { context, blocks } = state.field(noteState);
      if (!context.livePreview || !blocks.length) return false;
      if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
        return false;
      }

      const head = state.selection.main.head;
      const doc = state.doc;
      const layouts = highlightLayouts(doc, blocks);
      const layout = layouts.find((candidate) =>
        isProtectedPos(state, candidate, head),
      );
      if (!layout) return false;

      if (head <= layout.openLine.to) {
        const above = findEditableFromLine(
          doc,
          layouts,
          layout.openLine.number - 1,
          -1,
        );
        if (above !== null) {
          dispatchMoveOutOfHighlight(view, layout, above);
        } else {
          const collapses = emptyCommentCollapseChanges(blocks);
          const changes = [...collapses, { from: 0, to: 0, insert: '\n' }];
          view.dispatch({
            changes,
            selection: { anchor: 0 },
            annotations: noteInternalEdit.of(true),
            scrollIntoView: true,
          });
        }
        return false;
      }

      if (head >= layout.closeLine.from) {
        if (layout.comment && eventEl?.closest('.cm-line.hl-comment')) {
          view.dispatch({
            selection: { anchor: layout.comment.endLine.to },
            scrollIntoView: true,
          });
          return false;
        }
        const below = findEditableFromLine(
          doc,
          layouts,
          layout.closeLine.number + 1,
          1,
        );
        if (below !== null) {
          dispatchMoveOutOfHighlight(view, layout, below);
        } else {
          const collapses = emptyCommentCollapseChanges(blocks);
          const changes = [
            ...collapses,
            {
              from: layout.block.end,
              to: layout.block.end,
              insert: '\n',
            },
          ];
          const anchor = state.changes(changes).mapPos(layout.block.end, 1);
          view.dispatch({
            changes,
            selection: { anchor },
            annotations: noteInternalEdit.of(true),
            scrollIntoView: true,
          });
        }
        return false;
      }

      if (layout.comment && layout.block.annotation.length > 0) {
        view.dispatch({
          selection: { anchor: layout.comment.from },
          scrollIntoView: true,
        });
        return false;
      }

      const preferAbove =
        head <= layout.block.quoteEnd &&
        head - layout.block.bodyStart < layout.block.quoteEnd - head;
      const primary = preferAbove
        ? findEditableFromLine(doc, layouts, layout.openLine.number - 1, -1)
        : findEditableFromLine(doc, layouts, layout.closeLine.number + 1, 1);
      const fallback = preferAbove
        ? findEditableFromLine(doc, layouts, layout.closeLine.number + 1, 1)
        : findEditableFromLine(doc, layouts, layout.openLine.number - 1, -1);
      const target = primary ?? fallback;
      if (target !== null) {
        view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
      } else if (!preferAbove) {
        view.dispatch({
          changes: {
            from: layout.block.end,
            to: layout.block.end,
            insert: '\n',
          },
          selection: { anchor: layout.block.end + 1 },
          annotations: noteInternalEdit.of(true),
          scrollIntoView: true,
        });
      } else {
        view.dispatch({
          changes: { from: 0, to: 0, insert: '\n' },
          selection: { anchor: 0 },
          annotations: noteInternalEdit.of(true),
          scrollIntoView: true,
        });
      }
      return false;
    },
  }),
  hoverTooltip(
    (view, pos) => {
      const { context } = view.state.field(noteState);
      if (inCodeOrMath(view.state, pos)) return null;
      const line = view.state.doc.lineAt(pos);

      // Citation hover card
      const citation = Array.from(line.text.matchAll(citations)).find(
        (match) =>
          line.from + (match.index ?? 0) <= pos &&
          line.from + (match.index ?? 0) + match[0].length >= pos,
      );
      const source = context.sources.find(
        (candidate) => candidate.citekey === citation?.[1],
      );
      if (citation && source) {
        const start = line.from + (citation.index ?? 0);
        return {
          pos: start,
          end: start + citation[0].length,
          above: true,
          create() {
            const dom = document.createElement('div');
            dom.className = 'note-hover-card';
            const title = document.createElement('strong');
            title.textContent = source.title;
            const metadata = document.createElement('span');
            metadata.textContent = byline(source);
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Open reader';
            button.addEventListener('click', (event) =>
              context.openReader(source.id, event.metaKey || event.ctrlKey),
            );
            dom.append(title, metadata, button);
            return { dom };
          },
        };
      }

      // External link hover card
      let linkNode = syntaxTree(view.state).resolveInner(pos, 1);
      while (
        linkNode.parent &&
        linkNode.name !== 'Link' &&
        linkNode.name !== 'Autolink'
      ) {
        linkNode = linkNode.parent;
      }
      if (linkNode.name === 'Link' || linkNode.name === 'Autolink') {
        const urlNode = linkNode.getChild('URL');
        const url = urlNode
          ? view.state.sliceDoc(urlNode.from, urlNode.to).trim()
          : '';
        if (url && isSafeExternalUrl(url)) {
          const isMac =
            typeof navigator !== 'undefined' &&
            navigator.userAgent.includes('Macintosh');
          return {
            pos: linkNode.from,
            end: linkNode.to,
            above: true,
            create() {
              const dom = document.createElement('div');
              dom.className = 'note-hover-card note-link-card';
              const urlLabel = document.createElement('span');
              urlLabel.className = 'note-link-card-url';
              urlLabel.textContent = url;
              const actions = document.createElement('div');
              actions.className = 'note-link-card-actions';
              const button = document.createElement('button');
              button.type = 'button';
              button.textContent = 'Open link ↗';
              button.addEventListener('click', () => context.openExternal(url));
              const hint = document.createElement('span');
              hint.textContent = isMac ? '⌘+Click' : 'Ctrl+Click';
              actions.append(button, hint);
              dom.append(urlLabel, actions);
              return { dom };
            },
          };
        }
      }

      return null;
    },
    { hoverTime: 350 },
  ),
];
