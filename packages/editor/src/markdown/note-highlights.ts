import type { EditorState } from '@codemirror/state';
import { type EditorView, WidgetType } from '@codemirror/view';
import {
  highlightColors as colors,
  formatHighlightBlock,
  type SourceHighlight,
  scanHighlightEmbeds,
} from '@ziegel/shared';

import { fitTextarea } from '../core/textarea';
import { annotationParts, type CommentPart } from './comment-references';
import { highlightMime } from './highlight-transfer';
import { commentLinkCompletion } from './note-comment-completion';
import { type NoteContext, noteContext } from './note-context';
import { CitationWidget, NoteLinkWidget } from './note-links-citations';
import { getSourceLookups } from './note-markdown';

interface HighlightCard {
  update(widget: HighlightCardWidget): void;
  destroy(): void;
}

export interface HighlightCommentSessionOptions {
  initial: string;
  debounceMs?: number;
  getDraft: () => string;
  setDraft: (value: string) => void;
  isFocused: () => boolean;
  canSave: () => boolean;
  persist: (value: string) => Promise<void>;
  onError: () => void;
}

export function createHighlightCommentSession(
  options: HighlightCommentSessionOptions,
) {
  const debounceMs = options.debounceMs ?? 600;
  let persisted = options.initial;
  let beforeEdit = options.initial;
  let lastSaved = options.initial;
  let saving: string | undefined;
  let resave = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!options.canSave()) return;
    if (saving !== undefined) {
      resave = true;
      return;
    }
    const value = options.getDraft().trim();
    if (value === lastSaved) return;
    saving = value;
    resave = false;
    void options
      .persist(value)
      .then(
        () => {
          lastSaved = value;
          persisted = value;
        },
        () => {
          options.onError();
        },
      )
      .finally(() => {
        saving = undefined;
        if (resave) {
          resave = false;
          flush();
        }
      });
  }

  return {
    begin() {
      beforeEdit = options.getDraft();
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      options.setDraft(beforeEdit);
      flush();
    },
    onInput() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, debounceMs);
    },
    flush,
    onExternalUpdate(nextValue: string) {
      // An incoming edit supersedes the original draft, but our own autosave
      // echo must not move the point that Escape restores.
      if (nextValue !== persisted && nextValue !== saving)
        beforeEdit = nextValue;
      if (saving !== undefined || timer !== undefined || resave) {
        persisted = nextValue;
        if (saving === undefined) lastSaved = nextValue;
        return;
      }
      const draft = options.getDraft();
      const unmodified = options.isFocused()
        ? draft === persisted
        : draft.trim() === persisted;
      if (unmodified && nextValue !== persisted) {
        options.setDraft(nextValue);
      }
      persisted = nextValue;
      lastSaved = nextValue;
    },
    destroy() {
      flush();
    },
  };
}

const cards = new WeakMap<HTMLElement, HighlightCard>();
const MAX_MEASURED_CARD_HEIGHTS = 256;
const measuredCardHeights = new Map<string, number>();

function rememberCardHeight(id: string, height: number) {
  if (height <= 0) return;
  measuredCardHeights.delete(id);
  measuredCardHeights.set(id, height);
  if (measuredCardHeights.size > MAX_MEASURED_CARD_HEIGHTS) {
    const oldest = measuredCardHeights.keys().next();
    if (!oldest.done) measuredCardHeights.delete(oldest.value);
  }
}

// A note edit rebuilds block decorations. Reuse resolved references until the
// source or note index changes and the editor receives a new context.
const commentPreviews = new WeakMap<
  NoteContext,
  WeakMap<SourceHighlight, CommentPart[]>
>();

function highlightPreview(
  highlight: SourceHighlight | undefined,
  context: NoteContext,
) {
  if (!highlight?.annotation) return [];
  let cache = commentPreviews.get(context);
  if (!cache) {
    cache = new WeakMap();
    commentPreviews.set(context, cache);
  }
  let parts = cache.get(highlight);
  if (!parts) {
    parts = commentPreview(highlight.annotation, context);
    cache.set(highlight, parts);
  }
  return parts;
}

