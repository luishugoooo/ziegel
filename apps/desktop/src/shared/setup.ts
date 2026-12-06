import type {
  EmbeddingsAvailability,
  NoscoAvailability,
  SetupState,
} from './ipc';

export function isNoscoReady(
  availability:
    | Pick<NoscoAvailability, 'available' | 'modelMode'>
    | null
    | undefined,
): boolean {
  return Boolean(availability?.available && availability.modelMode === 'full');
}

export function needsNoscoInstall(
  availability:
    | Pick<NoscoAvailability, 'available' | 'modelMode'>
    | null
    | undefined,
): boolean {
  return (
    availability !== null &&
    availability !== undefined &&
    !isNoscoReady(availability)
  );
}

export function canInstallEmbeddings(
  availability: EmbeddingsAvailability | null | undefined,
): boolean {
  return Boolean(
    availability?.hardware.supported && availability.hardware.meetsFloor,
  );
}

export function isEmbeddingsReady(
  availability: EmbeddingsAvailability | null | undefined,
): boolean {
  return Boolean(availability?.available && availability.enabled);
}

export function needsEmbeddingsSetup(
  availability: EmbeddingsAvailability | null | undefined,
): boolean {
  return canInstallEmbeddings(availability) && !isEmbeddingsReady(availability);
}

export function isEmbeddingsRecommended(
  availability: EmbeddingsAvailability | null | undefined,
): boolean {
  if (!availability) return false;
  if (isEmbeddingsReady(availability)) return true;
  return (
    canInstallEmbeddings(availability) &&
    Boolean(availability.hardware.recommended)
  );
}

export function formatApproxDownloadSize(bytes?: number): string | undefined {
  if (!bytes || bytes <= 0) return undefined;
  return `~${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

export function shouldShowFirstRunSetup(state: SetupState): boolean {
  return !state.completed;
}
