<script module lang="ts">
  import { PDFWorker } from 'pdfjs-dist/legacy/build/pdf.mjs';
  declare const PDF_WORKER: string;
  const workerUrl = URL.createObjectURL(new Blob([PDF_WORKER], { type: 'text/javascript' }));

  export type Jump = { page: number; highlight?: string };
</script>

<script lang="ts">
  import { flushSync, onMount, untrack } from 'svelte';
  import {
    type HighlightColor,
    type HighlightRect,
    type NoscoBBox,
    type NoscoBibItem,
    highlightsInReadingOrder,
    type PdfHighlightAnchor,
    pdfPageLabel,
    resolveBibItems,
    resolveFootnote,
    type SemanticPdfIndex,
    type SourceAttachment,
    type SourceHighlight,
    type SourceItem,
  } from '@ziegel/shared';
  import {
    ArrowLeft,
    ChevronDown,
    ChevronUp,
    Copy,
    Eraser,
    ListTree,
    MessageSquarePlus,
    Minus,
    Pen,
    Plus,
    Pointer,
    Redo2,
    Search,
    TextCursor,
    Undo2,
    X,
  } from 'lucide-svelte';
  import {
    getDocument,
    type PDFDocumentProxy,
    type PDFPageProxy,
  } from 'pdfjs-dist/legacy/build/pdf.mjs';
  import {
    clamp,
    computePinchTransform,
    hit,
    PDF_PAGE_GAP,
    PDF_STACK_PADDING,
    type PinchLayoutSnapshot,
    randomId,
    rotate,
  } from './geometry';
  import { pdfSource } from './pdf-ranges';
  import { type CalloutTarget, noscoBBoxToNormalizedRect, renderBBoxCropToPng, resolveFigureOrTable } from '@ziegel/shared/semantic-overlay';
  import type { WorkspaceReferenceMatch } from '../src/workspace/referenceMatch';
  import { decodePdfIndex, referenceAtPoint } from './pdf-index';
  import { readHostBlob } from './webview-rpc';

  import {
    extractDomSelection,
    extractRangeSelection,
    type Orientation,
    PencilTextSelector,
    rangeFromPositions,
    type SelectionExtract,
    type TextPosition,
  } from './pdf-selection';
  import FreehandHighlighterIcon from './FreehandHighlighterIcon.svelte';
  import type { Mode } from './Page.svelte';
  import Page from './Page.svelte';
  import ReferencePopup, {
    type ActiveReferencePopup,
    type ReferenceAnchor,
  } from './ReferencePopup.svelte';
  import Swatches from './Swatches.svelte';
  import TextHighlightIcon from './TextHighlightIcon.svelte';
  import Tool from './Tool.svelte';

  interface Props {
    workspaceId: string;
    source: SourceItem;
    attachment: SourceAttachment;
    indexBlob?: string;
    writable: boolean;
    initialPosition?: { page: number; at: number; fraction?: number };
    user?: { id: string; name?: string };
    jump?: Jump;
    annotate: (h: SourceHighlight) => void;
    onPosition: (hash: string, page: number, fraction?: number) => void;
    onPageLabels: (hash: string, labels: string[] | null) => void;
    onHighlight: (h: SourceHighlight, remove?: boolean) => void;
    onOpenSource?: (sourceId: string) => void;
    onOpenExternal?: (url: string) => void;
    onMatchReferences?: (
      candidates: NoscoBibItem[],
    ) => Promise<(WorkspaceReferenceMatch | null)[]>;
    onFail: (error: unknown) => void;
  }

  type Change = { h: SourceHighlight; remove: boolean };
  type ZoomAnchor = {
    page: number;
    xFrac: number;
    yFrac: number;
    viewportX: number;
    viewportY: number;
  };

  const MIN_ZOOM = 0.5;
  const MAX_ZOOM = 4;
  const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4];
  const MAX_CACHED_PAGES = 16;

  let {
    workspaceId,
    source,
    attachment,
    indexBlob,
    writable,
    initialPosition,
    user,
    jump,
    annotate,
    onPosition,
    onPageLabels,
    onHighlight,
    onOpenSource,
    onOpenExternal,
    onMatchReferences,
    onFail,
  }: Props = $props();

  const wsId = $derived(workspaceId);
  const hash = $derived(attachment.sha256);
  let pdf = $state.raw<PDFDocumentProxy>();
  let pages = $state.raw(new Map<number, PDFPageProxy>());
  let pageAccessOrder: number[] = [];
  // Keep the layout stable when a mixed-size page leaves the render window.
  let pageRatios = $state.raw(new Map<number, number>());
  let visible = $state.raw(new Set<number>());
  let failure = $state.raw('');
  let attempt = $state.raw(0);

  // Default Apple Pencil mode is selection highlighting (text-highlight).
  // `effectiveMode` forces `'select'` whenever the workspace is read-only.
  let mode = $state.raw<Mode>('text-highlight');
  let previousMode = $state.raw<Mode>('pen');
  let color = $state.raw<HighlightColor>('amber');
  let finger = $state.raw(false);
  let theme = $state.raw<'Paper' | 'Sepia' | 'Night'>('Paper');
  let panel = $state.raw('');
  let query = $state.raw('');
  let hits = $state.raw<number[]>([]);
  let searching = $state.raw(false);
  let outline = $state.raw<{ title: string; page: number }[]>([]);
  let pageLabels = $state.raw<string[] | null>(null);
  let referenceIndex = $state.raw<SemanticPdfIndex | null>(null);
  let activePopup = $state.raw<ActiveReferencePopup | null>(null);
  let targetPulse = $state.raw<{
    page: number;
    rect: HighlightRect;
    nonce: number;
  } | null>(null);
  let jumpHistory = $state.raw<
    Array<{ page: number; scrollTop: number; scrollLeft: number }>
  >([]);
  let readerEl = $state.raw<HTMLElement | null>(null);
  let readerWidth = $state(0);
  let readerHeight = $state(0);
  const pageReferenceTargets = new Map<number, CalloutTarget[]>();
  let popupSeq = 0;
  let pulseSeq = 0;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  let popupOpenedScrollTop = 0;
  let popupOpenedScrollLeft = 0;
  let closedOnDownTargetId: string | null = null;

  // Native DOM text selection (finger long-press / select mode).
  let quote = $state.raw<SelectionExtract | undefined>(undefined);
  let livePreview = $state.raw<SelectionExtract | null>(null);

  // Optimistic highlight state so strokes & text highlights appear immediately with zero flicker.
  let optimisticAdds = $state.raw(new Map<string, SourceHighlight>());
  let optimisticRemovals = $state.raw(new Set<string>());

  let zoom = $state.raw(1);
  let size = $state.raw(0);
  let pinching = $state.raw(false);
  let renderWidth = $state.raw(1);
  let viewportVersion = $state.raw(0);
  let current = $state.raw(1);
  let focus = $state.raw<string>();
  let undo = $state.raw<Change[]>([]);
  let redo = $state.raw<Change[]>([]);
  let lastTileScroll = { left: -1, top: -1 };
  let scroll = $state.raw<HTMLDivElement | null>(null);
  let stack = $state.raw<HTMLDivElement | null>(null);
  let saved = $state.raw(
    untrack(() => initialPosition ?? { page: 1, at: Date.now(), fraction: 0 }),
  );

  const pencilSelector = new PencilTextSelector();

  const first = $derived(pages.get(1));
  const width = $derived(Math.max(1, (size - 24) * zoom));
  const effectiveMode = $derived<Mode>(writable ? mode : 'select');
  const displayZoom = $derived(Math.round(zoom * 100));
  const defaultSize = $derived(first?.getViewport({ scale: 1 }));
  const measured = $derived(size > 0);
  const isFreehandTool = $derived(
    effectiveMode === 'pen' || effectiveMode === 'highlighter' || effectiveMode === 'eraser',
  );

  // Merge host source highlights with local optimistic mutations.
  const marks = $derived.by(() => {
    const byId = new Map<string, SourceHighlight>();
    for (const h of source.highlights) {
      if (h.attachmentSha256 === hash && h.anchor.kind === 'pdf') {
        byId.set(h.id, h);
      }
    }
    for (const id of optimisticRemovals) byId.delete(id);
    for (const [id, h] of optimisticAdds) {
      if (!byId.has(id)) byId.set(id, h);
    }
    return highlightsInReadingOrder([...byId.values()]);
  });

  // Reconcile optimistic entries once the host source catches up.
  $effect(() => {
    const hostIds = new Set(
      source.highlights
        .filter((h) => h.attachmentSha256 === hash && h.anchor.kind === 'pdf')
        .map((h) => h.id),
    );
    untrack(() => {
      let addsChanged = false;
      const nextAdds = new Map(optimisticAdds);
      for (const id of nextAdds.keys()) {
        if (hostIds.has(id)) {
          nextAdds.delete(id);
          addsChanged = true;
        }
      }
      if (addsChanged) optimisticAdds = nextAdds;

      let removalsChanged = false;
      const nextRemovals = new Set(optimisticRemovals);
      for (const id of nextRemovals) {
        if (!hostIds.has(id)) {
          nextRemovals.delete(id);
          removalsChanged = true;
        }
      }
      if (removalsChanged) optimisticRemovals = nextRemovals;
    });
  });

  // Roll back optimistic state if the host rejects a highlight write.
  onMount(() => {
    function onHighlightFailed(e: Event) {
      const detail = (e as CustomEvent<{ id?: string; remove?: boolean }>).detail;
      if (!detail?.id) return;
      if (detail.remove) {
        const next = new Set(optimisticRemovals);
        if (next.delete(detail.id)) optimisticRemovals = next;
      } else {
        const next = new Map(optimisticAdds);
        if (next.delete(detail.id)) optimisticAdds = next;
      }
    }
    window.addEventListener('ziegel-highlight-failed', onHighlightFailed);
    return () => window.removeEventListener('ziegel-highlight-failed', onHighlightFailed);
  });

  const labelForPage = (n: number) =>
    pdfPageLabel(n, pageLabels ?? attachment.pageLabels);

  function closeReferencePopup() {
    popupSeq++;
    activePopup = null;
  }

  function onPointerDownOutside() {
    // Only suppress reopening on the same gesture that dismissed the popup.
    closedOnDownTargetId = activePopup?.target.id ?? null;
    if (activePopup) closeReferencePopup();
  }

  $effect(() => {
    const blob = indexBlob;
    const doc = pdf;
    referenceIndex = null;
    closeReferencePopup();
    if (!doc || !blob) return;
    const abort = new AbortController();
    const pdfHash = hash;
    void readHostBlob(wsId, blob, abort.signal, 'nosco')
      .then((bytes) => decodePdfIndex(bytes, pdfHash, abort.signal))
      .then((index) => {
        if (!abort.signal.aborted && index.document.physical_page_count === doc.numPages)
          referenceIndex = index;
      })
      .catch(() => {
        // The PDF remains usable offline or when the index is incompatible.
      });
    return () => abort.abort();
  });

  function toReaderAnchor(domRect: DOMRect): ReferenceAnchor {
    const bounds = readerEl?.getBoundingClientRect();
    const ox = bounds?.left ?? 0;
    const oy = bounds?.top ?? 0;
    return {
      left: domRect.left - ox,
      right: domRect.right - ox,
      top: domRect.top - oy,
      bottom: domRect.bottom - oy,
    };
  }

  function openReferencePopup(
    target: CalloutTarget,
    anchorDomRect: DOMRect,
  ) {
    const doc = referenceIndex?.document;
    if (!doc || !pdf || pinching) return;
    if (closedOnDownTargetId === target.id) {
      closedOnDownTargetId = null;
      return;
    }
    closedOnDownTargetId = null;
    clearQuoteNow();
    panel = '';
    const seq = ++popupSeq;
    const anchor = toReaderAnchor(anchorDomRect);
    popupOpenedScrollTop = scroll?.scrollTop ?? 0;
    popupOpenedScrollLeft = scroll?.scrollLeft ?? 0;

    const references = resolveBibItems(target.callout, doc);
    const visual = resolveFigureOrTable(target.callout, doc)?.item;
    const footnote = resolveFootnote(target.callout, doc);
    const bbox = visual?.bboxes?.[0];
    activePopup = {
      target,
      anchor,
      references,
      matches: [],
      snippet: footnote?.text || visual?.caption || visual?.content || undefined,
      destination: bbox ?? (footnote?.page ? { page: footnote.page } : undefined),
      crop: bbox
        ? pdf.getPage(bbox.page).then((page) => renderBBoxCropToPng(page, bbox, 'paper'))
        : undefined,
    };
    if (references.length && onMatchReferences) {
      void onMatchReferences(references).then((matches) => {
        if (seq === popupSeq && activePopup) activePopup = { ...activePopup, matches };
      }).catch(() => {});
    }
  }

  function recordJumpOrigin() {
    if (!scroll) return;
    const next = {
      page: current,
      scrollTop: scroll.scrollTop,
      scrollLeft: scroll.scrollLeft,
    };
    const prev = jumpHistory.at(-1);
    if (
      prev &&
      prev.page === next.page &&
      Math.abs(prev.scrollTop - next.scrollTop) < 16
    ) {
      return;
    }
    jumpHistory = [...jumpHistory.slice(-19), next];
  }

  async function jumpToDestination(destination: NoscoBBox | { page: number }) {
    if (!pdf) return;
    const seq = popupSeq;
    const page = await pdf.getPage(destination.page).catch(() => undefined);
    if (!page || seq !== popupSeq) return;
    const [x0, y0, x1, y1] = page.view;
    const pulseRect = 'x' in destination
      ? noscoBBoxToNormalizedRect(destination, [x0, y0, x1, y1], page.rotate)
      : undefined;
    const dest = { page: destination.page, ...pulseRect };
    recordJumpOrigin();
    closeReferencePopup();
    const clampedPage = clamp(dest.page, 1, pdf?.numPages ?? 1);
    const node = stack?.children[clampedPage - 1] as HTMLElement | undefined;
    if (node && scroll) {
      const yFrac = clamp(dest.y ?? 0);
      const offset = Math.max(
        0,
        node.offsetTop + node.offsetHeight * yFrac - scroll.clientHeight * 0.25,
      );
      scroll.scrollTop = offset;
      if (dest.x !== undefined && scroll.scrollWidth > scroll.clientWidth) {
        scroll.scrollLeft = Math.max(
          0,
          node.offsetLeft + node.offsetWidth * dest.x - scroll.clientWidth * 0.25,
        );
      }
    }
    const nonce = ++pulseSeq;
    targetPulse = {
      page: clampedPage,
      rect: pulseRect ?? {
        x: 0.04,
        y: clamp((dest.y ?? 0.08) - 0.008),
        width: 0.92,
        height: 0.045,
      },
      nonce,
    };
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      if (targetPulse?.nonce === nonce) targetPulse = null;
    }, 1850);
  }

  function jumpBack() {
    const entry = jumpHistory.at(-1);
    if (!entry || !scroll) return;
    closeReferencePopup();
    jumpHistory = jumpHistory.slice(0, -1);
    scroll.scrollTop = entry.scrollTop;
    scroll.scrollLeft = entry.scrollLeft;
  }

  const go = (page: number, fraction = 0) => {
    const clampedPage = clamp(page, 1, pdf?.numPages ?? 1);
    const node = stack?.children[clampedPage - 1] as HTMLElement | undefined;
    if (node && scroll) scroll.scrollTop = node.offsetTop + node.offsetHeight * fraction;
  };

  function captureZoomAnchor(viewportX: number, viewportY: number): ZoomAnchor | null {
    const el = scroll;
    const content = stack;
    if (!el || !content || !content.children.length) return null;
    const top = el.scrollTop + viewportY;
    const left = el.scrollLeft + viewportX;
    let node = content.children[content.children.length - 1] as HTMLElement;
    for (let i = 0; i < content.children.length; i++) {
      const candidate = content.children[i] as HTMLElement;
      if (candidate.offsetTop + candidate.offsetHeight + PDF_PAGE_GAP / 2 >= top) {
        node = candidate;
        break;
      }
    }
    const pageNum = Number(node.dataset.page);
    if (!pageNum || node.offsetWidth <= 0 || node.offsetHeight <= 0) return null;
    return {
      page: pageNum,
      xFrac: (left - node.offsetLeft) / node.offsetWidth,
      yFrac: (top - node.offsetTop) / node.offsetHeight,
      viewportX,
      viewportY,
    };
  }

  function applyZoomAnchor(anchor: ZoomAnchor) {
    const el = scroll;
    const content = stack;
    if (!el || !content) return;
    const node = content.children[anchor.page - 1] as HTMLElement | undefined;
    if (!node) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    el.scrollTop = clamp(
      node.offsetTop + node.offsetHeight * anchor.yFrac - anchor.viewportY,
      0,
      maxScrollTop,
    );
    el.scrollLeft = clamp(
      node.offsetLeft + node.offsetWidth * anchor.xFrac - anchor.viewportX,
      0,
      maxScrollLeft,
    );
  }

  function setZoomCentered(nextZoom: number, viewportX?: number, viewportY?: number) {
    const target = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(target - zoom) < 0.001) return;
    closeReferencePopup();
    const el = scroll;
    const vx = viewportX ?? (el ? el.clientWidth / 2 : 0);
    const vy = viewportY ?? (el ? el.clientHeight / 2 : 0);
    const anchor = captureZoomAnchor(vx, vy);
    flushSync(() => {
      zoom = target;
    });
    if (anchor) applyZoomAnchor(anchor);
  }

  function stepZoom(direction: 1 | -1) {
    const next =
      direction > 0
        ? (ZOOM_STEPS.find((step) => step > zoom + 0.01) ?? MAX_ZOOM)
        : (ZOOM_STEPS.filter((step) => step < zoom - 0.01).at(-1) ?? MIN_ZOOM);
    setZoomCentered(next);
  }

  // Defer high-DPR canvas re-rendering briefly on rapid zoom changes, pause during pinch.
  $effect(() => {
    const targetWidth = width;
    const isPinching = pinching;
    if (isPinching || targetWidth <= 1) return;
    if (untrack(() => renderWidth) <= 1) {
      renderWidth = targetWidth;
      viewportVersion = untrack(() => viewportVersion) + 1;
      return;
    }
    const timer = setTimeout(() => {
      if (Math.abs(untrack(() => renderWidth) - targetWidth) < 0.5) return;
      renderWidth = targetWidth;
      lastTileScroll = { left: scroll?.scrollLeft ?? -1, top: scroll?.scrollTop ?? -1 };
      viewportVersion = untrack(() => viewportVersion) + 1;
    }, 110);
    return () => clearTimeout(timer);
  });

  // Load PDF document and worker.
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
      pageReferenceTargets.clear();
      pageLabels = null;
      jumpHistory = [];
      closeReferencePopup();
      targetPulse = null;
      clearTimeout(pulseTimer);
      pageAccessOrder = [];
      visible = new Set();
      outline = [];
      const input = await pdfSource(wsId, hash, abort.signal, fail);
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
      pageAccessOrder = [1];
      pages = new Map([[1, page]]);
      pdf = doc;
      void doc
        .getPageLabels()
        .then((labels) => {
          if (!abort.signal.aborted) {
            pageLabels = labels;
            onPageLabels(hash, labels);
          }
        })
        .catch(() => {});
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
    return () => {
      clearTimeout(pulseTimer);
      dispose();
    };
  });

  // Track viewport width without jumping scroll on minor layout changes.
  $effect(() => {
    const el = scroll;
    if (!el) return;
    let prevWidth = el.clientWidth;
    size = prevWidth;
    const observer = new ResizeObserver(() => {
      const next = el.clientWidth;
      if (next > 0 && next !== prevWidth) {
        const anchor = prevWidth > 0 ? captureZoomAnchor(prevWidth / 2, el.clientHeight / 2) : null;
        prevWidth = next;
        flushSync(() => {
          size = next;
        });
        if (anchor) applyZoomAnchor({ ...anchor, viewportX: next / 2 });
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // Observe near-viewport pages with a generous 800px buffer for smooth scrolling.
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
      { root: el, rootMargin: '800px 0px' },
    );
    for (const child of stack?.children ?? []) observer.observe(child);
    return () => observer.disconnect();
  });

  // LRU cache of PDFPageProxy objects so scrolling back and forth stays instant.
  $effect(() => {
    const doc = pdf;
    if (!doc) return;
    const loading = new Set<number>();
    let disposed = false;
    $effect(() => {
      const shown = visible;
      const cached = untrack(() => pages);
      const next = new Map(cached);

      for (const n of shown) {
        pageAccessOrder = pageAccessOrder.filter((p) => p !== n);
        pageAccessOrder.push(n);
      }

      if (next.size > MAX_CACHED_PAGES) {
        const keep: number[] = [];
        for (const n of pageAccessOrder) {
          if (n === 1 || shown.has(n) || next.size <= MAX_CACHED_PAGES) {
            keep.push(n);
          } else {
            next.get(n)?.cleanup();
            next.delete(n);
          }
        }
        pageAccessOrder = keep;
      }

      if (next.size !== cached.size) pages = next;

      for (const n of shown) {
        if (cached.has(n) || loading.has(n)) continue;
        loading.add(n);
        void doc
          .getPage(n)
          .then((page) => {
            if (disposed) return;
            const viewport = page.getViewport({ scale: 1 });
            pageRatios = new Map(pageRatios).set(n, viewport.height / viewport.width);
            pageAccessOrder = [...pageAccessOrder.filter((p) => p !== n), n];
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

  // Document text search.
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

  const revealMark = (id: string, page: PDFPageProxy) => {
    const anchor = marks.find((mark) => mark.id === id)?.anchor;
    const node = stack?.children[page.pageNumber - 1] as HTMLElement | undefined;
    const view = scroll;
    if (!node || !view || anchor?.kind !== 'pdf' || anchor.page !== page.pageNumber) return;
    const point = anchor.rects[0] ?? anchor.strokes?.[0]?.points[0];
    if (!point) return;
    const { x, y } = rotate(point, page.rotate);
    view.scrollTop = Math.max(0, node.offsetTop + node.offsetHeight * y - view.clientHeight * 0.3);
    view.scrollLeft = Math.max(
      0,
      node.offsetLeft + node.offsetWidth * x - view.clientWidth * 0.3,
    );
    focus = id;
  };

  // Restore initial position & handle explicit jump requests.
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
          .catch(() => {});
        return () => {
          cancelled = true;
          clearTimeout(timer);
          focus = undefined;
        };
      }
    });
  });

  // Track current page, persist reading position, and refresh detail tiles on scroll settle.
  $effect(() => {
    const el = scroll;
    if (!el) return;
    let positionTimer: ReturnType<typeof setTimeout>;
    let tileTimer: ReturnType<typeof setTimeout>;
    function record() {
      const p = saved;
      if (p) onPosition(hash, p.page, p.fraction);
    }
    const onScroll = () => {
      if (pinching) return;
      if (
        activePopup &&
        (Math.abs(el.scrollTop - popupOpenedScrollTop) > 4 ||
          Math.abs(el.scrollLeft - popupOpenedScrollLeft) > 4)
      ) {
        closeReferencePopup();
      }
      const list = stack;
      if (!list || !list.children.length) return;
      let lo = 0,
        hi = list.children.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if ((list.children[mid] as HTMLElement).offsetTop <= el.scrollTop + 24) lo = mid;
        else hi = mid - 1;
      }
      const node = list.children[lo] as HTMLElement;
      saved = {
        page: lo + 1,
        at: Date.now(),
        fraction: clamp((el.scrollTop - node.offsetTop) / Math.max(1, node.offsetHeight)),
      };
      current = lo + 1;
      clearTimeout(positionTimer);
      positionTimer = setTimeout(record, 400);
      clearTimeout(tileTimer);
      tileTimer = setTimeout(() => {
        if (pinching) return;
        if (
          Math.abs(el.scrollLeft - lastTileScroll.left) < 1 &&
          Math.abs(el.scrollTop - lastTileScroll.top) < 1
        ) {
          return;
        }
        lastTileScroll = { left: el.scrollLeft, top: el.scrollTop };
        viewportVersion = untrack(() => viewportVersion) + 1;
      }, 100);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      clearTimeout(positionTimer);
      clearTimeout(tileTimer);
      record();
    };
  });

  // Smooth GPU-accelerated two-finger pinch zoom + Ctrl/trackpad wheel zoom + stylus touch guard.
  $effect(() => {
    const el = scroll;
    const content = stack;
    if (!el || !content) return;

    let activePinch: {
      startDist: number;
      startZoom: number;
      finalMidX: number;
      finalMidY: number;
      previewZoom: number;
      anchor: ZoomAnchor;
      snapshot: PinchLayoutSnapshot;
    } | null = null;
    // After one finger of a 2-finger pinch lifts, consume remaining touches until
    // all fingers leave the screen so a trailing finger cannot yank or flick scroll.
    let pinchSettling = false;
    let penDown = false;

    const onPointerGuard = (e: PointerEvent) => {
      if (e.pointerType === 'pen') {
        penDown = e.type === 'pointerdown' && effectiveMode !== 'select';
      }
    };

    const applyPinchPreview = (state: NonNullable<typeof activePinch>) => {
      const { scale, tx, ty } = computePinchTransform(
        state.snapshot,
        state.previewZoom,
        state.finalMidX,
        state.finalMidY,
        el.scrollLeft,
        el.scrollTop,
      );
      content.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    };

    const finishPinch = () => {
      const state = activePinch;
      if (!state) return;
      activePinch = null;
      const targetZoom = state.previewZoom;
      const anchor: ZoomAnchor = {
        ...state.anchor,
        viewportX: state.finalMidX,
        viewportY: state.finalMidY,
      };
      const zoomChanged = Math.abs(targetZoom - zoom) >= 0.0005;
      // Clear preview transform before flushing layout so layout/effects read un-transformed geometry.
      content.style.transform = '';
      content.style.transformOrigin = '';
      flushSync(() => {
        pinching = false;
        if (zoomChanged) zoom = targetZoom;
      });
      applyZoomAnchor(anchor);
      lastTileScroll = { left: el.scrollLeft, top: el.scrollTop };
      // Immediately render crisp canvases at the settled pinch zoom & scroll offset.
      if (zoomChanged) {
        renderWidth = Math.max(1, (size - PDF_STACK_PADDING * 2) * targetZoom);
      }
      viewportVersion = untrack(() => viewportVersion) + 1;
    };

    // Compensate immediately if iOS momentum/clamping shifts scroll mid-pinch.
    const onPinchScroll = () => {
      if (activePinch) applyPinchPreview(activePinch);
    };

    const onTouch = (e: TouchEvent) => {
      const touches = Array.from(e.touches);
      const hasStylus = touches.some(
        (t) => 'touchType' in t && (t as Touch & { touchType?: string }).touchType === 'stylus',
      );
      if (penDown || (effectiveMode !== 'select' && hasStylus)) {
        if (activePinch) finishPinch();
        pinchSettling = false;
        e.preventDefault();
        return;
      }
      if (finger && isFreehandTool) {
        if (activePinch) finishPinch();
        pinchSettling = false;
        return;
      }

      if (e.type === 'touchcancel') {
        if (activePinch) finishPinch();
        pinchSettling = false;
        return;
      }

      if (touches.length !== 2) {
        if (activePinch) {
          e.preventDefault();
          finishPinch();
          pinchSettling = touches.length > 0;
        } else if (pinchSettling) {
          if (touches.length === 0) {
            pinchSettling = false;
          } else {
            e.preventDefault();
          }
        }
        return;
      }

      pinchSettling = false;
      e.preventDefault();
      const [a, b] = touches;
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (dist < 1) return;
      const rect = el.getBoundingClientRect();
      const midX = (a.clientX + b.clientX) / 2 - rect.left;
      const midY = (a.clientY + b.clientY) / 2 - rect.top;

      if (!activePinch) {
        closeReferencePopup();
        const anchor = captureZoomAnchor(midX, midY);
        if (!anchor) return;
        const node = content.children[anchor.page - 1] as HTMLElement | undefined;
        if (!node) return;
        const viewportWidth = size || el.clientWidth;
        const startPageWidth = Math.max(1, (viewportWidth - PDF_STACK_PADDING * 2) * zoom);
        const startNodeHeight = node.getBoundingClientRect().height || node.offsetHeight;
        const originX = el.scrollLeft + midX;
        const originY = el.scrollTop + midY;
        content.style.transformOrigin = `${originX}px ${originY}px`;
        pinching = true;
        activePinch = {
          startDist: dist,
          startZoom: zoom,
          finalMidX: midX,
          finalMidY: midY,
          previewZoom: zoom,
          anchor,
          snapshot: {
            viewportWidth,
            viewportHeight: el.clientHeight,
            startPageWidth,
            startNodeOffsetTop: node.offsetTop,
            startNodeHeight,
            startStackHeight: content.offsetHeight,
            pageIndex: anchor.page - 1,
            pageCount: content.children.length,
            anchorXFrac: anchor.xFrac,
            anchorYFrac: anchor.yFrac,
            originX,
            originY,
          },
        };
      } else {
        const nextZoom = clamp(
          (activePinch.startZoom * dist) / activePinch.startDist,
          MIN_ZOOM,
          MAX_ZOOM,
        );
        activePinch.previewZoom = nextZoom;
        activePinch.finalMidX = midX;
        activePinch.finalMidY = midY;
        applyPinchPreview(activePinch);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.008);
      setZoomCentered(zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
    };

    for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const) {
      el.addEventListener(name, onPointerGuard);
    }
    for (const name of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const) {
      el.addEventListener(name, onTouch, { passive: false });
    }
    el.addEventListener('scroll', onPinchScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      content.style.transform = '';
      content.style.transformOrigin = '';
      pinching = false;
      pinchSettling = false;
      for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const) {
        el.removeEventListener(name, onPointerGuard);
      }
      for (const name of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const) {
        el.removeEventListener(name, onTouch);
      }
      el.removeEventListener('scroll', onPinchScroll);
      el.removeEventListener('wheel', onWheel);
    };
  });

  // Apple Pencil (and mouse) drag-to-highlight in default `text-highlight` mode.
  $effect(() => {
    const el = scroll;
    if (!el || !writable || effectiveMode !== 'text-highlight') {
      livePreview = null;
      return;
    }

    let drag: {
      pointerId: number;
      startX: number;
      startY: number;
      x: number;
      y: number;
      anchor?: TextPosition;
      orientation?: Orientation;
      lastLayer?: HTMLElement;
      lastLine?: TextPosition['line'];
      moved: boolean;
    } | null = null;
    let moveRaf = 0;
    let edgeRaf = 0;

    function updatePreview() {
      if (!drag?.moved || !el) return;
      const bounds = el.getBoundingClientRect();
      const cx = clamp(drag.x, bounds.left, bounds.right - 1);
      const cy = clamp(drag.y, bounds.top, bounds.bottom - 1);
      const located = pencilSelector.locatePoint(
        el,
        cx,
        cy,
        drag.orientation,
        drag.lastLayer,
        drag.lastLine,
      );
      if (!located) return;
      if (!drag.anchor) {
        drag.anchor = located.position;
        drag.orientation = located.position.line?.orientation;
      }
      drag.lastLayer = located.layer;
      if (located.position.line) drag.lastLine = located.position.line;
      const range = rangeFromPositions(drag.anchor, located.position, true);
      const extracted = extractRangeSelection(range, el);
      if (extracted) livePreview = extracted;
    }

    function autoScrollEdge() {
      edgeRaf = 0;
      if (!drag?.moved || !el) return;
      const bounds = el.getBoundingClientRect();
      const margin = 36;
      let dy = 0;
      if (drag.y < bounds.top + margin) dy = -14;
      else if (drag.y > bounds.bottom - margin) dy = 14;
      if (!dy) return;
      const prev = el.scrollTop;
      el.scrollTop += dy;
      if (el.scrollTop !== prev) {
        updatePreview();
        edgeRaf = requestAnimationFrame(autoScrollEdge);
      }
    }

    function cleanupDrag() {
      if (drag && el) {
        try {
          if (el.hasPointerCapture(drag.pointerId)) {
            el.releasePointerCapture(drag.pointerId);
          }
        } catch {
          // Ignore.
        }
      }
      drag = null;
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
      cancelAnimationFrame(edgeRaf);
      edgeRaf = 0;
    }

    function onPointerDown(e: PointerEvent) {
      if (e.pointerType !== 'pen' && !(e.pointerType === 'mouse' && e.button === 0)) return;
      if (!(e.target instanceof Element) || !e.target.closest('.surface')) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      quote = undefined;

      const located = pencilSelector.locatePoint(el!, e.clientX, e.clientY);
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        anchor: located?.position,
        orientation: located?.position.line?.orientation,
        lastLayer: located?.layer,
        lastLine: located?.position.line,
        moved: false,
      };
      try {
        el!.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture is unsupported.
      }
    }

    function onPointerMove(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (e.pointerType === 'mouse' && !(e.buttons & 1)) {
        livePreview = null;
        cleanupDrag();
        return;
      }
      e.preventDefault();
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (!drag.moved) {
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 4) return;
        drag.moved = true;
      }
      if (!moveRaf) {
        moveRaf = requestAnimationFrame(() => {
          moveRaf = 0;
          updatePreview();
        });
      }
      if (!edgeRaf) edgeRaf = requestAnimationFrame(autoScrollEdge);
    }

    function tapReferenceOrHighlight(event: PointerEvent) {
      if (!el) return;
      const { clientX, clientY } = event;
      for (const surface of el.querySelectorAll<HTMLElement>('.surface')) {
        const rect = surface.getBoundingClientRect();
        if (
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          continue;
        }
        const pageNum = Number(surface.parentElement?.dataset.page);
        const rot = Number(surface.dataset.rotation) || 0;
        if (!pageNum) return;

        const targets = pageReferenceTargets.get(pageNum);
        const refHit = targets && referenceAtPoint(event, rect, targets);
        if (refHit) {
          openReferencePopup(refHit.target, refHit.anchor);
          return;
        }

        const p = rotate(
          {
            x: clamp((clientX - rect.left) / rect.width),
            y: clamp((clientY - rect.top) / rect.height),
          },
          -rot,
        );
        const pw = rot % 180 ? rect.height : rect.width;
        const ph = rot % 180 ? rect.width : rect.height;
        const found = marks.findLast((item) => hit(item, pageNum, p, pw, ph));
        if (found) annotate(found);
        return;
      }
    }

    function onPointerUp(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.pointerId) return;
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const wasDrag = drag.moved;
      if (wasDrag) updatePreview();
      const committed = wasDrag ? livePreview : null;
      cleanupDrag();

      if (committed) {
        // Commit optimistically BEFORE clearing livePreview for zero flicker.
        add(committed.anchor, committed.text);
        livePreview = null;
      } else {
        livePreview = null;
        if (!wasDrag) tapReferenceOrHighlight(e);
      }
    }

    function onPointerCancel(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.pointerId) return;
      livePreview = null;
      cleanupDrag();
    }

    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', onPointerUp);
    el.addEventListener('pointercancel', onPointerCancel);
    return () => {
      livePreview = null;
      cleanupDrag();
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerup', onPointerUp);
      el.removeEventListener('pointercancel', onPointerCancel);
    };
  });

  // Track native DOM text selection (finger long-press or select mode).
  // Delay clearing `quote` briefly so tapping a button in `.selection-bar` on iOS
  // still fires `onclick` even if WebKit collapses the selection on `touchstart`.
  let quoteClearTimer: ReturnType<typeof setTimeout> | undefined;
  function clearQuoteNow() {
    clearTimeout(quoteClearTimer);
    quoteClearTimer = undefined;
    quote = undefined;
  }
  onMount(() => {
    const changed = () => {
      const root = scroll;
      const next = root ? extractDomSelection(root) : undefined;
      clearTimeout(quoteClearTimer);
      quoteClearTimer = undefined;
      if (next) {
        quote = next;
      } else if (quote) {
        quoteClearTimer = setTimeout(() => {
          quoteClearTimer = undefined;
          quote = undefined;
        }, 250);
      }
    };
    document.addEventListener('selectionchange', changed);
    return () => {
      clearTimeout(quoteClearTimer);
      document.removeEventListener('selectionchange', changed);
    };
  });

  function applyHighlight(h: SourceHighlight, remove = false) {
    if (remove) {
      const nextAdds = new Map(optimisticAdds);
      nextAdds.delete(h.id);
      optimisticAdds = nextAdds;
      optimisticRemovals = new Set(optimisticRemovals).add(h.id);
    } else {
      const nextRemovals = new Set(optimisticRemovals);
      nextRemovals.delete(h.id);
      optimisticRemovals = nextRemovals;
      optimisticAdds = new Map(optimisticAdds).set(h.id, h);
    }
    onHighlight(h, remove);
  }

  function change(h: SourceHighlight, remove = false) {
    applyHighlight(h, remove);
    undo = [...undo.slice(-49), { h, remove }];
    redo = [];
  }

  function add(
    anchor: PdfHighlightAnchor,
    text = '',
    comment = false,
    overrideColor?: HighlightColor,
  ) {
    const date = new Date().toISOString();
    const authorId = user?.id?.trim();
    const authorName = user?.name?.trim();
    const chosenColor = overrideColor ?? color;
    const h: SourceHighlight = {
      id: randomId(),
      sourceId: source.id,
      attachmentSha256: hash,
      color: chosenColor,
      text,
      anchor,
      createdAt: date,
      updatedAt: date,
      ...(authorId && authorName ? { author: { id: authorId, name: authorName } } : {}),
    };
    change(h);
    window.getSelection()?.removeAllRanges();
    clearQuoteNow();
    if (comment) annotate(h);
  }

  function copyQuote(q: SelectionExtract) {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(q.text).catch(() => {});
    } else {
      try {
        document.execCommand('copy');
      } catch {
        // Ignore if unavailable.
      }
    }
    window.getSelection()?.removeAllRanges();
    clearQuoteNow();
  }

  function history(back: boolean) {
    const list = back ? undo : redo;
    const entry = list.at(-1);
    if (!entry) return;
    const currentMark = marks.find((mark) => mark.id === entry.h.id);
    const removing = back ? !entry.remove : entry.remove;
    if (Boolean(currentMark) === removing) {
      if (currentMark) entry.h = currentMark;
      applyHighlight(entry.h, removing);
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
      closeReferencePopup();
      previousMode = mode;
      mode = next;
    }
  }

  onMount(() => {
    function shortcut(e: Event) {
      if (!writable || document.querySelector('dialog[open]')) return;
      switch ((e as CustomEvent).detail) {
        case 'color': {
          const order: HighlightColor[] = ['amber', 'ziegel', 'sage', 'slate'];
          color = order[(order.indexOf(color) + 1) % order.length];
          break;
        }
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
    closeReferencePopup();
    panel = panel === name ? '' : name;
  }

  onMount(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target as HTMLElement).closest('input,textarea,.note')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault();
        closeReferencePopup();
        panel = 'Search';
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && writable) {
        e.preventDefault();
        history(!e.shiftKey);
      }
      if (e.key === 'Escape' && (activePopup || panel || quote)) {
        e.stopImmediatePropagation();
        if (activePopup) {
          closeReferencePopup();
          return;
        }
        panel = '';
        window.getSelection()?.removeAllRanges();
        quote = undefined;
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
</script>

<section
  class="reader"
  bind:this={readerEl}
  bind:clientWidth={readerWidth}
  bind:clientHeight={readerHeight}
>
  <div class="bar row topbar">
    <Tool
      label="Outline and annotations"
      icon={ListTree}
      active={panel === 'List'}
      onclick={() => toggle('List')}
    />
    <Tool
      label="Find in PDF"
      icon={Search}
      active={panel === 'Search'}
      onclick={() => toggle('Search')}
    />
    <span class="sep" aria-hidden="true"></span>
    {#if jumpHistory.length}
      <Tool
        label={`Jump back to p. ${labelForPage(jumpHistory[jumpHistory.length - 1].page)}`}
        icon={ArrowLeft}
        onclick={jumpBack}
      />
    {/if}
    <button type="button" class="pill tabular" onclick={() => toggle('Page')}>
      {current} / {pdf?.numPages ?? '…'}
    </button>
    <Tool
      icon={Minus}
      label="Zoom out"
      disabled={zoom <= MIN_ZOOM}
      onclick={() => stepZoom(-1)}
    />
    <button
      type="button"
      class="pill tabular zoom-readout"
      title="Reset to fit width"
      onclick={() => setZoomCentered(1)}
    >
      {displayZoom}%
    </button>
    <Tool
      icon={Plus}
      label="Zoom in"
      disabled={zoom >= MAX_ZOOM}
      onclick={() => stepZoom(1)}
    />
    <span class="sep" aria-hidden="true"></span>
    <button
      type="button"
      class="pill"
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
      <small class="tabular">
        {#if searching}{'…'}
        {:else}{`${hits.length} pages`}
        {/if}
      </small>
      <Tool
        label="Previous match"
        icon={ChevronUp}
        disabled={!hits.length}
        onclick={() => go(hits.findLast((n) => n < current) ?? hits[hits.length - 1])}
      />
      <Tool
        label="Next match"
        icon={ChevronDown}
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
      <button type="button" onclick={() => setZoomCentered(1)}>Fit width</button>
    </form>
  {/if}

  {#if panel === 'List'}
    <div class="listing">
      {#if outline.length}
        <h3>Outline</h3>
        {#each outline as item, i (i)}
          <button
            type="button"
            onclick={() => {
              go(item.page);
              panel = '';
            }}
          >
            {item.title} · <span class="tabular">{item.page}</span>
          </button>
        {/each}
      {/if}
      <h3>Annotations</h3>
      {#if !marks.length}
        <p>No annotations yet</p>
      {/if}
      {#each marks as h (h.id)}
        <button
          type="button"
          class="annotation-row"
          onclick={() => {
            if (h.anchor.kind === 'pdf') go(h.anchor.page);
            panel = '';
            annotate(h);
          }}
        >
          <span class="annotation-bar" style:background={`var(--hl-${h.color})`}></span>
          <span class="annotation-body">
            <small class="tabular">p. {h.anchor.kind === 'pdf' ? h.anchor.page : ''}</small>
            <span class="annotation-text">{h.annotation || h.text || 'Ink'}</span>
          </span>
        </button>
      {/each}
    </div>
  {/if}

  <div class={`pages ${theme}`} bind:this={scroll}>
    {#if failure}
      <button type="button" class="error" onclick={() => (attempt = attempt + 1)}>
        {failure} · Retry
      </button>
    {:else if !pdf}
      <p>Opening PDF…</p>
    {/if}
    <div
      class={['stack', { pinching }]}
      bind:this={stack}
      style:width={Math.max(size, width + 24) + 'px'}
    >
      {#if pdf && defaultSize}
        {#each Array.from({ length: pdf?.numPages ?? 0 }, (_, i) => i + 1) as n (n)}
          {const page = $derived(pages.get(n))}
          {const ratio = $derived(pageRatios.get(n) ?? defaultSize.height / defaultSize.width)}
          <div
            class="paper"
            data-page={n}
            style:width={width + 'px'}
            style:height={width * ratio + 'px'}
          >
            {#if visible.has(n) && page}
              <Page
                {page}
                {width}
                {renderWidth}
                scrollEl={scroll}
                {viewportVersion}
                priority={Math.abs(n - current)}
                {marks}
                previewRects={livePreview?.rectsByPage.get(n)}
                {finger}
                mode={effectiveMode}
                {color}
                draw={(anchor) => add(anchor)}
                select={(h, erase) => (erase ? change(h, true) : annotate(h))}
                query={query.trim()}
                {focus}
                {referenceIndex}
                activeReferenceId={activePopup?.target.page === n ? activePopup.target.id : undefined}
                targetPulse={targetPulse?.page === n ? { rect: targetPulse.rect, nonce: targetPulse.nonce } : undefined}
                onTapReference={openReferencePopup}
                onTargetsChange={(pageNum, targets) => {
                  if (targets.length) pageReferenceTargets.set(pageNum, targets);
                  else pageReferenceTargets.delete(pageNum);
                }}
              />
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>

  <ReferencePopup
    popup={activePopup}
    containerWidth={readerWidth}
    containerHeight={readerHeight}
    {theme}
    {labelForPage}
    onJump={jumpToDestination}
    onOpenSource={(sourceId) => {
      closeReferencePopup();
      onOpenSource?.(sourceId);
    }}
    onOpenExternal={(url) => onOpenExternal?.(url)}
    onClose={closeReferencePopup}
    {onPointerDownOutside}
  />

  {#if writable && quote}
    <div
      role="toolbar"
      tabindex="-1"
      aria-label="Selection options"
      class="bar row selection-bar"
      onpointerdown={(e) => e.preventDefault()}
    >
      <Swatches
        {color}
        choose={(c) => {
          color = c;
          if (quote) add(quote.anchor, quote.text, false, c);
        }}
      />
      <span class="sep" aria-hidden="true"></span>
      <button
        type="button"
        class="action-btn"
        onclick={() => {
          if (quote) add(quote.anchor, quote.text);
        }}
      >
        Highlight
      </button>
      <Tool
        label="Comment on selection"
        icon={MessageSquarePlus}
        onclick={() => {
          if (quote) add(quote.anchor, quote.text, true);
        }}
      />
      <Tool
        label="Copy selection"
        icon={Copy}
        onclick={() => {
          if (quote) copyQuote(quote);
        }}
      />
    </div>
  {/if}

  {#if writable}
    <div class="bar row tools">
      {#each [['select', TextCursor, 'Select text'], ['text-highlight', TextHighlightIcon, 'Highlight text'], ['highlighter', FreehandHighlighterIcon, 'Freehand highlighter'], ['pen', Pen, 'Pen'], ['eraser', Eraser, 'Stroke eraser']] as const as [m, icon, label] (m)}
        <Tool {icon} {label} active={mode === m} onclick={() => chooseMode(m)} />
      {/each}
      <span class="sep" aria-hidden="true"></span>
      <Swatches {color} choose={(c) => (color = c)} />
      {#if isFreehandTool}
        <Tool
          icon={Pointer}
          label="Draw with finger"
          active={finger}
          onclick={() => (finger = !finger)}
        />
      {/if}
      <span class="sep" aria-hidden="true"></span>
      <Tool label="Undo" icon={Undo2} disabled={!undo.length} onclick={() => history(true)} />
      <Tool label="Redo" icon={Redo2} disabled={!redo.length} onclick={() => history(false)} />
    </div>
  {/if}
</section>
