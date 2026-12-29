<script lang="ts">
  import {
    type CanvasFile,
    type CanvasPageMode,
    type CanvasPaper,
    canvasContentHeight,
    canvasPalette,
    compareCanvasOrder,
    parseCanvasFile,
    renderCanvas2D,
  } from '@ziegel/canvas';
  import {
    formatAuthorName,
    pdfPageLabel,
    type SourceHighlight,
    type SourceItem,
    sourceAttachment,
  } from '@ziegel/shared';
  import {
    ArrowUpRight,
    Download,
    Minus,
    Plus,
  } from 'lucide-svelte';
  import { onMount } from 'svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';

  interface Props {
    notePath: string;
    instanceId: string;
    sources: SourceItem[];
    onJumpToHighlight: (
      sourceId: string,
      page: number | undefined,
      highlightId?: string,
      inCurrentPane?: boolean,
      attachmentSha256?: string,
    ) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let {
    notePath,
    instanceId,
    sources,
    onJumpToHighlight,
    onNotify,
  }: Props = $props();

  type DisplayPageMode = Extract<CanvasPageMode, 'paper' | 'sepia' | 'night'>;
  const pageModes: readonly DisplayPageMode[] = ['paper', 'sepia', 'night'];
  const pageModeLabels: Record<DisplayPageMode, string> = {
    paper: 'Paper',
    sepia: 'Sepia',
    night: 'Night',
  };
  const paperLabels: Record<CanvasPaper, string> = {
    dots: 'Dots',
    ruled: 'Ruled',
    grid: 'Grid',
    plain: 'Plain',
  };
  const tool =
    'flex h-6 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-xs hover:bg-accent disabled:opacity-40';

  let canvasFile = $state.raw<CanvasFile | null>(null);
  let loadError = $state('');
  let pageMode = $state<DisplayPageMode>('paper');
  let zoomMode = $state<'fit' | number>('fit');
  let scrollEl = $state<HTMLDivElement | null>(null);
  let paperEl = $state<HTMLCanvasElement | null>(null);
  let inkEl = $state<HTMLCanvasElement | null>(null);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let scrollTop = $state(0);

  const logicalWidth = $derived(canvasFile?.width ?? 1024);
  const logicalHeight = $derived(
    canvasFile ? Math.max(1200, canvasContentHeight(canvasFile)) : 1200,
  );
  const fitScale = $derived.by(() => {
    const available = Math.max(240, viewportWidth - 48);
    return Math.min(1.5, Math.max(0.25, available / logicalWidth));
  });
  const scale = $derived(zoomMode === 'fit' ? fitScale : zoomMode);
  const scaledWidth = $derived(Math.round(logicalWidth * scale));
  const scaledHeight = $derived(Math.round(logicalHeight * scale));
  const palette = $derived(canvasPalette[pageMode]);

  interface ResolvedCard {
    id: string;
    highlightId: string;
    x: number;
    y: number;
    width: number;
    color: string;
    quote: string;
    citation: string;
    annotation?: string;
    missing: boolean;
    tooltip: string;
    source?: SourceItem;
    highlight?: SourceHighlight;
  }

  const cards = $derived.by<ResolvedCard[]>(() => {
    if (!canvasFile) return [];
    const lookup = new Map<
      string,
      { source: SourceItem; highlight: SourceHighlight }
    >();
    for (const source of sources) {
      for (const highlight of source.highlights) {
        lookup.set(highlight.id, { source, highlight });
      }
    }
    const ordered = [...canvasFile.items].sort(compareCanvasOrder);
    return ordered.map((item) => {
      const resolved = lookup.get(item.highlightId);
      if (!resolved) {
        return {
          id: item.id,
          highlightId: item.highlightId,
          x: item.x,
          y: item.y,
          width: item.width,
          color: 'amber',
          quote: '',
          citation: '',
          missing: true,
          tooltip: 'Source highlight was deleted or is unavailable',
        };
      }
      const { source, highlight } = resolved;
      const author = source.authors[0]
        ? formatAuthorName(source.authors[0])
        : source.title;
      let location = '';
      if (highlight.anchor.kind === 'pdf') {
        const attachment = sourceAttachment(
          source,
          highlight.attachmentSha256,
        );
        const labels =
          attachment?.kind === 'pdf'
            ? (workbench.semantic.pageLabels(source, attachment.sha256) ??
              attachment.pageLabels)
            : undefined;
        location = `p. ${pdfPageLabel(highlight.anchor.page, labels)}`;
      } else if (highlight.section?.trim()) {
        location = highlight.section.trim();
      } else if (highlight.anchor.kind === 'epub') {
        location = `Ch. ${highlight.anchor.sectionIndex + 1}`;
      }
      const reference = [author, source.year].filter(Boolean).join(' ');
      const citation = [reference, location].filter(Boolean).join(', ');
      const trimmedQuote = highlight.text.trim();
      const trimmedNote = highlight.annotation?.trim();
      const tooltipParts = [
        trimmedQuote,
        citation,
        trimmedNote,
      ].filter(Boolean);
      return {
        id: item.id,
        highlightId: item.highlightId,
        x: item.x,
        y: item.y,
        width: item.width,
        color: highlight.color,
        quote: trimmedQuote,
        citation,
        annotation: trimmedNote,
        missing: false,
        tooltip: tooltipParts.join('\n'),
        source,
        highlight,
      };
    });
  });

  function applyRaw(raw: string) {
    try {
      canvasFile = parseCanvasFile(raw);
      loadError = '';
    } catch (error) {
      canvasFile = null;
      loadError =
        error instanceof Error ? error.message : 'Unable to parse canvas file.';
    }
  }

  // Initial load + reload if path changes.
  $effect(() => {
    const path = notePath;
    let cancelled = false;
    void window.ziegel.notes
      .read(path)
      .then((raw) => {
        if (!cancelled) applyRaw(raw);
      })
      .catch((error) => {
        if (!cancelled) {
          canvasFile = null;
          loadError =
            error instanceof Error ? error.message : 'Unable to read canvas.';
        }
      });
    return () => {
      cancelled = true;
    };
  });

  // Register live sync update handle with workbench (receives onNoteUpdated payloads).
  onMount(() => {
    return workbench.layout.handles.register(instanceId, {
      updateNote: (content: string) => applyRaw(content),
    });
  });

  // Track viewport size for crisp viewport-windowed HiDPI rendering.
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const updateSize = () => {
      viewportWidth = el.clientWidth;
      viewportHeight = el.clientHeight;
      scrollTop = el.scrollTop;
    };
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    updateSize();
    return () => observer.disconnect();
  });

  // Render visible vertical slice of paper + ink at HiDPI resolution.
  $effect(() => {
    const file = canvasFile;
    const pCanvas = paperEl;
    const iCanvas = inkEl;
    if (!file || !pCanvas || !iCanvas || scaledWidth <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const maxTileCssHeight = Math.max(
      600,
      Math.min(scaledHeight, Math.ceil((viewportHeight || 900) * 1.8)),
    );
    const topCss = Math.max(
      0,
      Math.min(
        Math.max(0, scaledHeight - maxTileCssHeight),
        Math.floor(scrollTop - (viewportHeight || 900) * 0.35),
      ),
    );
    const sliceCssHeight = Math.min(maxTileCssHeight, scaledHeight - topCss);
    if (sliceCssHeight <= 0) return;

    const pixelWidth = Math.max(1, Math.round(scaledWidth * dpr));
    const pixelHeight = Math.max(1, Math.round(sliceCssHeight * dpr));
    const logicalTop = topCss / scale;
    const logicalSliceHeight = sliceCssHeight / scale;
    const viewport = {
      minX: 0,
      minY: logicalTop,
      maxX: file.width,
      maxY: logicalTop + logicalSliceHeight,
      width: file.width,
      height: logicalSliceHeight,
    };

    for (const [canvasEl, opts] of [
      [pCanvas, { pageMode, includePaper: true, includeInk: false, viewport }],
      [
        iCanvas,
        {
          pageMode,
          includePaper: false,
          includeInk: true,
          viewport,
          stepPx: Math.max(0.75, 1.5 / scale),
        },
      ],
    ] as const) {
      canvasEl.width = pixelWidth;
      canvasEl.height = pixelHeight;
      canvasEl.style.width = `${scaledWidth}px`;
      canvasEl.style.height = `${sliceCssHeight}px`;
      canvasEl.style.top = `${topCss}px`;
      const ctx = canvasEl.getContext('2d');
      if (!ctx) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);
      ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, -topCss * dpr);
      renderCanvas2D(ctx, file, logicalHeight, opts);
    }
  });

  function stepZoom(delta: number) {
    const next = Math.min(3, Math.max(0.35, Math.round((scale + delta) * 20) / 20));
    zoomMode = next;
  }

  function cyclePageMode() {
    const idx = pageModes.indexOf(pageMode);
    pageMode = pageModes[(idx + 1) % pageModes.length];
  }

  function handleWheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    zoomMode = Math.min(3, Math.max(0.35, scale * factor));
  }

  async function exportSvg() {
    const workspaceId = workbench.workspace.snapshot?.workspace.meta.id;
    if (!workspaceId) return;
    try {
      const saved = await window.ziegel.notes.exportCanvasSvg(
        workspaceId,
        notePath,
      );
      if (saved) onNotify?.('Exported canvas as SVG', 'success');
    } catch (error) {
      onNotify?.(
        error instanceof Error ? error.message : 'Unable to export SVG.',
        'error',
      );
    }
  }

  function jumpToCard(card: ResolvedCard, event: MouseEvent) {
    if (!card.source || !card.highlight) return;
    const page =
      card.highlight.anchor.kind === 'pdf'
        ? card.highlight.anchor.page
        : undefined;
    onJumpToHighlight(
      card.source.id,
      page,
      card.highlight.id,
      event.metaKey || event.ctrlKey,
      card.highlight.attachmentSha256,
    );
  }
