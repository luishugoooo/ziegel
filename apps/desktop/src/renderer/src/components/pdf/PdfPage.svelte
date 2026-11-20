<script lang="ts">
  import type { HighlightRect, PdfHighlight } from '@maple/shared';
  import { type PDFPageProxy, TextLayer } from 'pdfjs-dist';
  import { tick } from 'svelte';
  import 'pdfjs-dist/web/pdf_viewer.css';
  import { type FindHit, normalizedRects, observeNear, rectStyle, rotateRect } from './pdf-model';

  interface Props {
    page: PDFPageProxy;
    scale: number;
    rotation: number;
    highlights?: PdfHighlight[];
    pulse?: string;
    findHit?: FindHit;
    thumbnail?: boolean;
    onHighlight?: (highlight: PdfHighlight, anchor: DOMRect) => void;
    onRendered?: () => void;
  }

  let { page, scale, rotation, highlights = [], pulse, findHit, thumbnail = false, onHighlight, onRendered }: Props = $props();
  let viewport = $derived(page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 }));
  let visible = $state(false);
  let canvas = $state<HTMLCanvasElement>();
  let text = $state<HTMLDivElement>();
  let rendered = $state.raw<TextLayer>();
  let renderError = $state(false);
  let hitRects = $state<HighlightRect[]>([]);
  let element: HTMLDivElement;

  $effect(() => {
    if (!canvas) return;
    const target = canvas;
    const layout = viewport;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_000_000 / (layout.width * layout.height)));
    target.width = Math.max(1, Math.floor(layout.width * ratio));
    target.height = Math.max(1, Math.floor(layout.height * ratio));
    renderError = false;
    let active = true;
    const task = page.render({ canvas: target, viewport: layout, transform: [ratio, 0, 0, ratio, 0, 0] });
    void task.promise.catch(() => {
      if (active) renderError = true;
    });
    return () => {
      active = false;
      task.cancel();
      target.width = 0;
      target.height = 0;
    };
  });

  $effect(() => {
    if (!text) return;
    const container = text;
    container.replaceChildren();
    rendered = undefined;
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport });
    let active = true;
    void layer.render().then(() => {
      if (active) rendered = layer;
    }).catch(() => {
      if (active) renderError = true;
    });
    return () => {
      active = false;
      layer.cancel();
    };
  });

  $effect(() => {
    const hit = findHit;
    const layer = rendered;
    const bounds = element?.getBoundingClientRect();
    hitRects = [];
    if (!layer || !hit || !bounds) return;
    let offset = 0;
    const rects: HighlightRect[] = [];
    layer.textContentItemsStr.some((value, index) => {
      const start = offset;
      offset += value.length + 1;
      const node = layer.textDivs[index].firstChild;
      if (node && start < hit.end && offset > hit.start) {
        const range = document.createRange();
        range.setStart(node, Math.max(0, Math.min(value.length, hit.start - start)));
        range.setEnd(node, Math.min(value.length, hit.end - start));
        rects.push(...normalizedRects(range.getClientRects(), bounds));
      }
      return offset >= hit.end;
    });
    hitRects = rects;
    void tick().then(() => { if (findHit === hit) onRendered?.(); });
  });
</script>

<div
  class="pdf-page relative isolate shrink-0 bg-maple-paper shadow-paper"
  bind:this={element}
  use:observeNear={(near) => (visible = near)}
  data-pdf-page={thumbnail ? undefined : page.pageNumber}
  style:width="{viewport.width}px"
  style:height="{viewport.height}px"
  style:--total-scale-factor={viewport.scale * page.userUnit}
  style:--scale-round-x="1px"
  style:--scale-round-y="1px"
