<script lang="ts">
  import { ExternalLink, FolderOpen, Minus, Plus, Scan } from 'lucide-svelte';
  import { formatAssetSize, typstImageMimeType } from '../../lib/typst-tree';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { stepZoom, zoomSteps } from '../pdf/pdf-model';
  import Button from '../ui/Button.svelte';
  import Select from '../ui/Select.svelte';
  import Tooltip from '../ui/Tooltip.svelte';

  interface Props {
    filePath: string;
  }

  let { filePath }: Props = $props();
  const VIEWPORT_PADDING = 48; // p-6 (24px) on each side

  let blobUrl = $state('');
  let loadError = $state('');
  let loading = $state(true);
  let naturalWidth = $state(0);
  let naturalHeight = $state(0);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let zoom = $state<'fit' | number>('fit');
  let revision = $state(0);

  let asset = $derived(
    workbench.workspace.snapshot?.typstAssets.find((entry) => entry.path === filePath),
  );
  let displayPath = $derived(
    filePath.startsWith('typst/') ? filePath.slice('typst/'.length) : filePath,
  );
  let fitPercent = $derived.by(() => {
    if (!naturalWidth || !naturalHeight || !viewportWidth || !viewportHeight) return 100;
    const availW = Math.max(1, viewportWidth - VIEWPORT_PADDING);
    const availH = Math.max(1, viewportHeight - VIEWPORT_PADDING);
    const scale = Math.min(1, availW / naturalWidth, availH / naturalHeight);
    return scale * 100;
  });
  let percent = $derived(typeof zoom === 'number' ? zoom : fitPercent);
  let metaTitle = $derived(
    [
      filePath,
      naturalWidth && naturalHeight ? `${naturalWidth} × ${naturalHeight}` : '',
      asset ? formatAssetSize(asset.sizeBytes) : '',
    ]
      .filter(Boolean)
      .join(' · '),
  );

  $effect(() => {
    const path = filePath;
    void revision;
    let active = true;
    let createdUrl = '';
    loading = true;
    loadError = '';
    blobUrl = '';
    naturalWidth = 0;
    naturalHeight = 0;

    void window.ziegel.typst
      .readAsset(path)
      .then((bytes) => {
        if (!active) return;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const blob = new Blob([copy], { type: typstImageMimeType(path) });
        createdUrl = URL.createObjectURL(blob);
        blobUrl = createdUrl;
        loading = false;
      })
      .catch((error) => {
        if (!active) return;
        loadError = errorMessage(error) || 'Could not load image asset.';
        loading = false;
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  });

  function openExternal() {
    void workbench.workspace.run(() => window.ziegel.typst.openExternal(filePath));
  }

  function reveal() {
    void workbench.workspace.run(() => window.ziegel.typst.reveal(filePath));
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome @container flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-b px-2 py-0.5 text-xs">
    <div class="flex min-w-0 items-center gap-2 text-muted-foreground">
      <span class="truncate font-mono text-foreground" title={metaTitle}>{displayPath}</span>
      {#if naturalWidth && naturalHeight}
        <span class="hidden shrink-0 text-2xs tabular-nums @[460px]:inline">{naturalWidth} × {naturalHeight}</span>
      {/if}
      {#if asset}
        <span class="hidden shrink-0 text-2xs tabular-nums @[520px]:inline">{formatAssetSize(asset.sizeBytes)}</span>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-0.5 tabular-nums">
      <Tooltip label="Zoom out" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Zoom out"
            disabled={!blobUrl}
            onclick={() => { zoom = stepZoom(percent, -1); }}
          ><Minus size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Select
        label="Image zoom"
        class="h-6 w-auto shrink-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-xs tabular-nums hover:bg-accent"
        value={zoom === 'fit' ? 'fit' : String(zoom)}
        disabled={!blobUrl}
        options={[
          { value: 'fit', label: 'Fit', triggerLabel: `${Math.round(percent)}%` },
          ...(typeof zoom === 'number' && !zoomSteps.includes(zoom)
            ? [{ value: String(zoom), label: `${zoom}%` }]
            : []),
          ...zoomSteps.map((step) => ({
            value: String(step),
            label: `${step}%`,
          })),
        ]}
        onValueChange={(value) => {
          zoom = value === 'fit' ? 'fit' : Number(value);
        }}
      />
      <Tooltip label="Zoom in" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Zoom in"
            disabled={!blobUrl}
            onclick={() => { zoom = stepZoom(percent, 1); }}
          ><Plus size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Tooltip label="Fit to pane" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class={zoom === 'fit' ? 'bg-accent/70 text-foreground' : 'text-muted-foreground hover:text-foreground'}
            aria-label="Fit to pane"
            aria-pressed={zoom === 'fit'}
            disabled={!blobUrl}
            onclick={() => { zoom = 'fit'; }}
          ><Scan size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <span class="mx-1 h-4 w-px bg-border" aria-hidden="true"></span>
      <Tooltip label="Open externally" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Open externally"
            onclick={openExternal}
          ><ExternalLink size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
      <Tooltip label="Reveal in folder" side="bottom">
        {#snippet trigger(props)}
          <Button
            {...props}
            size="icon"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Reveal in folder"
            onclick={reveal}
          ><FolderOpen size={14} strokeWidth={1.75} /></Button>
        {/snippet}
      </Tooltip>
    </div>
  </div>

  <div
    bind:clientWidth={viewportWidth}
    bind:clientHeight={viewportHeight}
    class="min-h-0 flex-1 overflow-auto bg-ziegel-canvas p-6"
  >
    {#if loading}
      <div class="grid h-full place-items-center text-xs text-muted-foreground" role="status">
        Loading image…
      </div>
    {:else if loadError}
      <div class="grid h-full place-content-center justify-items-center gap-2 text-xs text-muted-foreground">
        <p>{loadError}</p>
        <button
          type="button"
          class="rounded-sm border px-2 py-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          onclick={() => { revision++; }}
        >Retry</button>
      </div>
    {:else if blobUrl}
      <div class="grid min-h-full w-max min-w-full place-items-center">
        <img
          src={blobUrl}
          alt={displayPath}
          class="max-w-none bg-ziegel-paper shadow-paper"
          style:width={naturalWidth ? `${naturalWidth * percent / 100}px` : undefined}
          style:filter="var(--ziegel-page-filter)"
          onload={(event) => {
            const img = event.currentTarget as HTMLImageElement;
            naturalWidth = img.naturalWidth;
            naturalHeight = img.naturalHeight;
          }}
        />
      </div>
    {/if}
  </div>
</div>
