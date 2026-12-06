import type { EditorState } from '@codemirror/state';
import { type EditorView, WidgetType } from '@codemirror/view';
import {
  formatHighlightBlock,
  type SourceHighlight,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { colors } from '../pdf/pdf-model';
import type { NoteContext } from './note-context';

interface HighlightCard {
  update(widget: HighlightCardWidget): void;
  save(): void;
}

const cards = new WeakMap<HTMLElement, HighlightCard>();

export class HighlightCardWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly highlight: SourceHighlight | undefined,
    readonly label: string,
    readonly jump: NoteContext['jump'],
    readonly notify: NoteContext['onNotify'],
    readonly readOnly: boolean,
    readonly flush: NoteContext['flush'],
  ) {
    super();
  }

  eq(other: HighlightCardWidget) {
    return (
      this.id === other.id &&
      this.highlight === other.highlight &&
      this.label === other.label &&
      this.jump === other.jump &&
      this.notify === other.notify &&
      this.readOnly === other.readOnly &&
      this.flush === other.flush
    );
  }

  ignoreEvent() {
    return true;
  }

  updateDOM(dom: HTMLElement, _view: EditorView, previous: this) {
    const card = cards.get(dom);
    if (!card || previous.id !== this.id) return false;
    card.update(this);
    return true;
  }

  destroy(dom: HTMLElement) {
    cards.get(dom)?.save();
    cards.delete(dom);
  }

  toDOM(view: EditorView) {
    const dom = document.createElement('div');
    dom.className = 'note-highlight-card';
    dom.dataset.highlightId = this.id;
    const quote = document.createElement('blockquote');
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'page-link';
    const annotation = document.createElement('textarea');
    annotation.setAttribute('aria-label', 'Highlight comment');
    annotation.placeholder = 'Add a comment';
    annotation.rows = 1;
    const missing = document.createElement('span');
    missing.textContent = 'Highlight unavailable';
    const options = document.createElement('details');
    options.className = 'note-highlight-options';
    const summary = document.createElement('summary');
    summary.textContent = '⋯';
    summary.setAttribute('aria-label', 'Highlight options');
    const menu = document.createElement('div');
    options.append(summary, menu);
    dom.append(options, missing, quote, link, annotation);

    let widget: HighlightCardWidget = this;
    let persisted = this.highlight?.annotation ?? '';
    let submitted = persisted;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function save() {
      clearTimeout(timer);
      const highlight = widget.highlight;
      const value = annotation.value.trim();
      if (!highlight || widget.readOnly || value === submitted) return;
      submitted = value;
      void window.ziegel.highlights
        .update(highlight.sourceId, highlight.id, { annotation: value })
        .catch(() => {
          if (submitted === value) submitted = persisted;
          widget.notify?.('Could not save the highlight comment.', 'error');
        });
    }

    function action(label: string, run: () => void) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        options.open = false;
        if (!widget.readOnly) run();
      });
      return button;
    }

    function removeEmbed(text = '') {
      const position = view.posAtDOM(dom);
      const embed = scanHighlightEmbeds(view.state.doc.toString()).find(
        ({ start, end, id }) =>
          id === widget.id && start <= position && position <= end,
      );
      if (!embed) return;
      view.dispatch({
        changes: { from: embed.start, to: embed.end, insert: text },
        userEvent: 'input',
      });
    }

    const swatches = document.createElement('div');
    swatches.className = 'note-highlight-swatches';
    const colorButtons = colors.map((color) => {
      const button = action('', () => {
        const highlight = widget.highlight;
        if (highlight)
          void window.ziegel.highlights
            .update(highlight.sourceId, highlight.id, { color })
            .catch(() =>
              widget.notify?.('Could not update the highlight color.', 'error'),
            );
      });
      button.className = 'hl-dot';
      button.style.setProperty('--dot', `var(--hl-${color})`);
      button.setAttribute('aria-label', `Change color to ${color}`);
      return button;
    });
    swatches.append(...colorButtons);
    const unlink = action('Unlink highlight', () => {
      if (widget.highlight)
        removeEmbed(
          formatHighlightBlock({
            ...widget.highlight,
            annotation: annotation.value,
          }),
        );
    });
    const remove = action('Remove embed', () => removeEmbed());
    const deleteHighlight = action('Delete highlight', () => {
      const highlight = widget.highlight;
      if (!highlight) return;
      void (async () => {
        if (widget.flush && !(await widget.flush())) return;
        await window.ziegel.highlights.delete(highlight.sourceId, highlight.id);
      })().catch(() =>
        widget.notify?.('Could not delete the highlight.', 'error'),
      );
    });
    menu.append(swatches, unlink, remove, deleteHighlight);

    const card: HighlightCard = {
      save,
      update(next) {
        widget = next;
        const highlight = next.highlight;
        const value = highlight?.annotation ?? '';
        if (annotation.value.trim() === persisted && value !== persisted)
          annotation.value = value;
        if (annotation.value.trim() === value) submitted = value;
        persisted = value;
        dom.classList.toggle('note-highlight-missing', !highlight);
        dom.style.setProperty(
          '--hl',
          highlight ? `var(--hl-${highlight.color})` : '',
        );
        options.hidden = next.readOnly;
        swatches.hidden = unlink.hidden = deleteHighlight.hidden = !highlight;
        colorButtons.forEach((button, index) => {
          const active = colors[index] === highlight?.color;
          button.toggleAttribute('data-active', active);
          button.setAttribute('aria-pressed', String(active));
        });
        missing.hidden = Boolean(highlight);
        quote.textContent = highlight?.text ?? '';
        quote.hidden = !highlight?.text.trim();
        link.textContent = next.label;
        link.hidden = !highlight;
        annotation.readOnly = next.readOnly;
        annotation.hidden = !highlight || (next.readOnly && !annotation.value);
      },
    };
    annotation.value = persisted;
    link.addEventListener('click', (event) => {
      const highlight = widget.highlight;
      if (!highlight) return;
      const page =
        highlight.anchor.kind === 'pdf' ? highlight.anchor.page : undefined;
      widget.jump(
        highlight.sourceId,
        page,
        highlight.id,
        event.metaKey || event.ctrlKey,
      );
    });
    annotation.addEventListener('change', save);
    annotation.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        save();
      }
    });
    annotation.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(save, 600);
      view.requestMeasure();
    });
    card.update(this);
    cards.set(dom, card);
    return dom;
  }
}