function commentPreview(text: string, context: NoteContext) {
  if (!text.includes('[[') && !text.includes('@')) return [];
  const parts = annotationParts(
    text,
    context.noteLinks,
    getSourceLookups(context.sources).byCitekey,
  );
  return parts.some((part) => part.note || part.source) ? parts : [];
}

function sameHighlightDisplay(
  a: SourceHighlight | undefined,
  b: SourceHighlight | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.sourceId === b.sourceId &&
    a.color === b.color &&
    a.text === b.text &&
    (a.annotation ?? '') === (b.annotation ?? '')
  );
}

export class HighlightCardWidget extends WidgetType {
  readonly parts: CommentPart[];

  constructor(
    readonly id: string,
    readonly highlight: SourceHighlight | undefined,
    readonly label: string,
    readonly readOnly: boolean,
    context: NoteContext,
  ) {
    super();
    this.canEdit =
      !readOnly &&
      !!highlight &&
      !!context.highlights &&
      (context.highlights.canEdit?.(highlight) ?? true);
    this.canCopy = !!context.copyHighlight;
    this.parts = highlightPreview(highlight, context);
  }

  readonly canEdit: boolean;
  readonly canCopy: boolean;
  override get estimatedHeight(): number {
    return measuredCardHeights.get(this.id) ?? -1;
  }

  eq(other: HighlightCardWidget) {
    return (
      this.id === other.id &&
      this.label === other.label &&
      this.readOnly === other.readOnly &&
      this.canEdit === other.canEdit &&
      this.canCopy === other.canCopy &&
      this.parts.length === other.parts.length &&
      this.parts.every((part, i) => {
        const b = other.parts[i];
        return (
          part.text === b.text &&
          part.note?.path === b.note?.path &&
          part.source?.id === b.source?.id &&
          part.source?.page === b.source?.page &&
          part.source?.title === b.source?.title
        );
      }) &&
      sameHighlightDisplay(this.highlight, other.highlight)
    );
  }

  ignoreEvent() {
    return true;
  }

  updateDOM(dom: HTMLElement, _view: EditorView, previous: this) {
    const card = cards.get(dom);
    if (!card || previous.id !== this.id) return false;
    card.update(this);
    rememberCardHeight(this.id, dom.offsetHeight);
    return true;
  }

