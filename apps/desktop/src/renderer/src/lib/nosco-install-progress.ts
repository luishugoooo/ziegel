import type { NoscoInstallProgressEvent } from '../../../shared/ipc';

export function noscoInstallProgressPercent(
  event: NoscoInstallProgressEvent | null,
): number | null {
  if (!event) return null;
  if (event.stage === 'done') return 100;
  if (
    event.stage === 'downloading' &&
    event.totalBytes &&
    event.totalBytes > 0 &&
    event.receivedBytes !== undefined
  ) {
    return Math.min(
      100,
      Math.max(0, Math.round((event.receivedBytes / event.totalBytes) * 100)),
    );
  }
  return null;
}

export function formatNoscoInstallProgress(
  event: NoscoInstallProgressEvent | null,
): string {
  if (!event) return 'Installing PDF engine…';
  if (event.stage === 'downloading') {
    const label = event.message ?? 'Downloading…';
    const percent = noscoInstallProgressPercent(event);
    return percent !== null ? `${label} ${percent}%` : label;
  }
  if (event.stage === 'verifying') return event.message ?? 'Verifying…';
  if (event.stage === 'extracting') return event.message ?? 'Extracting…';
  if (event.stage === 'done') return event.message ?? 'Installed';
  return event.message ?? 'Installation failed.';
}
