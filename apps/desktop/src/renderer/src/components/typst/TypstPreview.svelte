<script module lang="ts">
  const closingPreviews = new Map<string, Promise<void>>();
</script>

<script lang="ts">
  import { CircleX, Download, Ellipsis, Link2, Minus, Plus, Scan } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import {
    MAPLE_PREVIEW_SOURCE,
    type HostToPreviewMessage,
    type PreviewToHostMessage,
  } from '../../../../shared/typst-preview-bridge';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { stepZoom, zoomSteps } from '../pdf/pdf-model';

  interface Props {
    filePath: string;
    onOpenDiagnostics: () => void;
    onShortcut: (event: Extract<PreviewToHostMessage, { type: 'shortcut' }>) => void;
  }

  let { filePath, onOpenDiagnostics, onShortcut }: Props = $props();
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent disabled:opacity-50';
  let iframe = $state<HTMLIFrameElement>();
  let previewUrl = $state('');
  let previewOrigin = $derived(previewUrl ? new URL(previewUrl).origin : '');
  let ready = $state(false);
  let renderReady = $state(false);
  let pageNumber = $state(1);
  let totalPages = $state(0);
  let progress = $state(false);
  let zoom = $state<'width' | number>('width');
  let percent = $state(100);
  let revision = $state(0);
  let startFailed = $state(false);
  let menuOpen = $state(false);
  let overflowButton: HTMLButtonElement;
  let restartButton = $state<HTMLButtonElement>();
  let failed = $derived(workbench.typstDiagnostics[filePath]?.some((entry) => entry.severity === 'error') ?? false);
  let status = $derived(workbench.typstPreviewStatus[filePath]);

  $effect(() => {
    const path = filePath;
    void revision;
    const project = untrack(() => workbench.snapshot);
    const session = JSON.stringify([project?.project.meta.id, project?.path, path]);
    const isCurrentProject = () => workbench.snapshot?.project.meta.id === project?.project.meta.id &&
      workbench.snapshot?.path === project?.path;
    let active = true;
    let started = false;
    const api = window.maple.typst;
    previewUrl = '';
    ready = false;
    renderReady = false;
    startFailed = false;
    pageNumber = 1;
    totalPages = 0;
    const previousClose = closingPreviews.get(session);
    const start = (async () => {
      await previousClose;
      if (!active || !isCurrentProject()) return;
      started = true;
      const result = await api.previewStart(path);
      if (active && isCurrentProject()) previewUrl = result.url;
    })().catch(() => {
      if (active && isCurrentProject()) startFailed = true;
    });
    return () => {
      active = false;
      const close = start.then(async () => {
        if (started && isCurrentProject()) await api.previewKill(path);
      }).catch(console.error);
      closingPreviews.set(session, close);
      void close.then(() => {
        if (closingPreviews.get(session) === close) closingPreviews.delete(session);
      });
    };
  });

  $effect(() => {
    progress = false;
    if (status?.status !== 'compiling') return;
    const timer = setTimeout(() => { progress = true; }, 300);
    return () => clearTimeout(timer);
  });

  function post(message: HostToPreviewMessage) {
    if (previewOrigin) iframe?.contentWindow?.postMessage(message, previewOrigin);
  }

  $effect(() => {
    if (!ready || !iframe) return;
    const dark = theme.dark;
    const dimPagesInDark = theme.dimPagesInDark;
    void tick().then(() => {
      if (!ready) return;
      const styles = getComputedStyle(document.documentElement);
      const token = (name: string) => styles.getPropertyValue(name).trim();
      post({ source: MAPLE_PREVIEW_SOURCE, type: 'theme', tokens: {
        dark, dimPagesInDark,
        canvas: token('--maple-canvas'),
        paper: token('--maple-paper'),
        shadowPaper: token('--maple-shadow-paper'),
        pageFilter: token('--maple-page-filter'),
        scrollbar: token('--maple-scrollbar'),
        pdfSelection: token('--maple-pdf-selection'),
        primary: token('--primary'),
      } });
    });
  });

  $effect(() => {
    if (!ready) return;
    post({ source: MAPLE_PREVIEW_SOURCE, type: 'scroll-sync', enabled: workbench.typstSyncScroll });
  });

  function sendZoom(value: 'width' | number) {
    post(value === 'width'
      ? { source: MAPLE_PREVIEW_SOURCE, type: 'zoom', mode: 'width' }
      : { source: MAPLE_PREVIEW_SOURCE, type: 'zoom', mode: 'percent', value });
  }

  function changeZoom(value: 'width' | number) {
    zoom = value;
    sendZoom(value);
  }

  function receive(event: MessageEvent<PreviewToHostMessage>) {
    if (!iframe || event.source !== iframe.contentWindow || event.origin !== previewOrigin ||
      event.data?.source !== MAPLE_PREVIEW_SOURCE) return;
    const message = event.data;
    switch (message.type) {
      case 'ready':
        ready = true;
        sendZoom(zoom);
        break;
      case 'state':
        pageNumber = message.pageNumber;
        totalPages = message.totalPages;
        percent = message.zoomPercent;
        zoom = message.zoomMode === 'width' ? 'width' : message.zoomPercent;
        break;
      case 'shortcut':
        onShortcut(message);
        break;
      case 'render-status':
        renderReady = renderReady || message.ready;
        break;
    }
  }

  function dismissMenu(event: PointerEvent) {
    if (event.target instanceof Element && !event.target.closest('[data-preview-overflow]')) menuOpen = false;
  }

  function toggleMenu() {
    menuOpen = !menuOpen;
    if (menuOpen) void tick().then(() => restartButton?.focus());
  }

  function restart() {
    menuOpen = false;
    revision++;
    overflowButton.focus();
  }
