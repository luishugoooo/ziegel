<script lang="ts">
  import { AlertCircle, Check, Download, Loader2 } from 'lucide-svelte';
  import type {
    EmbeddingsAvailability,
    NoscoAvailability,
    ToolchainId,
    ToolchainProgressEvent,
  } from '../../../../shared/ipc';
  import {
    canInstallEmbeddings,
    formatApproxDownloadSize,
    isEmbeddingsReady,
    isEmbeddingsRecommended,
    isNoscoReady,
    needsEmbeddingsSetup,
    needsNoscoInstall,
  } from '../../../../shared/setup';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import {
    formatToolchainProgress,
    toolchainProgressPercent,
  } from '../../lib/toolchain-progress';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import ZiegelMark from '../ui/ZiegelMark.svelte';

  let {
    nosco,
    noscoDownloadBytes,
    embeddings,
    openSettings,
    onComplete,
  }: {
    nosco: NoscoAvailability | null;
    noscoDownloadBytes?: number;
    embeddings: EmbeddingsAvailability | null;
    openSettings: () => void;
    onComplete: (result: {
      noscoInstalled: boolean;
      embeddingsInstalled: boolean;
    }) => void;
  } = $props();

  let noscoOverride = $state<NoscoAvailability | null>(null);
  let embeddingsOverride = $state<EmbeddingsAvailability | null>(null);
  let customizing = $state(false);
  let noscoChoice = $state<boolean | null>(null);
  let embeddingsChoice = $state<boolean | null>(null);

  let installing = $state(false);
  let skipping = $state(false);
  let activeTool = $state<ToolchainId | null>(null);
  let failedTool = $state<ToolchainId | null>(null);
  let progress = $state<ToolchainProgressEvent | null>(null);
  let error = $state('');
  let installedNoscoInRun = $state(false);
  let installedEmbeddingsInRun = $state(false);

  $effect(() => {
    void nosco;
    noscoOverride = null;
  });

  $effect(() => {
    void embeddings;
    embeddingsOverride = null;
  });

  let currentNosco = $derived(noscoOverride ?? nosco);
  let currentEmbeddings = $derived(embeddingsOverride ?? embeddings);

  let noscoReady = $derived(isNoscoReady(currentNosco));
  let embeddingsSupported = $derived(canInstallEmbeddings(currentEmbeddings));
  let embeddingsReady = $derived(isEmbeddingsReady(currentEmbeddings));
  let embeddingsRecommended = $derived(
    isEmbeddingsRecommended(currentEmbeddings),
  );

  let includeNosco = $derived(noscoReady ? true : (noscoChoice ?? true));
  let includeEmbeddings = $derived(
    embeddingsReady
      ? true
      : embeddingsSupported
        ? (embeddingsChoice ?? embeddingsRecommended)
        : false,
  );

  let willInstallNosco = $derived(
    includeNosco && needsNoscoInstall(currentNosco),
  );
  let willInstallEmbeddings = $derived(
    includeEmbeddings && needsEmbeddingsSetup(currentEmbeddings),
  );
  let needsAnyAction = $derived(willInstallNosco || willInstallEmbeddings);
  let isDefaultRecommended = $derived(
    includeNosco && includeEmbeddings === embeddingsRecommended,
  );

  let totalDownloadBytes = $derived(
    (willInstallNosco ? (noscoDownloadBytes ?? 0) : 0) +
      (willInstallEmbeddings && !currentEmbeddings?.installed
        ? (currentEmbeddings?.hardware.downloadBytes ?? 0)
        : 0),
  );
  let totalSizeLabel = $derived(formatApproxDownloadSize(totalDownloadBytes));
  let noscoSizeLabel = $derived(formatApproxDownloadSize(noscoDownloadBytes));
  let embeddingsSizeLabel = $derived(
    formatApproxDownloadSize(currentEmbeddings?.hardware.downloadBytes),
  );

  let busy = $derived(installing || skipping);
  let progressPercent = $derived(toolchainProgressPercent(progress));

  let showNoscoSummaryRow = $derived(noscoReady || includeNosco);
  let showEmbeddingsSummaryRow = $derived(
    embeddingsReady || includeEmbeddings,
  );

  $effect(() => {
    const stop = window.ziegel?.toolchains.onProgress((event) => {
      if (event.tool === activeTool) progress = event;
    });
    return () => stop?.();
  });

  async function runSetup() {
    if (busy) return;
    installing = true;
    progress = null;
    error = '';
    failedTool = null;

    let noscoDone = installedNoscoInRun;
    let embeddingsDone = installedEmbeddingsInRun;

    try {
      if (willInstallNosco) {
        activeTool = 'nosco';
        progress = null;
        const nextNosco = await window.ziegel.toolchains.install('nosco');
        noscoOverride = nextNosco;
        if (needsNoscoInstall(nextNosco)) {
          failedTool = 'nosco';
          error =
            nextNosco.error ??
            'Nosco installed, but full PDF models are still unavailable.';
          return;
        }
        noscoDone = true;
        installedNoscoInRun = true;
      }

      if (willInstallEmbeddings) {
        activeTool = 'embeddings';
        progress = null;
        const nextEmbeddings =
          currentEmbeddings?.installed && !currentEmbeddings.enabled
            ? await window.ziegel.semantic.setEmbeddingsEnabled(true)
            : await window.ziegel.toolchains.install('embeddings');
        embeddingsOverride = nextEmbeddings;
        if (!isEmbeddingsReady(nextEmbeddings)) {
          failedTool = 'embeddings';
          error =
            nextEmbeddings.error ?? 'Semantic search could not be enabled.';
          return;
        }
        embeddingsDone = true;
        installedEmbeddingsInRun = true;
      }

      activeTool = null;
      await window.ziegel.setup.complete();
      onComplete({
        noscoInstalled: noscoDone,
        embeddingsInstalled: embeddingsDone,
      });
    } catch (caught) {
      failedTool = activeTool;
      error = errorMessage(caught);
    } finally {
      installing = false;
      activeTool = null;
      progress = null;
    }
  }

  async function skipSetup() {
    if (busy) return;
    skipping = true;
    error = '';
    try {
      await window.ziegel.setup.complete();
      onComplete({
        noscoInstalled: installedNoscoInRun,
        embeddingsInstalled: installedEmbeddingsInRun,
      });
    } catch (caught) {
      error = errorMessage(caught);
    } finally {
      skipping = false;
    }
  }
