import { acceptCompletion, completionKeymap } from '@codemirror/autocomplete';
import { historyKeymap } from '@codemirror/commands';
import { markdownKeymap, pasteURLAsLink } from '@codemirror/lang-markdown';
import { searchKeymap } from '@codemirror/search';
import { EditorView, keymap } from '@codemirror/view';
import { type EditorOptions, mountEditor } from '../core/editor';
import { editorDefaultKeymap } from '../core/editor-tab';
import {
  type MarkdownPreviewOptions,
  type NoteContext,
  noteContext,
} from './note-context';
import { continueArrowList, noteFormattingKeymap } from './note-formatting';
import { markdownPreview } from './note-live-preview';
import { noteMarkdown } from './syntax/note-math-syntax';

const editingKeys = [
  { key: 'Enter', run: continueArrowList },
  ...markdownKeymap,
];

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--foreground)',
    background: 'var(--background)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--ziegel-note-font, var(--font-serif, Georgia, serif))',
    fontSize: 'var(--editor-font-size,15px)',
    lineHeight: 'var(--editor-line-height,1.65)',
    overflow: 'auto',
    // A left gutter shifts CodeMirror's cursor and selection layers away from the text.
    scrollbarGutter: 'stable',
  },
  '.cm-content': {
    width: '100%',
    maxWidth: '72ch',
    margin: '0 auto',
    padding: 'var(--editor-content-padding, 32px clamp(16px, 6%, 40px) 40vh)',
    caretColor: 'var(--primary)',
  },
  '.cm-line': {
    paddingInline: '0',
  },
});

export interface MarkdownEditorOptions extends EditorOptions {
  preview?: MarkdownPreviewOptions;
  context?: NoteContext;
}
export function createMarkdownEditor({
  preview,
  context,
  ...options
}: MarkdownEditorOptions) {
  return mountEditor(
    options,
    [
      noteMarkdown,
      pasteURLAsLink,
      theme,
      // Preserve list continuation and markup-aware Backspace without desktop shortcuts.
      options.keyboardShortcuts === false ? keymap.of(editingKeys) : [],
      markdownPreview(preview, options.keyboardShortcuts),
      context ? noteContext.init(() => context) : [],
    ],
    keymap.of([
      ...completionKeymap,
      { key: 'Tab', run: acceptCompletion },
      ...noteFormattingKeymap,
      ...editingKeys,
      ...searchKeymap.filter((binding) => binding.key !== 'Mod-f'),
      ...historyKeymap,
      ...editorDefaultKeymap,
    ]),
    true,
  );
}
