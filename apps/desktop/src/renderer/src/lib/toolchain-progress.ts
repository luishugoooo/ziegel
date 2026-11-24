import type { ToolchainProgressEvent } from '../../../shared/ipc';

export function toolchainProgressPercent(
  event: ToolchainProgressEvent | null,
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

export function formatToolchainProgress(
  event: ToolchainProgressEvent | null,
  fallback = 'Installing…',
): string {
  if (!event) return fallback;
  if (event.stage === 'downloading') {
    const label = event.message ?? 'Downloading…';
    const percent = toolchainProgressPercent(event);
    return percent !== null ? `${label} ${percent}%` : label;
  }
  if (event.stage === 'probing') return event.message ?? 'Verifying…';
  if (event.stage === 'verifying') return event.message ?? 'Verifying…';
  if (event.stage === 'extracting') return event.message ?? 'Extracting…';
  if (event.stage === 'done') return event.message ?? 'Installed';
  if (event.stage === 'error') return event.message ?? 'Installation failed.';
  return fallback;
}
