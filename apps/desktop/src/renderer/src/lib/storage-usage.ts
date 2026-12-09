import type { AccountStorage } from '@ziegel-app/sync-protocol';

export type StorageTone = 'normal' | 'warning' | 'critical';

export const STORAGE_WARNING_RATIO = 0.8;
export const STORAGE_CRITICAL_RATIO = 0.95;
export const DOC_STORAGE_VISIBLE_RATIO = 0.75;

const STORAGE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < STORAGE_UNITS.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  if (value >= 100) {
    const rounded = Math.round(value);
    if (rounded >= 1024 && unitIndex < STORAGE_UNITS.length - 1) {
      return `1 ${STORAGE_UNITS[unitIndex + 1]}`;
    }
    return `${rounded} ${STORAGE_UNITS[unitIndex]}`;
  }
  const formatted = value.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${STORAGE_UNITS[unitIndex]}`;
}

export function storageUsageRatio(
  usedBytes: number,
  quotaBytes: number,
): number {
  if (!Number.isFinite(usedBytes) || usedBytes <= 0) return 0;
  if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) return 1;
  return usedBytes / quotaBytes;
}

export function storageUsagePercent(
  usedBytes: number,
  quotaBytes: number,
): number {
  const ratio = storageUsageRatio(usedBytes, quotaBytes);
  return Math.min(100, Math.max(0, ratio * 100));
}

export function storageUsageTone(
  usedBytes: number,
  quotaBytes: number,
): StorageTone {
  const ratio = storageUsageRatio(usedBytes, quotaBytes);
  if (ratio >= STORAGE_CRITICAL_RATIO) return 'critical';
  if (ratio >= STORAGE_WARNING_RATIO) return 'warning';
  return 'normal';
}

export function storageSummary(usedBytes: number, quotaBytes: number): string {
  const base = `${formatStorageBytes(usedBytes)} of ${formatStorageBytes(quotaBytes)}`;
  return storageUsageRatio(usedBytes, quotaBytes) >= 1
    ? `${base} · Full`
    : base;
}

export function shouldShowDocStorage(storage: AccountStorage): boolean {
  return (
    storageUsageRatio(storage.docBytes, storage.docQuotaBytes) >=
    DOC_STORAGE_VISIBLE_RATIO
  );
}

export function storageTooltip(storage: AccountStorage): string {
  return `Files: ${formatStorageBytes(storage.blobBytes)} of ${formatStorageBytes(storage.blobQuotaBytes)} · Notes & history: ${formatStorageBytes(storage.docBytes)} of ${formatStorageBytes(storage.docQuotaBytes)}`;
}
