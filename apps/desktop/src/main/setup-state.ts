import type {
  AppSettings,
  EmbeddingsAvailability,
  NoscoAvailability,
  SetupState,
} from '../shared/ipc';

interface SetupSettingsStore {
  get(): Promise<AppSettings>;
}

export async function resolveFirstRunSetupState(
  settings: SetupSettingsStore,
  checkAvailability: () => Promise<NoscoAvailability>,
  checkEmbeddings?: () => Promise<EmbeddingsAvailability>,
  getNoscoDownloadBytes?: (nosco: NoscoAvailability) => number | undefined,
): Promise<SetupState> {
  const current = await settings.get();
  if (current.setupCompleted) return { completed: true };

  const [nosco, embeddings] = await Promise.all([
    checkAvailability(),
    checkEmbeddings ? checkEmbeddings() : Promise.resolve(undefined),
  ]);
  const noscoDownloadBytes = getNoscoDownloadBytes?.(nosco);
  return {
    completed: false,
    nosco,
    ...(noscoDownloadBytes !== undefined ? { noscoDownloadBytes } : {}),
    ...(embeddings ? { embeddings } : {}),
  };
}
