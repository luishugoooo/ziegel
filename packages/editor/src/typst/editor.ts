import {
  acceptCompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  hasNextSnippetField,
} from '@codemirror/autocomplete';
import { historyKeymap, indentLess, indentMore } from '@codemirror/commands';
import { foldGutter, foldKeymap } from '@codemirror/language';
import { searchKeymap } from '@codemirror/search';
import {
  crosshairCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { type EditorOptions, mountEditor } from '../core/editor';
import { editorDefaultKeymap } from '../core/editor-tab';
import { typstExtensions, typstFormattingKeymap } from './typst-language';

const theme = EditorView.theme({
  '&': {
    height: '100%',
    background: 'var(--background)',
    color: 'var(--foreground)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: 'var(--editor-font-size,13px)',
    fontVariantLigatures: 'none',
    lineHeight: 'var(--editor-line-height,1.6)',
  },
  '.cm-content': {
    caretColor: 'var(--primary)',
    padding: 'var(--editor-content-padding,8px 0 24vh)',
  },
  '.cm-line': { paddingInline: '6px' },
  '.cm-gutters': {
    background: 'var(--background)',
    border: 0,
    color: 'color-mix(in oklab, var(--muted-foreground) 70%, transparent)',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '32px',
    paddingRight: '8px',
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLineGutter': {
    background: 'var(--ziegel-active-line)',
    color: 'var(--foreground)',
  },
  '.cm-foldGutter .cm-gutterElement': {
    paddingInline: '2px',
    color: 'var(--muted-foreground)',
    cursor: 'pointer',
  },
  '.cm-foldGutter .cm-gutterElement:hover': { color: 'var(--foreground)' },
  '.cm-foldPlaceholder': {
    background: 'var(--accent)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    color: 'var(--muted-foreground)',
    paddingInline: '4px',
  },
  '.cm-activeLine': { background: 'var(--ziegel-active-line)' },
});

export function createTypstEditor(options: EditorOptions) {
  return mountEditor(
    options,
    [
      EditorView.editorAttributes.of({ class: 'ziegel-typst' }),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      foldGutter(),
      closeBrackets(),
      options.nativeSelection
        ? []
        : [rectangularSelection(), crosshairCursor()],
      highlightActiveLine(),
      theme,
      typstExtensions,
    ],
    keymap.of([
      ...closeBracketsKeymap,
      { key: 'Tab', run: acceptCompletion },
      {
        key: 'Tab',
        run: indentMore,
        shift: (view) => hasNextSnippetField(view.state) || indentLess(view),
        preventDefault: true,
      },
      ...typstFormattingKeymap,
      ...editorDefaultKeymap,
      ...searchKeymap.filter(({ key }) => key !== 'Mod-f'),
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
    ]),
  );
}
