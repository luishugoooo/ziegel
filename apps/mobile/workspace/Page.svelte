<script module lang="ts">
  export type Mode = 'select' | 'pen' | 'highlighter' | 'eraser';
</script>

<script lang="ts">
  import { colors } from './colors';
  import type {
    FreehandStroke,
    HighlightColor,
    PdfHighlightAnchor,
    SourceHighlight,
  } from '@ziegel/shared';
  import { type PDFPageProxy, TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs';
  import { appendInkPoint, clamp, hit, pageRects, rotate, turnRect } from './geometry';

  interface Props {
    page: PDFPageProxy;
    width: number;
    mode: Mode;
    finger: boolean;
    color: HighlightColor;
    marks: SourceHighlight[];
    query: string;
    draw: (anchor: PdfHighlightAnchor) => void;
    select: (h: SourceHighlight, erase: boolean) => void;
    focus?: string;
  }
  function stroke(
    ctx: CanvasRenderingContext2D,
    s: FreehandStroke,
    color: HighlightColor,
    rotation: number,
    start = 0,
  ) {
    const { width: w, height: h } = ctx.canvas;
    ctx.strokeStyle = colors[color];
    ctx.globalAlpha = s.style === 'highlighter' ? 0.42 : 1;
    ctx.lineWidth = s.width * Math.min(w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = start; i < s.points.length; i++) {
      const point = s.points[i];
      const { x, y } = rotate(point, rotation);
      ctx.lineTo(x * w, y * h);
    }
    if (s.points.length === 1) {
      const p = rotate(s.points[0], rotation);
      ctx.lineTo(p.x * w + 0.01, p.y * h);
    }
    ctx.stroke();
  }
  let { page, width, marks, mode, finger, color, draw, select, query, focus }: Props = $props();
  let paper = $state.raw<HTMLCanvasElement | null>(null);
  let ink = $state.raw<HTMLCanvasElement | null>(null);
  let draft = $state.raw<HTMLCanvasElement | null>(null);
  let layer = $state.raw<HTMLDivElement | null>(null);
  let active = $state.raw<{ id: number; stroke: FreehandStroke } | null>(null);
  let error = $state.raw('');
  let textReady = $state.raw(false);
  $effect(() => {
    if (!textReady || !layer) return;
    const term = query.toLowerCase();
    for (const span of layer.querySelectorAll('span')) {
      span.classList.toggle('match', Boolean(term && span.textContent?.toLowerCase().includes(term)));
    }
  });
  const n = $derived(page.pageNumber);
  const annotated = $derived(
    marks.some(
      (mark) =>
        pageRects(mark, n).length ||
        (mark.anchor.kind === 'pdf' && mark.anchor.page === n && mark.anchor.strokes?.length),
    ),
  );
  const rotation = $derived(page.rotate);
  const base = $derived(page.getViewport({ scale: 1 }));
  const height = $derived((width * base.height) / base.width);
  const ratio = $derived(
    Math.min(devicePixelRatio, Math.sqrt(4_000_000 / (width * height)), 4096 / Math.max(width, height)),
  );
  // Keep the text raster sharp. The translucent overlay can be smaller.
  const overlayScale = $derived(Math.min(ratio, Math.sqrt(1_000_000 / (width * height))));
  const inkWidth = $derived(Math.max(1, Math.round(width * overlayScale)));
  const inkHeight = $derived(Math.max(1, Math.round(height * overlayScale)));
  const w = $derived(Math.round(width * ratio));
  const h = $derived(Math.round(height * ratio));
  $effect(() => {
    const canvas = paper,
      container = layer;
    if (!canvas || !container) return;
    textReady = false;
    const scale = width / base.width;
    const viewport = page.getViewport({ scale });
    container.style.setProperty('--total-scale-factor', String(scale * page.userUnit));
    const text = new TextLayer({
      viewport,
      container,
      textContentSource: page.streamTextContent(),
    });
    const render = page.render({
      canvas,
      viewport,
      transform: [ratio, 0, 0, ratio, 0, 0],
    });
    let disposed = false;
    void Promise.all([render.promise, text.render()])
      .then(() => {
        if (!disposed) textReady = true;
      })
      .catch((e) => {
        if (!disposed) error = String(e);
      });
    return () => {
      disposed = true;
      render.cancel();
      text.cancel();
      container.replaceChildren();
      page.cleanup();
    };
  });
  $effect(() => {
    const ctx = ink?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, inkWidth, inkHeight);
    for (const mark of marks) {
      const a = mark.anchor;
      if (a.kind !== 'pdf') continue;
      ctx.fillStyle = colors[mark.color];
      ctx.globalAlpha = focus === mark.id ? 0.72 : 0.37;
      for (const rect of pageRects(mark, n)) {
        const r = turnRect(rect, rotation);
        ctx.fillRect(r.x * inkWidth, r.y * inkHeight, r.width * inkWidth, r.height * inkHeight);
      }
      if (a.page === n) for (const s of a.strokes ?? []) stroke(ctx, s, mark.color, rotation);
    }
  });
  function point(e: { clientX: number; clientY: number }) {
    const rect = paper?.getBoundingClientRect();
    return rect
      ? rotate(
          {
            x: clamp((e.clientX - rect.left) / rect.width),
            y: clamp((e.clientY - rect.top) / rect.height),
          },
          -rotation,
        )
      : { x: 0, y: 0 };
  }
  function target(e: PointerEvent | MouseEvent, erase: boolean) {
    const p = point(e);
    const mark = marks.findLast(
      (item) =>
        (!erase || (item.anchor.kind === 'pdf' && item.anchor.strokes?.length)) &&
        hit(item, n, p, rotation % 180 ? height : width, rotation % 180 ? width : height),
    );
    if (mark) select(mark, erase);
  }
  // The draft canvas mounts after pointerdown. Replay samples collected before binding.
  $effect(() => {
    const ctx = draft?.getContext('2d');
    if (!ctx || !active) return;
    ctx.clearRect(0, 0, inkWidth, inkHeight);
    stroke(ctx, active.stroke, color, rotation);
  });
  function move(e: PointerEvent) {
    const current = active;
    if (!current || current.id !== e.pointerId) return;
    const start = current.stroke.points.length - 1;
    const events = e.getCoalescedEvents?.();
    for (const event of events?.length ? events : [e])
      appendInkPoint(
        current.stroke.points,
        point(event),
        rotation % 180 ? height : width,
        rotation % 180 ? width : height,
      );
    const ctx = draft?.getContext('2d');
    if (ctx && current.stroke.points.length > start + 1)
      stroke(ctx, current.stroke, color, rotation, start);
  }
  function finish(e: PointerEvent, cancel = false) {
    const current = active;
    if (current?.id !== e.pointerId) return;
    active = null;
    if (cancel) return;
    appendInkPoint(
      current.stroke.points,
      point(e),
      rotation % 180 ? height : width,
      rotation % 180 ? width : height,
      true,
    );
    draw({ kind: 'pdf', page: n, rects: [], strokes: [current.stroke] });
  }
