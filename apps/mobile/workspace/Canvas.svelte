<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import {
    type CanvasFile,
    type CanvasOp,
    type CanvasPaper,
    canvasContentHeight,
    diffCanvasStrokes,
    canvasPapers,
    renderCanvas2D,
    serializeCanvasFile,
  } from '@ziegel/canvas';
  import { formatAuthorName, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { Grid2x2, Redo2, Undo2, X } from 'lucide-svelte';
  import { device } from './bridge';
  import type { Jump } from './Reader.svelte';
  import Tool from './Tool.svelte';
  import type { Workspace } from './workspace';

  interface Props {
    workspace: Workspace;
    id: string;
    canvasSupported: boolean;
    suspended?: boolean;
    open: (s: SourceItem, jump?: Jump, hash?: string) => void;
    close: () => void;
  }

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
    source?: SourceItem;
    highlight?: SourceHighlight;
  }

  const paperLabels: Record<CanvasPaper, string> = {
    dots: 'Dots',
    ruled: 'Ruled',
    grid: 'Grid',
    plain: 'Plain',
  };

  let { workspace, id, canvasSupported, suspended = false, open, close }: Props = $props();
  // The keyed pane may have switched by the time the final batch arrives.
  const sessionDocId = untrack(() => id);
  const sessionWorkspace = untrack(() => workspace);
  const sessionId = crypto.randomUUID();

  let stage = $state.raw<HTMLDivElement | null>(null);
  let fallbackCanvas = $state.raw<HTMLCanvasElement | null>(null);
  let fallbackPaper = $state.raw<HTMLCanvasElement | null>(null);
  let fallbackScroll = $state.raw<HTMLDivElement | null>(null);
  let nativeFailed = $state.raw(false);
  const nativeSupported = $derived(canvasSupported && !nativeFailed);
  let releaseNative: (() => void) | undefined;
  let revision = 0;
  const queuedRevisions = new Map<number, string>();
  let lastCards: string | undefined;
  let closing = false;
  let nativeMounted = $state.raw(false);
  let canUndo = $state.raw(false);
  let canRedo = $state.raw(false);
  let canvasFile = $state.raw<CanvasFile | null>(null);
  let stageWidth = $state.raw(0);
  let rect = $state.raw<{ x: number; y: number; width: number; height: number } | null>(null);

  const entry = $derived($workspace.canvasEntries.find((e) => e.docId === id));
  const title = $derived(entry ? $workspace.canvasTitle(entry) : 'Canvas');
  const writable = $derived(nativeSupported && $workspace.writable && !!entry);
  const sources = $derived($workspace.projection?.workspace.sources ?? []);

  const cards = $derived.by<ResolvedCard[]>(() => {
    if (!canvasFile) return [];
    const lookup = new Map<string, { source: SourceItem; highlight: SourceHighlight }>();
    for (const s of sources) {
      for (const h of s.highlights) lookup.set(h.id, { source: s, highlight: h });
    }
    return canvasFile.items.map((item) => {
      const resolved = lookup.get(item.highlightId);
      if (!resolved) {
        return {
          id: item.id,
          highlightId: item.highlightId,
          x: item.x,
          y: item.y,
          width: item.width,
          color: 'amber',
          quote: 'Highlight unavailable',
          citation: '',
        };
      }
      const { source, highlight } = resolved;
      const author = source.authors[0] ? formatAuthorName(source.authors[0]) : source.title;
      const page = highlight.anchor.kind === 'pdf' ? `p. ${highlight.anchor.page}` : '';
      const citation = [author, source.year, page].filter(Boolean).join(', ');
      return {
        id: item.id,
        highlightId: item.highlightId,
        x: item.x,
        y: item.y,
        width: item.width,
        color: highlight.color,
        quote: highlight.text,
        citation,
        annotation: highlight.annotation,
        source,
        highlight,
      };
    });
  });

  const cardsJson = $derived(
    JSON.stringify(
      cards.map(({ id: itemId, highlightId, x, y, width, color, quote, citation, annotation }) => ({
        id: itemId,
        highlightId,
        x,
        y,
        width,
        color,
        quote,
        citation,
        annotation,
      })),
    ),
  );

  function jumpToHighlight(highlightId: string) {
    for (const s of sources) {
      const h = s.highlights.find((item) => item.id === highlightId);
      if (h) {
        const page = h.anchor.kind === 'pdf' ? h.anchor.page : undefined;
        open(s, page ? { page, highlight: h.id } : undefined, h.attachmentSha256);
        return;
      }
    }
    workspace.fail('Highlight unavailable.');
  }

  function cyclePaper() {
    if (!writable || !canvasFile) return;
    const index = canvasPapers.indexOf(canvasFile.paper);
    const next = canvasPapers[(index + 1) % canvasPapers.length];
    try {
      workspace.editCanvas(id, [{ kind: 'set-paper', paper: next }]);
    } catch (error) {
      workspace.fail(error);
    }
  }

  function update(patch: Omit<Parameters<typeof device.canvasUpdate>[0], 'docId' | 'sessionId'>) {
    if (closing) return;
    void device.canvasUpdate({ ...patch, docId: id, sessionId }).catch((error) => workspace.fail(error));
  }

  function acceptLocal(next: number, json: string) {
    if (!Number.isSafeInteger(next) || next <= revision) return;
    queuedRevisions.set(next, json);
    while (queuedRevisions.has(revision + 1)) {
      const current = queuedRevisions.get(++revision);
      queuedRevisions.delete(revision);
      try {
        sessionWorkspace.editCanvas(sessionDocId, JSON.parse(current ?? '') as CanvasOp[], closing ? 'remote' : 'local');
      } catch (error) {
        sessionWorkspace.fail(error);
        const doc = sessionWorkspace.canvases.get(sessionDocId);
        if (doc && nativeMounted) {
          update({snapshotJson: serializeCanvasFile(doc.toCanvasFile()), clearUndo: true});
        }
      }
    }
    update({ acknowledgedRevision: revision });
  }

  onMount(() => {
    const onNativeEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || detail.docId !== id || detail.sessionId !== sessionId) return;
      if (detail.type === 'local-ops') {
        if (typeof detail.revision !== 'number' || typeof detail.opsJson !== 'string') return;
        acceptLocal(detail.revision, detail.opsJson);
      } else if (detail.type === 'history') {
        canUndo = Boolean(detail.canUndo);
        canRedo = Boolean(detail.canRedo);
      } else if (detail.type === 'item-action') {
        if (detail.kind === 'jump-highlight' && typeof detail.highlightId === 'string') {
          jumpToHighlight(detail.highlightId);
        }
      } else if (detail.type === 'error' && typeof detail.message === 'string') {
        workspace.fail(detail.message);
      }
    };

    window.addEventListener('ziegel-canvas', onNativeEvent);
    return () => {
      closing = true;
      window.removeEventListener('ziegel-canvas', onNativeEvent);
      if (nativeMounted) {
        nativeMounted = false;
        sessionWorkspace.finishCanvasSession(
          device.canvasFinish(sessionId).then((pending) => {
            for (const event of pending) acceptLocal(event.revision, event.opsJson);
          }).finally(() => releaseNative?.()),
        );
      }
    };
  });

  // Open & watch the Loro CanvasCrdtDoc.
  $effect(() => {
    const docId = id;
    const unsubscribe = workspace.watchCanvas(docId, (file, source) => {
      const previous = canvasFile;
      canvasFile = file;
      if (source === 'remote' && nativeMounted && previous) {
        if (file.width !== previous.width) update({width: file.width});
        const ops = diffCanvasStrokes(previous.strokes, file.strokes);
        if (ops.length) update({remoteOpsJson: JSON.stringify(ops)});
      }
    });
    void workspace
      .openCanvas(docId)
      .then(() => {
        const doc = workspace.canvases.get(docId);
        if (doc) canvasFile = doc.toCanvasFile();
      })
      .catch((error) => workspace.fail(error));
    return () => {
      unsubscribe();
      workspace.closeCanvas(docId);
    };
  });

  // Measure the canvas viewport rectangle for native overlay positioning & fallback scaling.
  $effect(() => {
    const el = stage;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      stageWidth = box.width;
      rect = {
        x: Math.round(box.left),
        y: Math.round(box.top),
        width: Math.round(box.width),
        height: Math.round(box.height),
      };
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  });

  // Mount native PencilKit overlay once both canvasFile and rect are ready.
  $effect(() => {
    if (!nativeSupported || !canvasFile || !rect || rect.width <= 0 || rect.height <= 0) {
      return;
    }
    if (!nativeMounted) {
      nativeMounted = true;
      releaseNative = workspace.holdCanvas(id);
      lastCards = cardsJson;
      void device.canvasMount({
        docId: id,
        sessionId,
        rect,
        writable,
        visible: !suspended,
        paper: canvasFile.paper,
        snapshotJson: serializeCanvasFile(canvasFile),
        clearUndo: true,
        cardsJson,
      }).catch((error) => {
        if (closing) return;
        nativeMounted = false;
        nativeFailed = true;
        releaseNative?.();
        workspace.fail(error);
      });
      return;
    }
    update({
      rect,
      writable,
      visible: !suspended,
      paper: canvasFile.paper,
      cardsJson: cardsJson === lastCards ? undefined : cardsJson,
    });
    lastCards = cardsJson;
  });

  // Keep the bitmap bounded even when the note spans hundreds of screens.
  // Position ink and the paper separately so ink remains above tappable cards.
  const fallbackScale = $derived(canvasFile && stageWidth > 0 ? stageWidth / canvasFile.width : 1);
  const fallbackHeight = $derived(canvasFile && !nativeSupported ? canvasContentHeight(canvasFile) : 0);
  $effect(() => {
    const file = canvasFile, scroll = fallbackScroll, ink = fallbackCanvas, paper = fallbackPaper;
    if (nativeSupported || !file || !ink || !paper || !scroll || !rect) return;
    const scale = fallbackScale, logicalHeight = fallbackHeight;
    const width = stageWidth, height = rect.height;
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let frame = 0;
    function draw() {
      frame = 0;
      if (!file || !ink || !paper || !scroll) return;
      const top = Math.max(0, Math.floor(scroll.scrollTop - height / 2));
      const minY = top / scale;
      const viewport = { minX: 0, minY, maxX: file.width, maxY: minY + 2 * height / scale, width: file.width, height: 2 * height / scale };
      for (const layer of [paper, ink]) {
        layer.width = Math.ceil(width * dpr);
        layer.height = Math.ceil(2 * height * dpr);
        layer.style.top = `${top}px`;
        layer.style.width = `${width}px`;
        layer.style.height = `${2 * height}px`;
        const ctx = layer.getContext('2d');
        if (!ctx) continue;
        ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, -top * dpr);
        renderCanvas2D(ctx, file, logicalHeight, { viewport, includePaper: layer === paper, includeInk: layer === ink });
      }
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };
    draw();
    scroll.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      scroll.removeEventListener('scroll', schedule);
    };
  });
