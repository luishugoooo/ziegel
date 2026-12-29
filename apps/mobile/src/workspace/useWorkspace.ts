import { useEffect, useState } from 'react';
import type { Workspace } from './workspace';

/** Subscribes a React component to a Workspace instance's state notifications. */
export function useWorkspace(workspace: Workspace): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    return workspace.subscribe(() => {
      setTick((value) => value + 1);
    });
  }, [workspace]);
  return tick;
}
