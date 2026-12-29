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
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Select from '../ui/Select.svelte';
  import Tooltip from '../ui/Tooltip.svelte';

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
  let sessionStarted = $state(false);
  let failed = $derived(Boolean(workbench.typst.typstErrorFor(filePath)));
  let status = $derived(workbench.typst.previewStatus[filePath]);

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
    const workspaceKey = untrack(() => workbench.workspace.workspaceKey);
    const session = `${workspaceKey}\0${path}`;
    const isCurrentWorkspace = () => workbench.workspace.workspaceKey === workspaceKey;
    let active = true;
    let started = false;
    const api = window.ziegel.typst;
    resetView();
    sessionStarted = false;
    const previousClose = closingPreviews.get(session);
    const start = (async () => {
      await previousClose;
      if (!active || !isCurrentWorkspace()) return;
      started = true;
      sessionStarted = true;
      const result = await api.previewStart(path);
      if (
        active &&
        isCurrentWorkspace() &&
        untrack(() => previewUrl) !== result.url
      ) {
        resetView(result.url);
      }
    })().catch(() => {
      if (active && isCurrentWorkspace() && workbench.typst.previewStatus[path]?.status !== 'ready') startFailed = true;
    });
    return () => {
      active = false;
      const close = start.then(async () => {
        if (started && isCurrentWorkspace()) await api.previewKill(path);
      }).catch(console.error);
      closingPreviews.set(session, close);
      void close.then(() => {
        if (closingPreviews.get(session) === close) closingPreviews.delete(session);
      });
    };
  });

  $effect(() => {
    if (!sessionStarted || status?.status !== 'ready' || !status.url) return;
    const currentUrl = untrack(() => previewUrl);
    if (currentUrl === status.url) return;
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

<div class="@container relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5 border-b px-1.5 py-0.5 @[340px]:grid @[340px]:grid-cols-[1fr_auto_1fr] @[340px]:gap-1">
    <span class="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground">{totalPages ? pageNumber : '–'} / {totalPages || '–'}</span>
    <div class="flex items-center gap-0.5 text-xs tabular-nums">
      <Tooltip label="Zoom out" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Zoom out"
            onclick={() => changeZoom(stepZoom(percent, -1))}
            disabled={!ready}
          ><Minus size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Select
        label="Preview zoom"
        class="h-6 w-auto shrink-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-xs tabular-nums hover:bg-accent"
        value={String(zoom)}
        disabled={!ready}
        options={[
          { value: 'width', label: 'Fit width', triggerLabel: `${Math.round(percent)}%` },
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
      <Tooltip label="Zoom in" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Zoom in"
            onclick={() => changeZoom(stepZoom(percent, 1))}
            disabled={!ready}
          ><Plus size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Tooltip label="Fit width" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class={zoom === 'width' ? 'bg-accent/70 text-foreground' : 'text-muted-foreground hover:text-foreground'}
            aria-label="Fit width"
            aria-pressed={zoom === 'width'}
            onclick={() => changeZoom('width')}
            disabled={!ready}
          ><Scan size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
    </div>
    <div class="flex items-center justify-self-end gap-0.5">
      <Tooltip label="Sync scroll" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class={workbench.typst.typstSyncScroll ? 'bg-accent text-primary hover:bg-accent hover:text-primary' : 'text-muted-foreground hover:text-foreground'}
            aria-pressed={workbench.typst.typstSyncScroll}
            aria-label="Sync scroll"
            onclick={() => { workbench.typst.typstSyncScroll = !workbench.typst.typstSyncScroll; }}
          ><Link2 size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Tooltip label="Export PDF" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Export PDF"
            disabled={workbench.typst.exporting[filePath]}
            onclick={() => void workbench.typst.exportTypst(filePath)}
          ><Download size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <DropdownMenu label="Preview actions" title="Preview actions" class="text-muted-foreground hover:text-foreground" align="end" items={[{ label: 'Restart preview', action: () => { revision++; } }]}>
        {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
      </DropdownMenu>
    </div>
  </div>

  <div class="relative min-h-0 flex-1 bg-ziegel-canvas">
    {#if previewUrl}
      <iframe bind:this={iframe} src={previewUrl} sandbox="allow-scripts allow-same-origin" title="Typst preview" class="block h-full w-full border-0"></iframe>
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
      <button type="button" class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40" onclick={onOpenDiagnostics}>
        <CircleX size={12} strokeWidth={1.75} class="text-destructive" />{renderReady || totalPages ? 'Showing last successful build' : 'View diagnostics'}
      </button>
    {:else if status?.status === 'error' && (renderReady || totalPages)}
      <span class="absolute top-3 left-1/2 z-10 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs whitespace-nowrap shadow-popover" role="status" title={status.message}>
        <CircleX size={12} strokeWidth={1.75} class="text-destructive" />Showing last successful build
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
