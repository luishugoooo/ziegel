import { EditorState } from '@codemirror/state';
import type { SourceItem } from '@ziegel/shared';
import {
  formatNoteLink,
  inLiteralMarkdown,
  noteLinkQuery,
} from '../../../../shared/note-links';
import { noteMarkdown } from '../../../../shared/note-math-syntax';
import { formatApaCitation } from '../citations/apa';
import {
  formatMarkdownCitation,
  markdownCitationContext,
} from '../citations/markdown-citations';
import { rankSources } from '../typst/typst-language';
import type { NoteContext } from './note-context';
import {
  matchingNoteOptions,
  noteLinkCompletionEnd,
} from './note-links-citations';

interface Suggestion {
  title: string;
  detail: string;
  insert: string;
}

export function commentSuggestions(
  value: string,
  caret: number,
  notes: NoteContext['noteOptions'],
  sources: SourceItem[],
) {
  const before = value.slice(0, caret);
  const lineStart = before.lastIndexOf('\n') + 1;
  const line = before.slice(lineStart);
  const wiki = noteLinkQuery(line);
  if (wiki) {
    const from = lineStart + wiki.from;
    if (
      value[from - 1] === '!' ||
      inLiteralMarkdown(noteMarkdown.language.parser.parse(value), from)
    )
      return;
    return {
      label: 'Note suggestions',
      from,
      to: noteLinkCompletionEnd(value, caret),
      options: matchingNoteOptions(notes, wiki.query)
        .slice(0, 50)
        .map(({ note, detail }) => ({
          title: note.title,
          detail,
          insert: formatNoteLink(note),
        })),
    };
  }
  if (!line.includes('@')) return;
  const state = EditorState.create({
    doc: value,
    selection: { anchor: caret },
    extensions: noteMarkdown,
  });
  const cite = markdownCitationContext(state);
  if (!cite || cite.inGroup || cite.locator) return;
  return {
    label: 'Source suggestions',
    from: cite.quoteFrom,
    to: cite.quoteTo,
    options: rankSources(sources, cite.query)
      .slice(0, 50)
      .map((source) => ({
        title: source.title,
        detail: `${formatApaCitation(source, 'intext')} · @${source.citekey}`,
        insert: formatMarkdownCitation(source.citekey, 'parenthetical'),
      })),
  };
}

let nextListId = 0;

export function commentLinkCompletion(
  input: HTMLTextAreaElement,
  getOptions: () => NoteContext['noteOptions'],
  getSources: () => SourceItem[],
) {
  const list = document.createElement('div');
  list.id = `note-comment-links-${++nextListId}`;
  list.className = 'note-comment-completions';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);

  let current: ReturnType<typeof commentSuggestions>;
  let selected = 0;
  let composing = false;
  let previous:
    | {
        value: string;
        caret: number;
        notes: NoteContext['noteOptions'];
        sources: SourceItem[];
      }
    | undefined;

  function close() {
    list.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }

  function select(index: number) {
    list.children[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    const option = list.children[selected];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
  }

  function insert(option: Suggestion) {
    if (!current || list.hidden) return;
    input.setRangeText(option.insert, current.from, current.to, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function update() {
    const { value, selectionStart: caret } = input;
    if (
      input.hidden ||
      input.readOnly ||
      input !== document.activeElement ||
      caret !== input.selectionEnd ||
      composing
    ) {
      previous = undefined;
      close();
      return;
    }
    const notes = getOptions();
    const sources = getSources();
    if (
      previous?.value === value &&
      previous.caret === caret &&
      previous.notes === notes &&
      previous.sources === sources
    )
      return;
    previous = { value, caret, notes, sources };
    current = commentSuggestions(value, caret, notes, sources);
    if (!current?.options.length) {
      close();
      return;
    }
    list.setAttribute('aria-label', current.label);
    list.replaceChildren(
      ...current.options.map((suggestion, index) => {
        const option = document.createElement('div');
        option.id = `${list.id}-${index}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.textContent = suggestion.title;
        if (suggestion.detail) {
          const label = document.createElement('span');
          label.textContent = suggestion.detail;
          option.append(label);
        }
        option.addEventListener('click', () => insert(suggestion));
        return option;
      }),
    );
    list.hidden = false;
    list.scrollTop = 0;
    select(0);
  }

  list.addEventListener('mousedown', (event) => {
    if (event.button === 0 && event.target !== list) event.preventDefault();
  });
  input.addEventListener('focus', update);
  input.addEventListener('blur', () => {
    previous = undefined;
    close();
  });
  input.addEventListener('input', update);
  input.addEventListener('selectionchange', update);
  input.addEventListener('compositionstart', () => {
    composing = true;
    update();
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    update();
  });
  input.addEventListener('keydown', (event) => {
    if (
      !current ||
      list.hidden ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        select(
          (selected + direction + current.options.length) %
            current.options.length,
        );
        list.children[selected].scrollIntoView({ block: 'nearest' });
        break;
      }
      case 'Enter':
      case 'Tab':
        insert(current.options[selected]);
        break;
      case 'Escape':
        close();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  return { list, update };
}
