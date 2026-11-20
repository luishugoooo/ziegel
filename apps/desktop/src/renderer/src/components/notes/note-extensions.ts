import {
  autocompletion,
  type CompletionContext,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import {
  Annotation,
  EditorState,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  WidgetType,
} from '@codemirror/view';
import { parseMapleLink, type SourceItem } from '@maple/shared';
import {
  byline,
  citations,
  highlightActions,
  highlightBlocks,
  highlightColors,
  pageLabel,
  pageLinks,
} from './note-markdown';

interface NoteContext {
  sources: SourceItem[];
  linkedSourceId?: string;
  jump: (sourceId: string, page: number, highlightId?: string) => void;
  openPdf: (sourceId: string) => void;
}

const configureNote = StateEffect.define<NoteContext>();
export const remoteNote = Annotation.define<boolean>();

class PageLink extends WidgetType {
  constructor(
    readonly label: string,
    readonly url: string,
    readonly jump: NoteContext['jump'],
    readonly orphan: boolean,
  ) {
    super();
  }

  eq(widget: PageLink) {
    return (
      widget.url === this.url &&
      widget.label === this.label &&
      widget.orphan === this.orphan &&
      widget.jump === this.jump
    );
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
    button.addEventListener('click', () => {
      const link = parseMapleLink(this.url);
      if (link) this.jump(link.sourceId, link.page, link.highlightId);
    });
    return button;
  }
}

class HighlightActions extends WidgetType {
  constructor(readonly id: string) {
    super();
  }

  eq(widget: HighlightActions) {
    return widget.id === this.id;
  }

  toDOM() {
    const wrapper = document.createElement('span');
    wrapper.className = 'note-block-widget';
    wrapper.innerHTML = highlightActions(this.id);
    return wrapper;
  }
}

function inCode(state: EditorState, position: number) {
  for (
    let node = syntaxTree(state).resolveInner(position, 1);
    node.parent;
    node = node.parent
  ) {
    if (/^(?:FencedCode|CodeBlock|InlineCode|CodeText)$/.test(node.name))
      return true;
  }
  return false;
}

function decorate(state: EditorState, context: NoteContext) {
  const doc = state.doc.toString();
  const colors = highlightColors(context.sources);
  const blocks = highlightBlocks(doc);
  const decorations = [];
  const atomic = [];
  for (const block of blocks) {
    const color = colors.get(block.id);
    if (color)
      decorations.push(
        Decoration.widget({ widget: new HighlightActions(block.id) }).range(
          block.bodyStart,
        ),
      );
    for (
      let number = state.doc.lineAt(block.start).number;
      number <= state.doc.lineAt(block.end).number;
      number++
    ) {
      const line = state.doc.line(number);
      decorations.push(
        Decoration.line({
          attributes: {
            class: `hl-block ${line.from < block.bodyStart || line.from >= block.bodyEnd ? 'hl-marker' : line.to <= block.quoteEnd ? 'hl-quote' : 'hl-comment'}`,
            ...(color ? { 'data-color': color } : { 'data-orphan': '' }),
          },
        }).range(line.from),
      );
    }
  }
  const active = new Set(
    state.selection.ranges.map(({ head }) => state.doc.lineAt(head).number),
  );
  for (const match of doc.matchAll(/^ {0,3}(#{1,6})[ \t]+.+$/gm)) {
    if (inCode(state, match.index)) continue;
    const line = state.doc.lineAt(match.index);
    decorations.push(
      Decoration.line({ class: `note-heading note-h${match[1].length}` }).range(
        line.from,
      ),
    );
    if (!active.has(line.number)) {
      const marker = /^ {0,3}#{1,6}[ \t]+/.exec(match[0]);
      if (marker)
        decorations.push(
          Decoration.replace({}).range(line.from, line.from + marker[0].length),
        );
    }
  }
  const links: { start: number; end: number }[] = [];
  let blockIndex = 0;
  for (const match of doc.matchAll(pageLinks)) {
    if (inCode(state, match.index)) continue;
    const url = match[1] ?? match[2];
    const link = parseMapleLink(url);
    if (!link) continue;
    const from = match.index;
    const to = from + match[0].length;
    while (blocks[blockIndex] && blocks[blockIndex].end < from) blockIndex++;
    const block = blocks[blockIndex];
    const orphan = block && block.start <= from && !colors.has(block.id);
    const widget = Decoration.replace({
      widget: new PageLink(
        pageLabel(link, context.sources, context.linkedSourceId),
        url,
        context.jump,
        Boolean(orphan),
      ),
    }).range(from, to);
    decorations.push(widget);
    atomic.push(widget);
    links.push({ start: from, end: to });
  }
  let linkIndex = 0;
  for (const match of doc.matchAll(citations)) {
    while (links[linkIndex] && links[linkIndex].end <= match.index) linkIndex++;
    if (
      inCode(state, match.index) ||
      (links[linkIndex] && links[linkIndex].start <= match.index)
    )
      continue;
    decorations.push(
      Decoration.mark({ class: 'note-citation' }).range(
        match.index,
        match.index + match[0].length,
      ),
    );
  }
  return {
    decorations: Decoration.set(decorations, true),
    atomic: Decoration.set(atomic, true),
    blocks,
  };
}

const noteState = StateField.define<{
  context: NoteContext;
  decorations: DecorationSet;
  atomic: DecorationSet;
  blocks: ReturnType<typeof highlightBlocks>;
}>({
  create: (state) => {
    const context: NoteContext = {
      sources: [],
      jump: () => {},
      openPdf: () => {},
    };
    return { context, ...decorate(state, context) };
  },
  update(value, transaction) {
    const context =
      transaction.effects.find((effect) => effect.is(configureNote))?.value ??
      value.context;
    return transaction.docChanged ||
      transaction.selection ||
      context !== value.context
      ? { context, ...decorate(transaction.state, context) }
      : value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
  ],
});

const slashCommands = [
  { label: 'Heading 2', apply: '## ' },
  { label: 'Heading 3', apply: '### ' },
  { label: 'Bullet list', apply: '- ' },
  { label: 'Quote', apply: '> ' },
  { label: 'Citation', apply: '@' },
  { label: 'Divider', apply: '---\n' },
];

function complete(context: CompletionContext) {
  const slash = context.matchBefore(/(?:^|\s)\/[a-zA-Z]*/);
  if (
    slash &&
    /^\s*\//.test(slash.text) &&
    /^(?:\s|>)*$/.test(
      context.state.doc
        .lineAt(context.pos)
        .text.slice(0, slash.from - context.state.doc.lineAt(context.pos).from),
    )
  ) {
    return {
      from: slash.from + slash.text.indexOf('/') + 1,
      options: slashCommands.map((command) => ({
        label: command.label,
        apply: (
          view: EditorView,
          _completion: unknown,
          from: number,
          to: number,
        ) => {
          view.dispatch({
            changes: { from: from - 1, to, insert: command.apply },
            selection: { anchor: from - 1 + command.apply.length },
            userEvent: 'input.complete',
          });
        },
      })),
    };
  }
  const cite = context.matchBefore(/@[\p{L}\p{N}_:.+/-]*/u);
  if (!cite || inCode(context.state, cite.from)) return null;
  return {
    from: cite.from + 1,
    options: context.state.field(noteState).context.sources.map((source) => ({
      label: source.citekey,
      detail: source.title,
      type: 'reference',
    })),
  };
}

export function refreshNotes(view: EditorView, context: NoteContext) {
  view.dispatch({ effects: configureNote.of(context) });
}

export const noteExtensions = [
  noteState,
  autocompletion({ override: [complete], icons: false }),
  protectHighlightQuotes(),
  EditorView.domEventHandlers({
    beforeinput(_event, view) {
      const head = view.state.selection.main.head;
      const blocks = view.state.field(noteState).blocks;
      if (
        !blocks.some((block) => head >= block.start && head <= block.quoteEnd)
      )
        return;
      const { node } = view.domAtPos(head);
      (node instanceof Element ? node : node.parentElement)
        ?.closest('.hl-block')
        ?.animate(
          [
            { borderLeftColor: 'var(--primary)' },
            { borderLeftColor: 'var(--hl)' },
          ],
          {
            duration: window.matchMedia('(prefers-reduced-motion: reduce)')
              .matches
              ? 0
              : 300,
          },
        );
    },
  }),
  hoverTooltip(
    (view, pos) => {
      const { context } = view.state.field(noteState);
      const line = view.state.doc.lineAt(pos);
      if (inCode(view.state, pos)) return null;
      const citation = Array.from(line.text.matchAll(citations)).find(
        (match) =>
          line.from + match.index <= pos &&
          line.from + match.index + match[0].length >= pos,
      );
      const source = context.sources.find(
        (candidate) => candidate.citekey === citation?.[1],
      );
      if (!citation || !source) return null;
      return {
        pos: line.from + citation.index,
        end: line.from + citation.index + citation[0].length,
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
          button.textContent = 'Open PDF';
          button.addEventListener('click', () => context.openPdf(source.id));
          dom.append(title, metadata, button);
          return { dom };
        },
      };
    },
    { hoverTime: 400 },
  ),
];

function protectHighlightQuotes() {
  return EditorState.transactionFilter.of((transaction) => {
    if (!transaction.docChanged || transaction.annotation(remoteNote))
      return transaction;
    const blocks = transaction.startState.field(noteState).blocks;
    let blocked = false;
    transaction.changes.iterChangedRanges((from, to) => {
      if (
        blocks.some(
          (block) =>
            (from <= block.quoteEnd && to > block.start) ||
            (from === to && from >= block.start && from <= block.quoteEnd) ||
            (from < block.end && to > block.bodyEnd) ||
            (from === to && from >= block.bodyEnd && from < block.end),
        )
      )
        blocked = true;
    });
    return blocked ? [] : transaction;
  });
}
