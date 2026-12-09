import {
  autocompletion,
  type Completion,
  type CompletionContext,
  pickedCompletion,
  startCompletion,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, hoverTooltip, WidgetType } from '@codemirror/view';
import { parseZiegelUrl } from '@ziegel/shared';
import {
  findNoteLinks,
  formatNoteLink,
  inLiteralMarkdown,
  noteLinkQuery,
  noteTitleKey,
  parseNoteLink,
} from '../../../../shared/note-links';
import {
  displayMathNode,
  inlineMathNode,
} from '../../../../shared/note-math-syntax';
import { isMac } from '../../lib/platform';
import { type NoteContext, noteContext } from './note-context';
import { byline, citations, getSourceLookups } from './note-markdown';
import { insertSimpleTable } from './note-table-widget';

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
        );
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

export function isSafeExternalUrl(url: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(url.trim());
}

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
    detail: '2×2',
    apply: (view, _completion, from, to) => {
      insertSimpleTable(view, from - 1, to);
    },
  },
  { label: 'Divider', detail: '---', apply: insertSnippet('---\n') },
  { label: 'Citation', detail: '@', apply: insertSnippet('@', 1, true) },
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
  const sources = context.state.field(noteContext).sources;
  const options: Completion[] = [];
  for (const source of sources) {
    if (query) {
      const haystack = [source.citekey, source.title, byline(source)]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    options.push({
      label: source.citekey,
      detail: [byline(source), source.title].filter(Boolean).join(' · '),
      type: 'reference',
      apply: source.citekey,
    });
    if (options.length >= 50) break;
  }

  return {
    from: cite.from + 1,
    filter: false,
    options,
  };
}

const bindTypedNoteLinks = EditorState.transactionFilter.of((transaction) => {
  if (
    !transaction.docChanged ||
    !(
      transaction.isUserEvent('input.type') ||
      transaction.isUserEvent('input.paste')
    )
  )
    return transaction;
  const index = transaction.startState.field(noteContext).noteLinks;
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
        transaction.newDoc.sliceString(Math.max(0, from - 1), from) === '!' ||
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

export const noteLinksAndCitations = [
  bindTypedNoteLinks,
  autocompletion({ override: [complete], icons: false }),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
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
          context.jump(link.sourceId, link.page, link.highlightId, false);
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
  }),
  hoverTooltip(
    (view, pos) => {
      const context = view.state.field(noteContext);
      if (inCodeOrMath(view.state, pos)) return null;
      const line = view.state.doc.lineAt(pos);

      // Citation hover card
      const citation = Array.from(line.text.matchAll(citations)).find(
        (match) =>
          line.from + (match.index ?? 0) <= pos &&
          line.from + (match.index ?? 0) + match[0].length >= pos,
      );
      const source = citation?.[1]
        ? getSourceLookups(context.sources).byCitekey.get(citation[1])
        : undefined;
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
