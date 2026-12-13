import { isMac, isWindows } from '@ziegel/editor/core';
import type { NativeDragTarget } from '../../../shared/ipc';

export const typstImageDragType = 'application/x-ziegel-typst-image';

interface ActiveDragSession {
  id: number;
  target: NativeDragTarget;
  cleanup: () => void;
}

const DEFERRED_CLEAR_MS = 250;

let activeSession: ActiveDragSession | null = null;
let sessionCounter = 0;

export function getActiveInternalDrag(): NativeDragTarget | null {
  return activeSession?.target ?? null;
}

export function isInternalFileDragActive(): boolean {
  return activeSession !== null;
}

export function clearInternalFileDrag(sessionId?: number): void {
  if (!activeSession) return;
  if (sessionId !== undefined && activeSession.id !== sessionId) return;
  const session = activeSession;
  activeSession = null;
  session.cleanup();
}

export function startNativeFileDrag(
  event: Pick<DragEvent, 'preventDefault'>,
  target: NativeDragTarget,
  options?: {
    onEnd?: () => void;
    onError?: (error: unknown) => void;
    blockingPlatform?: boolean;
    deferredClearMs?: number;
  },
): boolean {
  const filesApi =
    typeof window !== 'undefined' ? window.ziegel?.files : undefined;
  if (!filesApi?.canStartDrag) return false;

  clearInternalFileDrag();
  event.preventDefault();

  const id = ++sessionCounter;
  const clearDelayMs = options?.deferredClearMs ?? DEFERRED_CLEAR_MS;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelDeferredClear = () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  };
  const finish = () => clearInternalFileDrag(id);
  const scheduleFinish = () => {
    if (clearTimer !== null) return;
    clearTimer = setTimeout(() => {
      clearTimer = null;
      finish();
    }, clearDelayMs);
  };
  const onPointerMove = (moveEvent: PointerEvent) => {
    if (moveEvent.buttons === 0) scheduleFinish();
  };
  const onDragOver = () => {
    cancelDeferredClear();
  };
  const onWindowDrop = (dropEvent: DragEvent) => {
    dropEvent.preventDefault();
    finish();
  };
  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key === 'Escape') finish();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', finish, true);
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('drop', onWindowDrop);
    window.addEventListener('dragend', finish, true);
    window.addEventListener('keydown', onKeyDown, true);
  }

  let ended = false;
  activeSession = {
    id,
    target,
    cleanup: () => {
      cancelDeferredClear();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', finish, true);
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('dragover', onDragOver, true);
        window.removeEventListener('drop', onWindowDrop);
        window.removeEventListener('dragend', finish, true);
        window.removeEventListener('keydown', onKeyDown, true);
      }
      if (!ended) {
        ended = true;
        options?.onEnd?.();
      }
    },
  };

  const blocking = options?.blockingPlatform ?? (isMac || isWindows);
  void filesApi
    .startDrag(target)
    .then(() => {
      if (blocking) {
        scheduleFinish();
      }
    })
    .catch((error: unknown) => {
      finish();
      options?.onError?.(error);
    });

  return true;
}
