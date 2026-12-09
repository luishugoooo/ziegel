import { defaultKeymap, toggleTabFocusMode } from '@codemirror/commands';
import {
  type EditorView,
  type KeyBinding,
  type PluginValue,
  ViewPlugin,
} from '@codemirror/view';

/**
 * Matches plain `Tab` and `Shift+Tab` while leaving `Ctrl+Tab` (workbench tab
 * cycling), `Alt+Tab`, `Meta+Tab`, and active IME composition untouched.
 */
export function isPlainTabEvent(
  event: Pick<
    KeyboardEvent,
    'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing'
  >,
): boolean {
  return (
    event.key === 'Tab' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing
  );
}

/**
 * CodeMirror's `defaultKeymap` minus `toggleTabFocusMode` (`Ctrl-m` /
 * `Shift-Alt-m`), so Tab never switches into focus-escape mode.
 */
export const editorDefaultKeymap: readonly KeyBinding[] = defaultKeymap.filter(
  ({ run }) => run !== toggleTabFocusMode,
);

/**
 * Ensures plain `Tab` / `Shift+Tab` inside CodeMirror's `.cm-content` never
 * escape into surrounding UI chrome:
 * 1. Clears CodeMirror's temporary 2-second `tabFocusMode` (set by `Escape`)
 *    before `InputState.keydown` checks it.
 * 2. Prevents the browser's default focus jump on bubble at `.cm-scroller`
 *    when the event originated inside `.cm-content`, without affecting
 *    `.cm-search` panels or `Ctrl+Tab`.
 */
export const preventEditorTabEscape: ViewPlugin<PluginValue> =
  ViewPlugin.fromClass(
    class {
      private readonly onDomKeyDown: (event: KeyboardEvent) => void;
      private readonly onScrollKeyDown: (event: KeyboardEvent) => void;

      constructor(private readonly view: EditorView) {
        this.onDomKeyDown = (event: KeyboardEvent) => {
          if (isPlainTabEvent(event)) {
            this.view.setTabFocusMode(false);
          }
        };
        this.onScrollKeyDown = (event: KeyboardEvent) => {
          if (
            isPlainTabEvent(event) &&
            event.target instanceof Node &&
            this.view.contentDOM.contains(event.target)
          ) {
            event.preventDefault();
          }
        };
        view.dom.addEventListener('keydown', this.onDomKeyDown, true);
        view.scrollDOM.addEventListener('keydown', this.onScrollKeyDown);
      }

      destroy() {
        this.view.dom.removeEventListener('keydown', this.onDomKeyDown, true);
        this.view.scrollDOM.removeEventListener(
          'keydown',
          this.onScrollKeyDown,
        );
      }
    },
  );
