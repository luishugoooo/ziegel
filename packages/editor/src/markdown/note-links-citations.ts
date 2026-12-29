import {
  autocompletion,
  type Completion,
  type CompletionContext,
  pickedCompletion,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import {
  EditorView,
  hoverTooltip,
  ViewPlugin,
  WidgetType,
} from '@codemirror/view';
import { parseZiegelUrl } from '@ziegel/shared';
import {
  type RenderedCitationEntry,
  resolveCitationEntries,
  resolveLocatorPage,
} from '../citations/apa';
import {
  applyMarkdownCitationChoice,
  findMarkdownCitations,
  inNonCitationMarkdown,
  markdownCitationContext,
} from '../citations/markdown-citations';
import { rankSources } from '../citations/ranking';
import { isMac } from '../core/platform';
import { isSafeExternalUrl } from '../core/url';
import { type NoteContext, noteContext, previewOptions } from './note-context';
import { byline, getSourceLookups } from './note-markdown';
import { canInsertTable, insertSimpleTable } from './note-table-widget';
import {
  findNoteLinks,
  formatNoteLink,
  inLiteralMarkdown,
  noteLinkQuery,
  noteTitleKey,
  parseNoteLink,
} from './syntax/note-links';
import { displayMathNode, inlineMathNode } from './syntax/note-math-syntax';

export function visibleNoteLinks(state: EditorState, from: number, to: number) {
  const tree = syntaxTree(state);
  return [
    ...state.sliceDoc(from, to).matchAll(/\[\[([^[\]\r\n]+)\]\]/g),
  ].flatMap((match) => {
    const start = from + match.index;
    const link = parseNoteLink(match[0]);
    if (!link || inLiteralMarkdown(tree, start)) return [];
    let escapeStart = start;
    while (
      escapeStart > from &&
      state.sliceDoc(escapeStart - 1, escapeStart) === '\\'
    )
      escapeStart--;
    if (
      (start - escapeStart) % 2 ||
      state.sliceDoc(Math.max(0, start - 1), start) === '!'
    )
      return [];
    return [{ from: start, to: start + match[0].length, link }];
  });
}

export class PageLinkWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly url: string,
    readonly jump: NoteContext['jump'],
  ) {
    super();
  }

  eq(widget: PageLinkWidget) {
    return (
      widget.url === this.url &&
      widget.label === this.label &&
      widget.jump === this.jump
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-link';
    button.textContent = this.label;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const link = parseZiegelUrl(this.url);
      if (link)
        this.jump(
          link.sourceId,
          link.page,
          link.highlightId,
          event.metaKey || event.ctrlKey,
          link.attachmentSha256,
        );
    });
    return button;
  }
}

export { type RenderedCitationEntry, resolveCitationEntries };

export class CitationParenWidget extends WidgetType {
  constructor(readonly glyph: '(' | ')') {
    super();
  }

  eq(widget: CitationParenWidget) {
    return widget.glyph === this.glyph;
  }

  toDOM() {
    const span = document.createElement('span');
    span.className = 'note-citation-group';
    span.textContent = this.glyph;
    return span;
  }
}

export class CitationWidget extends WidgetType {
  constructor(
    readonly entry: RenderedCitationEntry,
    readonly jump: NoteContext['jump'],
    readonly openReader: NoteContext['openReader'],
  ) {
    super();
  }

  eq(widget: CitationWidget) {
    return (
      widget.jump === this.jump &&
      widget.openReader === this.openReader &&
      widget.entry.sourceId === this.entry.sourceId &&
      widget.entry.label === this.entry.label &&
      widget.entry.page === this.entry.page &&
      widget.entry.title === this.entry.title
    );
  }

  ignoreEvent(event: Event) {
    return event.type === 'mousedown' || event.type === 'click';
  }

  toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'note-citation';
    button.dataset.source = this.entry.sourceId;
    if (this.entry.page !== undefined) {
      button.dataset.page = String(this.entry.page);
    }
    if (this.entry.title) button.title = this.entry.title;
    button.textContent = this.entry.label;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const inCurrentPane = event.metaKey || event.ctrlKey;
      if (this.entry.page !== undefined) {
        this.jump(
          this.entry.sourceId,
          this.entry.page,
          undefined,
          inCurrentPane,
        );
      } else {
        this.openReader(this.entry.sourceId, inCurrentPane);
      }
    });
    return button;
  }
}

