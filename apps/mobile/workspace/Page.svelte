<script module lang="ts">
  export type Mode = 'text-highlight' | 'select' | 'highlighter' | 'pen' | 'eraser';
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type {
    FreehandStroke,
    HighlightColor,
    HighlightRect,
    PdfHighlightAnchor,
    SemanticPdfIndex,
    SourceHighlight,
  } from '@ziegel/shared';
  import {
    type PDFPageProxy,
    TextLayer,
  } from 'pdfjs-dist/legacy/build/pdf.mjs';
  import {
    appendInkPoint,
    clamp,
    FREEHAND_STROKE_WIDTHS,
    highlightLineRects,
    hit,
    pageRects,
    rectStyle,
    rotate,
    simplifyFreehandPoints,
    strokesBoundingRect,
    strokeSvgPath,
    turnRect,
  } from './geometry';
  import { buildResolvedCalloutTargets, type CalloutTarget } from '@ziegel/shared/semantic-overlay';
  import { referenceAtPoint } from './pdf-index';
  import { isPdfRenderCancelled, schedulePdfRender } from './pdf-render-queue';

  interface Props {
    page: PDFPageProxy;
    width: number;
    renderWidth: number;
    scrollEl: HTMLDivElement | null;
    viewportVersion: number;
    priority: number;
    mode: Mode;
    finger: boolean;
    color: HighlightColor;
    marks: SourceHighlight[];
    previewRects?: readonly HighlightRect[];
    query: string;
    draw: (anchor: PdfHighlightAnchor) => void;
    select: (h: SourceHighlight, erase: boolean) => void;
    focus?: string;
    referenceIndex?: SemanticPdfIndex | null;
    activeReferenceId?: string;
    targetPulse?: { rect: HighlightRect; nonce: number };
    onTapReference?: (target: CalloutTarget, anchor: DOMRect) => void;
    onTargetsChange?: (page: number, targets: CalloutTarget[]) => void;
  }

  const BASE_MAX_PIXELS = 6_000_000;
  const TILE_MAX_PIXELS = 6_000_000;
  const MAX_CANVAS_DIM = 4096;
  const TILE_MARGIN_PX = 140;

  let {
    page,
    width,
    renderWidth,
    scrollEl,
    viewportVersion,
    priority,
    marks,
    previewRects,
    mode,
    finger,
    color,
    draw,
    select,
    query,
    focus,
    referenceIndex = null,
    activeReferenceId,
    targetPulse,
    onTapReference,
    onTargetsChange,
  }: Props = $props();

  let surfaceEl = $state.raw<HTMLDivElement | null>(null);
  let paper = $state.raw<HTMLCanvasElement | null>(null);
  let tileCanvas = $state.raw<HTMLCanvasElement | null>(null);
  let layer = $state.raw<HTMLDivElement | null>(null);
  let textLayerInstance = $state.raw<TextLayer | null>(null);
  let textReady = $state.raw(false);
  let error = $state.raw('');

  let tileBox = $state.raw<{
    leftPct: number;
    topPct: number;
    widthPct: number;
    heightPct: number;
  } | null>(null);

  let active = $state.raw<{ id: number; style: 'pen' | 'highlighter'; stroke: FreehandStroke } | null>(
    null,
  );
  let draftPathEl = $state.raw<SVGPathElement | null>(null);
  let erasingPointer: number | null = null;
  let erasedIds = new Set<string>();
  let tapStart: {
    id: number;
    x: number;
    y: number;
    at: number;
  } | null = null;
  let referenceTargets = $state.raw<CalloutTarget[]>([]);
  const activeReference = $derived(
    activeReferenceId
      ? referenceTargets.find((t) => t.id === activeReferenceId)
      : undefined,
  );

  const n = $derived(page.pageNumber);
  const rotation = $derived(page.rotate);
  const base = $derived(page.getViewport({ scale: 1 }));
  const aspect = $derived(base.height / base.width);
  const height = $derived(width * aspect);
  const renderHeight = $derived(renderWidth * aspect);
  const shortEdge = $derived(Math.min(base.width, base.height));
  const unrotatedHeightToWidth = $derived(rotation % 180 ? base.width / base.height : aspect);

  const targetDpr = $derived(Math.min(window.devicePixelRatio || 1, 3));
  const baseRatio = $derived(
    Math.min(
      targetDpr,
      Math.sqrt(BASE_MAX_PIXELS / Math.max(1, renderWidth * renderHeight)),
      MAX_CANVAS_DIM / Math.max(1, renderWidth, renderHeight),
    ),
  );

  const pageMarks = $derived(
    marks.filter(
      (mark) =>
        pageRects(mark, n).length > 0 ||
        (mark.anchor.kind === 'pdf' && mark.anchor.page === n && Boolean(mark.anchor.strokes?.length)),
    ),
  );
  const rectHighlights = $derived(
    pageMarks.filter((mark) => mark.anchor.kind === 'pdf' && !mark.anchor.strokes?.length),
  );
  const freehandHighlights = $derived(
    pageMarks.filter(
      (mark) =>
        mark.anchor.kind === 'pdf' &&
        mark.anchor.page === n &&
        Boolean(mark.anchor.strokes?.length),
    ),
  );
  const hasHighlighterStrokes = $derived(
    freehandHighlights.some((h) =>
      h.anchor.kind === 'pdf' &&
      h.anchor.strokes?.some((s) => (s.style ?? 'highlighter') === 'highlighter'),
    ) || active?.style === 'highlighter',
  );
  const hasPenStrokes = $derived(
    freehandHighlights.some(
      (h) => h.anchor.kind === 'pdf' && h.anchor.strokes?.some((s) => s.style === 'pen'),
    ) || active?.style === 'pen',
  );

  // Clean up the PDFPageProxy only when this page unmounts, never on zoom.
  onDestroy(() => {
    if (paper) {
      paper.width = 0;
      paper.height = 0;
    }
    if (tileCanvas) {
      tileCanvas.width = 0;
      tileCanvas.height = 0;
    }
    page.cleanup();
  });

  // 1. Mount TextLayer once per PDFPageProxy and update scale in-place on zoom.
  $effect(() => {
    const container = layer;
    const currentPage = page;
    if (!container) return;
    container.replaceChildren();
    textReady = false;
    textLayerInstance = null;
    const initialScale = untrack(() => width / base.width);
    const viewport = currentPage.getViewport({ scale: initialScale });
    container.style.setProperty('--total-scale-factor', String(initialScale * currentPage.userUnit));
    const instance = new TextLayer({
      viewport,
      container,
      textContentSource: currentPage.streamTextContent(),
    });
    let disposed = false;
    void instance
      .render()
      .then(() => {
        if (disposed) return;
        textLayerInstance = instance;
        textReady = true;
      })
      .catch((e) => {
        if (!disposed && !isPdfRenderCancelled(e)) error = String(e);
      });
    return () => {
      disposed = true;
      instance.cancel();
      container.replaceChildren();
      textLayerInstance = null;
      textReady = false;
    };
  });

  // Keep TextLayer scale synced immediately as layout width changes (zero worker round-trip).
  $effect(() => {
    const container = layer;
    const instance = textLayerInstance;
    const currentWidth = width;
    if (!container) return;
    const scale = currentWidth / base.width;
    container.style.setProperty('--total-scale-factor', String(scale * page.userUnit));
    if (instance) {
      const viewport = page.getViewport({ scale });
      instance.update({ viewport });
    }
  });

  // Highlight search matches inside the rendered text layer.
  $effect(() => {
    if (!textReady || !layer) return;
    const term = query.toLowerCase();
    for (const span of layer.querySelectorAll('span')) {
      span.classList.toggle('match', Boolean(term && span.textContent?.toLowerCase().includes(term)));
    }
  });

  $effect(() => {
    const pageNumber = page.pageNumber;
    const targets = referenceIndex && textReady && layer
      ? buildResolvedCalloutTargets(referenceIndex, pageNumber, page.view, page.rotate, layer)
      : [];
    referenceTargets = targets;
    onTargetsChange?.(pageNumber, targets);
    return () => onTargetsChange?.(pageNumber, []);
  });

  // 2. Double-buffered base PDF canvas render at settled renderWidth.
  //    The visible canvas keeps its previous frame until the new buffer finishes,
  //    preventing blank white flashes during zoom.
  $effect(() => {
    const target = paper;
    const rw = renderWidth;
    const r = baseRatio;
    const prio = untrack(() => priority);
    if (!target || rw <= 1) return;

    const scale = rw / base.width;
    const viewport = page.getViewport({ scale });
    const buffer = document.createElement('canvas');
    let disposed = false;
    let task: ReturnType<PDFPageProxy['render']> | undefined;

    const cancelQueue = schedulePdfRender(async () => {
      if (disposed) return;
      try {
        buffer.width = Math.max(1, Math.round(rw * r));
        buffer.height = Math.max(1, Math.round(rw * aspect * r));
        task = page.render({
          canvas: buffer,
          viewport,
          transform: [r, 0, 0, r, 0, 0],
        });
        await task.promise;
        if (disposed) return;
        target.width = buffer.width;
        target.height = buffer.height;
        target.getContext('2d')?.drawImage(buffer, 0, 0);
        buffer.width = 0;
        buffer.height = 0;
        error = '';
      } catch (e) {
        buffer.width = 0;
        buffer.height = 0;
        if (!disposed && !isPdfRenderCancelled(e)) error = String(e);
      }
    }, prio);

    return () => {
      disposed = true;
      cancelQueue();
      task?.cancel();
      buffer.width = 0;
      buffer.height = 0;
    };
  });

  // 3. Viewport-cropped full-DPR detail tile when zoomed in past base canvas pixel budget.
  //    Keeps text razor-sharp at 2x–4x zoom while keeping GPU memory tightly bounded.
  $effect(() => {
    const target = tileCanvas;
    const surface = surfaceEl;
    const scroller = scrollEl;
    const rw = renderWidth;
    const rBase = baseRatio;
    const dpr = targetDpr;
    void viewportVersion;

    if (!target || !surface || !scroller || rw <= 1 || rBase >= dpr * 0.94) {
      tileBox = null;
      if (target) {
        target.width = 0;
        target.height = 0;
      }
      return;
    }

    const pageRect = surface.getBoundingClientRect();
    const viewRect = scroller.getBoundingClientRect();
    if (pageRect.width <= 0 || pageRect.height <= 0) {
      tileBox = null;
      return;
    }

    const scaleX = rw / pageRect.width;
    const scaleY = (rw * aspect) / pageRect.height;
    const visLeft = Math.max(0, Math.floor((viewRect.left - pageRect.left) * scaleX - TILE_MARGIN_PX));
    const visTop = Math.max(0, Math.floor((viewRect.top - pageRect.top) * scaleY - TILE_MARGIN_PX));
    const visRight = Math.min(
      Math.ceil(rw),
      Math.ceil((viewRect.right - pageRect.left) * scaleX + TILE_MARGIN_PX),
    );
    const visBottom = Math.min(
      Math.ceil(rw * aspect),
      Math.ceil((viewRect.bottom - pageRect.top) * scaleY + TILE_MARGIN_PX),
    );

    const tileW = visRight - visLeft;
    const tileH = visBottom - visTop;
    if (tileW < 16 || tileH < 16) {
      tileBox = null;
      target.width = 0;
      target.height = 0;
      return;
    }

    const tileRatio = Math.min(
      dpr,
      Math.sqrt(TILE_MAX_PIXELS / Math.max(1, tileW * tileH)),
      MAX_CANVAS_DIM / Math.max(1, tileW, tileH),
    );
    if (tileRatio <= rBase * 1.06) {
      tileBox = null;
      target.width = 0;
      target.height = 0;
      return;
    }

    const scale = rw / base.width;
    const viewport = page.getViewport({ scale });
    const buffer = document.createElement('canvas');
    let disposed = false;
    let task: ReturnType<PDFPageProxy['render']> | undefined;
    const prio = untrack(() => priority) + 1;

    const cancelQueue = schedulePdfRender(async () => {
      if (disposed) return;
      try {
        buffer.width = Math.max(1, Math.round(tileW * tileRatio));
        buffer.height = Math.max(1, Math.round(tileH * tileRatio));
        task = page.render({
          canvas: buffer,
          viewport,
          transform: [
            tileRatio,
            0,
            0,
            tileRatio,
            -visLeft * tileRatio,
            -visTop * tileRatio,
          ],
        });
        await task.promise;
        if (disposed) return;
        target.width = buffer.width;
        target.height = buffer.height;
        target.getContext('2d')?.drawImage(buffer, 0, 0);
        buffer.width = 0;
        buffer.height = 0;
        tileBox = {
          leftPct: (visLeft / rw) * 100,
          topPct: (visTop / (rw * aspect)) * 100,
          widthPct: (tileW / rw) * 100,
          heightPct: (tileH / (rw * aspect)) * 100,
        };
      } catch (e) {
        buffer.width = 0;
        buffer.height = 0;
        if (!disposed && !isPdfRenderCancelled(e)) {
          tileBox = null;
        }
      }
    }, prio);

    return () => {
      disposed = true;
      cancelQueue();
      task?.cancel();
      buffer.width = 0;
      buffer.height = 0;
    };
  });

  function point(e: { clientX: number; clientY: number }) {
    const rect = surfaceEl?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0
      ? rotate(
          {
            x: clamp((e.clientX - rect.left) / rect.width),
            y: clamp((e.clientY - rect.top) / rect.height),
          },
          -rotation,
        )
      : { x: 0, y: 0 };
  }

  function findHitMark(e: { clientX: number; clientY: number }, erase: boolean) {
    const p = point(e);
    return pageMarks.findLast(
      (item) =>
        (!erase || (item.anchor.kind === 'pdf' && Boolean(item.anchor.strokes?.length))) &&
        hit(item, n, p, rotation % 180 ? height : width, rotation % 180 ? width : height),
    );
  }

  function eraseAt(e: PointerEvent) {
    const mark = findHitMark(e, true);
    if (mark && !erasedIds.has(mark.id)) {
      erasedIds.add(mark.id);
      select(mark, true);
    }
  }

  function syncDraftPath(s: FreehandStroke) {
    if (!draftPathEl) return;
    draftPathEl.setAttribute('d', strokeSvgPath(s.points, rotation, base.width, base.height));
  }

  // Initialize draft path once the SVG element mounts after pointerdown.
  $effect(() => {
    if (draftPathEl && active) {
      syncDraftPath(active.stroke);
    }
  });

  function isDrawingMode(m: Mode): m is 'pen' | 'highlighter' {
    return m === 'pen' || m === 'highlighter';
  }

  function canFreehandPointer(e: PointerEvent) {
    if (e.pointerType === 'pen') return true;
    if (e.pointerType === 'mouse') return e.button === 0 || e.button === 5;
    if (e.pointerType === 'touch') return finger && e.isPrimary;
    return false;
  }

  function onPointerDown(e: PointerEvent) {
    // The reader handles Pencil selection in text-highlight mode.
    if (mode === 'select' || mode === 'text-highlight' || !canFreehandPointer(e)) {
      if (e.isPrimary && (e.pointerType === 'touch' || mode === 'select')) {
        tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, at: performance.now() };
      }
      return;
    }

    if (mode === 'eraser' || e.button === 5) {
      e.preventDefault();
      e.stopPropagation();
      erasingPointer = e.pointerId;
      erasedIds = new Set();
      try {
        surfaceEl?.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable.
      }
      eraseAt(e);
      return;
    }

    if (!isDrawingMode(mode) || active) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      surfaceEl?.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable.
    }
    const style = mode;
    const initialStroke: FreehandStroke = {
      style,
      width: FREEHAND_STROKE_WIDTHS[style],
      points: [point(e)],
    };
    active = { id: e.pointerId, style, stroke: initialStroke };
  }

  function onPointerMove(e: PointerEvent) {
    if (erasingPointer === e.pointerId) {
      e.preventDefault();
      const events = e.getCoalescedEvents?.();
      for (const ev of events?.length ? events : [e]) eraseAt(ev);
      return;
    }
    const current = active;
    if (!current || current.id !== e.pointerId) return;
    e.preventDefault();
    const prevLen = current.stroke.points.length;
    const events = e.getCoalescedEvents?.();
    const pw = rotation % 180 ? height : width;
    const ph = rotation % 180 ? width : height;
    for (const event of events?.length ? events : [e]) {
      appendInkPoint(current.stroke.points, point(event), pw, ph);
    }
    if (current.stroke.points.length !== prevLen) {
      syncDraftPath(current.stroke);
    }
  }

  function finishStroke(e: PointerEvent, cancel = false) {
    if (erasingPointer === e.pointerId) {
      erasingPointer = null;
      erasedIds.clear();
      try {
        if (surfaceEl?.hasPointerCapture(e.pointerId)) {
          surfaceEl.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore.
      }
      return;
    }

    if (tapStart && tapStart.id === e.pointerId) {
      const start = tapStart;
      tapStart = null;
      if (
        !cancel &&
        Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 8 &&
        performance.now() - start.at < 450 &&
        window.getSelection()?.isCollapsed !== false
      ) {
        const refHit = surfaceEl && referenceTargets.length
          ? referenceAtPoint(e, surfaceEl.getBoundingClientRect(), referenceTargets)
          : undefined;
        if (refHit) {
          onTapReference?.(refHit.target, refHit.anchor);
          return;
        }
        const mark = findHitMark(e, false);
        if (mark) select(mark, false);
      }
      return;
    }

    const current = active;
    if (!current || current.id !== e.pointerId) return;
    try {
      if (surfaceEl?.hasPointerCapture(e.pointerId)) {
        surfaceEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore.
    }

    if (cancel) {
      active = null;
      return;
    }

    const pw = rotation % 180 ? height : width;
    const ph = rotation % 180 ? width : height;
    appendInkPoint(current.stroke.points, point(e), pw, ph, true);
    const simplified = simplifyFreehandPoints(
      current.stroke.points,
      0.0009,
      unrotatedHeightToWidth,
    );
    const committedStroke: FreehandStroke = {
      style: current.stroke.style,
      width: current.stroke.width,
      points: simplified,
    };
    const bounds = strokesBoundingRect([committedStroke], unrotatedHeightToWidth);
    // Commit optimistically BEFORE clearing `active` so there is zero flicker on lift.
    draw({ kind: 'pdf', page: n, rects: [bounds], strokes: [committedStroke] });
    active = null;
  }

  function displayRects(mark: SourceHighlight): HighlightRect[] {
    const raw = pageRects(mark, n).map((r) => turnRect(r, rotation));
    return highlightLineRects(raw, aspect);
  }
</script>

<div
  role="group"
  aria-label={`PDF page ${n}`}
  bind:this={surfaceEl}
  class={`surface ${mode}`}
  style:touch-action={finger && (mode === 'pen' || mode === 'highlighter' || mode === 'eraser')
    ? 'none'
    : undefined}
  data-rotation={rotation}
  data-callouts={referenceTargets.length || undefined}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={(e) => finishStroke(e, false)}
  onpointercancel={(e) => finishStroke(e, true)}
>
  <canvas class="paper-canvas" bind:this={paper}></canvas>
  <canvas
    class="tile-canvas"
    bind:this={tileCanvas}
    style:display={tileBox ? 'block' : 'none'}
    style:left={tileBox ? `${tileBox.leftPct}%` : undefined}
    style:top={tileBox ? `${tileBox.topPct}%` : undefined}
    style:width={tileBox ? `${tileBox.widthPct}%` : undefined}
    style:height={tileBox ? `${tileBox.heightPct}%` : undefined}
  ></canvas>

  <div class="hl-layer">
    {#each rectHighlights as mark (mark.id)}
      {#each displayRects(mark) as rect, idx (idx)}
        <span
          class="hl-rect"
          data-highlight={mark.id}
          data-color={mark.color}
          data-pulse={focus === mark.id ? '' : undefined}
          style={rectStyle(rect)}
        ></span>
      {/each}
    {/each}
    {#if previewRects?.length}
      {#each previewRects as rect, idx (idx)}
        <span
          class="hl-rect hl-preview"
          data-color={color}
          style={rectStyle(turnRect(rect, rotation))}
        ></span>
      {/each}
    {/if}
    {#if hasHighlighterStrokes}
      <svg class="stroke-svg" viewBox={`0 0 ${base.width} ${base.height}`} preserveAspectRatio="none">
        {#each freehandHighlights as mark (mark.id)}
          {#if mark.anchor.kind === 'pdf'}
            {#each mark.anchor.strokes ?? [] as s, idx (idx)}
              {#if (s.style ?? 'highlighter') === 'highlighter'}
                <g
                  class="hl-stroke-group"
                  data-highlight={mark.id}
                  data-color={mark.color}
                  data-pulse={focus === mark.id ? '' : undefined}
                >
                  <path
                    class="hl-stroke"
                    d={strokeSvgPath(s.points, rotation, base.width, base.height)}
                    stroke-width={s.width * shortEdge}
                  />
                </g>
              {/if}
            {/each}
          {/if}
        {/each}
        {#if active?.style === 'highlighter'}
          <g class="hl-stroke-group" data-color={color}>
            <path
              bind:this={draftPathEl}
              class="hl-stroke"
              d=""
              stroke-width={active.stroke.width * shortEdge}
            />
          </g>
        {/if}
      </svg>
    {/if}
    {#if targetPulse}
      {#key targetPulse.nonce}
        <span class="target-pulse" style={rectStyle(targetPulse.rect)}></span>
      {/key}
    {/if}
  </div>

  {#if activeReference}
    <div class="ref-highlight-layer">
      {#each activeReference.rects as rect, idx (idx)}
        <span class="ref-active-rect" style={rectStyle(rect)}></span>
      {/each}
    </div>
  {/if}

  <div class="textLayer" bind:this={layer}></div>

  {#if hasPenStrokes}
    <div class="ink-layer">
      <svg class="stroke-svg" viewBox={`0 0 ${base.width} ${base.height}`} preserveAspectRatio="none">
        {#each freehandHighlights as mark (mark.id)}
          {#if mark.anchor.kind === 'pdf'}
            {#each mark.anchor.strokes ?? [] as s, idx (idx)}
              {#if s.style === 'pen'}
                <g
                  class="ink-stroke-group"
                  data-highlight={mark.id}
                  data-color={mark.color}
                  data-pulse={focus === mark.id ? '' : undefined}
                >
                  <path
                    class="ink-stroke"
                    d={strokeSvgPath(s.points, rotation, base.width, base.height)}
                    stroke-width={s.width * shortEdge}
                  />
                </g>
              {/if}
            {/each}
          {/if}
        {/each}
        {#if active?.style === 'pen'}
          <g class="ink-stroke-group" data-color={color}>
            <path
              bind:this={draftPathEl}
              class="ink-stroke"
              d=""
              stroke-width={active.stroke.width * shortEdge}
            />
          </g>
        {/if}
      </svg>
    </div>
  {/if}

  {#if error}
    <p class="error">{error}</p>
  {/if}
</div>