const highlightIndexCache = new WeakMap<
  readonly { highlights: SourceHighlight[] }[],
  Map<string, SourceHighlight>
>();

export function highlightIndex(sources: NoteContext['sources']) {
  const cached = highlightIndexCache.get(sources);
  if (cached) return cached;
  const map = new Map<string, SourceHighlight>();
  for (const { highlights } of sources) {
    for (const highlight of highlights) {
      map.set(highlight.id, highlight);
    }
  }
  highlightIndexCache.set(sources, map);
  return map;
}

export function copyHighlightEmbeds(
  state: EditorState,
  embeds: readonly { start: number; end: number; id: string }[],
  sources: NoteContext['sources'],
) {
  if (!embeds.length) return;
  const selections = state.selection.ranges.filter((range) => !range.empty);
  const ranges = selections.length
    ? selections
    : state.selection.ranges
        .map(({ head }) => state.doc.lineAt(head))
        .filter(
          (line, index, lines) =>
            index === 0 || lines[index - 1].number !== line.number,
        );
  const slices = ranges.map(({ from, to }) => state.sliceDoc(from, to));
  if (!slices.some((slice) => slice.includes('![[hl:'))) return;

  const highlights = highlightIndex(sources);
  let expanded = false;
  const partsByRange = ranges.map(({ from, to }, index) => {
    let start = 0;
    const parts: string[] = [];
    for (const embed of embeds) {
      if (embed.start < from) continue;
      if (embed.end > to) break;
      const highlight = highlights.get(embed.id);
      if (!highlight) continue;
      expanded = true;
      parts.push(
        slices[index].slice(start, embed.start - from),
        formatHighlightBlock(highlight),
      );
      start = embed.end - from;
    }
    return parts.join('') + slices[index].slice(start);
  });
  if (expanded) return partsByRange.join(state.lineBreak);
}
