import type { EditorView } from '@codemirror/view';

const KEYBOARD_OPEN_THRESHOLD_PX = 80;
const TAP_SLOP_PX = 10;
const FALLBACK_REFOCUS_MS = 80;
const INTERACTIVE_CONTROL_SELECTOR =
  'a, button, summary, input[type="checkbox"], [data-ziegel], [data-source], [data-external], [data-note-path]';

type TouchWithType = Touch & { touchType?: string };

type PendingTap = {
  pointerId: number;
  x: number;
  y: number;
  moved: boolean;
  kind: 'main' | 'table-cell' | 'input';
  element: HTMLElement;
  tableCell: HTMLElement | null;
};

export interface TouchKeyboardController {
  syncViewportInset(bottomPx: number): void;
  notifyKeyboardHidden(): void;
  notifyKeyboardShown(): void;
  destroy(): void;
}

function asElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isInteractiveControl(el: Element | null): boolean {
  return Boolean(el?.closest(INTERACTIVE_CONTROL_SELECTOR));
}

function isEditableElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    return (
      !el.disabled &&
      !el.readOnly &&
      el.type !== 'checkbox' &&
      el.type !== 'radio' &&
      el.type !== 'button' &&
      el.type !== 'submit' &&
      el.type !== 'reset' &&
      el.type !== 'file'
    );
  }
  return false;
}

function sameEditableRegion(
  active: HTMLElement,
  target: Element | null,
  editor: EditorView,
): PendingTap['kind'] | null {
  if (!target || isInteractiveControl(target)) return null;
  if (active === editor.contentDOM) {
    if (target.closest('.note-highlight-card, .note-table-widget')) {
      return null;
    }
    if (target === editor.scrollDOM || editor.contentDOM.contains(target)) {
      return 'main';
    }
    return null;
  }
  const tableCell = active.closest(
    '.note-table-widget th[data-row], .note-table-widget td[data-row]',
  );
  if (tableCell) {
    return tableCell.contains(target) ? 'table-cell' : null;
  }
  return active.contains(target) ? 'input' : null;
}

function isEditorSurfaceTarget(
  target: Element | null,
  editor: EditorView,
): boolean {
  if (!target || isInteractiveControl(target)) return false;
  if (isEditableElement(target)) return true;
  if (target.closest('.note-picker input, .note-picker textarea')) return true;
  return editor.dom.contains(target);
}

/**
 * Recovers the iPadOS software keyboard when switching from Apple Pencil (pen)
 * back to finger (touch) inside the Markdown editor WKWebView.
 *
 * On iPadOS with Scribble, Apple Pencil interactions keep the editor's
 * contenteditable/input element focused while suppressing the on-screen
 * keyboard. Subsequent finger taps on that already-focused element only move
 * the caret without triggering a focus transition, so UIKit never re-presents
 * the keyboard. Blurring on the first touch pointerdown lets the native finger
 * tap establish a fresh direct-touch focus session (with a tap fallback when
 * native focus does not fire, e.g. empty scroller padding or collapsed editors).
 */