  destroy(dom: HTMLElement) {
    rememberCardHeight(this.id, dom.offsetHeight);
    cards.get(dom)?.destroy();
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
    annotation.placeholder = 'Add a comment…';
    annotation.rows = 1;
    const annotationPreview = document.createElement('div');
    annotationPreview.className = 'note-highlight-comment';
    const missing = document.createElement('span');
    missing.textContent = 'Highlight unavailable';
    const options = document.createElement('details');
    options.className = 'note-highlight-options';
    const summary = document.createElement('summary');
    summary.textContent = '⋯';
    summary.setAttribute('aria-label', 'Highlight options');
    const menu = document.createElement('div');
    options.append(summary, menu);
    const closeMenu = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return;
      } else if (
        event.target instanceof Node &&
        options.contains(event.target)
      ) {
        return;
      }
      options.open = false;
    };
    const syncMenuDismiss = () => {
      if (options.open) {
        window.addEventListener('pointerdown', closeMenu, true);
        window.addEventListener('keydown', closeMenu, true);
      } else {
        window.removeEventListener('pointerdown', closeMenu, true);
        window.removeEventListener('keydown', closeMenu, true);
      }
    };
    options.addEventListener('toggle', syncMenuDismiss);

    let widget: HighlightCardWidget = this;
    const getContext = () => view.state.field(noteContext);
    const getLatestHighlight = () =>
      highlightIndex(getContext().sources).get(widget.id) ?? widget.highlight;
    const completion = commentLinkCompletion(
      annotation,
      () => getContext().noteOptions,
      () => getContext().sources,
    );
    const comment = document.createElement('div');
    comment.className = 'note-highlight-comment-edit';
    comment.append(annotationPreview, annotation, completion.list);
    dom.append(options, missing, quote, ' ', link, comment);

    let lastHeight = 0;
    let displayed: CommentPart[] = [];
    let lastColor: string | undefined;
    let lastQuote: string | undefined;
    let lastLabel: string | undefined;

    function measureIfResized() {
      fitTextarea(annotation);
      const height = dom.offsetHeight;
      if (height === lastHeight) return;
      lastHeight = height;
      rememberCardHeight(widget.id, height);
      view.requestMeasure();
    }

    function renderAnnotation(editing = annotation === document.activeElement) {
      const text = annotation.value;
      comment.hidden = !widget.highlight || (!text && !widget.canEdit);
      const context = getContext();
      displayed =
        editing || comment.hidden
          ? []
          : text === widget.highlight?.annotation
            ? widget.parts
            : commentPreview(text, context);
      annotationPreview.hidden = !displayed.length;
      annotation.hidden = !widget.canEdit && !!displayed.length;
      comment.classList.toggle('has-preview', !!displayed.length);
      if (displayed.length) {
        annotationPreview.replaceChildren(
          ...displayed.map((part) => {
            if (part.source)
              return new CitationWidget(
                {
                  label: part.text,
                  sourceId: part.source.id,
                  page: part.source.page,
                  title: part.source.title,
                },
                context.jump,
                context.openReader,
              ).toDOM();
            if (part.note)
              return new NoteLinkWidget(part.text, part.note.path).toDOM();
            return document.createTextNode(part.text);
          }),
        );
      }
      measureIfResized();
    }

    // Keep references clickable, but place the caret in the original text
    // when a writer clicks anywhere else in the formatted comment.
    annotationPreview.addEventListener('click', (event) => {
      if (
        event.button !== 0 ||
        !widget.canEdit ||
        (event.target instanceof Element && event.target.closest('button'))
      )
        return;
      event.preventDefault();
      const doc = annotation.ownerDocument;
      const position = doc.caretPositionFromPoint?.(
        event.clientX,
        event.clientY,
      );
      const range =
        !position && doc.caretRangeFromPoint?.(event.clientX, event.clientY);
      const caret =
        position ||
        (range && {
          offsetNode: range.startContainer,
          offset: range.startOffset,
        });
      const index = caret
        ? Array.from(annotationPreview.childNodes).indexOf(
            caret.offsetNode as ChildNode,
          )
        : -1;
      const pos =
        caret && index >= 0
          ? displayed[index].from + caret.offset
          : annotation.value.length;
      annotation.focus({ preventScroll: true });
      annotation.setSelectionRange(pos, pos);
    });

    const session = createHighlightCommentSession({
      initial: this.highlight?.annotation ?? '',
      getDraft: () => annotation.value,
      setDraft: (value) => {
        annotation.value = value;
      },
      isFocused: () => annotation === document.activeElement,
      canSave: () => Boolean(getLatestHighlight() && widget.canEdit),
      persist: async (value) => {
        const highlight = getLatestHighlight();
        if (!highlight) return;
        await getContext().highlights?.update(
          highlight.sourceId,
          highlight.id,
          { annotation: value },
        );
      },
      onError: () => {
        getContext().onNotify?.(
          'Could not save the highlight comment.',
          'error',
        );
      },
    });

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
        const highlight = getLatestHighlight();
        if (highlight)
          void getContext()
            .highlights?.update(highlight.sourceId, highlight.id, { color })
            .catch(() =>
              getContext().onNotify?.(
                'Could not update the highlight color.',
                'error',
              ),
            );
      });
      button.className = 'hl-dot';
      button.style.setProperty('--dot', `var(--hl-${color})`);
      button.setAttribute('aria-label', `Change color to ${color}`);
      return button;
    });
    swatches.append(...colorButtons);
    const unlink = action('Unlink highlight', () => {
      const highlight = getLatestHighlight();
      if (highlight)
        removeEmbed(
          formatHighlightBlock({
            ...highlight,
            annotation: annotation.value,
          }),
        );
    });
    const remove = action('Remove embed', () => removeEmbed());
    const deleteHighlight = action('Delete highlight everywhere', () => {
      const highlight = getLatestHighlight();
      if (!highlight) return;
      void (async () => {
        const flush = getContext().flush;
        if (flush && !(await flush())) return;
        await getContext().highlights?.delete(highlight.sourceId, highlight.id);
      })().catch(() =>
        getContext().onNotify?.('Could not delete the highlight.', 'error'),
      );
    });
    deleteHighlight.classList.add('is-danger');
    const copy = action('Copy highlight', async () => {
      const highlight = getLatestHighlight();
      if (!highlight) return;
      const { copyHighlight, onNotify } = getContext();
      try {
        if (await copyHighlight?.(highlight)) return;
      } catch {
        // A host may reject when clipboard access is unavailable.
      }
      onNotify?.('Could not copy the highlight.', 'error');
    });
    const sepAfterSwatches = document.createElement('div');
    sepAfterSwatches.className = 'note-highlight-menu-sep';
    sepAfterSwatches.setAttribute('role', 'separator');
    const sepBeforeDelete = document.createElement('div');
    sepBeforeDelete.className = 'note-highlight-menu-sep';
    sepBeforeDelete.setAttribute('role', 'separator');
    menu.append(
      swatches,
      sepAfterSwatches,
      copy,
      unlink,
      remove,
      sepBeforeDelete,
      deleteHighlight,
    );

    // The first render runs before CodeMirror attaches the card. Measure
    // again once it has a width and whenever a reflow changes wrapping.
    let lastWidth = 0;
    const observer = CSS.supports('field-sizing', 'content')
      ? undefined
      : new ResizeObserver(([entry]) => {
          const width = entry.contentRect.width;
          if (width === lastWidth) return;
          lastWidth = width;
          measureIfResized();
        });
    observer?.observe(dom);
    const card: HighlightCard = {
      destroy() {
        options.open = false;
        syncMenuDismiss();
        observer?.disconnect();
        session.destroy();
      },
      update(next) {
        widget = next;
        const highlight = next.highlight;
        const value = highlight?.annotation ?? '';
        session.onExternalUpdate(value);
        dom.classList.toggle('note-highlight-missing', !highlight);
        const nextColor = highlight ? `var(--hl-${highlight.color})` : '';
        if (nextColor !== lastColor) {
          lastColor = nextColor;
          dom.style.setProperty('--hl', nextColor);
        }
        options.hidden = next.readOnly;
        copy.hidden = !highlight || !next.canCopy;
        swatches.hidden = deleteHighlight.hidden = !highlight || !next.canEdit;
        sepAfterSwatches.hidden = swatches.hidden;
        sepBeforeDelete.hidden = deleteHighlight.hidden;
        unlink.hidden = !highlight;
        colorButtons.forEach((button, index) => {
          const active = colors[index] === highlight?.color;
          button.toggleAttribute('data-active', active);
          button.setAttribute('aria-pressed', String(active));
        });
        missing.hidden = Boolean(highlight);
        const nextQuote = highlight?.text ?? '';
        if (nextQuote !== lastQuote) {
          lastQuote = nextQuote;
          quote.textContent = nextQuote;
        }
        quote.hidden = !nextQuote.trim();
        if (next.label !== lastLabel) {
          lastLabel = next.label;
          link.textContent = next.label;
        }
        link.hidden = !highlight;
        annotation.readOnly = !next.canEdit;
        renderAnnotation();
        completion.update();
      },
    };
    annotation.value = this.highlight?.annotation ?? '';
    link.addEventListener('click', (event) => {
      const highlight = getLatestHighlight();
      if (!highlight) return;
      const page =
        highlight.anchor.kind === 'pdf' ? highlight.anchor.page : undefined;
      getContext().jump(
        highlight.sourceId,
        page,
        highlight.id,
        event.metaKey || event.ctrlKey,
      );
    });
    annotation.addEventListener('focus', () => {
      session.begin();
      renderAnnotation(true);
    });
    annotation.addEventListener('blur', () => {
      session.flush();
      renderAnnotation(false);
    });
    annotation.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        event.key === 'Escape' ||
        (event.key === 'Enter' && !event.shiftKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape') session.cancel();
        annotation.blur();
        view.focus();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        session.flush();
      }
    });
    annotation.addEventListener('input', () => {
      session.onInput();
      measureIfResized();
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
  clipboard?: DataTransfer,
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
  if (expanded) {
    clipboard?.setData(highlightMime, slices.join(state.lineBreak));
    return partsByRange.join(state.lineBreak);
  }
}
