import type { ZiegelApi } from '../../../shared/ipc';

export function installWindowSave(
  subscribe: ZiegelApi['events']['onWindowSaveRequest'],
  flush: () => Promise<boolean>,
) {
  if (!subscribe) return;
  let request:
    | {
        id: number;
        focus: HTMLElement | null;
        inert: boolean;
        saved: boolean;
      }
    | undefined;

  function resume(id: number) {
    if (request?.id !== id) return;
    const { focus, inert } = request;
    request = undefined;
    document.body.inert = inert;
    focus?.focus({ preventScroll: true });
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (request?.saved) return;
    event.preventDefault();
    event.returnValue = false;
  }

  window.addEventListener('beforeunload', beforeUnload);
  const unsubscribe = subscribe(async (id) => {
    const focus = document.activeElement;
    request = {
      id,
      focus: focus instanceof HTMLElement ? focus : null,
      inert: document.body.inert,
      saved: false,
    };
    // Finish composition and blur-triggered edits before draining autosaves.
    request.focus?.blur();
    document.body.inert = true;
    const saved = await flush().catch(() => false);
    if (request?.id !== id) return false;
    request.saved = saved;
    return saved;
  }, resume);
  return () => {
    window.removeEventListener('beforeunload', beforeUnload);
    unsubscribe();
    if (request) resume(request.id);
  };
}
