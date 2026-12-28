<script lang="ts">
  import { Tooltip } from 'bits-ui';
  import { Check, Download, Info, Loader2 } from 'lucide-svelte';
  import type {
    NoscoAvailability,
    NoscoInstallProgressEvent,
  } from '../../../../shared/ipc';
  import {
    formatApproxDownloadSize,
    isNoscoReady,
    needsNoscoInstall,
  } from '../../../../shared/setup';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import {
    formatNoscoInstallProgress,
    noscoInstallProgressPercent,
  } from '../../lib/nosco-install-progress';
  import Button from '../ui/Button.svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';

  let {
    nosco,
    noscoDownloadBytes,
    openSettings,
    onComplete,
  }: {
    nosco: NoscoAvailability | null;
    noscoDownloadBytes?: number;
    openSettings: () => void;
    onComplete: (noscoInstalled: boolean) => void;
  } = $props();

  let noscoOverride = $state<NoscoAvailability | null>(null);
  let installing = $state(false);
  let skipping = $state(false);
  let infoOpen = $state(false);
  let progress = $state<NoscoInstallProgressEvent | null>(null);
  let error = $state('');

  $effect(() => {
    void nosco;
    noscoOverride = null;
  });

  let currentNosco = $derived(noscoOverride ?? nosco);
  let noscoReady = $derived(isNoscoReady(currentNosco));
  let isHeaderOnly = $derived(
    Boolean(currentNosco?.available && currentNosco.modelMode === 'header'),
  );
  let noscoSizeLabel = $derived(
    noscoReady ? undefined : formatApproxDownloadSize(noscoDownloadBytes),
  );
  let busy = $derived(installing || skipping);
  let progressPercent = $derived(noscoInstallProgressPercent(progress));

  $effect(() => {
    const stop = window.ziegel?.events.onNoscoInstallProgress((event) => {
      progress = event;
    });
    return () => stop?.();
  });

  async function runSetup() {
    if (busy) return;
    installing = true;
    progress = null;
    error = '';
    try {
      let noscoInstalled = false;
      if (!noscoReady) {
        const nextNosco = await window.ziegel.nosco.install();
        noscoOverride = nextNosco;
        if (needsNoscoInstall(nextNosco)) {
          error =
            nextNosco.error ??
            'PDF engine installed, but full models are still unavailable.';
          return;
        }
        noscoInstalled = true;
      }
      await window.ziegel.setup.complete();
      onComplete(noscoInstalled);
    } catch (caught) {
      error = errorMessage(caught);
    } finally {
      installing = false;
      progress = null;
    }
  }

  async function skipSetup() {
    if (busy) return;
    skipping = true;
    error = '';
    try {
      await window.ziegel.setup.complete();
      onComplete(false);
    } catch (caught) {
      error = errorMessage(caught);
    } finally {
      skipping = false;
    }
  }
</script>

<main class="grid min-h-0 flex-1 place-items-center overflow-auto px-6 py-8">
  <div class="grid w-full max-w-88 gap-5">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={20} /> Welcome to Ziegel
    </h1>

    <section aria-label="PDF engine setup" class="grid gap-2.5">
      <Button
        variant="default"
        size="lg"
        class="w-full"
        disabled={busy}
        onclick={() => void runSetup()}
      >
        {#if installing}
          <Loader2 size={14} strokeWidth={1.75} class="animate-spin motion-reduce:animate-none" />
          Installing…
        {:else if noscoReady}
          Continue
        {:else}
          <Download size={14} strokeWidth={1.75} />
          {error
            ? 'Retry install'
            : isHeaderOnly
              ? 'Install full PDF models'
              : 'Install PDF engine'}
        {/if}
      </Button>

      {#if installing}
        <div class="grid gap-1.5">
          <div class="text-xs tabular-nums text-muted-foreground" role="status">
            {formatNoscoInstallProgress(progress)}
          </div>
          <div class="h-1 overflow-hidden rounded-full bg-muted">
            {#if progressPercent !== null}
              <div
                class="h-full bg-primary transition-[width] duration-150 motion-reduce:transition-none"
                style:width={`${progressPercent}%`}
              ></div>
            {:else}
              <div class="h-full w-1/3 animate-pulse bg-primary/70"></div>
            {/if}
          </div>
        </div>
      {:else}
        <div class="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
          {#if noscoReady}
            <Check size={12} strokeWidth={1.75} class="shrink-0 text-ziegel-success" />
            <span>PDF engine ready</span>
          {:else}
            <span>Recommended{noscoSizeLabel ? ` · ${noscoSizeLabel}` : ''}</span>
          {/if}
          <Tooltip.Root
            bind:open={infoOpen}
            delayDuration={150}
            disableCloseOnTriggerClick
          >
            <Tooltip.Trigger>
              {#snippet child({ props })}
                <button
                  {...props}
                  type="button"
                  aria-label="About the PDF engine"
                  aria-expanded={infoOpen}
                  onclick={() => {
                    infoOpen = !infoOpen;
                  }}
                  class="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/75 outline-none transition-colors duration-100 hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <Info size={12} strokeWidth={1.75} />
                </button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content
                side="bottom"
                align="start"
                sideOffset={6}
                collisionPadding={8}
                class="ziegel-pop-in z-[60] w-64 rounded-md border bg-popover p-2.5 text-xs leading-relaxed text-popover-foreground shadow-popover"
              >
                <div class="font-medium text-foreground">Powered by Nosco</div>
                <p class="mt-1 text-muted-foreground">
                  Extracts metadata, references, and full text offline on your device. Remove or customize it anytime in Settings.
                </p>
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        </div>
      {/if}

      {#if error}
        <p role="alert" class="wrap-break-word text-xs text-destructive">{error}</p>
      {/if}
    </section>

    <div class="flex items-center justify-between gap-4 text-xs">
      <button
        type="button"
        disabled={installing}
        onclick={openSettings}
        class="cursor-pointer rounded-sm text-muted-foreground/75 outline-none transition-colors duration-100 hover:text-foreground hover:underline hover:decoration-border hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
      >
        Settings
      </button>
      {#if !noscoReady}
        <button
          type="button"
          disabled={busy}
          onclick={() => void skipSetup()}
          class="cursor-pointer rounded-sm text-muted-foreground/70 outline-none transition-colors duration-100 hover:text-foreground hover:underline hover:decoration-border hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
        >
          {isHeaderOnly ? 'Continue without full models' : 'Continue without PDF indexing'}
        </button>
      {/if}
    </div>
  </div>
</main>
