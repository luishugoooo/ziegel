<script lang="ts">
  import type { AccountStorage } from '@ziegel-app/sync-protocol';
  import {
    formatStorageBytes,
    type StorageTone,
    shouldShowDocStorage,
    storageSummary,
    storageTooltip,
    storageUsagePercent,
    storageUsageTone,
  } from '../../lib/storage-usage';

  let { storage }: { storage: AccountStorage } = $props();

  const barToneClass: Record<StorageTone, string> = {
    normal: 'bg-foreground/45',
    warning: 'bg-ziegel-warning',
    critical: 'bg-destructive',
  };

  const textToneClass: Record<StorageTone, string> = {
    normal: 'text-muted-foreground',
    warning: 'text-ziegel-warning',
    critical: 'text-destructive',
  };

  let blobPercent = $derived(
    storageUsagePercent(storage.blobBytes, storage.blobQuotaBytes),
  );
  let blobTone = $derived(
    storageUsageTone(storage.blobBytes, storage.blobQuotaBytes),
  );
  let showDocs = $derived(shouldShowDocStorage(storage));
  let docPercent = $derived(
    storageUsagePercent(storage.docBytes, storage.docQuotaBytes),
  );
  let docTone = $derived(
    storageUsageTone(storage.docBytes, storage.docQuotaBytes),
  );
  let tooltip = $derived(storageTooltip(storage));
</script>

<section aria-label="Sync storage" class="grid gap-2.5" title={tooltip}>
  <div class="grid gap-1.5">
    <div class="flex items-center justify-between gap-2">
      <span class="text-sm">Storage</span>
      <span class="text-xs tabular-nums {textToneClass[blobTone]}">
        {storageSummary(storage.blobBytes, storage.blobQuotaBytes)}
      </span>
    </div>
    <div
      class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      role="meter"
      aria-label="Sync storage usage"
      aria-valuemin={0}
      aria-valuemax={storage.blobQuotaBytes}
      aria-valuenow={Math.min(storage.blobBytes, storage.blobQuotaBytes)}
      aria-valuetext={`${formatStorageBytes(storage.blobBytes)} of ${formatStorageBytes(storage.blobQuotaBytes)}`}
    >
      {#if storage.blobBytes > 0}
        <div
          class="h-full min-w-1 rounded-full transition-[width] duration-150 motion-reduce:transition-none {barToneClass[blobTone]}"
          style:width={`${blobPercent}%`}
        ></div>
      {/if}
    </div>
  </div>

  {#if showDocs}
    <div class="grid gap-1.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs text-muted-foreground">Notes &amp; history</span>
        <span class="text-xs tabular-nums {textToneClass[docTone]}">
          {storageSummary(storage.docBytes, storage.docQuotaBytes)}
        </span>
      </div>
      <div
        class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label="Sync notes and history storage usage"
        aria-valuemin={0}
        aria-valuemax={storage.docQuotaBytes}
        aria-valuenow={Math.min(storage.docBytes, storage.docQuotaBytes)}
        aria-valuetext={`${formatStorageBytes(storage.docBytes)} of ${formatStorageBytes(storage.docQuotaBytes)}`}
      >
        {#if storage.docBytes > 0}
          <div
            class="h-full min-w-1 rounded-full transition-[width] duration-150 motion-reduce:transition-none {barToneClass[docTone]}"
            style:width={`${docPercent}%`}
          ></div>
        {/if}
      </div>
    </div>
  {/if}
</section>
