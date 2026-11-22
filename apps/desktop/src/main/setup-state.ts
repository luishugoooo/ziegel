import type { AppSettings, NoscoAvailability, SetupState } from '../shared/ipc';
import { needsNoscoInstall } from '../shared/setup';

interface SetupSettingsStore {
  get(): Promise<AppSettings>;
  update(changes: Partial<AppSettings>): Promise<AppSettings>;
}

export async function resolveFirstRunSetupState(
  settings: SetupSettingsStore,
  checkAvailability: () => Promise<NoscoAvailability>,
): Promise<SetupState> {
  const current = await settings.get();
  if (current.setupCompleted) return { completed: true };

  const nosco = await checkAvailability();
  if (!needsNoscoInstall(nosco)) {
    await settings.update({ setupCompleted: true });
    return { completed: true, nosco };
  }
  return { completed: false, nosco };
}
