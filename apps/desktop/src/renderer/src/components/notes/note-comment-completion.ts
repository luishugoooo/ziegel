import type { NoteSummary } from '@ziegel/shared';
import {
  formatNoteLink,
  inLiteralMarkdown,
  noteLinkQuery,
} from '../../../../shared/note-links';
import { noteMarkdown } from '../../../../shared/note-math-syntax';
import type { NoteContext } from './note-context';
import {
  matchingNoteOptions,
  noteLinkCompletionEnd,
} from './note-links-citations';

let nextListId = 0;

export function commentLinkCompletion(
  input: HTMLTextAreaElement,
  getOptions: () => NoteContext['noteOptions'],
) {
  const list = document.createElement('div');
  list.id = `note-comment-links-${++nextListId}`;
  list.className = 'note-comment-completions';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Note suggestions');
  list.hidden = true;
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);

  let current:
    | { from: number; query: string; options: NoteContext['noteOptions'] }
    | undefined;
  let selected = 0;
  let composing = false;
  let matches: ReturnType<typeof matchingNoteOptions> = [];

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

  function insert(note: NoteSummary) {
    if (!current || list.hidden) return;
    const end = noteLinkCompletionEnd(input.value, input.selectionStart);
    input.setRangeText(formatNoteLink(note), current.from, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function update() {
    const { value, selectionStart: caret } = input;
    const before = value.slice(0, caret);
    const lineStart = before.lastIndexOf('\n') + 1;
    const wiki = noteLinkQuery(before.slice(lineStart));
    if (
      !wiki ||
      input.hidden ||
      input.readOnly ||
      input !== document.activeElement ||
      caret !== input.selectionEnd ||
      composing
    ) {
      current = undefined;
      close();
      return;
    }

    const from = lineStart + wiki.from;
    const options = getOptions();
    if (
      current?.from === from &&
      current.query === wiki.query &&
      current.options === options
    )
      return;
    current = { from, query: wiki.query, options };
    if (
      value[from - 1] === '!' ||
      inLiteralMarkdown(noteMarkdown.language.parser.parse(value), from)
    ) {
      close();
      return;
    }

    matches = matchingNoteOptions(options, wiki.query).slice(0, 50);
    if (!matches.length) {
      close();
      return;
    }
    list.replaceChildren(
      ...matches.map(({ note, detail }, index) => {
        const option = document.createElement('div');
        option.id = `${list.id}-${index}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.textContent = note.title;
        if (detail) {
          const label = document.createElement('span');
          label.textContent = detail;
          option.append(label);
        }
        option.addEventListener('click', () => insert(note));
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
    current = undefined;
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
        select((selected + direction + matches.length) % matches.length);
        list.children[selected].scrollIntoView({ block: 'nearest' });
        break;
      }
      case 'Enter':
      case 'Tab':
        insert(matches[selected].note);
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