export class NoteLinkWidget extends WidgetType {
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

export function inCodeOrMath(state: EditorState, position: number) {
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

interface SlashCommand {
  available?: (state: EditorState) => boolean;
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
  userEvent = 'input.complete',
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
      userEvent,
    });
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
    available: canInsertTable,
    detail: '2×2',
    apply: (view, _completion, from, to) => {
      insertSimpleTable(view, from - 1, to);
    },
  },
  { label: 'Divider', detail: '---', apply: insertSnippet('---\n') },
  {
    label: 'Citation',
    detail: '@',
    apply: insertSnippet('@', 1, 'input.type'),
  },
];

export function matchingNoteOptions(
  options: NoteContext['noteOptions'],
  query: string,
) {
  const key = noteTitleKey(query);
  return (options ?? []).filter(
    ({ note, detail }) =>
      noteTitleKey(note.title).includes(key) ||
      noteTitleKey(detail).includes(key),
  );
}

export function noteLinkCompletionEnd(text: string, position: number) {
  const closing = /^[^[\]\r\n]*\]\]/.exec(text.slice(position));
  return position + (closing?.[0].length ?? 0);
}

function complete(context: CompletionContext) {
  const line = context.state.doc.lineAt(context.pos);
  const wiki = noteLinkQuery(context.state.sliceDoc(line.from, context.pos));
  if (wiki) {
    const open = line.from + wiki.from;
    if (
      context.state.readOnly ||
      context.state.sliceDoc(Math.max(line.from, open - 1), open) === '!' ||
      inLiteralMarkdown(syntaxTree(context.state), open)
    )
      return null;
    const options = matchingNoteOptions(
      context.state.field(noteContext).noteOptions,
      wiki.query,
    );
    return {
      from: open + 2,
      filter: false,
      options: options.map(({ note, detail }) => ({
        label: note.title,
        detail,
        apply(
          view: EditorView,
          completion: Completion,
          from: number,
          to: number,
        ) {
          const line = view.state.doc.lineAt(to);
          const insert = formatNoteLink(note);
          view.dispatch({
            changes: {
              from: from - 2,
              to: line.from + noteLinkCompletionEnd(line.text, to - line.from),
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
  if (context.state.facet(previewOptions).cell) {
    const cite = markdownCitationContext(context.state);
    if (!cite) return null;
    return {
      from: cite.from,
      filter: false,
      options: rankSources(context.state.field(noteContext).sources, cite.query)
        .slice(0, 50)
        .map((source) => ({
          label: `@${source.citekey}`,
          detail: source.title,
          apply(view: EditorView, completion: Completion) {
            const current = markdownCitationContext(view.state);
            if (!current) return;
            const changes = applyMarkdownCitationChoice(
              current,
              source.citekey,
              'parenthetical',
            );
            if (changes)
              view.dispatch({
                changes,
                selection: { anchor: changes.from + changes.insert.length },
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
      options: slashCommands
        .filter((command) => command.available?.(context.state) !== false)
        .map((command) => ({
          label: command.label,
          detail: command.detail,
          apply: command.apply,
        })),
    };
  }

  return null;
}

const LITERAL_CONTAINERS = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'HTMLBlock',
  'CommentBlock',
  'Comment',
  'HTMLTag',
  'Link',
  'Image',
  'URL',
  'Autolink',
  'LinkReference',
  'NoteInlineMath',
  'NoteDisplayMath',
]);

const bindTypedNoteLinks = EditorState.transactionFilter.of((transaction) => {
  if (
    !transaction.docChanged ||
    transaction.isUserEvent('input.type.compose') ||
    !(
      transaction.isUserEvent('input.type') ||
      transaction.isUserEvent('input.paste')
    )
  )
    return transaction;
  const index = transaction.startState.field(noteContext).noteLinks;
  if (!index) return transaction;
  const inserted: { fromA: number; toA: number; from: number; to: number }[] =
    [];
  transaction.changes.iterChangedRanges((fromA, toA, from, to) => {
    if (from < to) inserted.push({ fromA, toA, from, to });
  });
  if (
    !inserted.some(({ from, to }) =>
      transaction.newDoc.sliceString(from, to).includes(']'),
    )
  )
    return transaction;
  const startTree = syntaxTree(transaction.startState);
  const rawRanges: { from: number; to: number }[] = [];
  for (const range of inserted) {
    let from = transaction.newDoc.lineAt(range.from).from;
    let to = transaction.newDoc.lineAt(range.to).to;
    // Expand to any enclosing literal Markdown container from startState so
    // links typed inside existing HTML comments, fences, or multi-line links
    // stay literal while valid links pasted before or replacing code still bind.
    const origFrom = range.fromA;
    const origTo = range.toA;
    let node: ReturnType<typeof startTree.resolveInner> | null =
      startTree.resolveInner(origFrom, -1);
    while (node) {
      if (LITERAL_CONTAINERS.has(node.name) && node.from < origFrom) {
        const mappedFrom = transaction.changes.mapPos(node.from, -1);
        const mappedTo = transaction.changes.mapPos(node.to, 1);
        from = Math.min(from, transaction.newDoc.lineAt(mappedFrom).from);
        if (node.to > origTo) {
          to = Math.max(to, transaction.newDoc.lineAt(mappedTo).to);
        }
      }
      node = node.parent;
    }
    rawRanges.push({ from, to });
  }
  rawRanges.sort((a, b) => a.from - b.from || a.to - b.to);
  const lineRanges: { from: number; to: number }[] = [];
  for (const range of rawRanges) {
    const prev = lineRanges[lineRanges.length - 1];
    if (prev && range.from <= prev.to + 1) {
      prev.to = Math.max(prev.to, range.to);
    } else {
      lineRanges.push({ from: range.from, to: range.to });
    }
  }
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const { from: sliceFrom, to: sliceTo } of lineRanges) {
    const slice = transaction.newDoc.sliceString(sliceFrom, sliceTo);
    if (!slice.includes('[[')) continue;
    for (const match of findNoteLinks(slice)) {
      const from = sliceFrom + match.from;
      const to = sliceFrom + match.to;
      if (
        match.link.id ||
        transaction.newDoc.sliceString(Math.max(0, from - 1), from) === '!' ||
        !inserted.some((range) => to > range.from && to <= range.to)
      )
        continue;
      const target = index.resolve(match.link);
      if (target) {
        changes.push({
          from,
          to,
          insert: formatNoteLink(target, match.link.title),
        });
      }
    }
  }
  return changes.length
    ? [transaction, { changes, sequential: true }]
    : transaction;
});

function handleClick(event: MouseEvent, context: NoteContext) {
  if (!(event.target instanceof Element)) return;
  const target = event.target.closest<HTMLElement>(
    'button[data-ziegel], button[data-source], [data-external], [data-note-path]',
  );
  if (!target) return;
  event.preventDefault();
  const inCurrentPane = event.metaKey || event.ctrlKey;
  if (target.dataset.notePath) {
    context.openNote?.(target.dataset.notePath);
  } else if (target.dataset.ziegel) {
    const link = parseZiegelUrl(target.dataset.ziegel);
    if (link)
      context.jump(
        link.sourceId,
        link.page,
        link.highlightId,
        inCurrentPane,
        link.attachmentSha256,
      );
  } else if (target.dataset.source) {
    const page = target.dataset.page ? Number(target.dataset.page) : undefined;
    if (page !== undefined && Number.isSafeInteger(page) && page > 0) {
      context.jump(target.dataset.source, page, undefined, inCurrentPane);
    } else {
      context.openReader(target.dataset.source, inCurrentPane);
    }
  } else if (target instanceof HTMLAnchorElement) {
    if (isSafeExternalUrl(target.href)) context.openExternal(target.href);
  }
}

// WidgetType.ignoreEvent deliberately keeps widget clicks out of CM's input
// handlers. Delegate links at the editor root and detach on view teardown.
const linkClicks = ViewPlugin.define((view) => {
  const click = (event: MouseEvent) => {
    // An active table cell is a nested editor with its own link handler.
    if (
      event.target instanceof Element &&
      event.target.closest('.cm-editor') === view.dom
    )
      handleClick(event, view.state.field(noteContext));
  };
  view.dom.addEventListener('click', click);
  return {
    destroy() {
      view.dom.removeEventListener('click', click);
    },
  };
});
export function opensExternalOnClick(state: EditorState) {
  return (
    state.readOnly ||
    (state.facet(previewOptions).openLinksOnClick === true &&
      state.field(noteContext).livePreview)
  );
}

export function noteLinksAndCitations(
  hoverCards: boolean,
  keyboardShortcuts: boolean,
) {
  return [
    linkClicks,
    bindTypedNoteLinks,
    autocompletion({
      override: [complete],
      icons: false,
      defaultKeymap: keyboardShortcuts,
    }),
    EditorView.domEventHandlers({
      click(event, view) {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          !(event.target instanceof Element)
        )
          return false;
        const context = view.state.field(noteContext);
        if (!opensExternalOnClick(view.state)) return false;
        const href =
          event.target.closest<HTMLElement>('[data-href]')?.dataset.href;
        if (!href || !isSafeExternalUrl(href)) return false;
        event.preventDefault();
        context.openExternal(href);
        return true;
      },
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey) || event.button !== 0)
          return false;
        if (!(event.target instanceof Element)) return false;
        const context = view.state.field(noteContext);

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
          const link = parseZiegelUrl(ziegelEl.dataset.ziegel);
          if (link) {
            event.preventDefault();
            context.jump(
              link.sourceId,
              link.page,
              link.highlightId,
              false,
              link.attachmentSha256,
            );
            return true;
          }
        }

        const citeEl = event.target.closest<HTMLElement>('[data-citekey]');
        if (citeEl?.dataset.citekey) {
          const source = getSourceLookups(context.sources).byCitekey.get(
            citeEl.dataset.citekey,
          );
          if (source) {
            event.preventDefault();
            const page = citeEl.dataset.page
              ? Number(citeEl.dataset.page)
              : undefined;
            if (page !== undefined && Number.isSafeInteger(page) && page > 0) {
              context.jump(source.id, page, undefined, false);
            } else {
              context.openReader(source.id, false);
            }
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
    }),
    !hoverCards
      ? []
      : hoverTooltip(
          (view, pos) => {
            const context = view.state.field(noteContext);
            if (inCodeOrMath(view.state, pos)) return null;
            const line = view.state.doc.lineAt(pos);

            // Citation hover card
            const byCitekey = getSourceLookups(context.sources).byCitekey;
            const parsedCitation = findMarkdownCitations(
              line.text,
              line.from,
              byCitekey,
            ).find(
              (match) =>
                match.from <= pos &&
                match.to >= pos &&
                !inNonCitationMarkdown(view.state, match.from),
            );
            const hoveredItem =
              parsedCitation?.items.find(
                (item) =>
                  item.from <= pos &&
                  item.to >= pos &&
                  byCitekey.has(item.citekey),
              ) ??
              (parsedCitation?.items.length === 1
                ? parsedCitation.items.find((item) =>
                    byCitekey.has(item.citekey),
                  )
                : undefined);
            const source = hoveredItem
              ? byCitekey.get(hoveredItem.citekey)
              : undefined;
            if (parsedCitation && hoveredItem && source) {
              const primary = source.attachments[0];
              const labels =
                primary?.kind === 'pdf'
                  ? context.pageLabels?.get(primary.sha256)
                  : undefined;
              const page = resolveLocatorPage(hoveredItem.locator, labels);
              const locator = hoveredItem.locator;
              return {
                pos:
                  parsedCitation.items.length === 1
                    ? parsedCitation.from
                    : hoveredItem.from,
                end:
                  parsedCitation.items.length === 1
                    ? parsedCitation.to
                    : hoveredItem.to,
                create() {
                  const dom = document.createElement('div');
                  dom.className = 'note-hover-card';
                  const title = document.createElement('strong');
                  title.textContent = source.title;
                  const metadata = document.createElement('span');
                  metadata.textContent = byline(source).replace(
                    / · ([^·]+)$/,
                    '\u00a0·\u00a0$1',
                  );
                  const button = document.createElement('button');
                  button.type = 'button';
                  button.textContent =
                    page !== undefined && locator
                      ? `Open ${locator}`
                      : 'Open reader';
                  button.addEventListener('click', (event) => {
                    const inCurrentPane = event.metaKey || event.ctrlKey;
                    if (page !== undefined) {
                      context.jump(source.id, page, undefined, inCurrentPane);
                    } else {
                      context.openReader(source.id, inCurrentPane);
                    }
                  });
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
                return {
                  pos: linkNode.from,
                  end: linkNode.to,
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
                    button.addEventListener('click', () =>
                      context.openExternal(url),
                    );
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
}
