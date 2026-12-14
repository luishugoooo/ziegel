export { defaultKeymap as editorDefaultKeymap } from '@codemirror/commands';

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