</script>

<section class="note canvas-pane">
  <header>
    <strong>{title}</strong>
    {#if !writable}
      <small>Read only</small>
    {/if}
    {#if writable && canvasFile}
      <button
        type="button"
        class="paper-toggle"
        aria-label={`Paper: ${paperLabels[canvasFile.paper]}`}
        onclick={cyclePaper}
      >
        <Grid2x2 size={16} />
        <span>{paperLabels[canvasFile.paper]}</span>
      </button>
    {/if}
    {#if nativeSupported && writable}
      <Tool
        icon={Undo2}
        label="Undo"
        disabled={!canUndo}
        onclick={() => void device.canvasUndo(sessionId)}
      />
      <Tool
        icon={Redo2}
        label="Redo"
        disabled={!canRedo}
        onclick={() => void device.canvasRedo(sessionId)}
      />
    {/if}
    <Tool icon={X} label="Close canvas" onclick={close} />
  </header>

  <div class="canvas-stage" bind:this={stage}>
    {#if !canvasFile}
      <p class="canvas-status">Waiting for this canvas to sync…</p>
    {:else if !nativeSupported}
      <div class="canvas-fallback-scroll" bind:this={fallbackScroll}>
        <div
          class="canvas-fallback-sheet"
          style:height={`${Math.ceil(fallbackHeight * fallbackScale)}px`}
        >
          <canvas class="canvas-fallback-layer" bind:this={fallbackPaper}></canvas>
          {#each cards as card (card.id)}
            <button
              type="button"
              class={`canvas-card hl-${card.color}`}
              style:left={`${card.x * fallbackScale}px`}
              style:top={`${card.y * fallbackScale}px`}
              style:width={`${card.width}px`}
              style:transform={`scale(${fallbackScale})`}
              onclick={() => jumpToHighlight(card.highlightId)}
            >
              <span class="quote">{card.quote}</span>
              {#if card.citation}
                <span class="cite">{card.citation}</span>
              {/if}
              {#if card.annotation}
                <span class="comment">{card.annotation}</span>
              {/if}
            </button>
          {/each}
          <canvas class="canvas-fallback-layer" bind:this={fallbackCanvas}></canvas>
        </div>
      </div>
    {/if}
  </div>
</section>
