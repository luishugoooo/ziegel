<script module lang="ts">
  import { PDFWorker } from 'pdfjs-dist/legacy/build/pdf.mjs';
  declare const PDF_WORKER: string;
  const workerUrl = URL.createObjectURL(new Blob([PDF_WORKER], { type: 'text/javascript' }));

  export type Jump = { page: number; highlight?: string };
</script>

<script lang="ts">
  import { untrack, onMount } from 'svelte';
  import {
    type HighlightColor,
    highlightsInReadingOrder,
    type PdfHighlightAnchor,
    type SourceAttachment,
    type SourceHighlight,
    type SourceItem,
  } from '@ziegel/shared';
  import {
    AlignLeft,
    ChevronLeft,
    ChevronRight,
    Eraser,
    Fingerprint,
    Hand,
    Highlighter,
    MessageSquare,
    Minus,
    Palette,
    PenLine,
    Plus,
    Redo2,
    Search,
    Undo2,
    X,
  } from 'lucide-svelte';
  import {
    getDocument,
    type PDFDocumentProxy,
    type PDFPageProxy,
  } from 'pdfjs-dist/legacy/build/pdf.mjs';
  import { pdfSource } from './pdf-ranges';
  import { clamp, rotate, turnRect } from './geometry';
  import Tool from './Tool.svelte';
  import type { Mode } from './Page.svelte';
  import Page from './Page.svelte';
  import Swatches from './Swatches.svelte';
  interface Props {
    workspaceId: string;
    source: SourceItem;
    attachment: SourceAttachment;
    writable: boolean;
    initialPosition?: { page: number; at: number; fraction?: number };
    user?: { id: string; name?: string };
    jump?: Jump;
    annotate: (h: SourceHighlight) => void;
    onPosition: (hash: string, page: number, fraction?: number) => void;
    onPageLabels: (hash: string, labels: string[] | null) => void;
    onHighlight: (h: SourceHighlight, remove?: boolean) => void;
    onFail: (error: unknown) => void;
  }
  type Change = { h: SourceHighlight; remove: boolean };
  function selection() {
    const sel = window.getSelection();
    const text = sel?.toString().trim();
    if (!sel?.rangeCount || !text) return;
    const range = sel.getRangeAt(0);
    const parts = [];
    for (const layer of document.querySelectorAll<HTMLElement>('.textLayer')) {
      if (!range.intersectsNode(layer)) continue;
      const surface = layer.parentElement;
      if (!surface) continue;
      const box = surface.getBoundingClientRect();
      const rects = [];
      for (const rect of range.getClientRects()) {
        if (
          rect.width < 1 ||
          rect.height < 1 ||
          rect.top < box.top - 2 ||
          rect.bottom > box.bottom + 2 ||
          rect.width > box.width + 2
        )
          continue;
        const x = clamp((rect.left - box.left) / box.width),
          y = clamp((rect.top - box.top) / box.height);
        rects.push(
          turnRect(
            {
              x,
              y,
              width: clamp(rect.width / box.width, 0, 1 - x),
              height: clamp(rect.height / box.height, 0, 1 - y),
            },
            -Number(surface.dataset.rotation),
          ),
        );
      }
      if (rects.length) parts.push({ page: Number(surface.parentElement?.dataset.page), rects });
    }
    const [first, ...continuations] = parts;
    if (first)
      return {
        text,
        anchor: {
          kind: 'pdf',
          ...first,
          ...(continuations.length ? { continuations } : {}),
        } satisfies PdfHighlightAnchor,
      };
  }
  let {
    workspaceId,
    source,
    attachment,
    writable,
    initialPosition,
    user,
    jump,
    annotate,
    onPosition,
    onPageLabels,
    onHighlight,
    onFail,
  }: Props = $props();
  const hash = $derived(attachment.sha256);
  let pdf = $state.raw<PDFDocumentProxy>();
  let pages = $state.raw(new Map<number, PDFPageProxy>());
  // Keep the layout stable when a mixed-size page leaves the render window.
  let pageRatios = $state.raw(new Map<number, number>());
  let visible = $state.raw(new Set<number>());
  let failure = $state.raw('');
  let attempt = $state.raw(0);
  let mode = $state.raw<Mode>('select');
  let color = $state.raw<HighlightColor>('amber');
  let previousMode = $state.raw<Mode>('pen');
  let finger = $state.raw(false);
  let theme = $state.raw('Paper');
  let panel = $state.raw('');
  let query = $state.raw('');
  let hits = $state.raw<number[]>([]);
  let searching = $state.raw(false);
  let outline = $state.raw<{ title: string; page: number }[]>([]);
  let quote = $state.raw<ReturnType<typeof selection>>();
  let zoom = $state.raw(1);
  let size = $state.raw(0);
  let current = $state.raw(1);
  let focus = $state.raw<string>();
  let undo = $state.raw<Change[]>([]);
  let redo = $state.raw<Change[]>([]);
  let scroll = $state.raw<HTMLDivElement | null>(null);
  let stack = $state.raw<HTMLDivElement | null>(null);
  let saved = $state.raw(
    untrack(() => initialPosition ?? { page: 1, at: Date.now(), fraction: 0 }),
  );
  const first = $derived(pages.get(1));
  const width = $derived(Math.max(1, (size - 24) * zoom));
  const marks = $derived.by(() =>
    highlightsInReadingOrder(
      source.highlights.filter((h) => h.attachmentSha256 === hash && h.anchor.kind === 'pdf'),
    ),
  );
  const go = (page: number, fraction = 0) => {
    const node = stack?.children[page - 1] as HTMLElement | undefined;
    if (node && scroll) scroll.scrollTop = node.offsetTop + node.offsetHeight * fraction;
  };
  $effect(() => {
    void attempt;
    const abort = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    function dispose() {
      if (abort.signal.aborted) return;
      abort.abort();
      const release = () => {
        worker?.destroy();
        port?.terminate();
      };
      if (task) void task.destroy().then(release, release);
      else release();
    }
    function fail(error: unknown) {
      if (abort.signal.aborted) return;
      failure = String(error);
      dispose();
    }
    async function open() {
      failure = '';
      pdf = undefined;
      pages = new Map();
      visible = new Set();
      outline = [];
      const input = await pdfSource(workspaceId, hash, abort.signal, fail);
      abort.signal.throwIfAborted();
      // A WebView with an opaque origin cannot import the worker through
      // PDF.js's cross-origin wrapper. Start the bundled worker directly.
      port = new Worker(workerUrl);
      port.addEventListener(
        'error',
        (event) => {
          port?.terminate();
          fail(event.message || 'PDF worker unavailable.');
        },
        { signal: abort.signal },
      );
      worker = PDFWorker.create({ port });
      task = getDocument({ ...input, worker, useWasm: false, useSystemFonts: true });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      if (abort.signal.aborted) return;
      pageRatios = new Map();
      pages = new Map([[1, page]]);
      pdf = doc;
      void doc
        .getPageLabels()
        .then((labels) => {
          if (!abort.signal.aborted) onPageLabels(hash, labels);
        })
        .catch(() => {});
      // Malformed bookmarks should not take down a readable document.
      void readOutline(doc).catch(() => {});
    }
    async function readOutline(doc: PDFDocumentProxy) {
      const items = (await doc.getOutline()) ?? [];
      const result = [];
      for (const item of items) {
        if (abort.signal.aborted) return;
        const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
        if (dest?.[0] != null)
          result.push({
            title: item.title,
            page: (typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0])) + 1,
          });
      }
      if (!abort.signal.aborted) outline = result;
    }
    void open().catch(fail);
    return dispose;
  });
  $effect(() => {
    const el = scroll;
    if (!el) return;
    const observer = new ResizeObserver(() => (size = el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  });
  $effect(() => {
    const el = scroll;
    if (!el || !pdf) return;
    const shown = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const item of entries) {
          const n = Number((item.target as HTMLElement).dataset.page);
          if (item.isIntersecting) shown.add(n);
          else shown.delete(n);
        }
        visible = new Set(shown);
      },
      { root: el, rootMargin: '200px 0px' },
    );
    for (const child of stack?.children ?? []) observer.observe(child);
    return () => observer.disconnect();
  });
  $effect(() => {
    const doc = pdf;
    if (!doc) return;
    const loading = new Set<number>();
    let disposed = false;
    $effect(() => {
      const shown = visible;
      const cached = untrack(() => pages);
      // Page cancels its render and cleans up the proxy on unmount.
      const next = new Map(cached);
      for (const n of cached.keys()) if (n !== 1 && !shown.has(n)) next.delete(n);
      if (next.size !== cached.size) pages = next;
      for (const n of shown) {
        if (cached.has(n) || loading.has(n)) continue;
        loading.add(n);
        void doc
          .getPage(n)
          .then((page) => {
            if (disposed) return;
            if (n !== 1 && !visible.has(n)) {
              page.cleanup();
              return;
            }
            const viewport = page.getViewport({ scale: 1 });
            pageRatios = new Map(pageRatios).set(n, viewport.height / viewport.width);
            pages = new Map(pages).set(n, page);
          })
          .catch((error) => {
            if (!disposed && visible.has(n)) failure = String(error);
          })
          .finally(() => loading.delete(n));
      }
    });
    return () => {
      disposed = true;
    };
  });
  $effect(() => {
    let cancelled = false;
    const term = query.trim().toLowerCase();
    hits = [];
    searching = Boolean(pdf && term);
    async function search() {
      if (!pdf || !term) return;
      const matches = [];
      for (let n = 1; n <= pdf.numPages && !cancelled; n++) {
        const content = await (await pdf.getPage(n)).getTextContent();
        if (
          content.items
            .map((item) => ('str' in item ? item.str : ''))
            .join(' ')
            .toLowerCase()
            .includes(term)
        )
          matches.push(n);
      }
      if (!cancelled) {
        hits = matches;
        searching = false;
        if (matches.length) go(matches[0]);
      }
    }
    const timer = setTimeout(
      () =>
        void search().catch((e) => {
          if (!cancelled) onFail(e);
        }),
      300,
    );
    return () => {
      clearTimeout(timer);
      cancelled = true;
    };
  });
  let zoomAnchor = $state.raw<{
    page: number;
    fraction: number;
    x: number;
    y: number;
    left: number;
  } | null>(null);
  $effect(() => {
    void width;
    return untrack(() => {
      const position = saved;
      const anchor = zoomAnchor;
      if (anchor && scroll) {
        go(anchor.page, anchor.fraction);
        scroll.scrollTop -= anchor.y;
        scroll.scrollLeft = 12 + width * anchor.left - anchor.x;
        zoomAnchor = null;
      } else if (position && width > 1) go(position.page, position.fraction);
    });
  });
  const revealMark = (id: string, page: PDFPageProxy) => {
    const anchor = marks.find((mark) => mark.id === id)?.anchor;
    const node = stack?.children[page.pageNumber - 1] as HTMLElement | undefined;
    const view = scroll;
    if (!node || !view || anchor?.kind !== 'pdf' || anchor.page !== page.pageNumber) return;
    const point = anchor.rects[0] ?? anchor.strokes?.[0]?.points[0];
    if (!point) return;
    const { x, y } = rotate(point, page.rotate);
    view.scrollTop = node.offsetTop + node.offsetHeight * y - view.clientHeight * 0.3;
    view.scrollLeft = node.offsetLeft + node.offsetWidth * x - view.clientWidth * 0.3;
    focus = id;
  };
  const measured = $derived(size > 0);
  $effect(() => {
    void pdf;
    void jump;
    void measured;
    return untrack(() => {
      if (!pdf || !measured) return;
      go(jump?.page ?? saved?.page ?? 1, jump ? 0 : saved?.fraction);
      const id = jump?.highlight;
      if (id) {
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;
        void pdf
          .getPage(jump!.page)
          .then((page) => {
            if (cancelled) return;
            revealMark(id, page);
            timer = setTimeout(() => (focus = undefined), 1500);
          })
          .catch(() => {
            /* The document may have closed during navigation. */
          });
        return () => {
          cancelled = true;
          clearTimeout(timer);
          focus = undefined;
        };
      }
    });
  });
  $effect(() => {
    const el = scroll;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout>;
    function record() {
      const p = saved;
      if (p) onPosition(hash, p.page, p.fraction);
    }
    const onScroll = () => {
      const list = stack;
      if (!list) return;
      let lo = 0,
        hi = list.children.length - 1;
      if (hi < 0) return;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if ((list.children[mid] as HTMLElement).offsetTop <= el.scrollTop + 16) lo = mid;
        else hi = mid - 1;
      }
      const node = list.children[lo] as HTMLElement;
      saved = {
        page: lo + 1,
        at: Date.now(),
        fraction: clamp((el.scrollTop - node.offsetTop) / node.offsetHeight),
      };
      current = lo + 1;
      clearTimeout(timer);
      timer = setTimeout(record, 400);
    };
    el.addEventListener('scroll', onScroll);
    return () => {
      el.removeEventListener('scroll', onScroll);
      clearTimeout(timer);
      record();
    };
  });
  $effect(() => {
    void mode;
    void finger;
    void zoom;
    void width;
    return untrack(() => {
      const el = scroll;
      if (!el) return;
      const content = stack;
      if (!content) return;
      let preview = zoom;
      let distance = 0,
        writing = false;
      function pointer(e: PointerEvent) {
        if (e.pointerType === 'pen') writing = e.type === 'pointerdown' && mode !== 'select';
      }
      const touch = (e: TouchEvent) => {
        const fingers = [...e.touches];
        if (
          writing ||
          (mode !== 'select' && fingers.some((t) => 'touchType' in t && t.touchType === 'stylus'))
        ) {
          e.preventDefault();
          return;
        }
        if (finger && mode !== 'select') return;
        if (fingers.length !== 2) {
          if (distance) {
            content.style.transform = '';
            if (preview !== zoom) zoom = preview;
            else zoomAnchor = null;
          }
          distance = 0;
          return;
        }
        e.preventDefault();
        const [a, b] = fingers;
        const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        // Preview the pinch without rebuilding the page and annotation canvases
        // on every move. Commit once and keep the same point under the fingers.
        if (!distance) {
          const rect = el.getBoundingClientRect();
          const x = (a.clientX + b.clientX) / 2 - rect.left,
            y = (a.clientY + b.clientY) / 2 - rect.top;
          const top = el.scrollTop + y,
            left = el.scrollLeft + x;
          const node = Array.from(content.children).find((child) => {
            const page = child as HTMLElement;
            return page.offsetTop + page.offsetHeight >= top;
          }) as HTMLElement | undefined;
          if (!node) return;
          zoomAnchor = {
            page: Number(node.dataset.page),
            fraction: clamp((top - node.offsetTop) / node.offsetHeight),
            left: (left - 12) / width,
            x,
            y,
          };
          content.style.transformOrigin = `${left}px ${top}px`;
          distance = d;
        } else {
          preview = clamp((zoom * d) / distance, 1, 4);
          content.style.transform = `scale(${preview / zoom})`;
        }
      };
      for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const)
        el.addEventListener(name, pointer);
      for (const name of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const)
        el.addEventListener(name, touch, { passive: false });
      return () => {
        content.style.transform = '';
        for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const)
          el.removeEventListener(name, pointer);
        for (const name of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const)
          el.removeEventListener(name, touch);
      };
    });
  });
  onMount(() => {
    const changed = () => (quote = selection());
    document.addEventListener('selectionchange', changed);
    return () => document.removeEventListener('selectionchange', changed);
  });
  function change(h: SourceHighlight, remove = false) {
    onHighlight(h, remove);
    undo = [...undo.slice(-49), { h, remove }];
    redo = [];
  }
  function add(anchor: PdfHighlightAnchor, text = '', comment = false) {
    const date = new Date().toISOString();
    const h: SourceHighlight = {
      id: crypto.randomUUID(),
      sourceId: source.id,
      attachmentSha256: hash,
      color,
      text,
      anchor,
      createdAt: date,
      updatedAt: date,
      ...(user?.name ? { author: { id: user.id, name: user.name } } : {}),
    };
    change(h);
    window.getSelection()?.removeAllRanges();
    if (comment) annotate(h);
  }
  function history(back: boolean) {
    const list = back ? undo : redo;
    const entry = list.at(-1);
    if (!entry) return;
    const currentMark = marks.find((mark) => mark.id === entry.h.id);
    const removing = back ? !entry.remove : entry.remove;
    if (Boolean(currentMark) === removing) {
      if (currentMark) entry.h = currentMark;
      onHighlight(entry.h, removing);
    }
    if (back) {
      undo = list.slice(0, -1);
      redo = [...redo, entry];
    } else {
      redo = list.slice(0, -1);
      undo = [...undo, entry];
    }
  }
  function chooseMode(next: Mode) {
    if (mode !== next) {
      previousMode = mode;
      mode = next;
    }
  }
  onMount(() => {
    function shortcut(e: Event) {
      if (!writable || document.querySelector('dialog[open]')) return;
      switch ((e as CustomEvent).detail) {
        case 'color':
          toggle('Color');
          break;
        case 'previous':
          chooseMode(previousMode);
          break;
        case 'eraser':
          chooseMode(mode === 'eraser' ? previousMode : 'eraser');
          break;
      }
    }
    window.addEventListener('ziegel-pencil', shortcut);
    return () => window.removeEventListener('ziegel-pencil', shortcut);
  });
  function toggle(name: string) {
    panel = panel === name ? '' : name;
  }
  onMount(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target as HTMLElement).closest('input,textarea,.note')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault();
        panel = 'Search';
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && writable) {
        e.preventDefault();
        history(!e.shiftKey);
      }
      if (e.key === 'Escape' && (panel || mode !== 'select')) {
        e.stopImmediatePropagation();
        panel = '';
        mode = 'select';
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const defaultSize = $derived(first?.getViewport({ scale: 1 }));
</script>

<section class="reader">
  <div class="bar row">
    <Tool
      label="Outline and annotations"
      icon={AlignLeft}
      active={panel === 'List'}
      onclick={() => toggle('List')}
    />
    <Tool
      label="Find in PDF"
      icon={Search}
      active={panel === 'Search'}
      onclick={() => toggle('Search')}
    />
    <button type="button" onclick={() => toggle('Page')}>
      {current} / {pdf?.numPages ?? '…'}
    </button>
    <Tool
      icon={Minus}
      label="Zoom out"
      disabled={zoom <= 1}
      onclick={() => (zoom = clamp(zoom - 0.25, 1, 4))}
    />
    <Tool
      icon={Plus}
      label="Zoom in"
      disabled={zoom >= 4}
      onclick={() => (zoom = clamp(zoom + 0.25, 1, 4))}
    />
    <button
      type="button"
      onclick={() => (theme = theme === 'Paper' ? 'Sepia' : theme === 'Sepia' ? 'Night' : 'Paper')}
    >
      {theme}
    </button>
  </div>
  {#if panel === 'Search'}
    <div class="bar row">
      <input
        aria-label="Search PDF"
        placeholder="Find in document"
        value={query}
        oninput={(e) => (query = e.currentTarget.value)}
      />
      <small>
        {#if searching}{'…'}
        {:else}{`${hits.length} pages`}
        {/if}
      </small>
      <Tool
        label="Previous match"
        icon={ChevronLeft}
        disabled={!hits.length}
        onclick={() => go(hits.findLast((n) => n < current) ?? hits[hits.length - 1])}
      />
      <Tool
        label="Next match"
        icon={ChevronRight}
        disabled={!hits.length}
        onclick={() => go(hits.find((n) => n > current) ?? hits[0])}
      />
      <Tool
        label="Close search"
        icon={X}
        onclick={() => {
          panel = '';
          query = '';
        }}
      />
    </div>
  {/if}
  {#if panel === 'Page'}
    <form
      class="bar row"
      onsubmit={(e) => {
        e.preventDefault();
        go(Number(new FormData(e.currentTarget).get('page')));
        panel = '';
      }}
    >
      <input
        name="page"
        type="number"
        aria-label="Page number"
        min={1}
        max={pdf?.numPages}
        required
        value={current}
      />
      <button type="submit">Go to page</button>
      <button type="button" onclick={() => (zoom = 1)}> Fit width </button>
    </form>
  {/if}
  {#if panel === 'List'}
    <div class="listing">
      {#each outline as item, i (i)}
        <button
          type="button"
          onclick={() => {
            go(item.page);
            panel = '';
          }}
        >
          {item.title} · {item.page}
        </button>
      {/each}
      <h3>Annotations</h3>
      {#if !marks.length}
        <p>No annotations yet</p>
      {/if}
      {#each marks as h (h.id)}
        <button
          type="button"
          onclick={() => {
            if (h.anchor.kind === 'pdf') go(h.anchor.page);
            panel = '';
            annotate(h);
          }}
        >
          p. {#if h.anchor.kind === 'pdf'}{h.anchor.page}
          {/if} ·{' '}
          {h.annotation || h.text || 'Ink'}
        </button>
      {/each}
    </div>
  {/if}
  <div class={`pages ${theme}`} bind:this={scroll}>
    {#if failure}
      <button type="button" class="error" onclick={() => (attempt = attempt + 1)}>
        {failure} · Retry
      </button>
    {:else}
      {#if !pdf}
        <p>Opening PDF…</p>
      {/if}
    {/if}
    <div class="stack" bind:this={stack} style:width={width + 24 + 'px'}>
      {#if pdf && defaultSize}
        {#each Array.from({ length: pdf.numPages }) as _, i}{const n = $derived(i + 1)}{const page =
            $derived(pages.get(n))}{const ratio = $derived(pageRatios.get(n) ?? defaultSize.height / defaultSize.width)}
          <div class="paper" data-page={n} style:height={width * ratio + 'px'}>
            {#if visible.has(n) && page}
              <Page
                {page}
                {width}
                {marks}
                {finger}
                mode={writable ? mode : 'select'}
                {color}
                draw={(anchor) => add(anchor)}
                select={(h, erase) => (erase ? change(h, true) : annotate(h))}
                query={query.trim()}
                {focus}
              />
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>
  {#if writable}
    {#if panel === 'Color' || quote}
      <div
        role="toolbar"
        tabindex="-1"
        aria-label="Highlight options"
        class="bar row"
        onpointerdown={(e) => e.preventDefault()}
      >
        <Swatches {color} choose={(c) => (color = c)} />
        {#if !quote}
          <Tool
            icon={Fingerprint}
            label="Draw with finger"
            active={finger}
            onclick={() => (finger = !finger)}
          />
        {/if}
        {#if quote}
          <button type="button" onclick={() => add(quote!.anchor, quote!.text)}> Highlight </button>
          <Tool
            label="Comment on selection"
            icon={MessageSquare}
            onclick={() => add(quote!.anchor, quote!.text, true)}
          />
        {/if}
      </div>
    {/if}
    <div class="bar row tools">
      {#each [['select', Hand, 'Select text'], ['pen', PenLine, 'Pen'], ['highlighter', Highlighter, 'Highlighter'], ['eraser', Eraser, 'Stroke eraser']] as const as [m, icon, label] (m)}
        <Tool {icon} {label} active={mode === m} onclick={() => chooseMode(m)} />
      {/each}
      <Tool
        icon={Palette}
        label="Ink color"
        active={panel === 'Color'}
        onclick={() => toggle('Color')}
      />
      <Tool label="Undo" icon={Undo2} disabled={!undo.length} onclick={() => history(true)} />
      <Tool label="Redo" icon={Redo2} disabled={!redo.length} onclick={() => history(false)} />
    </div>
  {/if}
</section>