</script>

<svelte:window onmessage={receive} onpointerdown={dismissMenu} />

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome grid min-h-8 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-1 border-b px-1.5 py-0.5">
    <span class="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground">{totalPages ? pageNumber : '–'} / {totalPages || '–'}</span>
    <div class="flex items-center gap-0.5 text-xs tabular-nums">
      <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1))} disabled={!ready}><Minus size={14} /></button>
      <select class="h-6 w-auto shrink-0 rounded-sm px-1 hover:bg-accent" aria-label="Preview zoom" value={zoom} onchange={(event) => changeZoom(event.currentTarget.value === 'width' ? 'width' : Number(event.currentTarget.value))} disabled={!ready}>
        <option value="width">Fit width</option>
        {#if typeof zoom === 'number' && !zoomSteps.some((step) => step === zoom)}
          <option value={zoom}>{Math.round(zoom)}%</option>
        {/if}
        {#each zoomSteps as step (step)}<option value={step}>{step}%</option>{/each}
      </select>
      <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1))} disabled={!ready}><Plus size={14} /></button>
      <button type="button" class={icon} title="Fit width" aria-label="Fit width" onclick={() => changeZoom('width')} disabled={!ready}><Scan size={14} /></button>
    </div>
    <div class="flex items-center justify-self-end gap-0.5">
      <button type="button" class={icon} class:bg-accent={workbench.typstSyncScroll} class:text-primary={workbench.typstSyncScroll} aria-pressed={workbench.typstSyncScroll} title="Sync scroll" aria-label="Sync scroll" onclick={() => { workbench.typstSyncScroll = !workbench.typstSyncScroll; }}><Link2 size={14} /></button>
      <button type="button" class={icon} title="Export PDF" aria-label="Export PDF" disabled={failed || workbench.typstExporting[filePath]} onclick={() => void workbench.exportTypst(filePath)}><Download size={14} /></button>
      <div class="relative" data-preview-overflow>
        <button bind:this={overflowButton} type="button" class={icon} title="Preview actions" aria-label="Preview actions" aria-expanded={menuOpen} onclick={toggleMenu}><Ellipsis size={14} /></button>
        {#if menuOpen}
          <div class="absolute top-full right-0 z-20 mt-1 w-max rounded-md border bg-popover p-1 shadow-popover">
            <button bind:this={restartButton} type="button" class="rounded-sm px-2 py-1 text-xs hover:bg-accent" onclick={restart} onkeydown={(event) => {
              if (event.key === 'Escape') { menuOpen = false; overflowButton.focus(); }
            }}>Restart preview</button>
          </div>
        {/if}
      </div>
    </div>
  </div>

  <div class="relative min-h-0 flex-1 bg-maple-canvas">
    {#if previewUrl}
      <iframe bind:this={iframe} src={previewUrl} sandbox="allow-scripts allow-same-origin" title="Typst preview" class="block h-full w-full border-0"></iframe>
    {/if}
    {#if startFailed || status?.status === 'error' && !failed && !renderReady}
      <div class="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-xs text-muted-foreground" role="status">
        {status?.message ?? 'Could not start the Typst preview.'}
      </div>
    {/if}
    {#if progress}
      <div class="absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden" role="progressbar" aria-label="Compiling Typst">
        <div class="progress h-full w-1/3 bg-primary/60"></div>
      </div>
    {/if}
    {#if failed}
      <button type="button" class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover hover:bg-accent" onclick={onOpenDiagnostics}>
        <CircleX size={12} class="text-destructive" />{renderReady || totalPages ? 'Showing last successful build' : 'View diagnostics'}
      </button>
    {/if}
  </div>
</div>

<style>
  .progress { animation: compile-progress 1.2s ease-in-out infinite; }
  @keyframes compile-progress {
    from { transform: translateX(-100%); }
    to { transform: translateX(300%); }
  }
  @media (prefers-reduced-motion: reduce) { .progress { animation: none; width: 100%; } }
</style>