</script>

<main class="grid min-h-0 flex-1 place-items-center overflow-auto px-6 py-8">
  <div class="grid w-full max-w-100 gap-4">
    <h1 class="flex items-center gap-2 text-xl font-semibold tracking-[-0.01em]">
      <ZiegelMark size={20} /> Welcome to Ziegel
    </h1>

    <section
      aria-label="First-run setup"
      class="grid gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
    >
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-xs font-semibold text-muted-foreground">
          {customizing || !isDefaultRecommended ? 'Setup' : 'Recommended setup'}
        </h2>
        {#if totalSizeLabel}
          <span class="text-xs tabular-nums text-muted-foreground">
            {totalSizeLabel}
          </span>
        {/if}
      </div>

      {#if customizing}
        <div class="grid gap-1.5">
          <div class="flex min-h-7 items-center justify-between gap-3">
            <div class:opacity-60={busy || noscoReady}>
              <Checkbox
                label="Full PDF engine · Nosco"
                disabled={busy || noscoReady}
                bind:checked={
                  () => includeNosco,
                  (value) => {
                    noscoChoice = value;
                  }
                }
              />
            </div>
            <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
              {#if noscoReady}
                <span class="inline-flex items-center gap-1 text-foreground">
                  <Check size={12} strokeWidth={1.75} class="text-ziegel-success" />
                  Ready
                </span>
              {:else if activeTool === 'nosco'}
                {formatToolchainProgress(progress, 'Installing…')}
              {:else if failedTool === 'nosco'}
                <span class="text-destructive">Failed</span>
              {:else if noscoSizeLabel}
                {noscoSizeLabel}
              {/if}
            </span>
          </div>

          <div class="flex min-h-7 items-center justify-between gap-3">
            <div class:opacity-60={busy || embeddingsReady || !embeddingsSupported}>
              <Checkbox
                label="Semantic search"
                disabled={busy || embeddingsReady || !embeddingsSupported}
                bind:checked={
                  () => includeEmbeddings,
                  (value) => {
                    embeddingsChoice = value;
                  }
                }
              />
            </div>
            <span class="min-w-0 truncate text-xs tabular-nums text-muted-foreground">
              {#if embeddingsReady}
                <span class="inline-flex items-center gap-1 text-foreground">
                  <Check size={12} strokeWidth={1.75} class="text-ziegel-success" />
                  Ready
                </span>
              {:else if !embeddingsSupported}
                {currentEmbeddings?.hardware.reasons[0] ?? 'Unavailable'}
              {:else if activeTool === 'embeddings'}
                {formatToolchainProgress(progress, 'Installing…')}
              {:else if failedTool === 'embeddings'}
                <span class="text-destructive">Failed</span>
              {:else if currentEmbeddings?.installed}
                Enable
              {:else if embeddingsSizeLabel}
                {embeddingsSizeLabel}
              {/if}
            </span>
          </div>
        </div>
      {:else}
        <ul class="grid gap-1">
          {#if showNoscoSummaryRow}
            <li class="flex min-h-7 items-center justify-between gap-3">
              <span class="flex min-w-0 items-center gap-2">
                {#if noscoReady}
                  <Check size={14} strokeWidth={1.75} class="shrink-0 text-ziegel-success" />
                {:else if activeTool === 'nosco'}
                  <Loader2 size={14} strokeWidth={1.75} class="shrink-0 animate-spin text-primary motion-reduce:animate-none" />
                {:else if failedTool === 'nosco'}
                  <AlertCircle size={14} strokeWidth={1.75} class="shrink-0 text-destructive" />
                {:else}
                  <Download size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                {/if}
                <span class="truncate">Full PDF engine · Nosco</span>
              </span>
              <span class="shrink-0 text-xs tabular-nums text-muted-foreground" role={activeTool === 'nosco' ? 'status' : undefined}>
                {#if noscoReady}
                  Ready
                {:else if activeTool === 'nosco'}
                  {formatToolchainProgress(progress, 'Installing…')}
                {:else if failedTool === 'nosco'}
                  <span class="text-destructive">Failed</span>
                {:else if noscoSizeLabel}
                  {noscoSizeLabel}
                {/if}
              </span>
            </li>
          {/if}

          {#if showEmbeddingsSummaryRow}
            <li class="flex min-h-7 items-center justify-between gap-3">
              <span class="flex min-w-0 items-center gap-2">
                {#if embeddingsReady}
                  <Check size={14} strokeWidth={1.75} class="shrink-0 text-ziegel-success" />
                {:else if activeTool === 'embeddings'}
                  <Loader2 size={14} strokeWidth={1.75} class="shrink-0 animate-spin text-primary motion-reduce:animate-none" />
                {:else if failedTool === 'embeddings'}
                  <AlertCircle size={14} strokeWidth={1.75} class="shrink-0 text-destructive" />
                {:else}
                  <Download size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                {/if}
                <span class="truncate">Semantic search</span>
              </span>
              <span class="shrink-0 text-xs tabular-nums text-muted-foreground" role={activeTool === 'embeddings' ? 'status' : undefined}>
                {#if embeddingsReady}
                  Ready
                {:else if activeTool === 'embeddings'}
                  {formatToolchainProgress(progress, 'Installing…')}
                {:else if failedTool === 'embeddings'}
                  <span class="text-destructive">Failed</span>
                {:else if currentEmbeddings?.installed}
                  Enable
                {:else if embeddingsSizeLabel}
                  {embeddingsSizeLabel}
                {/if}
              </span>
            </li>
          {/if}

          {#if !showNoscoSummaryRow && !showEmbeddingsSummaryRow}
            <li class="flex min-h-7 items-center text-xs text-muted-foreground">
              No components selected
            </li>
          {/if}
        </ul>
      {/if}

      {#if installing}
        <div class="grid gap-1.5">
          {#if customizing}
            <div class="text-xs tabular-nums text-muted-foreground" role="status">
              {formatToolchainProgress(
                progress,
                activeTool === 'embeddings'
                  ? 'Installing semantic search…'
                  : 'Installing Nosco…',
              )}
            </div>
          {/if}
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
            Setting up…
          {:else if !needsAnyAction}
            Continue
          {:else}
            <Download size={14} strokeWidth={1.75} />
            {error
              ? 'Retry setup'
              : isDefaultRecommended
                ? 'Recommended setup'
                : 'Install selected'}
          {/if}
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          aria-expanded={customizing}
          onclick={() => {
            customizing = !customizing;
          }}
        >
          {customizing ? 'Hide options' : 'Customize'}
        </Button>
      </div>
    </section>

    <div class="flex items-center justify-between gap-4 text-xs text-muted-foreground">
      <button
        type="button"
        disabled={busy}
        onclick={() => void skipSetup()}
        class="cursor-pointer rounded-sm text-muted-foreground underline decoration-border underline-offset-2 outline-none hover:text-foreground hover:decoration-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
      >
        {failedTool === 'embeddings' && noscoReady
          ? 'Continue without semantic search'
          : 'Skip for now'}
      </button>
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
