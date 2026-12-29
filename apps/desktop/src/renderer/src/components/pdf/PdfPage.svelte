<script lang="ts">
  import type { FreehandPoint, FreehandStroke, FreehandTool, HighlightColor, HighlightRect, SemanticPdfIndex } from '@ziegel/shared';
  import { type PDFPageProxy, TextLayer } from 'pdfjs-dist';
  import { tick, untrack } from 'svelte';
  import 'pdfjs-dist/web/pdf_viewer.css';
  import { dragHighlight } from '@ziegel/editor/markdown';
  import {
    type FindHit,
    FREEHAND_STROKE_WIDTHS,
    freehandPathLength,
    highlightLineRects,
    hitTestFreehandHighlight,
    isPdfRenderCancelled,
    type PdfAnchoredHighlight,
    normalizedRects,
    observeNear,
    pdfHighlightRects,
    rectStyle,
    rotatePoint,
    rotateRect,
    schedulePdfRender,
    simplifyFreehandPoints,
    strokeSvgPath,
    strokesBoundingRect,
  } from './pdf-model';

  import { buildPageCalloutTargets, type CalloutTarget, hitTestCalloutTargets, locateSnippetRects, resolveBibItems, resolveFigureOrTable, resolveFootnote } from './semantic-overlay';

  interface Props {
    page: PDFPageProxy;
    scale: number;
    renderScale?: number;
    rotation: number;
    highlights?: PdfAnchoredHighlight[];
    pulse?: { id: string; nonce: number };
    findHits?: FindHit[];
    activeFindHit?: FindHit;
    thumbnail?: boolean;
    retainText?: boolean;
    drawMode?: boolean;
    drawColor?: HighlightColor;
    drawStyle?: FreehandTool;
    onDrawStart?: () => void;
    onFreehandCreate?: (page: number, strokes: FreehandStroke[], rects: HighlightRect[]) => void;
    onHighlight?: (highlight: PdfAnchoredHighlight, anchor: DOMRect) => void;
    onFindRendered?: () => void;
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

  let { page, scale, renderScale, rotation, highlights = [], pulse, findHits, activeFindHit, thumbnail = false, retainText = false, drawMode = false, drawColor = 'amber', drawStyle = 'highlighter', onDrawStart, onFreehandCreate, onHighlight, onFindRendered, semanticIndex, targetPulse, onTargetPulseEnd, snippetTarget, onSnippetLocated, onCalloutHover, onCalloutClick, onCalloutLeave, onCalloutTargets }: Props = $props();
  let viewport = $derived(page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 }));
  let renderViewport = $derived(page.getViewport({ scale: renderScale ?? scale, rotation: (page.rotate + rotation) % 360 }));
  let shortEdge = $derived(Math.min(viewport.width, viewport.height));
  let pageHeightToWidth = $derived.by(() => {
    const { width, height } = page.getViewport({ scale: 1 });
    return height / width;
  });
  let rectHighlights = $derived(highlights.filter((highlight) => !highlight.anchor.strokes?.length));
  let freehandHighlights = $derived(highlights.filter((highlight) => Boolean(highlight.anchor.strokes?.length)));
  let visible = $state(false);
  let canvasReady = $state(false);
  let canvas = $state<HTMLCanvasElement>();
  let text = $state<HTMLDivElement>();
  let rendered = $state.raw<TextLayer>();
  let textLayerVersion = $state(0);
  let renderError = $state(false);
  let hitRects = $state.raw<{ hit: FindHit; rect: HighlightRect }[]>([]);
  let element: HTMLDivElement;

  let draftPoints = $state.raw<FreehandPoint[]>([]);
  let activePointerId: number | null = null;
  let lastClient = { x: 0, y: 0 };

  let targets = $state.raw<CalloutTarget[]>([]);
  let hovered = $state.raw<{ target: CalloutTarget; rect: HighlightRect }>();
  let hoverTimer: ReturnType<typeof setTimeout>;
  let pressedTarget: CalloutTarget | undefined;
  let pressPoint: { x: number; y: number };
  let cached: { index: SemanticPdfIndex; page: PDFPageProxy; targets: CalloutTarget[] } | undefined;

  $effect(() => {
    if (!drawMode) {
      draftPoints = [];
      activePointerId = null;
      return;
    }
    pressedTarget = undefined;
    leaveCallout();
  });

  $effect(() => {
    const index = semanticIndex;
    const layer = rendered;
    const container = text;
    if (!index || !layer || !container) return;
    if (cached?.index === index && cached.page === page) {
      targets = cached.targets;
      onCalloutTargets?.(page.pageNumber, cached.targets);
      return () => {
        targets = [];
        clearTimeout(hoverTimer);
        hovered = undefined;
      };
    }
    let cancelled = false;
    const compute = () => {
      if (cancelled || !container.isConnected) return;
      const userRotation = untrack(() => rotation);
      const matched = buildPageCalloutTargets(
        index,
        page.pageNumber,
        [page.view[0], page.view[1], page.view[2], page.view[3]],
        page.rotate,
        container,
        userRotation,
      ).filter(
        ({ callout }) =>
          resolveBibItems(callout, index.document).length > 0 ||
          Boolean(resolveFigureOrTable(callout, index.document)) ||
          Boolean(resolveFootnote(callout, index.document)),
      );
      if (cancelled) return;
      cached = { index, page, targets: matched };
      targets = matched;
      onCalloutTargets?.(page.pageNumber, matched);
    };
    let idleId: number | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(compute, { timeout: 250 });
    } else {
      fallbackTimer = setTimeout(compute, 16);
    }
    return () => {
      cancelled = true;
      if (idleId !== undefined && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(idleId);
      }
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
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
    if (drawMode) return;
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
    if (drawMode) return;
    const pressed = pressedTarget;
    pressedTarget = undefined;
    if (!pressed || window.getSelection()?.isCollapsed === false) return;
    const hit = calloutAt(event);
    if (hit?.target !== pressed) return;
    hovered = hit;
    onCalloutClick?.(hit.target, anchorFor(hit.rect));
  }

  function pointerToPagePoint(event: PointerEvent): FreehandPoint | null {
    const bounds = element?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
    const nx = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const ny = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height));
    return rotatePoint({ x: nx, y: ny }, -rotation);
  }

  function hitHighlightAt(clientX: number, clientY: number): PdfAnchoredHighlight | undefined {
    const bounds = element?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return undefined;
    const localX = clientX - bounds.left;
    const localY = clientY - bounds.top;
    for (let i = freehandHighlights.length - 1; i >= 0; i--) {
      const candidate = freehandHighlights[i];
      if (hitTestFreehandHighlight(localX, localY, candidate.anchor, rotation, bounds.width, bounds.height)) {
        return candidate;
      }
    }
    const nx = localX / bounds.width;
    const ny = localY / bounds.height;
    for (let i = rectHighlights.length - 1; i >= 0; i--) {
      const candidate = rectHighlights[i];
      const hit = pdfHighlightRects(candidate.anchor, page.pageNumber).some((rect) => {
        const rotated = rotateRect(rect, rotation);
        return nx >= rotated.x && nx <= rotated.x + rotated.width && ny >= rotated.y && ny <= rotated.y + rotated.height;
      });
      if (hit) return candidate;
    }
    return undefined;
  }

  function startDraw(event: PointerEvent) {
    if (!drawMode || event.button !== 0 || activePointerId !== null) return;
    const point = pointerToPagePoint(event);
    if (!point) return;
    event.preventDefault();
    event.stopPropagation();
    activePointerId = event.pointerId;
    lastClient = { x: event.clientX, y: event.clientY };
    draftPoints = [point];
    onDrawStart?.();
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Synthetic events or unsupported environments may not support pointer capture.
    }
  }

  function moveDraw(event: PointerEvent) {
    if (event.pointerId !== activePointerId) return;
    if (Math.hypot(event.clientX - lastClient.x, event.clientY - lastClient.y) < 2.5) return;
    const point = pointerToPagePoint(event);
    if (!point) return;
    lastClient = { x: event.clientX, y: event.clientY };
    draftPoints = [...draftPoints, point];
  }

  function finishDraw(event: PointerEvent, commit: boolean) {
    if (event.pointerId !== activePointerId) return;
    activePointerId = null;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
    const collected = draftPoints;
    draftPoints = [];
    if (!commit || !collected.length) return;
    const endPoint = pointerToPagePoint(event);
    const points = endPoint ? [...collected, endPoint] : collected;
    if (freehandPathLength(points, viewport.width, viewport.height, rotation) < 3) {
      const existing = hitHighlightAt(event.clientX, event.clientY);
      if (existing) {
        onHighlight?.(existing, new DOMRect(event.clientX - 6, event.clientY - 6, 12, 12));
      }
      return;
    }
    const simplified = simplifyFreehandPoints(points, 0.0012, pageHeightToWidth);
    const stroke: FreehandStroke = {
      points: simplified,
      width: FREEHAND_STROKE_WIDTHS[drawStyle],
      style: drawStyle,
    };
    const bounds = strokesBoundingRect([stroke], pageHeightToWidth);
    onFreehandCreate?.(page.pageNumber, [stroke], [bounds]);
  }

  function openStrokeHighlight(highlight: PdfAnchoredHighlight, event: MouseEvent | KeyboardEvent) {
    event.stopPropagation();
    const anchor = event instanceof MouseEvent && (event.clientX || event.clientY)
      ? new DOMRect(event.clientX - 6, event.clientY - 6, 12, 12)
      : (event.currentTarget as Element).getBoundingClientRect();
    onHighlight?.(highlight, anchor);
  }

  function strokeLabel(highlight: PdfAnchoredHighlight) {
    if (highlight.annotation?.trim()) return `Annotation: ${highlight.annotation.trim()}`;
    return highlight.anchor.strokes?.[0]?.style === 'pen' ? 'Freehand drawing' : 'Freehand highlight';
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
    renderError = false;
    let active = true;
    let task: ReturnType<PDFPageProxy['render']> | undefined;
    const cancelQueued = schedulePdfRender(async () => {
      if (!active) return;
      try {
        buffer.width = Math.max(1, Math.floor(layout.width * ratio));
        buffer.height = Math.max(1, Math.floor(layout.height * ratio));
        task = page.render({ canvas: buffer, viewport: layout, transform: [ratio, 0, 0, ratio, 0, 0] });
        await task.promise;
        if (!active) return;
        target.width = buffer.width;
        target.height = buffer.height;
        target.getContext('2d')?.drawImage(buffer, 0, 0);
        buffer.width = 0;
        buffer.height = 0;
        canvasReady = true;
      } catch (error) {
        buffer.width = 0;
        buffer.height = 0;
        if (active && !isPdfRenderCancelled(error)) {
          renderError = true;
          canvasReady = true;
        }
      }
    });
    return () => {
      active = false;
      cancelQueued();
      task?.cancel();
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
    const currentPage = page;
    container.replaceChildren();
    rendered = undefined;
    const layer = new TextLayer({
      textContentSource: currentPage.streamTextContent(),
      container,
      viewport: untrack(() => renderViewport),
    });
    let active = true;
    void layer.render().then(() => {
      if (active) rendered = layer;
    }).catch((error) => {
      if (active && !isPdfRenderCancelled(error)) renderError = true;
    });
    return () => {
      active = false;
      layer.cancel();
    };
  });

  $effect(() => {
    const layer = rendered;
    const layout = renderViewport;
    if (!layer) return;
    layer.update({ viewport: layout });
    textLayerVersion = untrack(() => textLayerVersion) + 1;
  });

  $effect(() => {
    void textLayerVersion;
    const hits = findHits;
    const layer = rendered;
    if (!visible || !layer || !hits?.length) {
      hitRects = [];
      return;
    }
    const bounds = element.getBoundingClientRect();
    const range = element.ownerDocument.createRange();
    const rects: { hit: FindHit; rect: HighlightRect }[] = [];
    let offset = 0;
    let hitIndex = 0;
    // Both the text items and the matches are ordered by offset within the page.
    for (const [index, value] of layer.textContentItemsStr.entries()) {
      const start = offset;
      const end = start + value.length;
      const node = layer.textDivs[index].firstChild;
      offset = end + 1;
      while (hitIndex < hits.length) {
        const hit = hits[hitIndex];
        if (hit.start >= end) break;
        if (node && hit.end > start) {
          range.setStart(node, Math.max(0, hit.start - start));
          range.setEnd(node, Math.min(value.length, hit.end - start));
          for (const rect of normalizedRects(range.getClientRects(), bounds)) {
            rects.push({ hit, rect });
          }
        }
        if (hit.end > end) break;
        hitIndex++;
      }
      if (hitIndex === hits.length) break;
    }
    hitRects = rects;
    void tick().then(() => { if (findHits === hits) onFindRendered?.(); });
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

  function animatePulse(node: Element, highlightId: string) {
    if (pulse?.id !== highlightId || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const isRect = node.classList.contains('hl-rect');
    const target = isRect ? node : node.querySelector('.hl-stroke, .ink-stroke');
    if (!target) return;
    const ring = getComputedStyle(node).getPropertyValue('--hl-ring').trim();
    const strong = 'var(--hl-strong)';
    const fill = 'var(--hl-fill)';
    const effect = isRect
      ? [{ backgroundColor: strong, boxShadow: `0 0 0 3px ${ring}` },
        { backgroundColor: fill, boxShadow: '0 0 0 5px transparent' }]
      : target.classList.contains('hl-stroke')
        ? [{ stroke: strong, filter: `drop-shadow(0 0 4px ${ring})` }, { stroke: fill, filter: 'none' }]
        : [{ filter: `drop-shadow(0 0 4px ${ring})` }, { filter: 'none' }];
    const animation = target.animate(effect, { duration: 700, iterations: 2, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
    return () => animation.cancel();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions (References and figures are also available in the side panel.) -->
<div
  class={[
    'pdf-page relative isolate shrink-0 bg-ziegel-paper shadow-paper',
    drawMode && 'draw-active',
    !drawMode && hovered && 'callout-hover',
  ]}
  bind:this={element}
  onpointermove={moveCallout}
  onpointerleave={() => { pressedTarget = undefined; leaveCallout(); }}
  onpointercancel={() => { pressedTarget = undefined; leaveCallout(); }}
  onpointerdown={(event) => {
    if (drawMode) return;
    pressPoint = { x: event.clientX, y: event.clientY };
    pressedTarget = event.button === 0 ? calloutAt(event)?.target : undefined;
    leaveCallout();
  }}
  onclick={clickCallout}
  {@attach (node) => observeNear(node, (near) => (visible = near))}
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
        {#each rectHighlights as highlight (highlight.id)}
          {const lineRects = $derived(highlightLineRects(pdfHighlightRects(highlight.anchor, page.pageNumber), pageHeightToWidth))}
          {#each lineRects as rect, index}
            <button
              type="button"
              class="hl-rect"
              draggable="true"
              ondragstart={(event) => dragHighlight(event, highlight)}
              data-highlight={highlight.id}
              data-color={highlight.color}
              data-pulse={pulse?.id === highlight.id ? '' : undefined}
              {@attach (node: Element) => animatePulse(node, highlight.id)}
              tabindex={index === 0 ? 0 : -1}
              aria-label={`Highlight: ${highlight.text}`}
              style={rectStyle(rotateRect(rect, rotation))}
              onclick={(event) => onHighlight?.(highlight, event.currentTarget.getBoundingClientRect())}
            ></button>
          {/each}
        {/each}
        {#if freehandHighlights.some((h) => h.anchor.strokes?.some((s) => (s.style ?? 'highlighter') === 'highlighter')) || (draftPoints.length > 0 && drawStyle === 'highlighter')}
          <svg class="stroke-svg" viewBox={`0 0 ${viewport.width} ${viewport.height}`}>
            {#each freehandHighlights as highlight (highlight.id)}
              {#each highlight.anchor.strokes ?? [] as stroke, index}
                {#if (stroke.style ?? 'highlighter') === 'highlighter'}
                  {const pathD = $derived(strokeSvgPath(stroke.points, rotation, viewport.width, viewport.height))}
                  {const strokeWidth = $derived(stroke.width * shortEdge)}
                  <g
                    class="hl-stroke-group"
                    data-highlight={highlight.id}
                    data-color={highlight.color}
                    data-pulse={pulse?.id === highlight.id ? '' : undefined}
                    {@attach (node: Element) => animatePulse(node, highlight.id)}
                  >
                    <path class="hl-stroke" d={pathD} stroke-width={strokeWidth} />
                    <path
                      class="stroke-hit"
                      d={pathD}
                      stroke-width={Math.max(14, strokeWidth + 6)}
                      role="button"
                      tabindex={index === 0 ? 0 : -1}
                      aria-label={strokeLabel(highlight)}
                      onclick={(event) => openStrokeHighlight(highlight, event)}
                      onkeydown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          openStrokeHighlight(highlight, event);
                        }
                      }}
                    />
                  </g>
                {/if}
              {/each}
            {/each}
            {#if draftPoints.length > 0 && drawStyle === 'highlighter'}
              <g class="hl-stroke-group" data-color={drawColor}>
                <path
                  class="hl-stroke"
                  d={strokeSvgPath(draftPoints, rotation, viewport.width, viewport.height)}
                  stroke-width={FREEHAND_STROKE_WIDTHS.highlighter * shortEdge}
                />
              </g>
            {/if}
          </svg>
        {/if}
        {#each hitRects as { hit, rect }}
          <span class="find-hit" data-current={hit === activeFindHit ? '' : undefined} style={rectStyle(rect)}></span>
        {/each}
        {#if targetPulse && canvasReady}
          {#key targetPulse.nonce}
            {#each targetPulse.rects as rect}
              <span class="target-pulse" style={rectStyle(rotateRect(rect, rotation))}></span>
            {/each}
          {/key}
        {/if}
      </div>
      {#if freehandHighlights.some((h) => h.anchor.strokes?.some((s) => s.style === 'pen')) || (draftPoints.length > 0 && drawStyle === 'pen')}
        <div class="ink-layer">
          <svg class="stroke-svg" viewBox={`0 0 ${viewport.width} ${viewport.height}`}>
            {#each freehandHighlights as highlight (highlight.id)}
              {#each highlight.anchor.strokes ?? [] as stroke, index}
                {#if stroke.style === 'pen'}
                  {const pathD = $derived(strokeSvgPath(stroke.points, rotation, viewport.width, viewport.height))}
                  {const strokeWidth = $derived(stroke.width * shortEdge)}
                  <g
                    class="ink-stroke-group"
                    data-highlight={highlight.id}
                    data-color={highlight.color}
                    data-pulse={pulse?.id === highlight.id ? '' : undefined}
                    {@attach (node: Element) => animatePulse(node, highlight.id)}
                  >
                    <path class="ink-stroke" d={pathD} stroke-width={strokeWidth} />
                    <path
                      class="stroke-hit"
                      d={pathD}
                      stroke-width={Math.max(14, strokeWidth + 8)}
                      role="button"
                      tabindex={index === 0 ? 0 : -1}
                      aria-label={strokeLabel(highlight)}
                      onclick={(event) => openStrokeHighlight(highlight, event)}
                      onkeydown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          openStrokeHighlight(highlight, event);
                        }
                      }}
                    />
                  </g>
                {/if}
              {/each}
            {/each}
            {#if draftPoints.length > 0 && drawStyle === 'pen'}
              <g class="ink-stroke-group" data-color={drawColor}>
                <path
                  class="ink-stroke"
                  d={strokeSvgPath(draftPoints, rotation, viewport.width, viewport.height)}
                  stroke-width={FREEHAND_STROKE_WIDTHS.pen * shortEdge}
                />
              </g>
            {/if}
          </svg>
        </div>
      {/if}
      {#if drawMode}
        <div
          class="draw-layer"
          onpointerdown={startDraw}
          onpointermove={moveDraw}
          onpointerup={(event) => finishDraw(event, true)}
          onpointercancel={(event) => finishDraw(event, false)}
        ></div>
      {/if}
      {#if hovered}
        <span class="callout-underline" style={rectStyle(hovered.rect)}></span>
      {/if}
    {/if}
    {#if renderError}
      <span class="absolute inset-x-0 bottom-2 text-center text-xs text-muted-foreground">Page rendering was incomplete.</span>
    {/if}
  {/if}
  {#if !thumbnail && (visible || retainText)}
    <div class="textLayer" bind:this={text} data-pdf-text-layer={rendered ? '' : undefined}></div>
  {/if}
</div>

<style>
  .hl-layer { position: absolute; inset: 0; pointer-events: none; mix-blend-mode: multiply; }
  .ink-layer { position: absolute; inset: 0; z-index: 2; pointer-events: none; }
  .draw-layer { position: absolute; inset: 0; z-index: 3; cursor: crosshair; touch-action: none; }
  .draw-active { user-select: none; }
  .draw-active .textLayer :global(span) { pointer-events: none; }
  .stroke-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
  .hl-stroke { fill: none; stroke: var(--hl-fill); stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .ink-stroke { fill: none; stroke: var(--hl-ink); stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .stroke-hit { fill: none; stroke: transparent; stroke-linecap: round; stroke-linejoin: round; pointer-events: stroke; cursor: pointer; outline: none; }
  .hl-stroke-group:hover .hl-stroke, .hl-stroke-group:focus-within .hl-stroke { filter: drop-shadow(0 0 1.5px var(--hl-ring)); }
  .ink-stroke-group:hover .ink-stroke, .ink-stroke-group:focus-within .ink-stroke { filter: drop-shadow(0 0 2px var(--hl-ring)); }
  .hl-rect { position: absolute; border-radius: 2px; background: var(--hl-fill); pointer-events: auto; cursor: pointer; }
  .hl-rect:hover, .hl-rect:focus-visible { box-shadow: 0 0 0 1px var(--hl-ring); }
  .hl-rect[data-color="amber"], .hl-stroke-group[data-color="amber"], .ink-stroke-group[data-color="amber"] { --hl-fill: rgba(240,180,60,.40); --hl-strong: rgba(240,180,60,.70); --hl-ring: rgba(200,140,30,.55); --hl-ink: rgba(204,138,22,.88); }
  .hl-rect[data-color="ziegel"], .hl-stroke-group[data-color="ziegel"], .ink-stroke-group[data-color="ziegel"] { --hl-fill: rgba(226,104,84,.32); --hl-strong: rgba(226,104,84,.58); --hl-ring: rgba(190,70,50,.50); --hl-ink: rgba(186,68,48,.88); }
  .hl-rect[data-color="sage"], .hl-stroke-group[data-color="sage"], .ink-stroke-group[data-color="sage"] { --hl-fill: rgba(120,170,105,.36); --hl-strong: rgba(120,170,105,.62); --hl-ring: rgba(80,130,70,.50); --hl-ink: rgba(74,128,68,.88); }
  .hl-rect[data-color="slate"], .hl-stroke-group[data-color="slate"], .ink-stroke-group[data-color="slate"] { --hl-fill: rgba(96,140,190,.34); --hl-strong: rgba(96,140,190,.60); --hl-ring: rgba(60,100,150,.50); --hl-ink: rgba(62,106,158,.88); }
  :global(.pdf-view[data-page-mode="paper"]) .pdf-page > canvas { filter: var(--ziegel-page-filter); }
  :global(.pdf-view[data-page-mode="sepia"]) .pdf-page { background: #f2e8d4; }
  :global(.pdf-view[data-page-mode="sepia"]) .pdf-page > canvas { filter: sepia(0.28) contrast(0.96); mix-blend-mode: multiply; }
  :global(.pdf-view[data-page-mode="night"]) .pdf-page { background: oklch(0.18 0.01 55); }
  :global(.pdf-view[data-page-mode="night"]) .pdf-page > canvas { filter: invert(0.88) hue-rotate(180deg) contrast(0.95); }
  :global(.pdf-view[data-page-mode="night"]) .hl-layer { mix-blend-mode: normal; }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="amber"], :global(.pdf-view[data-page-mode="night"]) .hl-stroke-group[data-color="amber"], :global(.pdf-view[data-page-mode="night"]) .ink-stroke-group[data-color="amber"] { --hl-fill: rgba(235,179,83,.24); --hl-strong: rgba(235,179,83,.48); --hl-ink: rgba(240,186,86,.90); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="ziegel"], :global(.pdf-view[data-page-mode="night"]) .hl-stroke-group[data-color="ziegel"], :global(.pdf-view[data-page-mode="night"]) .ink-stroke-group[data-color="ziegel"] { --hl-fill: rgba(232,122,101,.24); --hl-strong: rgba(232,122,101,.48); --hl-ink: rgba(235,126,105,.90); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="sage"], :global(.pdf-view[data-page-mode="night"]) .hl-stroke-group[data-color="sage"], :global(.pdf-view[data-page-mode="night"]) .ink-stroke-group[data-color="sage"] { --hl-fill: rgba(144,184,136,.24); --hl-strong: rgba(144,184,136,.46); --hl-ink: rgba(148,192,138,.90); }
  :global(.pdf-view[data-page-mode="night"]) .hl-rect[data-color="slate"], :global(.pdf-view[data-page-mode="night"]) .hl-stroke-group[data-color="slate"], :global(.pdf-view[data-page-mode="night"]) .ink-stroke-group[data-color="slate"] { --hl-fill: rgba(128,170,206,.24); --hl-strong: rgba(128,170,206,.48); --hl-ink: rgba(132,176,214,.90); }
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
  .find-hit { position: absolute; background: var(--hl-slate); opacity: .5; }
  .find-hit[data-current] { opacity: .85; outline: 1px solid var(--ziegel-info); }
  @media (prefers-reduced-motion: reduce) {
    .hl-rect[data-pulse] { background: var(--hl-strong); }
    .hl-stroke-group[data-pulse] .hl-stroke { stroke: var(--hl-strong); }
    .ink-stroke-group[data-pulse] .ink-stroke { filter: drop-shadow(0 0 2px var(--hl-ring)); }
  }
</style>
