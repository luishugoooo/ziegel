import { acceptCompletion, completionStatus } from '@codemirror/autocomplete';
import { insertNewline, selectAll, standardKeymap } from '@codemirror/commands';
import { EditorView, keymap } from '@codemirror/view';
import { noteContext, previewOptions } from './note-context';
import { noteFormattingKeymap } from './note-formatting';
import { markdownPreview } from './note-live-preview';
import { noteMarkdown } from './syntax/note-math-syntax';

export function mountTableCell(
  parent: EditorView,
  element: HTMLElement,
  doc: string,
  label: string,
  commit: () => void,
  leave: () => void,
  navigate: (event: KeyboardEvent) => void,
) {
  const options = parent.state.facet(previewOptions);
  const cell = new EditorView({
    parent: element,
    doc,
    extensions: [
      noteMarkdown,
      noteContext.init(() => ({
        ...parent.state.field(noteContext),
        activeCitationFrom: undefined,
      })),
      markdownPreview({
        renderMath: options.renderMath,
        cell: true,
        tables: 'source',
        images: false,
        highlightEmbeds: false,
        highlightTransfer: false,
        taskCheckboxes: false,
        hoverCards: false,
        openLinksOnClick: options.openLinksOnClick,
      }),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        'aria-label': label,
        class: 'note-table-cell-input',
        spellcheck: 'false',
      }),
      keymap.of([
        { key: 'Mod-a', run: selectAll },
        // Keep the cell selection current before the next key checks whether
        // to cross a cell boundary, even before a native selectionchange.
        ...standardKeymap.filter(
          ({ key }) =>
            key === 'Home' || key === 'End' || key?.startsWith('Arrow'),
        ),
        ...noteFormattingKeymap.filter(
          (binding) => !binding.key?.includes('Tab'),
        ),
        { key: 'Shift-Enter', run: insertNewline },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) commit();
        if (update.docChanged || update.selectionSet)
          options.onTableEditor?.(update.view);
      }),
    ],
  });
  cell.dom.classList.add('note-table-editor');
  cell.contentDOM.addEventListener(
    'keydown',
    (event) => {
      if (
        completionStatus(cell.state) === 'active' &&
        ['Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'Escape'].includes(event.key)
      ) {
        if (event.key !== 'Tab') return;
        if (acceptCompletion(cell)) {
          event.preventDefault();
          return;
        }
      }
      navigate(event);
    },
    true,
  );
  cell.contentDOM.onblur = leave;
  cell.dom.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) event.stopPropagation();
  });
  options.onTableEditor?.(cell);
  return cell;
}
export function disposeTableCell(parent: EditorView, cell: EditorView) {
  cell.contentDOM.onblur = null;
  cell.destroy();
  cell.dom.remove();
  parent.state.facet(previewOptions).onTableEditor?.(null);
}
