<script lang="ts">
  import { Download } from 'lucide-svelte';
  import type {
    NoscoAvailability,
    ToolchainProgressEvent,
  } from '../../../../shared/ipc';
  import { needsNoscoInstall } from '../../../../shared/setup';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import {
    formatToolchainProgress,
    toolchainProgressPercent,
  } from '../../lib/toolchain-progress';
  import Button from '../ui/Button.svelte';
  import ZiegelMark from '../ui/ZiegelMark.svelte';

  let {
    availability,
    openSettings,
    onComplete,
  }: {
    availability: NoscoAvailability | null;
    openSettings: () => void;
    onComplete: (installed: boolean) => void;
  } = $props();

  let installing = $state(false);
  let skipping = $state(false);
  let progress = $state<ToolchainProgressEvent | null>(null);
  let error = $state('');

  let busy = $derived(installing || skipping);
  let progressPercent = $derived(toolchainProgressPercent(progress));
  let isHeaderOnly = $derived(
    Boolean(availability?.available && availability.modelMode === 'header'),
  );

  $effect(() => {
    const stop = window.ziegel?.toolchains.onProgress((event) => {
      if (event.tool === 'nosco') progress = event;
    });
    return () => stop?.();
  });

  async function installNosco() {
    if (busy) return;
    installing = true;
    progress = null;
    error = '';
    try {
      const next = await window.ziegel.toolchains.install('nosco');
      if (needsNoscoInstall(next)) {
        error =
          next.error ??
          'Nosco installed, but full PDF models are still unavailable.';
        return;
      }
      await window.ziegel.setup.complete();
      onComplete(true);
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
  <div class="grid w-full max-w-96 gap-5">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={20} /> Welcome to Ziegel
    </h1>
    <section
      aria-label="Recommended setup"
      class="grid gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
    >
      <div class="flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium">PDF engine · Nosco</h2>
        <span class="text-xs text-muted-foreground">Recommended</span>
      </div>
      <p class="text-xs leading-relaxed text-muted-foreground">
        {#if isHeaderOnly}
          Header models are installed. Install the full Nosco model pack for local section outlines, citation linking, and full-text PDF search.
        {:else}
          Install Nosco to extract paper metadata, section outlines, and citation links locally. Without it, Ziegel falls back to basic PDF parsing.
        {/if}
      </p>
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
        <Button variant="default" disabled={busy} onclick={() => void installNosco()}>
          <Download size={14} strokeWidth={1.75} />
          {installing ? 'Installing…' : error ? 'Retry install' : 'Install Nosco'}
        </Button>
        <Button variant="outline" disabled={busy} onclick={() => void skipSetup()}>
          Skip for now
        </Button>
      </div>
    </section>
    <p class="text-xs text-muted-foreground">
      You can install or configure a custom Nosco path anytime in
      <button
        type="button"
        disabled={installing}
        onclick={openSettings}
        class="cursor-pointer rounded-sm text-foreground/80 underline decoration-border underline-offset-2 outline-none hover:text-foreground hover:decoration-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
      >Settings</button>.
    </p>
  </div>
</main>
