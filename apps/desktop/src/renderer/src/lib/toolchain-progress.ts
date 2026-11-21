import type { ToolchainProgressEvent } from '../../../shared/ipc';

export function formatToolchainProgress(
  event: ToolchainProgressEvent | null,
  fallback = 'Installing…',
): string {
  if (!event) return fallback;
  if (event.stage === 'downloading') {
    const label = event.message ?? 'Downloading…';
    if (
      event.totalBytes &&
      event.totalBytes > 0 &&
      event.receivedBytes !== undefined
    ) {
      const percent = Math.min(
        100,
        Math.round((event.receivedBytes / event.totalBytes) * 100),
      );
      return `${label} ${percent}%`;
    }
    return label;
  }
  if (event.stage === 'verifying') return event.message ?? 'Verifying…';
  if (event.stage === 'extracting') return event.message ?? 'Extracting…';
  if (event.stage === 'done') return event.message ?? 'Installed';
  if (event.stage === 'error') return event.message ?? 'Installation failed.';
  return fallback;
}
