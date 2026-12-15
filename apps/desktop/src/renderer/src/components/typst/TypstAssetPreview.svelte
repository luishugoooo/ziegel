<script lang="ts">
  import { ExternalLink, FolderOpen, Minus, Plus, Scan } from 'lucide-svelte';
  import { formatAssetSize, typstImageMimeType } from '../../lib/typst-tree';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { stepZoom, zoomSteps } from '../pdf/pdf-model';
  import Select from '@ziegel/ui/Select.svelte';

  interface Props {
    filePath: string;
  }

  let { filePath }: Props = $props();
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent disabled:opacity-50';

  let blobUrl = $state('');
  let loadError = $state('');
  let loading = $state(true);
  let naturalWidth = $state(0);
  let naturalHeight = $state(0);
  let zoom = $state<'fit' | number>('fit');
  let revision = $state(0);

  let asset = $derived(
    workbench.project.snapshot?.typstAssets.find((entry) => entry.path === filePath),
  );
  let displayPath = $derived(
    filePath.startsWith('typst/') ? filePath.slice('typst/'.length) : filePath,
  );
  let percent = $derived(typeof zoom === 'number' ? zoom : 100);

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
    void workbench.project.run(() => window.ziegel.typst.openExternal(filePath));
  }

  function reveal() {
    void workbench.project.run(() => window.ziegel.typst.reveal(filePath));
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome flex min-h-8 shrink-0 items-center justify-between gap-2 border-b px-2 py-0.5 text-xs">
    <div class="flex min-w-0 items-center gap-2 text-muted-foreground">
      <span class="truncate font-mono text-foreground" title={filePath}>{displayPath}</span>
      {#if naturalWidth && naturalHeight}
        <span class="shrink-0 text-2xs tabular-nums">{naturalWidth} × {naturalHeight}</span>
      {/if}
      {#if asset}
        <span class="shrink-0 text-2xs tabular-nums">{formatAssetSize(asset.sizeBytes)}</span>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-0.5 tabular-nums">
      <button
        type="button"
        class={icon}
        title="Zoom out"
        aria-label="Zoom out"
        disabled={!blobUrl}
        onclick={() => { zoom = stepZoom(percent, -1); }}
      ><Minus size={14} strokeWidth={1.75} /></button>
      <Select
        label="Image zoom"
        class="h-6 w-auto shrink-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-xs tabular-nums hover:bg-accent"
        value={zoom === 'fit' ? 'fit' : String(zoom)}
        disabled={!blobUrl}
        options={[
          { value: 'fit', label: 'Fit' },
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
      <button
        type="button"
        class={icon}
        title="Zoom in"
        aria-label="Zoom in"
        disabled={!blobUrl}
        onclick={() => { zoom = stepZoom(percent, 1); }}
      ><Plus size={14} strokeWidth={1.75} /></button>
      <button
        type="button"
        class={icon}
        title="Fit to pane"
        aria-label="Fit to pane"
        disabled={!blobUrl}
        onclick={() => { zoom = 'fit'; }}
      ><Scan size={14} strokeWidth={1.75} /></button>
      <button
        type="button"
        class={icon}
        title="Open externally"
        aria-label="Open externally"
        onclick={openExternal}
      ><ExternalLink size={14} strokeWidth={1.75} /></button>
      <button
        type="button"
        class={icon}
        title="Reveal in folder"
        aria-label="Reveal in folder"
        onclick={reveal}
      ><FolderOpen size={14} strokeWidth={1.75} /></button>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-auto bg-ziegel-canvas p-6">
    {#if loading}
      <div class="grid h-full place-items-center text-xs text-muted-foreground" role="status">
        Loading image…
      </div>
    {:else if loadError}
      <div class="grid h-full place-content-center justify-items-center gap-2 text-xs text-muted-foreground">
        <p>{loadError}</p>
        <button
          type="button"
          class="rounded-sm border px-2 py-1 hover:bg-accent"
          onclick={() => { revision++; }}
        >Retry</button>
      </div>
    {:else if blobUrl}
      <div class="grid min-h-full min-w-full place-items-center">
        <img
          src={blobUrl}
          alt={displayPath}
          class="bg-ziegel-paper shadow-paper"
          class:max-h-full={zoom === 'fit'}
          class:max-w-full={zoom === 'fit'}
          class:object-contain={zoom === 'fit'}
          style:width={typeof zoom === 'number' && naturalWidth ? `${Math.round((naturalWidth * zoom) / 100)}px` : undefined}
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
