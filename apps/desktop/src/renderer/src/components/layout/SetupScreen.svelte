<script lang="ts">
  import { Check, Download, Loader2 } from 'lucide-svelte';
  import type {
    NoscoAvailability,
    ToolchainProgressEvent,
  } from '../../../../shared/ipc';
  import {
    formatApproxDownloadSize,
    isNoscoReady,
    needsNoscoInstall,
  } from '../../../../shared/setup';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import {
    formatToolchainProgress,
    toolchainProgressPercent,
  } from '../../lib/toolchain-progress';
  import Button from '@ziegel/ui/Button.svelte';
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
  let progress = $state<ToolchainProgressEvent | null>(null);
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
  let progressPercent = $derived(toolchainProgressPercent(progress));

  $effect(() => {
    const stop = window.ziegel?.toolchains.onProgress((event) => {
      if (event.tool === 'nosco') progress = event;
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
        const nextNosco = await window.ziegel.toolchains.install('nosco');
        noscoOverride = nextNosco;
        if (needsNoscoInstall(nextNosco)) {
          error =
            nextNosco.error ??
            'Nosco installed, but full PDF models are still unavailable.';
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
  <div class="grid w-full max-w-96 gap-4">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={20} /> Welcome to Ziegel
    </h1>

    <section
      aria-label="PDF engine setup"
      class="grid gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
    >
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-sm font-medium">Full PDF engine · Nosco</h2>
        {#if noscoReady}
          <span class="inline-flex shrink-0 items-center gap-1 text-xs text-foreground">
            <Check size={12} strokeWidth={1.75} class="text-ziegel-success" />
            Ready
          </span>
        {:else if noscoSizeLabel}
          <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
            {noscoSizeLabel}
          </span>
        {/if}
      </div>

      {#if installing}
        <div class="grid gap-1.5">
          <div class="text-xs tabular-nums text-muted-foreground" role="status">
            {formatToolchainProgress(progress, 'Installing Nosco…')}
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
      {/if}

      {#if error}
        <p role="alert" class="wrap-break-word text-xs text-destructive">{error}</p>
      {/if}

      <div class="flex items-center gap-2 pt-0.5">
        <Button variant="default" disabled={busy} onclick={() => void runSetup()}>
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
                ? 'Install full Nosco models'
                : 'Install managed Nosco'}
          {/if}
        </Button>
        {#if !noscoReady}
          <Button variant="outline" disabled={busy} onclick={() => void skipSetup()}>
            Skip for now
          </Button>
        {/if}
      </div>
    </section>

    <div class="flex items-center justify-between gap-4 text-xs text-muted-foreground">
      <button
        type="button"
        disabled={installing}
        onclick={openSettings}
        class="cursor-pointer rounded-sm text-muted-foreground underline decoration-border underline-offset-2 outline-none hover:text-foreground hover:decoration-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
      >
        Settings
      </button>
    </div>
  </div>
</main>