export function attachTouchKeyboardRecovery(
  root: HTMLElement,
  editor: EditorView,
): TouchKeyboardController {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? window;

  let penActive = false;
  let keyboardHiddenWhileFocused = false;
  let keyboardWasOpen = false;
  let viewportKeyboardOpen = false;
  let nativeKeyboardOpen: boolean | null = null;
  let pendingTap: PendingTap | null = null;
  let fallbackTap: PendingTap | null = null;
  let fallbackTimer: number | null = null;

  function hasFocusedEditable(): HTMLElement | null {
    const active = doc.activeElement;
    return isEditableElement(active) && root.contains(active) ? active : null;
  }

  function isKeyboardOpen(): boolean {
    return viewportKeyboardOpen || nativeKeyboardOpen === true;
  }

  function updateKeyboardState(nextOpen: boolean) {
    if (nextOpen) {
      keyboardWasOpen = true;
      penActive = false;
      keyboardHiddenWhileFocused = false;
      return;
    }
    if (keyboardWasOpen) {
      keyboardWasOpen = false;
      if (hasFocusedEditable()) {
        keyboardHiddenWhileFocused = true;
      }
    }
  }

  function cancelFallback() {
    fallbackTap = null;
    if (fallbackTimer !== null) {
      win.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function runFallback() {
    const tap = fallbackTap;
    cancelFallback();
    if (!tap) return;
    if (hasFocusedEditable()) return;
    if (tap.kind === 'main') {
      if (!editor.dom.isConnected || editor.state.readOnly) return;
      const pos = editor.posAtCoords({ x: tap.x, y: tap.y });
      if (pos !== null) {
        editor.dispatch({ selection: { anchor: pos } });
      }
      editor.focus();
      return;
    }
    if (tap.kind === 'table-cell') {
      if (!tap.tableCell?.isConnected || editor.state.readOnly) return;
      tap.tableCell.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          button: 0,
          detail: 0,
          clientX: tap.x,
          clientY: tap.y,
        }),
      );
      return;
    }
    if (
      tap.element.isConnected &&
      isEditableElement(tap.element) &&
      !editor.state.readOnly
    ) {
      tap.element.focus({ preventScroll: true });
    }
  }

  function scheduleFallback(tap: PendingTap) {
    cancelFallback();
    fallbackTap = tap;
    fallbackTimer = win.setTimeout(runFallback, FALLBACK_REFOCUS_MS);
  }

  function onPointerDown(event: PointerEvent) {
    cancelFallback();

    if (event.pointerType === 'pen') {
      pendingTap = null;
      penActive = true;
      return;
    }

    if (event.pointerType === 'mouse') {
      pendingTap = null;
      penActive = false;
      keyboardHiddenWhileFocused = false;
      return;
    }

    if (event.pointerType !== 'touch') return;

    if (!event.isPrimary) {
      if (pendingTap) pendingTap.moved = true;
      return;
    }

    if (isKeyboardOpen()) {
      penActive = false;
      keyboardHiddenWhileFocused = false;
      return;
    }

    if (!penActive && !keyboardHiddenWhileFocused) return;

    const target = asElement(event.target);
    const active = hasFocusedEditable();
    if (!active) {
      if (isEditorSurfaceTarget(target, editor)) {
        penActive = false;
        keyboardHiddenWhileFocused = false;
      }
      return;
    }

    const kind = sameEditableRegion(active, target, editor);
    if (!kind) {
      // Tapping another editable surface already causes a native focus change.
      // Keep recovery armed when tapping non-editable toolbar controls.
      if (isEditorSurfaceTarget(target, editor)) {
        penActive = false;
        keyboardHiddenWhileFocused = false;
      }
      return;
    }

    penActive = false;
    keyboardHiddenWhileFocused = false;
    pendingTap = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      kind,
      element: active,
      tableCell:
        kind === 'table-cell'
          ? active.closest<HTMLElement>('th[data-row], td[data-row]')
          : null,
    };
    active.blur();
  }

  function onPointerMove(event: PointerEvent) {
    if (!pendingTap || event.pointerId !== pendingTap.pointerId) return;
    if (
      Math.hypot(event.clientX - pendingTap.x, event.clientY - pendingTap.y) >
      TAP_SLOP_PX
    ) {
      pendingTap.moved = true;
    }
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerType === 'pen') {
      penActive = true;
      return;
    }
    if (!pendingTap || event.pointerId !== pendingTap.pointerId) return;
    const tap = pendingTap;
    pendingTap = null;
    if (!tap.moved) {
      scheduleFallback(tap);
    }
  }

  function onPointerCancel(event: PointerEvent) {
    if (event.pointerType === 'pen') {
      penActive = true;
    }
    if (pendingTap && event.pointerId === pendingTap.pointerId) {
      pendingTap = null;
    }
  }

  function onTouchStart(event: TouchEvent) {
    for (let i = 0; i < event.changedTouches.length; i++) {
      const touch = event.changedTouches[i] as TouchWithType | undefined;
      if (touch?.touchType === 'stylus') {
        penActive = true;
        pendingTap = null;
        return;
      }
    }
  }

  function onClick() {
    if (!fallbackTap) return;
    queueMicrotask(() => {
      if (fallbackTap && !hasFocusedEditable()) {
        runFallback();
      }
    });
  }

  function onFocusIn(event: FocusEvent) {
    if (fallbackTap && isEditableElement(asElement(event.target))) {
      cancelFallback();
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!event.isTrusted) return;
    penActive = false;
    keyboardHiddenWhileFocused = false;
  }

  root.addEventListener('pointerdown', onPointerDown, true);
  win.addEventListener('pointermove', onPointerMove, true);
  win.addEventListener('pointerup', onPointerUp, true);
  win.addEventListener('pointercancel', onPointerCancel, true);
  root.addEventListener('touchstart', onTouchStart, {
    capture: true,
    passive: true,
  });
  root.addEventListener('click', onClick, false);
  root.addEventListener('focusin', onFocusIn, true);
  root.addEventListener('keydown', onKeyDown, true);

  return {
    syncViewportInset(bottomPx: number) {
      viewportKeyboardOpen = bottomPx >= KEYBOARD_OPEN_THRESHOLD_PX;
      if (viewportKeyboardOpen) {
        updateKeyboardState(true);
      } else if (nativeKeyboardOpen !== true) {
        updateKeyboardState(false);
      }
    },
    notifyKeyboardHidden() {
      nativeKeyboardOpen = false;
      viewportKeyboardOpen = false;
      updateKeyboardState(false);
    },
    notifyKeyboardShown() {
      nativeKeyboardOpen = true;
      updateKeyboardState(true);
    },
    destroy() {
      cancelFallback();
      pendingTap = null;
      root.removeEventListener('pointerdown', onPointerDown, true);
      win.removeEventListener('pointermove', onPointerMove, true);
      win.removeEventListener('pointerup', onPointerUp, true);
      win.removeEventListener('pointercancel', onPointerCancel, true);
      root.removeEventListener('touchstart', onTouchStart, true);
      root.removeEventListener('click', onClick, false);
      root.removeEventListener('focusin', onFocusIn, true);
      root.removeEventListener('keydown', onKeyDown, true);
    },
  };
}
