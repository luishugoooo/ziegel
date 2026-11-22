import type { NoscoAvailability, SetupState } from './ipc';

export function needsNoscoInstall(
  availability:
    | Pick<NoscoAvailability, 'available' | 'modelMode'>
    | null
    | undefined,
): boolean {
  return (
    availability !== null &&
    availability !== undefined &&
    (!availability.available || availability.modelMode !== 'full')
  );
}

export function shouldShowFirstRunSetup(state: SetupState): boolean {
  return !state.completed && needsNoscoInstall(state.nosco);
}