</script>

<div class="flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div
    class="chrome flex h-8 shrink-0 items-center gap-1 border-b border-border bg-background px-2 text-xs text-muted-foreground"
  >
    <button
      type="button"
      class={tool}
      title="Zoom out"
      disabled={scale <= 0.36}
      onclick={() => stepZoom(-0.15)}
    >
      <Minus size={13} strokeWidth={1.75} />
    </button>
    <button
      type="button"
      class="{tool} min-w-12 justify-center tabular-nums text-foreground"
      title={zoomMode === 'fit' ? 'Switch to 100%' : 'Fit width'}
      onclick={() => (zoomMode = zoomMode === 'fit' ? 1 : 'fit')}
    >
      {Math.round(scale * 100)}%
    </button>
    <button
      type="button"
      class={tool}
      title="Zoom in"
      disabled={scale >= 2.99}
      onclick={() => stepZoom(0.15)}
    >
      <Plus size={13} strokeWidth={1.75} />
    </button>

    <div class="mx-1 h-3.5 w-px bg-border"></div>

    <button
      type="button"
      class="{tool} text-foreground"
      title="Switch page mode"
      onclick={cyclePageMode}
    >
      {pageModeLabels[pageMode]}
    </button>

    {#if canvasFile}
      <span class="px-1.5 text-muted-foreground">
        {paperLabels[canvasFile.paper]}
      </span>
    {/if}

    <div class="flex-1"></div>

    <button
      type="button"
      class="{tool} text-foreground"
      disabled={!canvasFile}
      onclick={() => void exportSvg()}
    >
      <Download size={13} strokeWidth={1.75} />
      <span>Export SVG…</span>
    </button>
    <span class="px-1.5 text-2xs text-muted-foreground">Read only</span>
  </div>

  <div
    bind:this={scrollEl}
    class="min-h-0 flex-1 overflow-auto bg-muted/40 p-6"
    onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
    onwheel={handleWheel}
  >
    {#if loadError}
      <div class="mx-auto max-w-md rounded-md border border-border bg-popover p-4 text-sm text-destructive">
        {loadError}
      </div>
    {:else if !canvasFile}
      <div class="grid h-full place-items-center text-xs text-muted-foreground">
        Loading canvas…
      </div>
    {:else}
      <div
        class="relative mx-auto overflow-hidden border border-border/70 shadow-sm"
        style:width="{scaledWidth}px"
        style:height="{scaledHeight}px"
        style:background={palette.background}
      >
        <canvas
          bind:this={paperEl}
          class="pointer-events-none absolute left-0 block"
        ></canvas>

        {#each cards as card (card.id)}
          <button
            type="button"
            disabled={!card.source}
            title={card.tooltip}
            onclick={(event) => jumpToCard(card, event)}
            class="canvas-hl-card absolute flex flex-col items-start gap-1 rounded-md border text-left transition-colors"
            data-color={card.color}
            data-mode={pageMode}
            data-missing={card.missing ? 'true' : undefined}
            style:left="{card.x * scale}px"
            style:top="{card.y * scale}px"
            style:width="{card.width * scale}px"
            style:font-size="{Math.max(10, 13 * scale)}px"
            style:padding="{Math.max(6, 8 * scale)}px {Math.max(8, 10 * scale)}px {Math.max(6, 8 * scale)}px {Math.max(10, 13 * scale)}px"
          >
            {#if card.missing}
              <span class="font-serif italic leading-snug opacity-70">
                Highlight unavailable
              </span>
            {:else if card.quote}
              <span class="line-clamp-6 w-full break-words font-serif leading-snug">
                “{card.quote}”
              </span>
            {:else if !card.annotation}
              <span class="font-serif leading-snug">Highlight</span>
            {/if}
            {#if card.citation}
              <span class="inline-flex max-w-full items-center gap-0.5 truncate text-[0.82em] font-medium text-[var(--ziegel-link)]">
                <span class="truncate">{card.citation}</span>
                {#if card.source}
                  <ArrowUpRight class="shrink-0" size={Math.max(10, Math.round(12 * scale))} strokeWidth={1.75} />
                {/if}
              </span>
            {/if}
            {#if card.annotation}
              <span class="line-clamp-4 w-full break-words text-[0.88em] opacity-80">
                {card.annotation}
              </span>
            {/if}
          </button>
        {/each}

        <canvas
          bind:this={inkEl}
          class="pointer-events-none absolute left-0 block"
        ></canvas>
      </div>
    {/if}
  </div>
</div>

<style>
  .canvas-hl-card {
    border-color: rgba(53, 44, 37, 0.14);
    border-left-width: 3px;
    border-left-color: var(--hl-amber);
    background: rgba(245, 240, 233, 0.92);
    color: #261f1a;
  }
  .canvas-hl-card[data-mode='sepia'] {
    background: rgba(235, 224, 203, 0.92);
  }
  .canvas-hl-card[data-mode='night'] {
    border-color: rgba(231, 224, 214, 0.14);
    background: rgba(41, 33, 28, 0.92);
    color: #e7e0d6;
  }
  .canvas-hl-card[data-color='ziegel'] {
    border-left-color: var(--hl-ziegel);
  }
  .canvas-hl-card[data-color='sage'] {
    border-left-color: var(--hl-sage);
  }
  .canvas-hl-card[data-color='slate'] {
    border-left-color: var(--hl-slate);
  }
  .canvas-hl-card[data-missing='true'] {
    border-style: dashed;
    border-left-style: solid;
    border-left-color: rgba(112, 101, 93, 0.55);
    cursor: default;
  }
  .canvas-hl-card:not(:disabled) {
    cursor: pointer;
  }
  .canvas-hl-card:not(:disabled):hover {
    filter: brightness(0.97);
  }
</style>