>
  {#if visible}
    <canvas bind:this={canvas} class="absolute inset-0 size-full" aria-hidden="true"></canvas>
    {#if !thumbnail}
      <div class="hl-layer">
        {#each highlights as highlight (highlight.id)}
          {#each highlight.rects as rect, index}
            <button
              type="button"
              class="hl-rect"
              data-highlight={highlight.id}
              data-color={highlight.color}
              data-pulse={pulse === highlight.id ? '' : undefined}
              tabindex={index === 0 ? 0 : -1}
              aria-label={`Highlight: ${highlight.text}`}
              style={rectStyle(rotateRect(rect, rotation))}
              onclick={(event) => onHighlight?.(highlight, event.currentTarget.getBoundingClientRect())}
            ></button>
          {/each}
        {/each}
        {#each hitRects as rect}
          <span class="find-hit" style={rectStyle(rect)}></span>
        {/each}
      </div>
      <div class="textLayer" bind:this={text}></div>
    {/if}
    {#if renderError}
      <span class="absolute inset-x-0 bottom-2 text-center text-xs text-muted-foreground">Page rendering was incomplete.</span>
    {/if}
  {/if}
</div>

<style>
  .hl-layer { position: absolute; inset: 0; pointer-events: none; mix-blend-mode: multiply; }
  .hl-rect { position: absolute; border-radius: 2px; background: var(--hl-fill); pointer-events: auto; cursor: pointer; }
  .hl-rect:hover, .hl-rect:focus-visible { box-shadow: 0 0 0 1px var(--hl-ring); }
  .hl-rect[data-color="amber"] { --hl-fill: rgba(240,180,60,.40); --hl-strong: rgba(240,180,60,.70); --hl-ring: rgba(200,140,30,.55); }
  .hl-rect[data-color="maple"] { --hl-fill: rgba(226,104,84,.32); --hl-strong: rgba(226,104,84,.58); --hl-ring: rgba(190,70,50,.50); }
  .hl-rect[data-color="sage"] { --hl-fill: rgba(120,170,105,.36); --hl-strong: rgba(120,170,105,.62); --hl-ring: rgba(80,130,70,.50); }
  .hl-rect[data-color="slate"] { --hl-fill: rgba(96,140,190,.34); --hl-strong: rgba(96,140,190,.60); --hl-ring: rgba(60,100,150,.50); }
  :global(.pdf-view[data-page-mode="paper"]) .pdf-page > canvas { filter: var(--maple-page-filter); }
  :global(.pdf-view[data-page-mode="sepia"]) .pdf-page > canvas { filter: sepia(0.22) brightness(0.97); }
  :global(.pdf-view[data-page-mode="night"]) .pdf-page > canvas { filter: invert(0.88) hue-rotate(180deg) contrast(0.95); }
  :global(.pdf-view[data-page-mode="night"]) .hl-layer { mix-blend-mode: normal; }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="amber"] { --hl-fill: rgba(235,179,83,.30); --hl-strong: rgba(235,179,83,.55); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="maple"] { --hl-fill: rgba(232,122,101,.30); --hl-strong: rgba(232,122,101,.55); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="sage"] { --hl-fill: rgba(144,184,136,.28); --hl-strong: rgba(144,184,136,.52); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="slate"] { --hl-fill: rgba(128,170,206,.30); --hl-strong: rgba(128,170,206,.55); }
  .textLayer { z-index: 1; pointer-events: none; }
  .textLayer :global(span) { pointer-events: auto; }
  .textLayer :global(::selection) { background: var(--maple-pdf-selection); color: transparent; }
  .find-hit { position: absolute; background: var(--hl-slate); opacity: .5; outline: 1px solid var(--maple-info); }
  @keyframes hl-pulse {
    0% { background: var(--hl-strong); box-shadow: 0 0 0 0 var(--hl-ring); }
    40% { box-shadow: 0 0 0 4px transparent; }
    100% { background: var(--hl-fill); box-shadow: 0 0 0 0 transparent; }
  }
  .hl-rect[data-pulse] { animation: hl-pulse 700ms cubic-bezier(0.2, 0, 0, 1) 2; }
  @media (prefers-reduced-motion: reduce) {
    .hl-rect[data-pulse] { animation: none; background: var(--hl-strong); }
  }
</style>
