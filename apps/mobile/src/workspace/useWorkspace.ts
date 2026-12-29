import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Workspace } from './workspace';

/** Subscribes a React component to all of a Workspace instance's state notifications. */
export function useWorkspace(workspace: Workspace): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let initialized = false;
    return workspace.subscribe(() => {
      // Workspace.subscribe invokes the listener synchronously on attach.
      if (!initialized) {
        initialized = true;
        return;
      }
      setTick((value) => value + 1);
    });
  }, [workspace]);
  return tick;
}

/**
 * Subscribes a listener to a derived slice of Workspace state, invoking
 * `onChange` only when the selected value changes according to `isEqual`.
 */
export function subscribeWorkspaceSelector<T>(
  workspace: Workspace,
  selector: (workspace: Workspace) => T,
  onChange: (next: T, prev: T) => void,
  isEqual: (a: T, b: T) => boolean = Object.is,
): () => void {
  let current = selector(workspace);
  let initialized = false;
  return workspace.subscribe(() => {
    if (!initialized) {
      initialized = true;
      return;
    }
    const next = selector(workspace);
    if (isEqual(current, next)) return;
    const prev = current;
    current = next;
    onChange(next, prev);
  });
}

/**
 * Subscribes a React component to a derived slice of Workspace state,
 * re-rendering only when the selected value changes according to `isEqual`.
 */
export function useWorkspaceSelector<T>(
  workspace: Workspace,
  selector: (workspace: Workspace) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{
    workspace: Workspace;
    hasValue: boolean;
    value: T;
  }>({
    workspace,
    hasValue: false,
    value: undefined as T,
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let initialized = false;
      return workspace.subscribe(() => {
        if (!initialized) {
          initialized = true;
          return;
        }
        const cache = cacheRef.current;
        if (cache.hasValue && cache.workspace === workspace) {
          const next = selectorRef.current(workspace);
          if (isEqualRef.current(cache.value, next)) return;
        }
        onStoreChange();
      });
    },
    [workspace],
  );

  const getSnapshot = useCallback(() => {
    const next = selectorRef.current(workspace);
    const cache = cacheRef.current;
    if (
      cache.hasValue &&
      cache.workspace === workspace &&
      isEqualRef.current(cache.value, next)
    ) {
      return cache.value;
    }
    cache.workspace = workspace;
    cache.hasValue = true;
    cache.value = next;
    return next;
  }, [workspace]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Derives the human-readable workspace sync/persistence status label. */
export function workspaceStatus(workspace: Workspace): string {
  if (workspace.saving) return 'Saving…';
  if (!workspace.session) return 'On this device';
  if (workspace.role === 'viewer') return 'Read only';
  if (workspace.state.status === 'ready') {
    return workspace.storage.pending.size ? 'Syncing…' : 'Synced';
  }
  if (workspace.state.status === 'backoff') return 'Offline';
  return workspace.state.status;
}

/** Derives the active workspace error banner message, if any. */
export function workspaceBannerMessage(workspace: Workspace): string {
  return (
    workspace.writeError ||
    workspace.error ||
    workspace.pinError ||
    ('reason' in workspace.state ? workspace.state.reason : '')
  );
}
