<script lang="ts">
  import type { HighlightRect, PdfHighlight, SemanticPdfIndex } from '@ziegel/shared';
  import { type PDFPageProxy, TextLayer } from 'pdfjs-dist';
  import { tick } from 'svelte';
  import 'pdfjs-dist/web/pdf_viewer.css';
  import { type FindHit, highlightLineRects, normalizedRects, observeNear, rectStyle, rotateRect } from './pdf-model';

  import { buildPageCalloutTargets, type CalloutTarget, hitTestCalloutTargets, locateSnippetRects, resolveBibItems, resolveFigureOrTable, resolveFootnote } from './semantic-overlay';

  interface Props {
    page: PDFPageProxy;
    scale: number;
    renderScale?: number;
    rotation: number;
    highlights?: PdfHighlight[];
    pulse?: string;
    findHit?: FindHit;
    thumbnail?: boolean;
    onHighlight?: (highlight: PdfHighlight, anchor: DOMRect) => void;
    onRendered?: () => void;
    semanticIndex?: SemanticPdfIndex | null;
    targetPulse?: { rects: HighlightRect[]; nonce: number };
    onTargetPulseEnd?: (nonce: number) => void;
    snippetTarget?: { snippet: string; nonce: number };
    onSnippetLocated?: (page: number, nonce: number, rects: HighlightRect[]) => void;
    onCalloutHover?: (target: CalloutTarget, anchor: DOMRect) => void;
    onCalloutClick?: (target: CalloutTarget, anchor: DOMRect) => void;
    onCalloutLeave?: () => void;
    onCalloutTargets?: (page: number, targets: CalloutTarget[]) => void;
  }

  let { page, scale, renderScale, rotation, highlights = [], pulse, findHit, thumbnail = false, onHighlight, onRendered, semanticIndex, targetPulse, onTargetPulseEnd, snippetTarget, onSnippetLocated, onCalloutHover, onCalloutClick, onCalloutLeave, onCalloutTargets }: Props = $props();
  let viewport = $derived(page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 }));
  let renderViewport = $derived(page.getViewport({ scale: renderScale ?? scale, rotation: (page.rotate + rotation) % 360 }));
  let pageHeightToWidth = $derived.by(() => {
    const { width, height } = page.getViewport({ scale: 1 });
    return height / width;
  });
  let visible = $state(false);
  let canvasReady = $state(false);
  let canvas = $state<HTMLCanvasElement>();
  let text = $state<HTMLDivElement>();
  let rendered = $state.raw<TextLayer>();
  let renderError = $state(false);
  let hitRects = $state<HighlightRect[]>([]);
  let element: HTMLDivElement;

  let targets = $state.raw<CalloutTarget[]>([]);
  let hovered = $state.raw<{ target: CalloutTarget; rect: HighlightRect }>();
  let hoverTimer: ReturnType<typeof setTimeout>;
  let pressedTarget: CalloutTarget | undefined;
  let pressPoint: { x: number; y: number };
  let cached: { index: SemanticPdfIndex; page: PDFPageProxy; targets: CalloutTarget[] } | undefined;

  $effect(() => {
    const index = semanticIndex;
    const layer = rendered;
    const container = text;
    const userRotation = rotation;
    if (!index || !layer || !container) return;
    const matched = cached?.index === index && cached.page === page ? cached.targets : buildPageCalloutTargets(index, page.pageNumber,
      [page.view[0], page.view[1], page.view[2], page.view[3]], page.rotate, container, userRotation)
      .filter(({ callout }) =>
        resolveBibItems(callout, index.document).length > 0 ||
        Boolean(resolveFigureOrTable(callout, index.document)) ||
        Boolean(resolveFootnote(callout, index.document)),
      );
    cached = { index, page, targets: matched };
    targets = matched;
    onCalloutTargets?.(page.pageNumber, matched);
    return () => {
      targets = [];
      clearTimeout(hoverTimer);
      hovered = undefined;
    };
  });

  function calloutAt(event: MouseEvent) {
    if (!targets.length) return;
    const bounds = element.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    const normal = rotation % 180 === 0;
    const slack = 2 / bounds.height;
    const point = rotateRect({ x, y, width: 0, height: 0 }, -rotation);
    const target = hitTestCalloutTargets(point.x, point.y, targets, normal ? slack : 0, normal ? 0 : slack);
    if (!target) return;
    const rect = target.rects.map((value) => rotateRect(value, rotation))
      .find((value) => x >= value.x && x <= value.x + value.width && y >= value.y - slack && y <= value.y + value.height + slack);
    if (rect) return { target, rect };
  }

  function anchorFor(rect: HighlightRect) {
    const bounds = element.getBoundingClientRect();
    return new DOMRect(bounds.left + rect.x * bounds.width, bounds.top + rect.y * bounds.height,
      rect.width * bounds.width, rect.height * bounds.height);
  }

  function leaveCallout() {
    clearTimeout(hoverTimer);
    if (hovered) onCalloutLeave?.();
    hovered = undefined;
  }

  function moveCallout(event: PointerEvent) {
    if (event.buttons) {
      if (pressedTarget && Math.hypot(event.clientX - pressPoint.x, event.clientY - pressPoint.y) > 4) pressedTarget = undefined;
      leaveCallout();
      return;
    }
    if (event.pointerType === 'touch') return;
    const hit = calloutAt(event);
    if (hit?.target === hovered?.target && hit?.rect.y === hovered?.rect.y) return;
    leaveCallout();
    if (!hit) return;
    hovered = hit;
    hoverTimer = setTimeout(() => onCalloutHover?.(hit.target, anchorFor(hit.rect)), 400);
  }

  function clickCallout(event: MouseEvent) {
    const pressed = pressedTarget;
    pressedTarget = undefined;
    if (!pressed || window.getSelection()?.isCollapsed === false) return;
    const hit = calloutAt(event);
    if (hit?.target !== pressed) return;
    hovered = hit;
    onCalloutClick?.(hit.target, anchorFor(hit.rect));
  }

  $effect(() => {
    if (!canvas) {
      canvasReady = false;
      return;
    }
    const target = canvas;
    const layout = renderViewport;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_000_000 / (layout.width * layout.height)));
    const buffer = document.createElement('canvas');
    buffer.width = Math.max(1, Math.floor(layout.width * ratio));
    buffer.height = Math.max(1, Math.floor(layout.height * ratio));
    renderError = false;
    let active = true;
    const task = page.render({ canvas: buffer, viewport: layout, transform: [ratio, 0, 0, ratio, 0, 0] });
    void task.promise.then(() => {
      if (!active) return;
      target.width = buffer.width;
      target.height = buffer.height;
      target.getContext('2d')?.drawImage(buffer, 0, 0);
      buffer.width = 0;
      buffer.height = 0;
      canvasReady = true;
    }).catch(() => {
      buffer.width = 0;
      buffer.height = 0;
      if (active) {
        renderError = true;
        canvasReady = true;
      }
    });
    return () => {
      active = false;
      task.cancel();
      buffer.width = 0;
      buffer.height = 0;
      if (!visible || !target.isConnected) {
        target.width = 0;
        target.height = 0;
        canvasReady = false;
      }
    };
  });

  $effect(() => {
    if (!text) return;
    const container = text;
    container.replaceChildren();
    rendered = undefined;
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport: renderViewport });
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

  $effect(() => {
    const pulseTarget = targetPulse;
    if (!pulseTarget || !canvasReady) return;
    const timer = setTimeout(() => onTargetPulseEnd?.(pulseTarget.nonce), 1850);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const target = snippetTarget;
    const layer = rendered;
    const container = text;
    if (!target || !layer || !container) return;
    const rects = locateSnippetRects(target.snippet, container, rotation);
    onSnippetLocated?.(page.pageNumber, target.nonce, rects);
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions (Text selection stays native. References and figures are also available in the side panel.) -->
<div
  class="pdf-page relative isolate shrink-0 bg-ziegel-paper shadow-paper"
  bind:this={element}
  class:callout-hover={!!hovered}
  onpointermove={moveCallout}
  onpointerleave={() => { pressedTarget = undefined; leaveCallout(); }}
  onpointercancel={() => { pressedTarget = undefined; leaveCallout(); }}
  onpointerdown={(event) => {
    pressPoint = { x: event.clientX, y: event.clientY };
    pressedTarget = event.button === 0 ? calloutAt(event)?.target : undefined;
    leaveCallout();
  }}
  onclick={clickCallout}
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
          {@const lineRects = highlightLineRects(highlight.rects, pageHeightToWidth)}
          {#each lineRects as rect, index}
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
        {#if targetPulse && canvasReady}
          {#key targetPulse.nonce}
            {#each targetPulse.rects as rect}
              <span class="target-pulse" style={rectStyle(rotateRect(rect, rotation))}></span>
            {/each}
          {/key}
        {/if}
      </div>
      <div class="textLayer" bind:this={text}></div>
      {#if hovered}
        <span class="callout-underline" style={rectStyle(hovered.rect)}></span>
      {/if}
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
  .hl-rect[data-color="ziegel"] { --hl-fill: rgba(226,104,84,.32); --hl-strong: rgba(226,104,84,.58); --hl-ring: rgba(190,70,50,.50); }
  .hl-rect[data-color="sage"] { --hl-fill: rgba(120,170,105,.36); --hl-strong: rgba(120,170,105,.62); --hl-ring: rgba(80,130,70,.50); }
  .hl-rect[data-color="slate"] { --hl-fill: rgba(96,140,190,.34); --hl-strong: rgba(96,140,190,.60); --hl-ring: rgba(60,100,150,.50); }
  :global(.pdf-view[data-page-mode="paper"]) .pdf-page > canvas { filter: var(--ziegel-page-filter); }
  :global(.pdf-view[data-page-mode="sepia"]) .pdf-page > canvas { filter: sepia(0.22) brightness(0.97); }
  :global(.pdf-view[data-page-mode="night"]) .pdf-page > canvas { filter: invert(0.88) hue-rotate(180deg) contrast(0.95); }
  :global(.pdf-view[data-page-mode="night"]) .hl-layer { mix-blend-mode: normal; }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="amber"] { --hl-fill: rgba(235,179,83,.30); --hl-strong: rgba(235,179,83,.55); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="ziegel"] { --hl-fill: rgba(232,122,101,.30); --hl-strong: rgba(232,122,101,.55); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="sage"] { --hl-fill: rgba(144,184,136,.28); --hl-strong: rgba(144,184,136,.52); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="slate"] { --hl-fill: rgba(128,170,206,.30); --hl-strong: rgba(128,170,206,.55); }
  :global(.pdf-view[data-page-mode="night"]) .target-pulse { --target-pulse-fill: rgba(235, 179, 83, 0.26); --target-pulse-ring: rgba(235, 179, 83, 0.45); }
  .textLayer { z-index: 1; pointer-events: none; }
  .textLayer :global(span) { pointer-events: auto; }
  .textLayer :global(::selection) { background: var(--ziegel-pdf-selection); color: transparent; }
  .callout-hover, .callout-hover .textLayer :global(span) { cursor: pointer; }
  .callout-underline { position: absolute; pointer-events: none; z-index: 2; border-bottom: 1px dotted var(--ziegel-link); }
  .target-pulse {
    position: absolute;
    pointer-events: none;
    border-radius: 3px;
    --target-pulse-fill: rgba(240, 180, 60, 0.34);
    --target-pulse-ring: rgba(200, 130, 30, 0.45);
    background: var(--target-pulse-fill);
    box-shadow: 0 0 0 2px var(--target-pulse-fill), 0 0 0 3px var(--target-pulse-ring);
    animation: target-pulse 1800ms cubic-bezier(0.2, 0, 0, 1) forwards;
  }
  @keyframes target-pulse {
    0% { opacity: 0; }
    12% { opacity: 1; }
    32% { opacity: 0.72; }
    50% { opacity: 1; }
    72% { opacity: 0.85; }
    100% { opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .target-pulse {
      animation: none;
      opacity: 0.85;
      transition: opacity 400ms 1200ms;
    }
  }
  .find-hit { position: absolute; background: var(--hl-slate); opacity: .5; outline: 1px solid var(--ziegel-info); }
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
