import {
  getSearchQuery,
  SearchQuery,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import { EditorState, Text } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin } from '@codemirror/view';
import { noteBlocks } from './note-blocks';
import { HighlightCardWidget } from './note-highlights';
import { type ParsedTableCell, parseMarkdownTable } from './note-markdown';
import { TableWidget } from './note-table-widget';

const tables = new WeakMap<TableWidget, ParsedTableCell[][]>();
function tableRows(widget: TableWidget) {
  let rows = tables.get(widget);
  if (!rows) {
    const parsed = parseMarkdownTable(widget.source);
    rows = parsed ? [parsed.headers, ...parsed.rows] : [];
    tables.set(widget, rows);
  }
  return rows;
}

function visibleSearchMatch(
  _match: string,
  state: EditorState,
  from: number,
  to: number,
) {
  let visible = true;
  state
    .field(noteBlocks)
    .decorations.between(from, to, (start, end, decoration) => {
      if (from < end && (from === to ? from >= start : to > start)) {
        const widget = decoration.spec.widget;
        visible = false;
        if (widget instanceof TableWidget) {
          const line =
            state.doc.lineAt(from).number - state.doc.lineAt(start).number;
          // The delimiter line has no rendered cell.
          const row =
            line === 1 ? undefined : tableRows(widget)[line ? line - 1 : 0];
          visible =
            row?.some(
              (cell) => from >= start + cell.from && to <= start + cell.to,
            ) ?? false;
        }
        return false;
      }
    });
  return visible;
}

// Keep CodeMirror's search panel and commands, but filter each new query
// against the source ranges replaced by the current note decorations.
export const visibleNoteSearch = EditorState.transactionExtender.of(
  (transaction) => {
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
  },
);

const cardCache = new WeakMap<
  SearchQuery,
  { ranges: object; matches: Map<number, number> }
>();

// A card contributes a navigation stop, never an editable search result.
// Replace and Select All continue to operate only on real document ranges.
function matchingCards(state: EditorState) {
  const query = getSearchQuery(state);
  const { ranges } = state.field(noteBlocks);
  const cached = cardCache.get(query);
  if (cached?.ranges === ranges) return cached.matches;
  const matches = new Map<number, number>();
  if (!query.valid) return matches;
  const plain = new SearchQuery({ ...query, test: undefined });
  for (const { from, to, value } of ranges) {
    const widget = value.spec.widget;
    if (!(widget instanceof HighlightCardWidget) || !widget.highlight) continue;
    const comment = widget.parts.length
      ? widget.parts.map((p) => p.text).join('')
      : widget.highlight.annotation;
    const content = [widget.highlight.text, comment].filter(Boolean).join('\n');
    if (!plain.getCursor(Text.of(content.split('\n'))).next().done)
      matches.set(from, to);
  }
  cardCache.set(query, { ranges, matches });
  return matches;
}

function findWithCards(view: EditorView, backwards = false) {
  const { state } = view;
  const cards = matchingCards(state);
  if (!cards.size) return false;
  const selection = state.selection.main;
  let match: { from: number; to: number } | undefined;
  let wrap: typeof match;
  const consider = (from: number, to: number, card = false) => {
    if (!wrap || (backwards ? from > wrap.from : from < wrap.from))
      wrap = { from, to };
    const eligible = backwards
      ? card
        ? to < selection.from
        : to <= selection.from
      : from >= selection.to;
    if (
      eligible &&
      (!match || (backwards ? from > match.from : from < match.from))
    )
      match = { from, to };
  };
  for (const [from, to] of cards) consider(from, to, true);
  const cursor = getSearchQuery(state).getCursor(state);
  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    consider(result.value.from, result.value.to);
    if (!backwards && match && result.value.from >= match.from) break;
  }
  match ??= wrap;
  if (!match) return false;
  const card = cards.has(match.from);
  const anchor = card ? match.to : match.from;
  view.dispatch({
    selection: { anchor, head: card ? anchor : match.to },
    effects: [
      EditorView.scrollIntoView(match.from, { y: 'center' }),
      EditorView.announce.of(
        card ? 'Matching highlight' : state.sliceDoc(match.from, match.to),
      ),
    ],
    userEvent: 'select.search',
  });
  return true;
}

const widgetMatches = ViewPlugin.fromClass(
  class {
    private marked = new Set<HTMLElement>();
    constructor(private view: EditorView) {
      // CodeMirror's stock panel invokes its own commands directly for these
      // three controls. Keep the rest of its query and replacement UI intact.
      view.dom.addEventListener('keydown', this.navigate, true);
      view.dom.addEventListener('click', this.navigate, true);
    }
    navigate = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('.cm-search'))
        return;
      const key = event instanceof KeyboardEvent;
      if (
        key
          ? event.key !== 'Enter' ||
            event.isComposing ||
            !target.matches('input[name=search]')
          : !target.matches('button[name=next],button[name=prev]')
      )
        return;
      if (
        !findWithCards(
          this.view,
          key ? event.shiftKey : target.matches('[name=prev]'),
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      this.view.dom
        .querySelector<HTMLInputElement>('.cm-search input[name=search]')
        ?.select();
    };
    paint(view: EditorView) {
      for (const element of this.marked)
        element.classList.remove('cm-searchMatch', 'cm-searchMatch-selected');
      this.marked.clear();
      const { state } = view;
      if (!searchPanelOpen(state)) return;
      const query = getSearchQuery(state);
      if (!query.valid) return;
      const cards = matchingCards(state);
      const selection = state.selection.main;
      const mark = (element: HTMLElement, selected: boolean) => {
        this.marked.add(element);
        element.classList.add('cm-searchMatch');
        if (selected) element.classList.add('cm-searchMatch-selected');
      };
      for (const dom of view.contentDOM.querySelectorAll<HTMLElement>(
        '.note-highlight-card,.note-table-widget',
      )) {
        const start = view.posAtDOM(dom);
        const end = cards.get(start);
        if (end !== undefined)
          mark(dom, selection.empty && selection.head === end);
        if (!dom.classList.contains('note-table-widget')) continue;
        const widget = state
          .field(noteBlocks)
          .ranges.find((range) => range.from === start)?.value.spec.widget;
        if (!(widget instanceof TableWidget)) continue;
        const rows = tableRows(widget);
        const plain = new SearchQuery({ ...query, test: undefined });
        for (const cell of dom.querySelectorAll<HTMLElement>(
          'th[data-row],td[data-row]',
        )) {
          const range =
            rows[Number(cell.dataset.row)]?.[Number(cell.dataset.col)];
          if (!range) continue;
          const from = start + range.from,
            to = start + range.to;
          if (!plain.getCursor(state, from, to).next().done)
            mark(
              cell,
              selection.from >= from && selection.to <= to && !selection.empty,
            );
        }
      }
    }
    destroy() {
      this.view.dom.removeEventListener('keydown', this.navigate, true);
      this.view.dom.removeEventListener('click', this.navigate, true);
    }
  },
);

export const widgetSearch = [
  widgetMatches,
  EditorView.updateListener.of(({ view, state, startState }) => {
    if (searchPanelOpen(state) || searchPanelOpen(startState))
      view.plugin(widgetMatches)?.paint(view);
  }),
  keymap.of(
    ['F3', 'Mod-g'].map((key) => ({
      key,
      scope: 'editor search-panel',
      run: (view: EditorView) => findWithCards(view),
      shift: (view: EditorView) => findWithCards(view, true),
    })),
  ),
];
