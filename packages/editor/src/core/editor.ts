import { history } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, search } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  type EditorViewConfig,
} from '@codemirror/view';

import { editorTheme } from './editor-theme';

export interface EditorOptions extends Omit<EditorViewConfig, 'state'> {
  /** Host shortcuts (e.g. citation menus) take priority over built-in bindings. */
  shortcuts?: Extension;
  nativeSelection?: boolean;
  keyboardShortcuts?: boolean;
  dragAndDrop?: boolean;
  bottomInset?: (view: EditorView) => number;
}

export function editorSearch(top = false) {
  return search({
    top,
    scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: 'center' }),
  });
}

export function mountEditor(
  options: EditorOptions,
  language: Extension,
  bindings: Extension,
  searchAtTop = false,
) {
  const {
    nativeSelection,
    keyboardShortcuts = true,
    dragAndDrop = true,
    bottomInset,
    shortcuts = [],
    extensions = [],
    ...config
  } = options;
  return new EditorView({
    ...config,
    extensions: [
      keyboardShortcuts ? shortcuts : [],
      history(),
      nativeSelection ? [] : drawSelection(),
      dragAndDrop
        ? dropCursor()
        : EditorView.domEventHandlers({
            dragstart(event) {
              event.preventDefault();
              return true;
            },
            drop(event) {
              event.preventDefault();
              return true;
            },
          }),
      EditorState.allowMultipleSelections.of(!nativeSelection),
      indentOnInput(),
      bracketMatching(),
      highlightSelectionMatches(),
      editorSearch(searchAtTop),
      EditorView.lineWrapping,
      language,
      editorTheme,
      bottomInset
        ? EditorView.scrollMargins.of((view) => ({ bottom: bottomInset(view) }))
        : [],
      keyboardShortcuts ? bindings : [],
      extensions,
    ],
  });
}
