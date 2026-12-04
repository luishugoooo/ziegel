<script module lang="ts">
  const closingPreviews = new Map<string, Promise<void>>();
</script>

<script lang="ts">
  import { CircleX, Download, Ellipsis, Link2, Minus, Plus, Scan } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import {
    ZIEGEL_PREVIEW_SOURCE,
    type HostToPreviewMessage,
    type PreviewToHostMessage,
  } from '../../../../shared/typst-preview-bridge';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { stepZoom, zoomSteps } from '../pdf/pdf-model';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Select from '../ui/Select.svelte';

  type HostMessagePayload = HostToPreviewMessage extends infer M
    ? M extends { source: typeof ZIEGEL_PREVIEW_SOURCE }
      ? Omit<M, 'source'>
      : never
    : never;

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
  let failed = $derived(Boolean(workbench.typst.typstErrorFor(filePath)));
  let iframeRevision = $state(0);
  let status = $derived(workbench.typst.previewStatus[filePath]);
  let needsReload = false;

  function resetView(url = '') {
    previewUrl = url;
    ready = false;
    renderReady = false;
    startFailed = false;
    pageNumber = 1;
    totalPages = 0;
  }

  $effect(() => {
    const path = filePath;
    void revision;
    const projectKey = untrack(() => workbench.project.projectKey);
    const session = `${projectKey}\0${path}`;
    const isCurrentProject = () => workbench.project.projectKey === projectKey;
    let active = true;
    let started = false;
    const api = window.ziegel.typst;
    needsReload = false;
    resetView();
    const previousClose = closingPreviews.get(session);
    const start = (async () => {
      await previousClose;
      if (!active || !isCurrentProject()) return;
      started = true;
      const result = await api.previewStart(path);
      if (active && isCurrentProject()) previewUrl = result.url;
    })().catch(() => {
      if (active && isCurrentProject() && workbench.typst.previewStatus[path]?.status !== 'ready') startFailed = true;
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
    if (status?.status === 'error' && untrack(() => previewUrl)) {
      needsReload = true;
      return;
    }
    if (status?.status !== 'ready' || !status.url) return;
    const currentUrl = untrack(() => previewUrl);
    if (currentUrl === status.url && !needsReload) return;
    if (currentUrl === status.url) iframeRevision = untrack(() => iframeRevision + 1);
    needsReload = false;
    resetView(status.url);
  });

  $effect(() => {
    progress = false;
    if (status?.status !== 'compiling') return;
    const timer = setTimeout(() => { progress = true; }, 300);
    return () => clearTimeout(timer);
  });

  function post(message: HostMessagePayload) {
    if (previewOrigin)
      iframe?.contentWindow?.postMessage({ source: ZIEGEL_PREVIEW_SOURCE, ...message }, previewOrigin);
  }

  $effect(() => {
    if (!ready || !iframe) return;
    const dark = theme.dark;
    const dimPagesInDark = theme.dimPagesInDark;
    void tick().then(() => {
      if (!ready) return;
      const styles = getComputedStyle(document.documentElement);
      const token = (name: string) => styles.getPropertyValue(name).trim();
      post({ type: 'theme', tokens: {
        dark, dimPagesInDark,
        canvas: token('--ziegel-canvas'),
        paper: token('--ziegel-paper'),
        shadowPaper: token('--ziegel-shadow-paper'),
        pageFilter: token('--ziegel-page-filter'),
        scrollbar: token('--ziegel-scrollbar'),
        pdfSelection: token('--ziegel-pdf-selection'),
        primary: token('--primary'),
      } });
    });
  });

  $effect(() => {
    if (!ready) return;
    post({ type: 'scroll-sync', enabled: workbench.typst.typstSyncScroll });
  });

  function sendZoom(value: 'width' | number) {
    post(value === 'width'
      ? { type: 'zoom', mode: 'width' }
      : { type: 'zoom', mode: 'percent', value });
  }

  function changeZoom(value: 'width' | number) {
    zoom = value;
    sendZoom(value);
  }

  function receive(event: MessageEvent<PreviewToHostMessage>) {
    if (!iframe || event.source !== iframe.contentWindow || event.origin !== previewOrigin ||
      event.data?.source !== ZIEGEL_PREVIEW_SOURCE) return;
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
      case 'open-external':
        if (typeof message.url === 'string' && /^(https?:|mailto:)/i.test(message.url))
          void window.ziegel.shell.openExternal(message.url).catch(console.error);
        break;
      case 'shortcut':
        if (message.key === '=' || message.key === '+') changeZoom(stepZoom(percent, 1));
        else if (message.key === '-') changeZoom(stepZoom(percent, -1));
        else if (message.key === '0') changeZoom(100);
        else onShortcut(message);
        break;
      case 'render-status':
        renderReady = renderReady || message.ready;
        break;
    }
  }
</script>

<svelte:window onmessage={receive} />

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome grid min-h-8 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-1 border-b px-1.5 py-0.5">
    <span class="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground">{totalPages ? pageNumber : '–'} / {totalPages || '–'}</span>
    <div class="flex items-center gap-0.5 text-xs tabular-nums">
      <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1))} disabled={!ready}><Minus size={14} /></button>
      <Select
        label="Preview zoom"
        class="h-6 w-auto shrink-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-xs tabular-nums hover:bg-accent"
        value={String(zoom)}
        disabled={!ready}
        options={[
          { value: 'width', label: 'Fit width' },
          ...(typeof zoom === 'number' && !zoomSteps.some((step) => step === zoom)
            ? [{ value: String(zoom), label: `${Math.round(zoom)}%` }]
            : []),
          ...zoomSteps.map((step) => ({
            value: String(step),
            label: `${step}%`,
          })),
        ]}
        onValueChange={(value) => {
          changeZoom(value === 'width' ? 'width' : Number(value));
        }}
      />
      <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1))} disabled={!ready}><Plus size={14} /></button>
      <button type="button" class={icon} title="Fit width" aria-label="Fit width" onclick={() => changeZoom('width')} disabled={!ready}><Scan size={14} /></button>
    </div>
    <div class="flex items-center justify-self-end gap-0.5">
      <button type="button" class={icon} class:bg-accent={workbench.typst.typstSyncScroll} class:text-primary={workbench.typst.typstSyncScroll} aria-pressed={workbench.typst.typstSyncScroll} title="Sync scroll" aria-label="Sync scroll" onclick={() => { workbench.typst.typstSyncScroll = !workbench.typst.typstSyncScroll; }}><Link2 size={14} /></button>
      <button type="button" class={icon} title="Export PDF" aria-label="Export PDF" disabled={workbench.typst.exporting[filePath]} onclick={() => void workbench.typst.exportTypst(filePath)}><Download size={14} /></button>
      <DropdownMenu label="Preview actions" title="Preview actions" align="end" items={[{ label: 'Restart preview', action: () => { revision++; } }]}>
        {#snippet trigger()}<Ellipsis size={14} />{/snippet}
      </DropdownMenu>
    </div>
  </div>

  <div class="relative min-h-0 flex-1 bg-ziegel-canvas">
    {#if previewUrl}
      {#key iframeRevision}
        <iframe bind:this={iframe} src={previewUrl} sandbox="allow-scripts allow-same-origin" title="Typst preview" class="block h-full w-full border-0"></iframe>
      {/key}
    {/if}
    {#if startFailed || status?.status === 'error' && !failed && !renderReady && !totalPages}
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
    {:else if status?.status === 'error' && (renderReady || totalPages)}
      <span class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover" role="status" title={status.message}>
        <CircleX size={12} class="text-destructive" />Showing last successful build
      </span>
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
