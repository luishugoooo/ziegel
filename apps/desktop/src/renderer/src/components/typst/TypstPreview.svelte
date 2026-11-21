<script lang="ts">
  import type { TypstCompileResult } from '@maple/shared';
  import { CircleX, Download, Minus, Plus, RotateCw } from 'lucide-svelte';
  import { tick } from 'svelte';
  import type { ToolchainProgressEvent } from '../../../../shared/ipc';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import { formatToolchainProgress } from '../../lib/toolchain-progress';
  import { stepZoom, zoomSteps } from '../pdf/pdf-model';
  import Button from '../ui/Button.svelte';

  interface Props {
    filePath: string;
    compileResult: TypstCompileResult | null;
    compiling: boolean;
    dimPagesInDark?: boolean;
    onExportPdf: (path: string) => void;
    onJumpToSourceLine?: (line: number, column?: number) => void;
    onOpenDiagnostics?: () => void;
    onRecompile?: (path: string) => void;
  }

  let { filePath, compileResult, compiling, dimPagesInDark = true, onExportPdf, onOpenDiagnostics, onRecompile }: Props = $props();
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent disabled:opacity-50';
  let lastBuild = $state.raw<{ path: string; result: TypstCompileResult }>();
  let pages = $state.raw<{ url: string; width: number; height: number }[]>([]);
  let pageNumber = $state(1);
  let progress = $state(false);
  let scroll = $state<HTMLDivElement>();
  let width = $state(0);
  let zoom = $state<'width' | number>('width');
  let typstMissing = $state(false);
  let installingTypst = $state(false);
  let installProgress = $state<ToolchainProgressEvent | null>(null);
  let installError = $state('');
  let fit = $derived(pages.length ? Math.max(10, Math.floor((width - 48) / Math.max(...pages.map((page) => page.width)) * 100)) : 100);
  let percent = $derived(zoom === 'width' ? fit : zoom);
  let failed = $derived(compileResult?.success === false);

  $effect(() => {
    const result = compileResult;
    if (!result || result.success) {
      typstMissing = false;
      installError = '';
      return;
    }
    let cancelled = false;
    void window.maple?.typst
      .checkAvailability()
      .then((status) => {
        if (!cancelled) typstMissing = !status.available;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (!installingTypst) return;
    return window.maple?.toolchains.onProgress((event) => {
      if (event.tool === 'typst') installProgress = event;
    });
  });

  async function installTypst() {
    if (installingTypst) return;
    installingTypst = true;
    installProgress = null;
    installError = '';
    try {
      const status = await window.maple.toolchains.install('typst');
      if (status.available) {
        typstMissing = false;
        onRecompile?.(filePath);
      } else {
        typstMissing = true;
        installError = status.error ?? 'Typst could not be started after installation.';
      }
    } catch (error) {
      installError = errorMessage(error);
    } finally {
      installingTypst = false;
      installProgress = null;
    }
  }

  $effect(() => {
    const path = filePath;
    const result = compileResult;
    if (result?.success && result.pages.length) lastBuild = { path, result };
  });

  $effect(() => {
    const build = lastBuild;
    if (build?.path !== filePath) {
      pages = [];
      pageNumber = 1;
      return;
    }
    const images = build.result.pages.map((svg) => {
      const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      const dimensions = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
      const svgWidth = dimensions?.[2] || Number.parseFloat(root.getAttribute('width') ?? '') || 595;
      const svgHeight = dimensions?.[3] || Number.parseFloat(root.getAttribute('height') ?? '') || 842;
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      return { url, width: svgWidth * 4 / 3, height: svgHeight * 4 / 3 };
    });
    pages = images;
    void tick().then(trackPage);
    return () => { for (const { url } of images) URL.revokeObjectURL(url); };
  });

  $effect(() => {
    if (!compiling) {
      progress = false;
      return;
    }
    const timer = setTimeout(() => { progress = true; }, 300);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const container = scroll;
    if (!container) return;
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      changeZoom(stepZoom(percent, -event.deltaY), event);
    }
    container.addEventListener('wheel', wheel, { passive: false });
    return () => container.removeEventListener('wheel', wheel);
  });

  function trackPage() {
    if (!scroll || !pages.length) return;
    const reference = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.35;
    const elements = scroll.querySelectorAll<HTMLElement>('[data-typst-page]');
    let low = 0;
    let high = elements.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (elements[middle].getBoundingClientRect().top <= reference) low = middle;
      else high = middle - 1;
    }
    pageNumber = low + 1;
  }

  function changeZoom(value: 'width' | number, event?: WheelEvent) {
    const container = scroll;
    const current = container?.querySelector<HTMLElement>(`[data-typst-page="${pageNumber}"]`);
    const target = event?.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-typst-page]') ?? current : current;
    const bounds = target?.getBoundingClientRect();
    zoom = value;
    if (!container || !target || !bounds) return;
    const view = container.getBoundingClientRect();
    const point = { x: event?.clientX ?? view.left + view.width / 2, y: event?.clientY ?? view.top + view.height / 3 };
    const ratio = { x: (point.x - bounds.left) / bounds.width, y: (point.y - bounds.top) / bounds.height };
    void tick().then(() => {
      if (!target.isConnected) return;
      const next = target.getBoundingClientRect();
      container.scrollLeft += next.left + next.width * ratio.x - point.x;
      container.scrollTop += next.top + next.height * ratio.y - point.y;
      trackPage();
    });
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5 border-b px-1.5 py-0.5">
    <span class="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground">{pages.length ? pageNumber : '–'} / {pages.length || '–'}</span>
    <div class="flex items-center gap-0.5 text-xs tabular-nums">
      <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1))} disabled={!pages.length}><Minus size={14} /></button>
      <select class="h-6 w-auto shrink-0 rounded-sm px-1.5 hover:bg-accent" aria-label="Preview zoom" onchange={(event) => changeZoom(event.currentTarget.value === 'width' ? 'width' : Number(event.currentTarget.value))} disabled={!pages.length}>
        <option value="width" selected={zoom === 'width'}>{zoom === 'width' ? `${fit}% · Fit width` : 'Fit width'}</option>
        {#each zoomSteps as step (step)}<option value={step} selected={zoom === step}>{step}%</option>{/each}
      </select>
      <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1))} disabled={!pages.length}><Plus size={14} /></button>
    </div>
    <div class="flex items-center gap-0.5">
      <button type="button" class="flex h-6 items-center gap-1 rounded-sm px-1.5 text-xs hover:bg-accent disabled:opacity-50" title="Export PDF" aria-label="Export PDF" disabled={compiling || !pages.length || failed} onclick={() => onExportPdf(filePath)}><Download size={14} /><span class="hidden sm:inline">Export PDF</span></button>
      <button type="button" class={icon} title="Recompile" aria-label="Recompile" disabled={compiling || installingTypst || !onRecompile} onclick={() => onRecompile?.(filePath)}><RotateCw size={14} /></button>
    </div>
  </div>

  <div class="relative min-h-0 flex-1">
    {#if progress}
      <div class="absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden" role="progressbar" aria-label="Compiling Typst">
        <div class="progress h-full w-1/3 bg-primary/60"></div>
      </div>
    {/if}
    {#if failed && pages.length}
      {#if typstMissing}
        <div class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-2 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover">
          <CircleX size={12} class="text-destructive" />
          <span class="tabular-nums">{installingTypst ? formatToolchainProgress(installProgress, 'Installing Typst…') : 'Typst CLI unavailable'}</span>
          {#if !installingTypst}
            <button type="button" class="rounded-sm px-1 text-maple-link hover:bg-accent" onclick={() => void installTypst()}>Install Typst</button>
          {/if}
        </div>
      {:else}
        <button type="button" class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover hover:bg-accent" onclick={() => onOpenDiagnostics?.()}>
          <CircleX size={12} class="text-destructive" />Showing last successful build
        </button>
      {/if}
    {/if}
    <div class="h-full overflow-auto bg-maple-canvas" bind:this={scroll} bind:clientWidth={width} onscroll={trackPage}>
      {#if pages.length}
        <div class="mx-auto flex w-max min-w-full flex-col items-center gap-4 p-6">
          {#each pages as page, index (index)}
            <img class="block max-w-none shrink-0 bg-maple-paper shadow-paper" class:dim={dimPagesInDark} data-typst-page={index + 1} src={page.url} alt="Typst page {index + 1}" style:width="{page.width * percent / 100}px" style:height="{page.height * percent / 100}px" loading={index > 1 ? 'lazy' : 'eager'} draggable="false" />
          {/each}
        </div>
      {:else}
        <div class="grid h-full place-content-center justify-items-center gap-2 p-6 text-center text-xs text-muted-foreground" role="status">
          {#if installingTypst}
            <span class="tabular-nums">{formatToolchainProgress(installProgress, 'Installing Typst…')}</span>
          {:else if compiling}
            Compiling Typst…
          {:else if failed && typstMissing}
            <span>Typst CLI is not installed.</span>
            <Button size="sm" variant="outline" onclick={() => void installTypst()}>Install Typst</Button>
            {#if installError}<p role="alert" class="max-w-xs wrap-break-word text-xs text-destructive">{installError}</p>{/if}
          {:else if failed}
            The Typst file could not compile.
            {#if onOpenDiagnostics}<button type="button" class="rounded-sm px-2 py-1 text-maple-link hover:bg-accent" onclick={onOpenDiagnostics}>Open diagnostics</button>{/if}
          {:else}
            No preview yet.
          {/if}
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .dim { filter: var(--maple-page-filter); }
  .progress { animation: compile-progress 1.2s ease-in-out infinite; }
  @keyframes compile-progress {
    from { transform: translateX(-100%); }
    to { transform: translateX(300%); }
  }
  @media (prefers-reduced-motion: reduce) { .progress { animation: none; width: 100%; } }
</style>