</script>

<div
  role="group"
  aria-label={`PDF page ${n}`}
  onpointerupcapture={(e) => {
    if (mode === 'select' && window.getSelection()?.isCollapsed) target(e, false);
  }}
  class={`surface ${mode}`}
  style:touch-action={finger && mode !== 'select' ? 'none' : undefined}
  data-rotation={rotation}
  onpointerdown={(e) => {
    if ((e.pointerType === 'touch' && (!finger || !e.isPrimary)) || mode === 'select' || active) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (mode === 'eraser' || e.button === 5) {
      target(e, true);
      return;
    }
    active = {
      id: e.pointerId,
      stroke: {
        style: mode,
        width: mode === 'pen' ? 0.0035 : 0.025,
        points: [point(e)],
      },
    };
    move(e);
  }}
  onpointermove={move}
  onpointerup={(e) => finish(e)}
  onpointercancel={(e) => finish(e, true)}
>
  <canvas bind:this={paper} width={w} height={h}></canvas>
  <div class="textLayer" bind:this={layer}></div>
  {#if annotated}<canvas class="ink" bind:this={ink} width={inkWidth} height={inkHeight}></canvas>{/if}
  {#if active}<canvas class="ink" bind:this={draft} width={inkWidth} height={inkHeight}></canvas>{/if}
  {#if error}
    <p class="error">{error}</p>
  {/if}
</div>
