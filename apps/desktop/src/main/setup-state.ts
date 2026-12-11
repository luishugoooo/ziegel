import type { AppSettings, NoscoAvailability, SetupState } from '../shared/ipc';

interface SetupSettingsStore {
  get(): Promise<AppSettings>;
}

export async function resolveFirstRunSetupState(
  settings: SetupSettingsStore,
  checkAvailability: () => Promise<NoscoAvailability>,
  getNoscoDownloadBytes?: (nosco: NoscoAvailability) => number | undefined,
): Promise<SetupState> {
  const current = await settings.get();
  if (current.setupCompleted) return { completed: true };

  const nosco = await checkAvailability();
  const noscoDownloadBytes = getNoscoDownloadBytes?.(nosco);
  return {
    completed: false,
    nosco,
    ...(noscoDownloadBytes !== undefined ? { noscoDownloadBytes } : {}),
  };
}
