import type { AppSettings, NoscoAvailability, SetupState } from '../shared/ipc';

interface SetupSettingsStore {
  get(): Promise<AppSettings>;
}

export async function resolveFirstRunSetupState(
  settings: SetupSettingsStore,
  checkAvailability: () => Promise<NoscoAvailability>,
): Promise<SetupState> {
  const current = await settings.get();
  if (current.setupCompleted) return { completed: true };

  const nosco = await checkAvailability();
  return { completed: false, nosco };
}
