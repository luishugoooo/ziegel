<script lang="ts">
  import type { HighlightColor, HighlightRect, PdfHighlight, SourceItem } from '@maple/shared';
  import { ArrowUpRight, ChevronDown, ChevronUp, Copy, Ellipsis, Highlighter, LayoutGrid, ListTree, MessageSquare, MessageSquarePlus, Minus, NotebookText, PanelLeft, Plus, Quote, Search, Trash2, X } from 'lucide-svelte';
  import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFDocumentLoadingTask, type PDFPageProxy } from 'pdfjs-dist';
  import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
  import { tick, untrack } from 'svelte';
  import PdfPage from './PdfPage.svelte';
  import { colors, type FindHit, normalizedRects, rotateRect, stepZoom, zoomSteps } from './pdf-model';

  interface Props {
    source: SourceItem;
    jumpTarget?: { page: number; highlightId?: string; nonce: number } | null;
    linkedNoteOpen?: boolean;
    onOpenLinkedNote: (sourceId: string) => void;
    onOpenSourceInspector: (sourceId: string) => void;
    onHighlightCreated?: (highlight: PdfHighlight) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let { source, jumpTarget, linkedNoteOpen = false, onOpenLinkedNote, onOpenSourceInspector, onHighlightCreated, onNotify }: Props = $props();
  GlobalWorkerOptions.workerSrc = workerUrl;

  type Outline = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>;
  type Passage = { page: number; text: string; rects: HighlightRect[] };
  type Popup = { anchor: DOMRect; passage: Passage; highlight?: PdfHighlight };
  type Zoom = 'width' | 'page' | number;
  const icon = 'reader-icon grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40';
  const paneButton = 'rounded-sm px-2 py-1 text-xs hover:bg-accent';
  let root: HTMLDivElement;
  let scroll = $state<HTMLDivElement>();
  let pdf = $state.raw<PDFDocumentProxy>();
  let pages = $state.raw<PDFPageProxy[]>([]);
  let outline = $state.raw<Outline>([]);
  let loadError = $state('');
  let retry = $state(0);
  let attached = $state<{ id: string; path: string }>();
  let sourceId = $derived(source.id);
  let pdfPath = $derived(source.pdfPath ?? (attached?.id === source.id ? attached.path : undefined));
  let attaching = $state(false);
  let pageNumber = $state(1);
  let pageInput = $state('1');
  let width = $state(0);
  let height = $state(0);
  let rotation = $state(0);
  let zoom = $state<Zoom>('width');
  let fitPage = $state(1);
  let viewport = $derived(pages[fitPage - 1]?.getViewport({ scale: 1, rotation: (pages[fitPage - 1].rotate + rotation) % 360 }));
  let percent = $derived(typeof zoom === 'number' ? zoom : viewport ? Math.max(10, Math.floor(100 * Math.min((width - 32) / viewport.width, zoom === 'page' ? (height - 32) / viewport.height : Infinity))) : 100);
  let mode = $state<'paper' | 'sepia' | 'night'>('paper');
  let panel = $state(false);
  let tab = $state<'annotations' | 'outline' | 'pages'>('annotations');
  let overflow = $state<HTMLDetailsElement>();
  let color = $state<HighlightColor>('amber');
  let autoHighlight = $state(false);
  let popup = $state.raw<Popup>();
  let composer = $state(false);
  let annotation = $state('');
  let commentInput = $state<HTMLTextAreaElement>();
  let busy = $state(false);
  let pulse = $state<string>();
  let pulseTimer: ReturnType<typeof setTimeout>;
  let selectTimer: ReturnType<typeof setTimeout>;
  let findOpen = $state(false);
  let findInput = $state<HTMLInputElement>();
  let query = $state('');
  let textPages = $state.raw<string[]>([]);
  let indexing = $state(false);
  let matchIndex = $state(0);
  let matches = $derived.by(() => {
    const term = query.trim();
    if (!term) return [];
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    return textPages.flatMap((text, index) => Array.from(text.matchAll(pattern), (match): FindHit => ({
      page: index + 1,
      start: match.index,
      end: match.index + match[0].length,
    })));
  });
  let activeMatch = $derived(findOpen ? matches[matchIndex] : undefined);
  let edits = $state.raw(new Map<string, PdfHighlight | null>());
  let highlights = $derived.by(() => {
    const result = new Map(source.highlights.map((highlight) => [highlight.id, highlight]));
    for (const [id, highlight] of edits) {
      if (highlight?.sourceId === source.id) result.set(id, highlight);
      else if (highlight === null) result.delete(id);
    }
    return Array.from(result.values()).sort((a, b) => a.page - b.page);
  });
  let byPage = $derived.by(() => {
    const groups = new Map<number, PdfHighlight[]>();
    for (const highlight of highlights) {
      const group = groups.get(highlight.page) ?? [];
      group.push(highlight);
      groups.set(highlight.page, group);
    }
    return groups;
  });

  $effect(() => {
    const id = sourceId;
    const path = pdfPath;
    void retry;
    pdf = undefined;
    pages = [];
    outline = [];
    textPages = [];
    matchIndex = 0;
    loadError = '';
    pageNumber = 1;
    fitPage = 1;
    pageInput = '1';
    rotation = 0;
    dismiss();
    untrack(() => { if (scroll) scroll.scrollTop = 0; });
    if (!path) return;
    let stopped = false;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      try {
        const bytes = await window.maple.sources.readPdf(id);
        if (stopped) return;
        if (!bytes) throw new Error('The attached PDF could not be read.');
        task = getDocument({ data: bytes, disableWorkerRendering: true });
        const document = await task.promise;
        if (stopped) return;
        const result: PDFPageProxy[] = [];
        for (let start = 1; start <= document.numPages; start += 32) {
          const batch = await Promise.all(Array.from(
            { length: Math.min(32, document.numPages - start + 1) },
            (_, index) => document.getPage(start + index),
          ));
          if (stopped) return;
          result.push(...batch);
        }
        pdf = document;
        pages = result;
        void document.getOutline().then((items) => {
          if (!stopped) outline = items ?? [];
        }).catch(() => {});
      } catch (error) {
        if (!stopped) loadError = error instanceof Error ? error.message : 'Could not open the PDF.';
      }
    }
    void load();
    return () => {
      stopped = true;
      clearTimeout(pulseTimer);
      clearTimeout(selectTimer);
      void task?.destroy().catch(() => {});
    };
  });

  $effect(() => {
    if (attached?.id === source.id && attached.path === source.pdfPath) attached = undefined;
  });

  $effect(() => {
    const current = new Map(source.highlights.map((entry) => [entry.id, entry]));
    const id = source.id;
    for (const [key, value] of edits) {
      const authoritative = current.get(key);
      if (value === null ? !authoritative : value.sourceId !== id || (authoritative && authoritative.updatedAt >= value.updatedAt)) {
        const next = new Map(edits);
        next.delete(key);
        edits = next;
      }
    }
  });

  $effect(() => {
    const target = jumpTarget;
    if (!target || !pages.length) return;
    void tick().then(() => goTo(target.page, target.highlightId, true));
  });

  $effect(() => {
    const loaded = pages;
    if (!findOpen || !loaded.length) return;
    indexing = true;
    let stopped = false;
    async function indexPages() {
      const extracted: string[] = [];
      for (const page of loaded) {
        const text = await page.getTextContent().then((content) =>
          content.items.flatMap((item) => 'str' in item ? [item.str] : []).join(' '),
        ).catch(() => '');
        if (stopped) return;
        extracted.push(text);
      }
      textPages = extracted;
      indexing = false;
    }
    if (textPages.length === loaded.length) indexing = false;
    else void indexPages();
    return () => { stopped = true; };
  });

  $effect(() => {
    const hit = activeMatch;
    if (!hit) return;
    void tick().then(() => {
      if (activeMatch !== hit || pageElement(hit.page)?.querySelector('.find-hit')) return;
      goTo(hit.page);
    });
  });

  async function attach() {
    const id = source.id;
    attaching = true;
    try {
      const updated = await window.maple.sources.attachPdf(id);
      if (source.id === id && updated?.pdfPath) attached = { id, path: updated.pdfPath };
    } catch {
      onNotify?.('Could not attach the PDF.', 'error');
    } finally {
      attaching = false;
    }
  }

  function pageElement(page: number) {
    return scroll?.querySelector<HTMLElement>(`[data-pdf-page="${page}"]`);
  }

  function goTo(page: number, highlightId?: string, animate = false) {
    if (!scroll || !pages.length) return;
    const number = Math.max(1, Math.min(pages.length, page));
    const element = pageElement(number);
    if (!element) return;
    const highlight = highlightId && byPage.get(number)?.find((entry) => entry.id === highlightId);
    const top = highlight ? Math.min(...highlight.rects.map((rect) => rotateRect(rect, rotation).y)) : 0;
    const position = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      + (highlight ? top * element.offsetHeight - scroll.clientHeight * 0.3 : -16);
    scroll.scrollTo({ top: position, behavior: animate && Math.abs(position - scroll.scrollTop) < scroll.clientHeight * 1.5 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' });
    pageNumber = number;
    pageInput = String(number);
    if (!highlight) return;
    pulse = undefined;
    clearTimeout(pulseTimer);
    void tick().then(() => {
      pulse = highlight.id;
      pulseTimer = setTimeout(() => { pulse = undefined; }, 1450);
    });
  }

  function trackPage() {
    if (!scroll || !pages.length) return;
    const reference = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.28;
    let low = 1;
    let high = pages.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((pageElement(middle)?.getBoundingClientRect().top ?? Infinity) <= reference) low = middle;
      else high = middle - 1;
    }
    if (pageNumber !== low) {
      pageNumber = low;
      pageInput = String(low);
    }
  }

  function changeZoom(value: Zoom) {
    const number = pageNumber;
    const element = pageElement(number);
    const container = scroll;
    const offset = element && container
      ? (container.getBoundingClientRect().top - element.getBoundingClientRect().top) / element.offsetHeight
      : 0;
    fitPage = number;
    zoom = value;
    dismiss();
    void tick().then(() => {
      const updated = pageElement(number);
      if (!updated || !container || !scroll || container !== scroll) return;
      container.scrollTop += updated.getBoundingClientRect().top - container.getBoundingClientRect().top + offset * updated.offsetHeight;
    });
  }

  async function goToOutline(destination: Outline[number]['dest']) {
    const loaded = pdf;
    if (!loaded || !destination) return;
    try {
      const target = typeof destination === 'string' ? await loaded.getDestination(destination) : destination;
      const reference = target?.[0];
      if (reference == null) return;
      const index = typeof reference === 'number' ? reference : await loaded.getPageIndex(reference);
      if (loaded === pdf) goTo(index + 1);
    } catch {
      onNotify?.('Could not open the outline entry.', 'error');
    }
  }

  function closeOutside(event: PointerEvent) {
    if (event.target instanceof Node && overflow && !overflow.contains(event.target)) overflow.open = false;
  }

  function dismiss() {
    popup = undefined;
    composer = false;
  }

  function openHighlight(highlight: PdfHighlight, anchor: DOMRect) {
    getSelection()?.removeAllRanges();
    composer = false;
    popup = { passage: highlight, highlight, anchor };
  }

  function inspectSelection(event: PointerEvent) {
    if (!(event.target instanceof Element) || !scroll?.contains(event.target) || event.button !== 0) return;
    const { clientX, clientY } = event;
    clearTimeout(selectTimer);
    selectTimer = setTimeout(() => {
      const selection = getSelection();
      const startPage = selection?.anchorNode?.parentElement?.closest<HTMLElement>('[data-pdf-page]');
      const endPage = selection?.focusNode?.parentElement?.closest('[data-pdf-page]');
      const text = selection?.toString().trim();
      if (!selection?.rangeCount || !text) {
        if (event.target instanceof Element && event.target.closest('[data-highlight]')) return;
        const page = (event.target as Element).closest<HTMLElement>('[data-pdf-page]');
        const hit = page ? Array.from(page.querySelectorAll<HTMLElement>('[data-highlight]')).reverse().find((node) => {
          const rect = node.getBoundingClientRect();
          return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
        }) : undefined;
        const entry = highlights.find((highlight) => highlight.id === hit?.dataset.highlight);
        if (entry && hit) openHighlight(entry, hit.getBoundingClientRect());
        else dismiss();
        return;
      }
      if (!startPage || startPage !== endPage || !scroll?.contains(startPage)) return;
      const range = selection.getRangeAt(0);
      const clientRects = range.getClientRects();
      const rects = normalizedRects(clientRects, startPage.getBoundingClientRect()).map((rect) => rotateRect(rect, -rotation));
      const forward = selection.anchorNode === range.startContainer && selection.anchorOffset === range.startOffset;
      const anchor = clientRects[forward ? clientRects.length - 1 : 0];
      if (!rects.length || !anchor) return;
      composer = false;
      popup = { anchor, passage: { page: Number(startPage.dataset.pdfPage), text, rects } };
      if (autoHighlight) void saveHighlight(color);
    }, 80);
  }

  async function saveHighlight(selected: HighlightColor, comment?: string) {
    const current = popup;
    if (!current || busy) return;
    const id = source.id;
    busy = true;
    const changes = { color: selected, ...(comment !== undefined ? { annotation: comment.trim() } : {}) };
    try {
      const highlight = current.highlight
        ? await window.maple.highlights.update(id, current.highlight.id, changes)
        : await window.maple.highlights.add(id, { ...current.passage, ...changes });
      if (source.id !== id) return;
      edits = new Map(edits).set(highlight.id, highlight);
      color = selected;
      if (popup === current) openHighlight(highlight, current.anchor);
      if (!current.highlight) onHighlightCreated?.(highlight);
    } catch {
      onNotify?.('Could not save the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function removeHighlight() {
    const current = popup;
    const highlight = current?.highlight;
    if (!highlight || busy) return;
    busy = true;
    try {
      await window.maple.highlights.delete(highlight.sourceId, highlight.id);
      if (source.id === highlight.sourceId) edits = new Map(edits).set(highlight.id, null);
      if (popup === current) dismiss();
    } catch {
      onNotify?.('Could not delete the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function writeClipboard(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      getSelection()?.removeAllRanges();
      dismiss();
    } catch {
      onNotify?.('Could not copy to the clipboard.', 'error');
    }
  }

  function editComment() {
    annotation = popup?.highlight?.annotation ?? '';
    composer = true;
    void tick().then(() => commentInput?.focus());
  }

  function saveComment() {
    if (!composer || busy) return;
    void saveHighlight(popup?.highlight?.color ?? color, annotation);
  }

  function toggleFind(open = !findOpen) {
    findOpen = open;
    if (open) void tick().then(() => findInput?.select());
    else scroll?.focus({ preventScroll: true });
  }

  function findNext(direction: number) {
    if (matches.length) matchIndex = (matchIndex + direction + matches.length) % matches.length;
  }

  function settleMatch(page: number) {
    const container = scroll;
    const match = activeMatch;
    if (match?.page !== page || !container) return;
    const rect = pageElement(page)?.querySelector('.find-hit')?.getBoundingClientRect();
    if (rect) container.scrollTop += rect.top - container.getBoundingClientRect().top - container.clientHeight * 0.3;
  }

  function keydown(event: KeyboardEvent) {
    if (!(event.target instanceof Node) || !root?.contains(event.target)) {
      if (event.target !== document.body || !popup) return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      toggleFind(true);
      return;
    }
    if (event.key === 'Escape') {
      if (popup) {
        if (composer) composer = false;
        else {
          getSelection()?.removeAllRanges();
          dismiss();
        }
      } else if (findOpen) toggleFind(false);
      return;
    }
    if (!popup || composer || event.ctrlKey || event.metaKey || event.target instanceof HTMLInputElement) return;
    const selected = colors[Number(event.key) - 1];
    if (selected) {
      event.preventDefault();
      void saveHighlight(selected);
    } else if (event.key.toLowerCase() === 'c') {
      event.preventDefault();
      editComment();
    }
  }
</script>

<svelte:window onpointerdown={closeOutside} onpointerup={inspectSelection} onkeydown={keydown} />

<div class="reader flex h-full min-h-0 min-w-0 flex-col bg-background" bind:this={root}>
  {#if !pdfPath}
    <div class="grid flex-1 place-content-center justify-items-center gap-3 text-sm text-muted-foreground">
      <p>No PDF attached to this source.</p>
      <button type="button" class="h-7 rounded-md border px-3 text-foreground hover:bg-accent" disabled={attaching} onclick={attach}>Attach PDF…</button>
    </div>
  {:else}
    <div class="pdf-tools chrome flex h-8 shrink-0 items-center justify-between gap-1 border-b px-1.5">
      <button type="button" class={icon} title="Side panel" aria-label="Side panel" aria-pressed={panel} class:bg-accent={panel} onclick={() => { panel = !panel; }}><PanelLeft size={14} /></button>
      <div class="flex items-center gap-0.5 text-xs tabular-nums">
        <form class="flex items-center gap-1" onsubmit={(event) => { event.preventDefault(); if (/^\d+$/.test(pageInput)) goTo(Number(pageInput)); pageInput = String(pageNumber); }}>
          <input aria-label="Page number" inputmode="numeric" class="page-input h-6 w-8 rounded-sm border border-input text-center" bind:value={pageInput} onblur={() => { pageInput = String(pageNumber); }} disabled={!pages.length} />
          <span class="whitespace-nowrap text-muted-foreground">/ {pages.length || '–'}</span>
        </form>
        <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1))}><Minus size={14} /></button>
        <select aria-label="Zoom" class="zoom-menu h-6 w-15 rounded-sm hover:bg-accent" onchange={(event) => { const value = event.currentTarget.value; changeZoom(value === 'width' || value === 'page' ? value : Number(value)); }}>
          <option value="width" selected={zoom === 'width'}>{zoom === 'width' ? `${percent}% · Fit width` : 'Fit width'}</option>
          <option value="page" selected={zoom === 'page'}>{zoom === 'page' ? `${percent}% · Fit page` : 'Fit page'}</option>
          {#each zoomSteps as step (step)}<option value={step} selected={zoom === step}>{step}%</option>{/each}
        </select>
        <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1))}><Plus size={14} /></button>
      </div>
      <div class="flex items-center gap-0.5">
        {#each colors as swatch, index (swatch)}
          <button type="button" class="swatch-button grid size-5 place-items-center rounded-sm hover:bg-accent" title={`${swatch} (${index + 1})`} aria-label={`Select ${swatch}`} aria-pressed={color === swatch} onclick={() => { color = swatch; }}>
            <span class="swatch size-3" data-active={color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
          </button>
        {/each}
        <button type="button" class={icon} title="Highlight on select" aria-label="Highlight on select" aria-pressed={autoHighlight} class:bg-accent={autoHighlight} onclick={() => { autoHighlight = !autoHighlight; }}><Highlighter size={14} /></button>
        <button type="button" class={icon} title="Find (Ctrl+F)" aria-label="Find" aria-pressed={findOpen} class:bg-accent={findOpen} onclick={() => toggleFind()}><Search size={14} /></button>
        <button type="button" class={icon} title="Linked note" aria-label="Linked note" aria-pressed={linkedNoteOpen} class:bg-accent={linkedNoteOpen} onclick={() => onOpenLinkedNote(source.id)}><NotebookText size={14} /></button>
        <details class="relative z-20" bind:this={overflow}>
          <summary class={icon} title="Reader options" aria-label="Reader options"><Ellipsis size={14} /></summary>
          <div class="absolute right-0 top-7 grid w-36 rounded-md border bg-popover p-1 shadow-popover">
            {#each ['paper', 'sepia', 'night'] as theme (theme)}
              <button type="button" class="{paneButton} text-left capitalize" class:bg-accent={mode === theme} onclick={() => { if (theme === 'paper' || theme === 'sepia' || theme === 'night') mode = theme; if (overflow) overflow.open = false; }}>{theme}</button>
            {/each}
            <button type="button" class="{paneButton} text-left" onclick={() => { rotation = (rotation + 90) % 360; if (overflow) overflow.open = false; changeZoom(zoom); }}>Rotate clockwise</button>
            <button type="button" class="{paneButton} text-left" onclick={() => { if (overflow) overflow.open = false; onOpenSourceInspector(source.id); }}>Edit metadata</button>
          </div>
        </details>
      </div>
    </div>

    {#if findOpen}
      <form class="flex h-8 shrink-0 items-center gap-1 border-b px-2" onsubmit={(event) => { event.preventDefault(); findNext(1); }}>
        <input class="h-6 w-56 min-w-0 rounded-sm border border-input px-2 text-xs" aria-label="Find in PDF" placeholder="Find in PDF" bind:this={findInput} bind:value={query} oninput={() => { matchIndex = 0; }} onkeydown={(event) => { if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); findNext(-1); } }} />
        <span class="whitespace-nowrap px-1 text-2xs tabular-nums text-muted-foreground" aria-live="polite">{indexing ? 'Indexing…' : `${matches.length ? matchIndex + 1 : 0} / ${matches.length}`}</span>
        <button type="button" class={icon} aria-label="Previous match" title="Previous match" onclick={() => findNext(-1)}><ChevronUp size={14} /></button>
        <button type="submit" class={icon} aria-label="Next match" title="Next match"><ChevronDown size={14} /></button>
        <button type="button" class={icon} aria-label="Close find" title="Close find" onclick={() => toggleFind(false)}><X size={14} /></button>
      </form>
    {/if}

    <div class="flex min-h-0 flex-1">
      {#if panel}
        <aside class="flex w-56 max-w-[45%] shrink-0 flex-col border-r bg-sidebar" aria-label="PDF side panel">
          <div class="flex h-7 shrink-0 justify-center border-b">
            <button type="button" class={icon} aria-label="Annotations" title="Annotations" aria-pressed={tab === 'annotations'} class:bg-accent={tab === 'annotations'} onclick={() => { tab = 'annotations'; }}><Highlighter size={14} /></button>
            <button type="button" class={icon} aria-label="Outline" title="Outline" aria-pressed={tab === 'outline'} class:bg-accent={tab === 'outline'} onclick={() => { tab = 'outline'; }}><ListTree size={14} /></button>
            <button type="button" class={icon} aria-label="Page thumbnails" title="Page thumbnails" aria-pressed={tab === 'pages'} class:bg-accent={tab === 'pages'} onclick={() => { tab = 'pages'; }}><LayoutGrid size={14} /></button>
          </div>
          <div class="min-h-0 flex-1 overflow-auto p-1" data-pdf-scroll>
            {#if tab === 'annotations'}
              {#each byPage as [page, entries] (page)}
                <div class="mb-1">
                  {#each entries as highlight (highlight.id)}
                    <button type="button" class="flex w-full gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-sidebar-accent/60" onclick={() => goTo(page, highlight.id, true)}>
                      <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${highlight.color})`}></span>
                      <span class="min-w-0 flex-1">
                        <span class="line-clamp-2 text-xs">{highlight.text}</span>
                        {#if highlight.annotation}<span class="line-clamp-2 text-xs text-muted-foreground">{highlight.annotation}</span>{/if}
                      </span>
                      <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">p. {page}</span>
                    </button>
                  {/each}
                </div>
              {:else}
                <p class="px-2 py-1 text-xs text-muted-foreground">No annotations yet.</p>
              {/each}
            {:else if tab === 'outline'}
              {@render outlineRows(outline, 0)}
              {#if !outline.length}<p class="px-2 py-1 text-xs text-muted-foreground">No document outline.</p>{/if}
            {:else}
              {#each pages as page (page.pageNumber)}
                <button type="button" class="flex w-full flex-col items-center gap-1 rounded-sm p-2 text-xs tabular-nums hover:bg-sidebar-accent/60" class:bg-sidebar-accent={page.pageNumber === pageNumber} onclick={() => goTo(page.pageNumber)}>
                  <PdfPage {page} scale={75 / page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 }).width} {rotation} thumbnail />
                  {page.pageNumber}
                </button>
              {/each}
            {/if}
          </div>
        </aside>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users can scroll the PDF canvas.) -->
      <div role="region" aria-label="PDF pages" tabindex="0" class="pdf-view min-w-0 flex-1 overflow-auto bg-maple-canvas outline-none" data-page-mode={mode} data-pdf-scroll bind:this={scroll} bind:clientWidth={width} bind:clientHeight={height} onscroll={() => { trackPage(); if (!composer) dismiss(); }}>
        {#if loadError}
          <div class="grid h-full place-content-center justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground"><p>{loadError}</p><button type="button" class={paneButton} onclick={() => { retry++; }}>Retry</button></div>
        {:else if !pages.length}
          <div class="grid h-full place-content-center text-xs text-muted-foreground" role="status">Opening PDF…</div>
        {:else}
          <div class="mx-auto flex w-max min-w-full flex-col items-center gap-3 px-4 pt-4" style:padding-bottom="{Math.max(16, height * 0.32)}px">
            {#each pages as page (page.pageNumber)}
              <PdfPage {page} scale={percent / 100} {rotation} highlights={byPage.get(page.pageNumber)} {pulse} findHit={activeMatch?.page === page.pageNumber ? activeMatch : undefined} onHighlight={openHighlight} onRendered={() => settleMatch(page.pageNumber)} />
            {/each}
          </div>
        {/if}
      </div>
    </div>
  {/if}

  {#if popup}
    <div
      class="fixed z-30 rounded-lg border bg-popover p-1 shadow-popover"
      class:w-72={composer}
      style:left="{Math.max(8, Math.min(popup.anchor.right - 20, window.innerWidth - (composer ? 296 : 204)))}px"
      style:top="{popup.anchor.top > (composer ? 155 : 45) ? popup.anchor.top - 8 : popup.anchor.bottom + 8}px"
      style:transform={popup.anchor.top > (composer ? 155 : 45) ? 'translateY(-100%)' : 'none'}
    >
      {#if composer}
        <textarea
          class="block min-h-10 max-h-40 w-full resize-none bg-transparent px-1 py-0.5 text-sm outline-none [field-sizing:content]"
          placeholder="Add a comment…"
          aria-label="Highlight comment"
          bind:this={commentInput}
          bind:value={annotation}
          onblur={saveComment}
          onkeydown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); saveComment(); }
            if (event.key === 'Escape') { event.stopPropagation(); composer = false; scroll?.focus({ preventScroll: true }); }
          }}
        ></textarea>
        <div class="px-1 text-2xs text-muted-foreground">↵ save · ⇧↵ newline · esc</div>
      {:else}
        <div class="flex h-6 items-center gap-0.5">
          {#each colors as swatch (swatch)}
            <button type="button" class={icon} title={swatch} aria-label={`Highlight in ${swatch}`} disabled={busy} onclick={() => saveHighlight(swatch)}>
              <span class="swatch size-3.5" data-active={popup.highlight?.color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
            </button>
          {/each}
          <span class="mx-0.5 h-4 w-px bg-border"></span>
          {#if popup.highlight}
            <button type="button" class={icon} title="Edit comment" aria-label="Edit comment" onclick={editComment}><MessageSquare size={14} /></button>
            <button type="button" class={icon} title="Show in note" aria-label="Show in note" onclick={() => { onOpenLinkedNote(source.id); dismiss(); }}><ArrowUpRight size={14} /></button>
            <button type="button" class="{icon} text-destructive" title="Delete highlight" aria-label="Delete highlight" disabled={busy} onclick={removeHighlight}><Trash2 size={14} /></button>
          {:else}
            <button type="button" class={icon} title="Comment (C)" aria-label="Comment" onclick={editComment}><MessageSquarePlus size={14} /></button>
            <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => { if (popup) void writeClipboard(popup.passage.text); }}><Copy size={14} /></button>
            <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={() => { if (popup) void writeClipboard(`@${source.citekey}[p. ${popup.passage.page}]`); }}><Quote size={14} /></button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

{#snippet outlineRows(items: Outline, depth: number)}
  {#each items as item}
    <button type="button" class="block w-full truncate rounded-sm py-1 pr-1 text-left text-xs hover:bg-sidebar-accent/60" style:padding-left="{8 + depth * 10}px" title={item.title} onclick={() => goToOutline(item.dest)}>{item.title}</button>
    {@render outlineRows(item.items, depth + 1)}
  {/each}
{/snippet}

<style>
  .reader { container-type: inline-size; container-name: pdf-reader; }
  @container pdf-reader (max-width: 380px) {
    .pdf-tools .reader-icon { width: 20px; }
    .pdf-tools .swatch-button { width: 17px; }
    .pdf-tools .page-input { width: 24px; }
    .pdf-tools .zoom-menu { width: 42px; }
  }
  .swatch { display: block; border-radius: 50%; background: var(--dot); box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.12); }
  .swatch[data-active] { outline: 1px solid var(--dot); outline-offset: 2px; }
  .pdf-view[data-page-mode="night"] { --maple-pdf-selection: oklch(0.85 0.03 70 / 0.25); }
</style>
