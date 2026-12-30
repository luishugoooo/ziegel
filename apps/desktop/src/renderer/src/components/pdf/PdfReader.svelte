<script lang="ts">
  import { buildSemanticOutline, isFreehandHighlight, reconcileSelectionText } from '@ziegel/shared';
  import type { FreehandStroke, FreehandTool, HighlightRect, NoscoBBox, NoscoBibItem, SourceAttachment, SourceHighlight, WorkspaceCitationGraph, SemanticOutlineItem, SemanticPdfIndex, SourceItem } from '@ziegel/shared';
  import { ArrowLeft, BookMarked, Check, ChevronRight, Image, Minus, Pencil, Plus } from 'lucide-svelte';
  import type { PDFDocumentProxy, PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist';
  import { flushSync, tick, untrack } from 'svelte';
  import { fromAction } from 'svelte/attachments';
  import { SvelteMap } from 'svelte/reactivity';
  import { resolveEffectivePdfPageCount } from '../../lib/auto-read';
  import type {
    PdfPresenceHandle,
    PdfViewerPresence,
  } from '../../lib/collab-codemirror';
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { modals } from '../../lib/stores/modals.svelte';
  import { syncStore } from '../../lib/stores/sync.svelte';
  import { type ReaderJumpLocation, workbench } from '../../lib/stores/workbench.svelte';
  import { readerId } from '../../lib/workspace-layout';
  import { formatApaCitation, pageLocator } from '@ziegel/editor/citations';
  import { formatShortcut, isMac } from '@ziegel/editor/core';
  import Select from '../ui/Select.svelte';
  import Tooltip from '../ui/Tooltip.svelte';
  import ReaderShell, { type ReaderMode, readerButton as paneButton, readerIcon as icon } from '../reader/ReaderShell.svelte';
  import { createHighlightController, type ReaderAnchor } from '../reader/highlights.svelte';
  import PdfCitationCard from './PdfCitationCard.svelte';
  import PdfPage from './PdfPage.svelte';
  import PdfReferencesPanel from './PdfReferencesPanel.svelte';
  import PdfSemanticPeek, { type Visual, visualLabel } from './PdfSemanticPeek.svelte';
  import { openPdfDocument } from './pdf-document';
  import { createWheelScroll, READING_LINE as readingLine } from '../../../../shared/document-wheel';
  import { type PdfJumpOrigin, type PdfReadingPosition, scrollForPdfJump } from './pdf-jump';
  import { clampZoom, type FindHit, type PdfAnchoredHighlight, hitTestFreehandHighlight, observeNear, pdfHighlightRects, pdfPageLabel, resolvePdfPageInput, rotateRect, stepZoom, zoomFromWheel, zoomSteps } from './pdf-model';
  import { createPdfReferences } from './pdf-references.svelte';
  import { pdfSelectionGeometry, pdfSelectionRange, selectPdfText } from './pdf-text-selection';
  import { type CalloutTarget, findCalloutsInHighlight, matchesSnippetText, noscoBBoxToNormalizedRect } from '@ziegel/shared/semantic-overlay';

  interface Props {
    source: SourceItem;
    attachment: SourceAttachment;
    sources?: SourceItem[];
    semanticIndex?: SemanticPdfIndex | null;
    citationGraph?: WorkspaceCitationGraph | null;
    onOpenSourceInspector: (sourceId: string) => void;
    onOpenSourceReader?: (sourceId: string) => void;
    onAddReferenceSource?: (bibItem: NoscoBibItem) => Promise<SourceItem | null>;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let { source, attachment, sources = [], semanticIndex, citationGraph, onOpenSourceInspector, onOpenSourceReader, onAddReferenceSource, onNotify }: Props = $props();

  type Outline = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>;
  type JumpOptions = {
    highlightId?: string;
    animate?: boolean;
    y?: number;
    rects?: HighlightRect[];
    rectsByPage?: Map<number, HighlightRect[]>;
    sequence?: number;
    recordHistory?: boolean;
    origin?: { position: PdfReadingPosition; hidden?: boolean };
  };
  type Zoom = 'width' | 'page' | number;
  type ZoomAnchor = { x: number; y: number; page?: HTMLElement | null };
  let shell: ReturnType<typeof ReaderShell> | undefined;
  let semanticPeek: ReturnType<typeof PdfSemanticPeek> | undefined;
  let root = $state<HTMLDivElement>();
  let scroll = $state<HTMLDivElement>();
  let pdf = $state.raw<PDFDocumentProxy>();
  const MAX_CACHED_PAGES = 24;
  const MAX_CACHED_THUMBNAILS = 160;
  const pages = new SvelteMap<number, PDFPageProxy | null>();
  const pageRequests = new Map<number, Promise<PDFPageProxy | undefined>>();
  const pageBaseSizes = new Map<number, { width: number; height: number }>();
  const thumbnailUrls = new SvelteMap<number, { url: string; width: number; height: number }>();
  const thumbnailQueue: number[] = [];
  const thumbnailQueued = new Set<number>();
  let thumbnailGeneration = 0;
  let thumbnailBusy = false;
  let thumbnailCanvas: HTMLCanvasElement | undefined;
  const pageCount = $derived(pdf?.numPages ?? 0);
  const pageNumbers = $derived(Array.from({ length: pageCount }, (_, index) => index + 1));
  let firstPage = $state.raw<PDFPageProxy>();
  let documentOutline = $state.raw<Outline>([]);
  let loadError = $state('');
  let retry = $state(0);
  let sourceId = $derived(source.id);
  let pdfPath = $derived(attachment.kind === 'pdf' ? attachment.path : undefined);
  let pdfSha = $derived(attachment.sha256);
  const positionKey = untrack(() => workspaceViewKey(workbench.workspace.snapshot?.workspace.meta.id ?? '', 'pdf', source.id, pdfSha ?? ''));
  let savedPosition: Record<string, unknown> = {};
  let positionReady = false;
  let jumpHistory = $state<PdfJumpOrigin[]>([]);
  const jumpBackTarget = $derived(jumpHistory.at(-1));
  const jumpBackShortcut = isMac ? formatShortcut('[') : 'Alt ←';
  const jumpBackLabel = $derived(
    jumpBackTarget ? `Jump back to p. ${labelForPage(jumpBackTarget.page)}` : 'Jump back',
  );
  let lastReadingPosition: PdfReadingPosition | undefined;
  let findSequence: number | undefined;
  let pendingJumpRecord: boolean | { position: PdfReadingPosition; hidden: boolean } = false;
  let lastPendingJumpAllowedHistory = false;
  let pageNumber = $state(1);
  let pageInput = $state('1');
  let width = $state(0);
  let height = $state(0);
  let paneWidth = 0;
  let paneHeight = 0;
  let lastScrollTop = 0;
  let rotation = $state(0);
  let zoom = $state<Zoom>('width');
  let fitPage = $state(1);
  let deferredRenderPercent = $state<number | null>(null);
  let deferredRenderTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollRaf: number | undefined;
  let savePositionTimer: ReturnType<typeof setTimeout> | undefined;
  const defaultViewport = $derived(firstPage && pageViewport(firstPage));
  const fitProxy = $derived(pages.get(fitPage) ?? firstPage);
  const viewport = $derived(fitProxy && pageViewport(fitProxy));
  let percent = $derived(typeof zoom === 'number' ? zoom : viewport ? Math.max(10, Math.floor(100 * Math.min((width - 32) / viewport.width, zoom === 'page' ? (height - 32) / viewport.height : Infinity))) : 100);
  let renderPercent = $derived(deferredRenderPercent ?? percent);
  let displayPercent = $derived(Math.round(percent));
  let customZoom = $derived(typeof zoom === 'number' && !zoomSteps.includes(displayPercent) ? displayPercent : null);
  let mode = $state<ReaderMode>('paper');
  let wholeWords = $state(true);
  let drawMode = $state(false);
  let drawStyle = $state<FreehandTool>('highlighter');
  let pulse = $state.raw<{ id: string; nonce: number }>();
  let pulseTimer: ReturnType<typeof setTimeout>;
  let selectionSequence = 0;
  let firstSelectedPage = $state(0);
  let lastSelectedPage = $state(0);
  let findOpen = $state(false);
  let query = $state('');
  let textPages = $state.raw<string[]>([]);
  let indexing = $state(false);
  let matchIndex = $state(-1);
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
  let matchesByPage = $derived.by(() => {
    const groups = new Map<number, FindHit[]>();
    if (!findOpen) return groups;
    for (const hit of matches) {
      const group = groups.get(hit.page);
      if (group) group.push(hit);
      else groups.set(hit.page, [hit]);
    }
    return groups;
  });
  let activeMatch = $derived(findOpen ? matches[matchIndex] : undefined);
  let pendingFindHit: FindHit | undefined;
  const controller = createHighlightController({
    source: () => source,
    attachment: () => attachment,
    isCurrent: isCurrentHighlight,
    clearSelection: () => getSelection()?.removeAllRanges(),
    focusContent: () => scroll?.focus({ preventScroll: true }),
    notify: (message) => onNotify ? onNotify(message, 'error') : workbench.workspace.notify(message, 'error'),
  });
  const highlights = $derived(controller.highlights);
  const { dismiss } = controller;

  function isCurrentHighlight(highlight: SourceHighlight): highlight is PdfAnchoredHighlight {
    return highlight.anchor.kind === 'pdf' && highlight.attachmentSha256 === attachment.sha256;
  }

  let byPage = $derived.by(() => {
    const groups = new Map<number, PdfAnchoredHighlight[]>();
    for (const highlight of highlights) {
      if (!isCurrentHighlight(highlight)) continue;
      const { page, continuations } = highlight.anchor;
      for (const number of [page, ...(continuations?.map((part) => part.page) ?? [])]) {
        const group = groups.get(number) ?? [];
        group.push(highlight);
        groups.set(number, group);
      }
    }
    return groups;
  });

  const activeIndex = $derived(semanticIndex);
  let pageLabels = $derived(attachment.pageLabels ??
    (activeIndex?.sha256 === pdfSha ? activeIndex?.pageLabels : null) ?? null);
  let hasCustomPageLabels = $derived(pageLabels?.some((_, index) => labelForPage(index + 1) !== String(index + 1)) ?? false);
  let semanticOutline = $derived(!documentOutline.length && activeIndex ? buildSemanticOutline(activeIndex.document) : []);
  let visuals = $derived<Visual[]>([
    ...(activeIndex?.document.figures ?? []).map((item) => ({ kind: 'Figure' as const, item })),
    ...(activeIndex?.document.tables ?? []).map((item) => ({ kind: 'Table' as const, item })),
  ]);
  const references = createPdfReferences({
    source: () => source,
    sources: () => sources,
    addSource: () => onAddReferenceSource,
    notify: (message) => onNotify?.(message, 'error'),
  });
  const hasReferences = $derived(Boolean(activeIndex?.document.references?.length || citationGraph?.citedBySource[source.id]?.length));
  let pageCallouts = $state.raw(new Map<number, CalloutTarget[]>());
  const popupHighlight = $derived(controller.popup?.highlight);
  const citedRefs = $derived.by(() => {
    if (!popupHighlight || !isCurrentHighlight(popupHighlight) || !activeIndex) return [];
    const { page, continuations } = popupHighlight.anchor;
    const targets = [page, ...(continuations?.map((part) => part.page) ?? [])]
      .flatMap((number) => pageCallouts.get(number) ?? []);
    return findCalloutsInHighlight(popupHighlight, activeIndex, targets);
  });
  let expandedCitations = $state.raw<SourceHighlight>();
  const showCitedRefs = $derived(Boolean(popupHighlight && expandedCitations === popupHighlight && citedRefs.length));
  let readerWidth = $state(0);
  let readerHeight = $state(0);
  let targetPulse = $state.raw<{ rectsByPage: Map<number, HighlightRect[]>; primaryPage: number; nonce: number }>();
  let pendingSnippet = $state.raw<{ page: number; snippet: string; nonce: number; request: ReaderJumpLocation; searchedCover?: boolean }>();
  let targetPulseSeq = 0;
  let jumpedTarget: ReaderJumpLocation | undefined;
  let goToSequence = 0;
  let pinnedJumpPage: number | undefined;
  let highlightedTarget: ReaderJumpLocation | undefined;
  let resolvingTarget: ReaderJumpLocation | undefined;
  const presenceUserId = $derived(syncStore.account?.user?.id);
  let remoteViewers = $state<PdfViewerPresence[]>([]);
  let activePdfPresence = $state.raw<PdfPresenceHandle>();

  $effect(() => {
    const linkedWorkspace = workbench.syncRemoteWorkspaceId;
    const id = sourceId;
    remoteViewers = [];
    activePdfPresence = undefined;
    if (!linkedWorkspace) return;
    const userId = presenceUserId;
    if (!userId) return;
    const account = untrack(() => syncStore.account?.user);
    if (!account) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    void import('../../lib/collab-codemirror')
      .then(({ createPdfPresenceClient }) => {
        if (cancelled) return;
        const client = createPdfPresenceClient({
          user: { id: userId, name: account.name || account.email },
          onBroadcast: (payload) => {
            void window.ziegel.sync?.sendEphemeral('meta', payload).catch(() => {});
          },
        });
        activePdfPresence = client;
        client.setViewing(id, pageNumber);
        const offEphemeral = window.ziegel.events.onSyncEphemeral?.((event) => {
          if (event.docId !== 'meta') return;
          client.applyRemote(event.payload);
          remoteViewers = client.getViewersForSource(id);
        });
        const timer = setInterval(() => {
          client.setViewing(id, pageNumber);
          remoteViewers = client.getViewersForSource(id);
        }, 15_000);
        cleanup = () => {
          clearInterval(timer);
          offEphemeral?.();
          client.clear();
          activePdfPresence = undefined;
          remoteViewers = [];
        };
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      cleanup?.();
    };
  });

  const effectivePages = $derived(resolveEffectivePdfPageCount(pageCount, activeIndex));

  function tracking() {
    if (!pageCount || !scroll) return;
    return {
      kind: 'pdf' as const,
      scrollTargets: [scroll],
      sample: () => ({
        unit: pageNumber,
        progress: pageNumber,
        metrics: { kind: 'pdf' as const, effectivePages },
      }),
    };
  }

  $effect(() => {
    const page = pageNumber;
    const id = sourceId;
    activePdfPresence?.setViewing(id, page);
  });

  $effect(() => {
    const name =
      syncStore.account?.user?.name || syncStore.account?.user?.email;
    if (name) activePdfPresence?.setUserName(name);
  });

  $effect(() => {
    void activeIndex;
    pageCallouts = new Map();
    expandedCitations = undefined;
    untrack(closePeek);
  });

  $effect(() => {
    const id = sourceId;
    const path = pdfPath;
    // Annotation updates replace the source record without changing the PDF.
    void retry;
    pdf = undefined;
    pages.clear();
    pageRequests.clear();
    pageBaseSizes.clear();
    firstPage = undefined;
    documentOutline = [];
    textPages = [];
    resetFindMatch();
    loadError = '';
    positionReady = false;
    jumpHistory = [];
    lastReadingPosition = undefined;
    findSequence = undefined;
    pendingJumpRecord = false;
    lastPendingJumpAllowedHistory = false;
    savedPosition = readViewState(positionKey);
    const savedZoom = savedPosition.zoom;
    zoom = savedZoom === 'width' || savedZoom === 'page'
      ? savedZoom
      : typeof savedZoom === 'number' && Number.isFinite(savedZoom) ? clampZoom(savedZoom) : 'width';
    pageNumber = 1;
    fitPage = 1;
    pageInput = '1';
    rotation = 0;
    drawMode = false;
    clearPinch();
    dismiss();
    untrack(closePeek);
    pulse = undefined;
    targetPulse = undefined;
    goToSequence++;
    pinnedJumpPage = undefined;
    pendingSnippet = undefined;
    jumpedTarget = undefined;
    highlightedTarget = undefined;
    resolvingTarget = undefined;
    lastScrollTop = 0;
    untrack(() => { if (scroll) scroll.scrollTop = 0; });
    if (!path) return;
    let stopped = false;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      try {
        const bytes = await window.ziegel.sources.readPdf(id, pdfSha);
        if (stopped) return;
        if (!bytes) throw new Error('The attached PDF could not be read.');
        task = openPdfDocument(bytes);
        const document = await task.promise;
        if (stopped) return;
        const first = await document.getPage(1);
        if (stopped) return;
        const savedFitPage = savedPosition.fitPage;
        if (typeof savedFitPage === 'number' && Number.isSafeInteger(savedFitPage)) {
          fitPage = Math.max(1, Math.min(document.numPages, savedFitPage));
        }
        pageInput = labelForPage(1);
        pdf = document;
        firstPage = first;
        const firstBase = first.getViewport({ scale: 1 });
        pageBaseSizes.set(1, { width: firstBase.width, height: firstBase.height });
        pages.set(1, first);
        void document.getOutline().then((items) => {
          if (!stopped) documentOutline = items ?? [];
        }).catch(() => {});
      } catch (error) {
        if (!stopped) loadError = error instanceof Error ? error.message : 'Could not open the PDF.';
      }
    }
    void load();
    return () => {
      stopped = true;
      goToSequence++;
      clearTimeout(pulseTimer);
      if (scrollRaf !== undefined) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = undefined;
      }
      if (savePositionTimer !== undefined) {
        clearTimeout(savePositionTimer);
        savePositionTimer = undefined;
      }
      selectionSequence++;
      void task?.destroy().catch(() => {});
    };
  });

  function pageViewport(page: PDFPageProxy, scale = 1) {
    return page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  }

  function placeholderSize(number: number) {
    const base = pageBaseSizes.get(number);
    if (base) {
      const swapped = rotation % 180 !== 0;
      const w = swapped ? base.height : base.width;
      const h = swapped ? base.width : base.height;
      return { width: (w * percent) / 100, height: (h * percent) / 100 };
    }
    return {
      width: ((defaultViewport?.width ?? 0) * percent) / 100,
      height: ((defaultViewport?.height ?? 0) * percent) / 100,
    };
  }

  function evictDistantPages(pinned?: number) {
    if (pages.size <= MAX_CACHED_PAGES) return;
    const anchor = pageNumber;
    const candidates: number[] = [];
    for (const key of pages.keys()) {
      if (
        key === 1 ||
        key === fitPage ||
        key === pinned ||
        key === pinnedJumpPage ||
        key === activeMatch?.page ||
        key === pendingSnippet?.page ||
        isSelectedPage(key) ||
        Math.abs(key - anchor) <= 6
      ) continue;
      candidates.push(key);
    }
    candidates.sort((a, b) => Math.abs(b - anchor) - Math.abs(a - anchor));
    let excess = pages.size - MAX_CACHED_PAGES;
    const evicted: Array<{ key: number; page: PDFPageProxy }> = [];
    for (const key of candidates) {
      if (excess <= 0) break;
      const page = pages.get(key);
      pages.delete(key);
      if (page) evicted.push({ key, page });
      excess--;
    }
    if (evicted.length) {
      void tick().then(() => {
        for (const { key, page } of evicted) {
          if (pages.get(key) !== page) page.cleanup();
        }
      });
    }
  }

  $effect(() => {
    void pdf;
    void rotation;
    thumbnailGeneration++;
    thumbnailUrls.clear();
    thumbnailQueue.length = 0;
    thumbnailQueued.clear();
    return () => {
      thumbnailGeneration++;
      thumbnailQueue.length = 0;
      thumbnailQueued.clear();
      if (thumbnailCanvas) {
        thumbnailCanvas.width = 0;
        thumbnailCanvas.height = 0;
        thumbnailCanvas = undefined;
      }
    };
  });

  function pumpThumbnails() {
    if (thumbnailBusy) return;
    const document = pdf;
    const generation = thumbnailGeneration;
    const currentRotation = rotation;
    const next = thumbnailQueue.shift();
    if (!document || next === undefined) return;
    thumbnailQueued.delete(next);
    if (thumbnailUrls.has(next)) {
      pumpThumbnails();
      return;
    }
    thumbnailBusy = true;
    void (async () => {
      let ownedPage: PDFPageProxy | undefined;
      try {
        let page = pages.get(next) ?? undefined;
        if (!page) {
          page = await document.getPage(next);
          if (pdf !== document || thumbnailGeneration !== generation) {
            page.cleanup();
            return;
          }
          ownedPage = page;
        }
        const base = page.getViewport({ scale: 1 });
        if (!pageBaseSizes.has(next)) {
          pageBaseSizes.set(next, { width: base.width, height: base.height });
        }
        const unit = page.getViewport({ scale: 1, rotation: (page.rotate + currentRotation) % 360 });
        const thumbWidth = 120;
        const thumbScale = thumbWidth / unit.width;
        const thumbHeight = Math.max(1, Math.round(unit.height * thumbScale));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const canvas = (thumbnailCanvas ??= window.document.createElement('canvas'));
        canvas.width = Math.max(1, Math.floor(thumbWidth * dpr));
        canvas.height = Math.max(1, Math.floor(thumbHeight * dpr));
        const layout = page.getViewport({ scale: thumbScale, rotation: (page.rotate + currentRotation) % 360 });
        await page.render({ canvas, viewport: layout, transform: [dpr, 0, 0, dpr, 0, 0] }).promise;
        if (pdf !== document || thumbnailGeneration !== generation) return;
        const url = canvas.toDataURL('image/webp', 0.82);
        thumbnailUrls.set(next, { url, width: thumbWidth, height: thumbHeight });
        while (thumbnailUrls.size > MAX_CACHED_THUMBNAILS) {
          const oldest = thumbnailUrls.keys().next().value;
          if (oldest === undefined) break;
          thumbnailUrls.delete(oldest);
        }
      } catch {
        // Ignore cancelled or unreadable thumbnail pages.
      } finally {
        if (ownedPage && !pages.has(next) && !pageRequests.has(next)) {
          ownedPage.cleanup();
        }
        thumbnailBusy = false;
        if (pdf && thumbnailQueue.length > 0) {
          requestAnimationFrame(pumpThumbnails);
        }
      }
    })();
  }

  function observeThumbnail(node: HTMLElement, number: number) {
    return observeNear(
      node,
      (visible) => {
        if (!visible || thumbnailUrls.has(number) || thumbnailQueued.has(number)) return;
        thumbnailQueued.add(number);
        thumbnailQueue.push(number);
        pumpThumbnails();
      },
      '200px 0px',
    );
  }

  function loadPage(number: number) {
    const document = pdf;
    if (!document || number < 1 || number > document.numPages) return Promise.resolve(undefined);
    const cached = pages.get(number);
    if (cached !== undefined) return Promise.resolve(cached ?? undefined);
    const pending = pageRequests.get(number);
    if (pending) return pending;
    const request = document.getPage(number).then((page) => {
      if (pdf !== document) return undefined;
      const base = page.getViewport({ scale: 1 });
      pageBaseSizes.set(number, { width: base.width, height: base.height });
      pages.set(number, page);
      evictDistantPages(number);
      return page;
    }).catch(() => {
      if (pdf === document) pages.set(number, null);
      return undefined;
    }).finally(() => {
      if (pageRequests.get(number) === request) pageRequests.delete(number);
    });
    pageRequests.set(number, request);
    return request;
  }

  function loadNear(node: HTMLElement, number: number) {
    return observeNear(node, (near) => { if (near) void loadPage(number); });
  }

  $effect(() => {
    const number = fitPage;
    const document = pdf;
    if (document) untrack(() => void loadPage(number));
  });

  async function extractPageText(number: number) {
    const document = pdf;
    if (!document || number < 1 || number > document.numPages) return '';
    const cached = pages.get(number);
    const page = cached ?? await document.getPage(number).catch(() => undefined);
    if (!page) return '';
    try {
      const content = await page.getTextContent();
      return content.items.flatMap((item) => 'str' in item ? [item.str] : []).join(' ');
    } catch {
      return '';
    } finally {
      if (!cached && pages.get(number) !== page) {
        page.cleanup();
      }
    }
  }

  let pendingJump = $state.raw<ReaderJumpLocation>();
  let snippetSequence = 0;
  function beginJump() {
    pendingJump = undefined;
    pendingSnippet = undefined;
    pendingFindHit = undefined;
    pinnedJumpPage = undefined;
    resolvingTarget = undefined;
    findSequence = undefined;
    return ++goToSequence;
  }

  export function jump(location: ReaderJumpLocation) {
    const priorPending = pendingJump !== undefined;
    beginJump();
    if (!priorPending) {
      if (!positionReady) {
        pendingJumpRecord = false;
      } else if (!scroll?.clientHeight) {
        pendingJumpRecord = lastReadingPosition
          ? { position: lastReadingPosition, hidden: true }
          : false;
      } else {
        pendingJumpRecord = true;
      }
    }
    pendingJump = { ...location };
  }

  function pendingJumpHistoryOptions(): Pick<JumpOptions, 'recordHistory' | 'origin'> {
    const record = pendingJumpRecord;
    pendingJumpRecord = false;
    lastPendingJumpAllowedHistory = record !== false;
    if (record === false) return { recordHistory: false };
    if (record === true) return { recordHistory: true };
    return { recordHistory: true, origin: record };
  }

  function finishJump(request: ReaderJumpLocation) {
    if (pendingJump === request) pendingJump = undefined;
  }

  $effect(() => {
    const target = pendingJump;
    const loaded = pdf;
    const index = activeIndex;
    if (!target || !loaded) return;
    const sequence = goToSequence;
    if (highlightedTarget === target || resolvingTarget === target) return;

    const requested = highlights.find(({ id }) => id === target.highlightId);
    if (requested && !isCurrentHighlight(requested)) {
      finishJump(target);
      onNotify?.('Original attachment changed; highlight location unavailable', 'info');
      return;
    }
    const targetPage = requested?.anchor.kind === 'pdf' ? requested.anchor.page : target.page ?? 1;
    if (target.highlightId) {
      const historyOptions = pendingJumpHistoryOptions();
      jumpedTarget = target;
      highlightedTarget = target;
      pendingSnippet = undefined;
      finishJump(target);
      void tick().then(() => {
        if (pdf === loaded && highlightedTarget === target) {
          goTo(targetPage, { sequence, highlightId: target.highlightId, animate: true, y: target.y, ...historyOptions });
        }
      });
      return;
    }

    if (target.bboxes?.length) {
      const rectsByPage = new Map<number, HighlightRect[]>();
      let pendingGeometry = false;
      for (const box of target.bboxes) {
        if (box.page < 1 || box.page > loaded.numPages) continue;
        const page = pages.get(box.page);
        if (page === undefined) {
          untrack(() => void loadPage(box.page));
          pendingGeometry = true;
          continue;
        }
        if (!page) continue;
        const rect = boxRect(page, box);
        if (rect.width <= 0 || rect.height <= 0) continue;
        const group = rectsByPage.get(box.page) ?? [];
        group.push(rect);
        rectsByPage.set(box.page, group);
      }
      if (pendingGeometry) return;
      if (rectsByPage.size) {
        const defaultPage = rectsByPage.has(targetPage)
          ? targetPage
          : rectsByPage.keys().next().value!;
        const jumpToResolved = (chosenPage: number) => {
          const rects = rectsByPage.get(chosenPage) ?? rectsByPage.get(defaultPage)!;
          const historyOptions = pendingJumpHistoryOptions();
          jumpedTarget = target;
          highlightedTarget = target;
          pendingSnippet = undefined;
          finishJump(target);
          const top = Math.min(...rects.map((rect) => rotateRect(rect, rotation).y));
          void tick().then(() => {
            if (pdf === loaded && highlightedTarget === target) {
              goTo(chosenPage, { sequence, animate: true, y: top, rects, rectsByPage, ...historyOptions });
            }
          });
        };
        if (rectsByPage.size > 1 && target.snippet) {
          const snippet = target.snippet;
          const candidatePages = [...rectsByPage.keys()];
          resolvingTarget = target;
          void (async () => {
            let chosen = defaultPage;
            for (const candidate of candidatePages) {
              const text = await extractPageText(candidate);
              if (pendingJump !== target || pdf !== loaded) return;
              if (matchesSnippetText(snippet, text)) {
                chosen = candidate;
                break;
              }
            }
            if (pendingJump !== target || pdf !== loaded) return;
            resolvingTarget = undefined;
            jumpToResolved(chosen);
          })();
          return;
        }
        jumpToResolved(defaultPage);
        return;
      }
    }

    if (target.y !== undefined) {
      const historyOptions = pendingJumpHistoryOptions();
      jumpedTarget = target;
      highlightedTarget = target;
      pendingSnippet = undefined;
      finishJump(target);
      void tick().then(() => {
        if (pdf === loaded && highlightedTarget === target) {
          goTo(targetPage, { sequence, animate: true, y: target.y, ...historyOptions });
        }
      });
      return;
    }

    if (jumpedTarget !== target) {
      const historyOptions = pendingJumpHistoryOptions();
      jumpedTarget = target;
      void tick().then(() => {
        if (pdf === loaded && jumpedTarget === target &&
            (!pendingJump || pendingJump === target)) {
          goTo(targetPage, { sequence, ...historyOptions });
        }
      });
    }

    if (target.snippet) {
      if (untrack(() => pendingSnippet?.request) !== target) {
        pendingSnippet = { page: targetPage, snippet: target.snippet, nonce: ++snippetSequence, request: target };
      }
    } else {
      highlightedTarget = target;
      finishJump(target);
    }
  });

  $effect(() => {
    const loaded = pdf;
    if (!findOpen || !loaded) return;
    const total = loaded.numPages;
    indexing = true;
    let stopped = false;
    async function indexPages() {
      const extracted: string[] = [];
      for (let number = 1; number <= total; number++) {
        const text = await extractPageText(number);
        if (stopped) return;
        extracted.push(text);
      }
      textPages = extracted;
      indexing = false;
    }
    if (textPages.length === total) indexing = false;
    else void indexPages();
    return () => { stopped = true; };
  });

  function pageElement(page: number) {
    return scroll?.querySelector<HTMLElement>(`[data-pdf-page="${page}"]`);
  }

  function clearTargetPulse(nonce: number) {
    if (targetPulse?.nonce === nonce) {
      targetPulse = undefined;
      clearTimeout(pulseTimer);
    }
  }

  function labelForPage(page: number) {
    return pdfPageLabel(page, pageLabels);
  }

  function submitPageInput(event: SubmitEvent) {
    event.preventDefault();
    const page = resolvePdfPageInput(pageInput, pageNumber, pageCount, pageLabels);
    if (page !== undefined) goTo(page);
    pageInput = labelForPage(pageNumber);
  }

  function passageCitation() {
    const anchor = (controller.popup?.highlight ?? controller.popup?.selection)?.anchor;
    const first = labelForPage(anchor?.kind === 'pdf' ? anchor.page : pageNumber);
    const last = anchor?.kind === 'pdf' ? anchor.continuations?.at(-1)?.page : undefined;
    return formatApaCitation(source, 'intext', pageLocator(first, last === undefined ? undefined : labelForPage(last)));
  }

  function goTo(page: number, options: JumpOptions = {}) {
    if (!scroll || !pageCount) return;
    const { highlightId, animate, y, rects, rectsByPage, sequence = beginJump(), recordHistory, origin } = options;
    if (sequence !== goToSequence) return;
    const number = Math.max(1, Math.min(pageCount, page));
    if ((highlightId || y !== undefined || rects?.length) && pages.get(number) === undefined) {
      pinnedJumpPage = number;
      void loadPage(number).then(async () => {
        await tick();
        if (sequence === goToSequence) goTo(number, { ...options, sequence });
      });
      return;
    }
    pinnedJumpPage = undefined;
    const element = pageElement(number);
    if (!element) return;
    const highlight = highlightId && byPage.get(number)?.find((entry) => entry.id === highlightId);
    const highlightRects = highlight ? pdfHighlightRects(highlight.anchor, number) : undefined;
    const top = highlightRects
      ? Math.min(...highlightRects.map((rect) => rotateRect(rect, rotation).y))
      : rects?.length
        ? Math.min(...rects.map((rect) => rotateRect(rect, rotation).y))
        : y !== undefined
          ? Math.max(0, Math.min(1, y))
          : 0;
    const hasTargetY = Boolean(highlight || rects?.length || y !== undefined);
    const elementRect = element.getBoundingClientRect();
    const containerRect = scroll.getBoundingClientRect();
    const elementTop = elementRect.top - containerRect.top + scroll.scrollTop;
    const position = elementTop
      + (highlight
        ? top * element.offsetHeight - scroll.clientHeight * 0.3
        : rects?.length
          ? top * element.offsetHeight - Math.min(scroll.clientHeight * 0.25, 160)
          : y !== undefined
            ? top * element.offsetHeight - 80
            : -16);
    const targetBounds = highlightRects ?? rects;
    let leftPosition: number | undefined;
    if (targetBounds?.length && scroll.scrollWidth > scroll.clientWidth) {
      const rotatedBounds = targetBounds.map((rect) => rotateRect(rect, rotation));
      const minX = Math.min(...rotatedBounds.map((rect) => rect.x));
      const maxX = Math.max(...rotatedBounds.map((rect) => rect.x + rect.width));
      const pageLeft = elementRect.left - containerRect.left + scroll.scrollLeft;
      const targetLeft = pageLeft + minX * element.offsetWidth;
      const targetRight = pageLeft + maxX * element.offsetWidth;
      const margin = 24;
      if (targetLeft < scroll.scrollLeft + margin || targetRight > scroll.scrollLeft + scroll.clientWidth - margin) {
        const targetWidth = targetRight - targetLeft;
        leftPosition = targetWidth <= scroll.clientWidth - margin * 2
          ? targetLeft - (scroll.clientWidth - targetWidth) / 2
          : targetLeft - margin;
        leftPosition = Math.max(0, Math.min(scroll.scrollWidth - scroll.clientWidth, leftPosition));
      }
    }
    const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const maxLeft = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
    const clampedTop = Math.max(0, Math.min(maxTop, position));
    const clampedLeft = leftPosition !== undefined ? Math.max(0, Math.min(maxLeft, leftPosition)) : scroll.scrollLeft;
    const destinationOffset = elementRect.height > 0 ? (clampedTop - elementTop) / elementRect.height : 0;
    scrollForPdfJump(
      scroll,
      { sequence, page: number, top: position, left: leftPosition, animate, recordHistory, origin, destinationOffset },
      jumpHistory,
      readingPosition,
    );
    pageNumber = number;
    pageInput = labelForPage(number);
    lastReadingPosition = { page: number, offset: destinationOffset, left: clampedLeft };
    if (!hasTargetY) return;
    const nextRects = rects?.length
      ? rects
      : !highlight && y !== undefined
        ? [rotateRect({ x: 0.06, y: Math.max(0, Math.min(0.98, y)), width: 0.88, height: 0.018 }, -rotation)]
        : undefined;
    const pulseMap = nextRects
      ? rectsByPage?.size
        ? rectsByPage
        : new Map([[number, nextRects]])
      : undefined;
    clearTimeout(pulseTimer);
    const nonce = ++targetPulseSeq;
    pulse = highlight ? { id: highlight.id, nonce } : undefined;
    targetPulse = pulseMap ? { rectsByPage: pulseMap, primaryPage: number, nonce } : undefined;
    pulseTimer = setTimeout(() => {
      pulse = undefined;
      if (targetPulse?.nonce === nonce) targetPulse = undefined;
    }, pulseMap ? 10_000 : 1450);
  }

  function handleSnippetLocated(page: number, nonce: number, rects: HighlightRect[]) {
    const current = pendingSnippet;
    if (current?.nonce !== nonce || pendingJump !== current.request) return;
    const request = current.request;
    if (rects.length) {
      pendingSnippet = undefined;
      highlightedTarget = request;
      finishJump(request);
      goTo(page, { sequence: goToSequence, animate: true, rects, recordHistory: lastPendingJumpAllowedHistory });
      return;
    }
    if (!current.searchedCover && page === 1 && pageCount > 1) {
      const loaded = pdf;
      const snippet = current.snippet;
      const limit = Math.min(pageCount, 3);
      resolvingTarget = request;
      pendingSnippet = undefined;
      void (async () => {
        for (let candidate = 2; candidate <= limit; candidate++) {
          const text = await extractPageText(candidate);
          if (pendingJump !== request || pdf !== loaded) return;
          if (matchesSnippetText(snippet, text)) {
            resolvingTarget = undefined;
            goTo(candidate, { sequence: goToSequence, recordHistory: lastPendingJumpAllowedHistory });
            pendingSnippet = { page: candidate, snippet, nonce, request, searchedCover: true };
            return;
          }
        }
        if (pendingJump === request) {
          resolvingTarget = undefined;
          highlightedTarget = request;
          finishJump(request);
        }
      })();
      return;
    }
    pendingSnippet = undefined;
    highlightedTarget = request;
    finishJump(request);
  }

  function pageAt(reference: number) {
    let low = 1;
    let high = pageCount;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((pageElement(middle)?.getBoundingClientRect().top ?? Infinity) <= reference) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function trackPage() {
    if (!scroll || !pageCount) return;
    const number = pageAt(scroll.getBoundingClientRect().top + scroll.clientHeight * readingLine);
    if (pageNumber !== number) {
      pageNumber = number;
      pageInput = labelForPage(number);
    }
  }

  // Fit zoom needs the pane dimensions before the saved page has its final size.
  $effect(() => {
    const container = scroll;
    if (!container || !pageCount || !width || !height || !container.clientHeight || positionReady) return;
    const { page, offset, left } = savedPosition;
    const restore = !pendingJump && jumpedTarget === undefined && typeof page === 'number' && Number.isSafeInteger(page)
      ? Math.max(1, Math.min(pageCount, page)) : undefined;
    if (restore !== undefined && pages.get(restore) === undefined) {
      untrack(() => void loadPage(restore));
      return;
    }
    if (pages.get(fitPage) === undefined) return;
    untrack(() => {
      if (restore !== undefined) {
        restorePosition({
          page: restore,
          offset: typeof offset === 'number' && Number.isFinite(offset) ? offset : 0,
          left: typeof left === 'number' && Number.isFinite(left) ? left : 0,
        }, readingLine);
      }
      positionReady = true;
      lastReadingPosition = readingPosition() ?? lastReadingPosition;
    });
  });

  // Back follows the top edge, just like pane resizing. Opening or closing
  // Find changes the viewport height and must not shift the return point.
  function readingPosition(viewportFraction = 0): PdfReadingPosition | undefined {
    if (!positionReady || !scroll?.clientHeight || !pageCount) return;
    const reference = scroll.getBoundingClientRect().top + scroll.clientHeight * viewportFraction;
    const page = pageAt(reference);
    const bounds = pageElement(page)?.getBoundingClientRect();
    if (!bounds?.height) return;
    return { page, offset: (reference - bounds.top) / bounds.height, left: scroll.scrollLeft };
  }

  function restorePosition(position: PdfReadingPosition, viewportFraction = 0) {
    const bounds = pageElement(position.page)?.getBoundingClientRect();
    if (!scroll || !bounds) return;
    scroll.scrollTo({
      top: scroll.scrollTop + bounds.top + bounds.height * position.offset
        - scroll.getBoundingClientRect().top - scroll.clientHeight * viewportFraction,
      left: position.left,
      behavior: 'instant',
    });
    lastScrollTop = scroll.scrollTop;
    trackPage();
    lastReadingPosition = readingPosition() ?? position;
  }

  function jumpBack() {
    const position = jumpHistory.pop();
    if (!position) return;
    const sequence = beginJump();
    clearTimeout(pulseTimer);
    pulse = undefined;
    targetPulse = undefined;
    controller.saveComment();
    dismiss();
    closePeek();
    restorePosition(position);
    savePosition();
    // Chromium can deliver one last smooth-scroll delta after the instant
    // scroll cancels it. Reapply the anchor unless another jump superseded it.
    requestAnimationFrame(() => {
      if (sequence === goToSequence) restorePosition(position);
    });
  }

  let pendingSavedPosition: Record<string, unknown> | undefined;

  function savePosition() {
    if (savePositionTimer !== undefined) {
      clearTimeout(savePositionTimer);
      savePositionTimer = undefined;
    }
    pendingSavedPosition = undefined;
    const position = readingPosition(readingLine);
    if (position) saveViewState(positionKey, { ...position, zoom, fitPage });
  }

  function scheduleSavePosition() {
    const position = readingPosition(readingLine);
    if (position) pendingSavedPosition = { ...position, zoom, fitPage };
    if (savePositionTimer !== undefined) clearTimeout(savePositionTimer);
    savePositionTimer = setTimeout(() => {
      savePositionTimer = undefined;
      if (pendingSavedPosition) {
        const snapshot = pendingSavedPosition;
        pendingSavedPosition = undefined;
        saveViewState(positionKey, snapshot);
      } else {
        savePosition();
      }
    }, 150);
  }

  $effect(() => {
    return () => {
      if (savePositionTimer !== undefined) {
        clearTimeout(savePositionTimer);
        savePositionTimer = undefined;
      }
      if (pendingSavedPosition) {
        saveViewState(positionKey, pendingSavedPosition);
        pendingSavedPosition = undefined;
      }
    };
  });

  function handleScroll() {
    closePeek();
    if (!controller.composer) dismiss();
    if (scrollRaf !== undefined) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = undefined;
      if (scroll && scroll.offsetWidth === paneWidth && scroll.offsetHeight === paneHeight) {
        lastScrollTop = scroll.scrollTop;
        trackPage();
        lastReadingPosition = readingPosition() ?? lastReadingPosition;
        scheduleSavePosition();
      }
    });
  }

  $effect(() => {
    const container = scroll;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      const nextWidth = container.clientWidth;
      const nextHeight = container.clientHeight;
      if (!nextWidth || !nextHeight) return;

      // Scrollbars can change the client area during zoom without resizing the pane.
      const nextPaneWidth = container.offsetWidth;
      const nextPaneHeight = container.offsetHeight;
      const resized = paneWidth > 0 && paneHeight > 0
        && (nextPaneWidth !== paneWidth || nextPaneHeight !== paneHeight);
      paneWidth = nextPaneWidth;
      paneHeight = nextPaneHeight;
      if (nextWidth === width && nextHeight === height) return;
      if (!resized) {
        width = nextWidth;
        height = nextHeight;
        lastScrollTop = container.scrollTop;
        trackPage();
        return;
      }

      // Capture the document point before fit zoom changes the page geometry.
      const top = container.getBoundingClientRect().top;
      const scrollTop = container.scrollTop;
      // A taller viewport can clamp scrollTop before the observer runs.
      const clamped = scrollTop >= container.scrollHeight - nextHeight;
      const reference = top + (clamped ? Math.max(0, lastScrollTop - scrollTop) : 0);
      const page = pageCount ? pageElement(pageAt(reference)) : undefined;
      const bounds = page?.getBoundingClientRect();
      const ratio = bounds?.height ? Math.max(0, Math.min(1, (reference - bounds.top) / bounds.height)) : 0;
      // Keep any gap or padding at the viewport edge in CSS pixels.
      const offset = bounds ? bounds.top + bounds.height * ratio - reference : 0;
      if (zoom === 'width' || zoom === 'page') {
        deferRender(120);
      }
      flushSync(() => {
        width = nextWidth;
        height = nextHeight;
        closePeek();
        if (!controller.composer) dismiss();
      });
      if (page?.isConnected) {
        const next = page.getBoundingClientRect();
        const delta = next.top + next.height * ratio - top - offset;
        if (Math.abs(delta) >= 0.5) container.scrollTop += delta;
      }
      lastScrollTop = container.scrollTop;
      trackPage();
      lastReadingPosition = readingPosition() ?? lastReadingPosition;
    });
    observer.observe(container);
    return () => observer.disconnect();
  });

  let pinchRaf: number | undefined;
  let pendingPinchZoom: number | undefined;
  let pendingPinchAnchor: ZoomAnchor | undefined;

  function clearPinch() {
    if (pinchRaf !== undefined) {
      cancelAnimationFrame(pinchRaf);
      pinchRaf = undefined;
    }
    pendingPinchZoom = undefined;
    pendingPinchAnchor = undefined;
    clearTimeout(deferredRenderTimer);
    deferredRenderTimer = undefined;
    deferredRenderPercent = null;
  }

  function deferRender(delayMs = 120, onSettle?: () => void) {
    if (deferredRenderPercent === null) deferredRenderPercent = percent;
    clearTimeout(deferredRenderTimer);
    deferredRenderTimer = setTimeout(() => {
      deferredRenderTimer = undefined;
      deferredRenderPercent = null;
      onSettle?.();
    }, delayMs);
  }

  $effect(() => {
    const container = scroll;
    if (!container) return;
    const scrollWheel = createWheelScroll(container);
    function flushPinchZoom() {
      pinchRaf = undefined;
      if (pendingPinchZoom === undefined) return;
      const next = pendingPinchZoom;
      const anchor = pendingPinchAnchor;
      pendingPinchZoom = undefined;
      pendingPinchAnchor = undefined;
      deferRender(140, () => {
        if (typeof zoom === 'number') {
          const rounded = Math.round(zoom);
          if (rounded !== zoom) changeZoom(rounded, anchor);
        }
      });
      changeZoom(next, anchor);
    }
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey && (event.deltaX || event.deltaY)) findSequence = undefined;
      scrollWheel(event);
      if (!event.ctrlKey || !pageCount) return;
      event.preventDefault();
      if (!event.deltaY) return;
      const base = pendingPinchZoom ?? percent;
      const next = zoomFromWheel(base, event.deltaY, event.deltaMode);
      if (next === base && typeof zoom === 'number' && pendingPinchZoom === undefined) return;
      const page = event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-pdf-page]')
        : null;
      pendingPinchZoom = next;
      pendingPinchAnchor = { x: event.clientX, y: event.clientY, page: page ?? pageElement(pageNumber) };
      if (pinchRaf === undefined) {
        pinchRaf = requestAnimationFrame(flushPinchZoom);
      }
    }
    function clearFindSequenceOnPointer() {
      findSequence = undefined;
    }
    function clearFindSequenceOnKey(event: KeyboardEvent) {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        findSequence = undefined;
      }
    }
    container.addEventListener('wheel', wheel, { passive: false });
    container.addEventListener('pointerdown', clearFindSequenceOnPointer);
    container.addEventListener('keydown', clearFindSequenceOnKey);
    return () => {
      if (pinchRaf !== undefined) cancelAnimationFrame(pinchRaf);
      container.removeEventListener('wheel', wheel);
      container.removeEventListener('pointerdown', clearFindSequenceOnPointer);
      container.removeEventListener('keydown', clearFindSequenceOnKey);
      clearPinch();
    };
  });

  function changeZoom(value: Zoom, anchor?: ZoomAnchor, defer = false) {
    if (defer) deferRender(120);
    else if (!anchor) clearPinch();
    const number = pageNumber;
    const container = scroll;
    const target = anchor?.page?.isConnected ? anchor.page : pageElement(number);
    const bounds = target?.getBoundingClientRect();
    const view = container?.getBoundingClientRect();
    const point = anchor ?? (view ? { x: view.left + view.width / 2, y: view.top + view.height / 3 } : undefined);
    const ratio = bounds && point && bounds.width > 0 && bounds.height > 0
      ? { x: (point.x - bounds.left) / bounds.width, y: (point.y - bounds.top) / bounds.height }
      : undefined;
    flushSync(() => {
      fitPage = number;
      zoom = value;
      dismiss();
      closePeek();
    });
    if (!target || !container || !scroll || container !== scroll || !target.isConnected || !point || !ratio) {
      scheduleSavePosition();
      return;
    }
    const next = target.getBoundingClientRect();
    container.scrollLeft += next.left + next.width * ratio.x - point.x;
    container.scrollTop += next.top + next.height * ratio.y - point.y;
    lastScrollTop = container.scrollTop;
    trackPage();
    lastReadingPosition = readingPosition() ?? lastReadingPosition;
    scheduleSavePosition();
  }

  async function goToOutline(destination: Outline[number]['dest']) {
    const loaded = pdf;
    if (!loaded || !destination) return;
    const sequence = beginJump();
    try {
      const target = typeof destination === 'string' ? await loaded.getDestination(destination) : destination;
      const reference = target?.[0];
      if (reference == null) return;
      const index = typeof reference === 'number' ? reference : await loaded.getPageIndex(reference);
      if (loaded === pdf) goTo(index + 1, { sequence });
    } catch {
      onNotify?.('Could not open the outline entry.', 'error');
    }
  }

  function boxRect(page: PDFPageProxy, bbox: NoscoBBox, angle = page.rotate) {
    const [x0, y0, x1, y1] = page.view;
    return noscoBBoxToNormalizedRect(bbox, [x0, y0, x1, y1], angle);
  }

  async function jumpToBox(bbox: NoscoBBox, sequence = beginJump()) {
    closePeek();
    const page = await loadPage(bbox.page);
    if (!page) return;
    const rect = boxRect(page, bbox);
    await tick();
    goTo(bbox.page, { sequence, animate: true, y: rotateRect(rect, rotation).y, rects: rect.width && rect.height ? [rect] : undefined });
  }

  async function jumpToSection(item: SemanticOutlineItem) {
    if (!item.page) return;
    if (item.y === undefined) {
      goTo(item.page);
      return;
    }
    const sequence = beginJump();
    const page = await loadPage(item.page);
    if (page) void jumpToBox({ page: item.page, x: page.view[0], y: item.y, width: page.view[2] - page.view[0], height: 0 }, sequence);
  }

  function rememberCallouts(page: number, targets: CalloutTarget[]) {
    untrack(() => { pageCallouts = new Map(pageCallouts).set(page, targets); });
  }

  function openSource(paper: SourceItem, page?: number) {
    const primary = paper.attachments[0];
    if (paper.id === source.id && page !== undefined) goTo(page);
    else if (primary?.path && onOpenSourceReader) {
      if (page !== undefined && primary.kind === 'pdf') {
        workbench.jumpToLocation(paper.id, { page }, { target: 'sibling' });
      } else onOpenSourceReader(paper.id);
    } else onOpenSourceInspector(paper.id);
    closePeek();
  }

  function closePeek() {
    semanticPeek?.close();
  }

  function readerAnchor(anchor: DOMRect): ReaderAnchor {
    const { left = 0, top = 0 } = root?.getBoundingClientRect() ?? {};
    return {
      left: anchor.left - left,
      right: anchor.right - left,
      top: anchor.top - top,
      bottom: anchor.bottom - top,
    };
  }

  function closeOutside(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    if (event.button === 0) selectionSequence++;
    if (event.target.closest('[data-highlight-popup]')) return;
    expandedCitations = undefined;
  }

  function startTextDrag() {
    controller.saveComment();
    dismiss();
  }

  function isSelectedPage(page: number) {
    return page >= firstSelectedPage && page <= lastSelectedPage;
  }

  function keepSelectedTextLayers() {
    const selected = scroll && pdfSelectionRange(scroll, getSelection());
    const first = Number(selected?.first.getAttribute('data-pdf-page') ?? 0);
    const last = Number(selected?.last.getAttribute('data-pdf-page') ?? 0);
    if (first === firstSelectedPage && last === lastSelectedPage) return;
    firstSelectedPage = first;
    lastSelectedPage = last;
    evictDistantPages();
  }

  function inspectSelection(event: PointerEvent) {
    if (drawMode || !(event.target instanceof Element) || !scroll?.contains(event.target) || event.button !== 0) return;
    const { clientX, clientY } = event;
    const sequence = ++selectionSequence;
    const document = pdf;
    queueMicrotask(() => {
      if (sequence !== selectionSequence || document !== pdf || controller.busy) return;
      const selection = getSelection();
      const text = selection?.toString().trim();
      if (!selection?.rangeCount || !text) {
        if (event.target instanceof Element && event.target.closest('[data-highlight]')) return;
        const page = (event.target as Element).closest<HTMLElement>('[data-pdf-page]');
        const hit = page ? Array.from(page.querySelectorAll<HTMLElement>('.hl-rect[data-highlight]')).reverse().find((node) => {
          const rect = node.getBoundingClientRect();
          return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
        }) : undefined;
        const entry = highlights.find((highlight) => highlight.id === hit?.dataset.highlight);
        if (entry && hit && isCurrentHighlight(entry)) {
          controller.show(entry, readerAnchor(hit.getBoundingClientRect()));
          return;
        }
        if (page) {
          const number = Number(page.dataset.pdfPage);
          const pageBounds = page.getBoundingClientRect();
          const localX = clientX - pageBounds.left;
          const localY = clientY - pageBounds.top;
          const pageEntries = byPage.get(number) ?? [];
          for (let i = pageEntries.length - 1; i >= 0; i--) {
            const candidate = pageEntries[i];
            if (isFreehandHighlight(candidate) && hitTestFreehandHighlight(localX, localY, candidate.anchor, rotation, pageBounds.width, pageBounds.height)) {
              controller.show(candidate, readerAnchor(new DOMRect(clientX - 6, clientY - 6, 12, 12)));
              return;
            }
          }
        }
        dismiss();
        return;
      }
      if (!scroll || !pdfSha) return;
      const geometry = pdfSelectionGeometry(scroll, selection, rotation);
      if (!geometry) return;
      const { anchor, focus } = geometry;
      const { page: number, rects } = anchor;
      const page = pages.get(number);
      const size = page ? { width: Math.max(1, page.view[2] - page.view[0]), height: Math.max(1, page.view[3] - page.view[1]) } : undefined;
      const absoluteRects = page && size ? rects.map((rect) => {
        const unrotated = rotateRect(rect, -page.rotate);
        return { ...unrotated, x: unrotated.x + page.view[0] / size.width, y: unrotated.y + page.view[1] / size.height };
      }) : undefined;
      const reconciled = reconcileSelectionText(text, activeIndex?.document, number, absoluteRects, size);
      controller.select({
        attachmentSha256: pdfSha,
        anchor,
        text: reconciled.text,
        section: reconciled.section,
      }, readerAnchor(focus));
    });
  }

  function createFreehand(page: number, strokes: FreehandStroke[], rects: HighlightRect[]) {
    if (!pdfSha) return;
    void controller.addFreehand({
      attachmentSha256: pdfSha,
      anchor: { kind: 'pdf', page, rects, strokes },
      text: '',
      color: controller.color,
    });
  }

  export function openFind() {
    return shell?.openFind() ?? false;
  }

  function resetFindMatch() {
    matchIndex = -1;
    pendingFindHit = undefined;
  }

  function setFindOpen(open: boolean) {
    findOpen = open;
    if (!open) {
      pendingFindHit = undefined;
      findSequence = undefined;
    }
  }

  function findNext(direction: number) {
    if (!matches.length) return;
    const sequence = findSequence ?? (findSequence = beginJump());
    const from = matchIndex < 0 && direction < 0 ? 0 : matchIndex;
    matchIndex = (from + direction + matches.length) % matches.length;
    const hit = matches[matchIndex];
    pendingFindHit = hit;
    void tick().then(() => {
      if (activeMatch !== hit || pendingFindHit !== hit) return;
      if (!settleMatch(hit.page)) goTo(hit.page, { sequence });
    });
  }

  function settleMatch(page: number) {
    const container = scroll;
    const match = activeMatch;
    if (match?.page !== page || match !== pendingFindHit || !container) return false;
    const rect = pageElement(page)?.querySelector('.find-hit[data-current]')?.getBoundingClientRect();
    if (!rect) return false;
    pendingFindHit = undefined;
    const top = container.scrollTop + rect.top - container.getBoundingClientRect().top - container.clientHeight * 0.3;
    scrollForPdfJump(container, { sequence: goToSequence, page, top }, jumpHistory, readingPosition);
    return true;
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || modals.isOpen() || root?.closest('[hidden]')) return;
    if (workbench.layout.focusedPane.activeId !== readerId(source.id, pdfSha ?? '')) return;
    const target = event.target as HTMLElement | null;
    if (target && target !== document.body && !root?.contains(target)) return;
    if (controller.composer) return;
    const editable = Boolean(target?.isContentEditable || target?.closest?.('input,textarea,select'));
    const isAltLeft = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowLeft';
    const isModBracketLeft = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.code === 'BracketLeft' || event.key === '[');
    if ((isAltLeft && !editable) || isModBracketLeft) {
      if (!jumpBackTarget) return;
      event.preventDefault();
      event.stopPropagation();
      jumpBack();
    }
  }

  function handleMouseUp(event: MouseEvent) {
    if (event.button !== 3 || !jumpBackTarget || modals.isOpen() || root?.closest('[hidden]')) return;
    const target = event.target;
    if (!(target instanceof Node) || !root?.contains(target)) return;
    event.preventDefault();
    jumpBack();
  }

  function closeSemanticOverlay() {
    if (semanticPeek?.isOpen()) {
      closePeek();
      return true;
    }
    if (!showCitedRefs) return false;
    expandedCitations = undefined;
    return true;
  }
</script>

<svelte:window onkeydown={handleKeydown} onpointerdown={closeOutside} onpointerup={inspectSelection} onmouseup={handleMouseUp} />
<svelte:document onselectionchange={keepSelectedTextLayers} />

<ReaderShell bind:this={shell} bind:root bind:width={readerWidth} bind:height={readerHeight}
  bind:mode bind:findOpen={() => findOpen, setFindOpen} bind:query {source} {attachment} {controller}
  {onOpenSourceInspector} {tracking}
  findStatus={indexing ? 'Indexing…' : query.trim() ? `${matchIndex + 1} / ${matches.length}` : ''}
  keepHighlightOnPointerDown={(target) => Boolean(scroll?.contains(target))}
  findCount={matches.length} onFindStep={findNext} onFindInput={resetFindMatch}
  findUnavailable={activeIndex?.isScanned && !indexing && !textPages.some((text) => text.trim()) ? 'Scanned PDF — text search unavailable' : undefined}
  focusContent={() => scroll?.focus({ preventScroll: true })}
  colorTools={drawMode} onAutoHighlight={() => { drawMode = false; }}
  options={[
    { label: 'Select whole words', icon: wholeWords ? Check : undefined, action: () => { wholeWords = !wholeWords; } },
    { label: 'Rotate clockwise', action: () => { rotation = (rotation + 90) % 360; changeZoom(zoom); } },
  ]}
  annotationLocation={(highlight) => [
    highlight.author?.name,
    highlight.anchor.kind === 'pdf' ? `p. ${labelForPage(highlight.anchor.page)}` : undefined,
    highlight.section,
  ].filter(Boolean).join(' · ')}
  onAnnotation={(highlight) => {
    if (highlight.anchor.kind === 'pdf') goTo(highlight.anchor.page, { highlightId: highlight.id, animate: true });
  }}
  citation={passageCitation}
  highlightDetails={showCitedRefs ? citationDetails : undefined}
  references={hasReferences ? referencesPanel : undefined}
  beforeEscape={closeSemanticOverlay}
  afterEscape={() => { if (!drawMode) return false; drawMode = false; return true; }}
>
  {#snippet navigation()}
    <div class="flex items-center gap-0.5 text-xs tabular-nums">
      <button
        type="button"
        class={icon}
        title={`${jumpBackLabel} (${jumpBackShortcut})`}
        aria-label={jumpBackLabel}
        disabled={!jumpBackTarget}
        onclick={jumpBack}
      ><ArrowLeft size={14} /></button>
      <form class="flex items-center gap-1" onsubmit={submitPageInput}>
        <input aria-label="Page number" title={hasCustomPageLabels ? 'Enter a page label or # followed by the PDF page number' : 'Go to page'} inputmode={hasCustomPageLabels ? 'text' : 'numeric'} class="ziegel-field-focus page-input h-6 rounded-sm border border-input text-center" bind:value={pageInput} onblur={() => { pageInput = labelForPage(pageNumber); }} disabled={!pageCount} />
        {#if hasCustomPageLabels}
          <span class="whitespace-nowrap text-muted-foreground" title="Position in PDF">({pageNumber}/{pageCount})</span>
        {:else}
          <span class="whitespace-nowrap text-muted-foreground">/ {pageCount || '–'}</span>
        {/if}
      </form>
      <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1), undefined, true)}><Minus size={14} /></button>
      <Select
        label="Zoom"
        class="h-6 w-auto shrink-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-xs tabular-nums hover:bg-accent"
        value={zoom === 'width' || zoom === 'page' ? zoom : String(displayPercent)}
        options={[
          {
            value: 'width',
            label: 'Fit width',
            triggerLabel: `${displayPercent}%`,
          },
          {
            value: 'page',
            label: 'Fit page',
            triggerLabel: `${displayPercent}%`,
          },
          ...(customZoom !== null
            ? [{ value: String(customZoom), label: `${customZoom}%` }]
            : []),
          ...zoomSteps.map((step) => ({
            value: String(step),
            label: `${step}%`,
          })),
        ]}
        onValueChange={(value) => {
          changeZoom(value === 'width' || value === 'page' ? value : Number(value));
        }}
      />
      <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1), undefined, true)}><Plus size={14} /></button>
    </div>
  {/snippet}

  {#snippet tools()}
    {#if remoteViewers.length}
      <div class="mr-1 flex items-center gap-1" aria-label="Collaborators viewing this PDF">
        {#each remoteViewers as viewer (viewer.userId)}
          <Tooltip label={`${viewer.name} · p. ${labelForPage(viewer.page)}`}>
            {#snippet trigger(props)}
              <button
                {...props}
                type="button"
                class="flex size-[18px] shrink-0 items-center justify-center rounded-full text-[9px] font-medium text-background focus-visible:ring-2 focus-visible:ring-ring/40"
                style:background={viewer.color}
                aria-label={`Jump to ${viewer.name} on page ${labelForPage(viewer.page)}`}
                onclick={() => goTo(viewer.page)}
              >
                {viewer.initials}
              </button>
            {/snippet}
          </Tooltip>
        {/each}
      </div>
    {/if}
    <button
      type="button"
      class={[icon, drawMode && 'bg-accent']}
      title="Freehand annotate"
      aria-label="Freehand annotate"
      aria-pressed={drawMode}
      onclick={() => {
        drawMode = !drawMode;
        if (drawMode) {
          controller.autoHighlight = false;
          getSelection()?.removeAllRanges();
          dismiss();
          closePeek();
        }
      }}
    ><Pencil size={14} /></button>
    {#if drawMode}
      <button
        type="button"
        class={icon}
        title={drawStyle === 'highlighter' ? 'Stroke: Highlighter (click for pen)' : 'Stroke: Pen (click for highlighter)'}
        aria-label={drawStyle === 'highlighter' ? 'Switch to pen stroke' : 'Switch to highlighter stroke'}
        onclick={() => { drawStyle = drawStyle === 'highlighter' ? 'pen' : 'highlighter'; }}
      >
        <span class="stroke-indicator" data-style={drawStyle} style:--dot={`var(--hl-${controller.color})`}></span>
      </button>
    {/if}
  {/snippet}

  {#snippet outline()}
    {@render outlineRows(documentOutline, 0)}
    {#if !documentOutline.length}{@render semanticRows(semanticOutline)}{/if}
    {#if !documentOutline.length && !semanticOutline.length}<p class="px-2 py-1 text-xs text-muted-foreground">No document outline.</p>{/if}
    {#if visuals.length}
      <details class="group/visuals mt-1 border-t pt-1">
        <summary class="flex cursor-pointer list-none items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight size={12} strokeWidth={1.75} class="shrink-0 transition-transform duration-150 group-open/visuals:rotate-90" />
          <span>Figures &amp; tables</span>
        </summary>
        {#each visuals as visual}
          {const bbox = $derived(visual.item.bboxes?.[0])}
          <div class="flex items-center rounded-sm pr-1 hover:bg-sidebar-accent/60">
            <button type="button" class="min-w-0 flex-1 px-2 py-1 text-left text-xs" onclick={(event) => bbox ? jumpToBox(bbox) : semanticPeek?.showVisual(visual, readerAnchor(event.currentTarget.getBoundingClientRect()))}>
              <span>{visualLabel(visual)}</span>
              {#if bbox}<span class="ml-1 text-2xs text-muted-foreground">p. {labelForPage(bbox.page)}</span>{/if}
              <span class="block truncate text-muted-foreground">{visual.item.caption ?? ''}</span>
            </button>
            <button type="button" class={icon} title="Peek" aria-label={`Peek at ${visualLabel(visual)}`} onclick={(event) => semanticPeek?.showVisual(visual, readerAnchor(event.currentTarget.getBoundingClientRect()))}><Image size={14} /></button>
          </div>
        {/each}
      </details>
    {/if}
  {/snippet}

  {#snippet thumbnails()}
    {#each pageNumbers as number (number)}
      {const thumb = $derived(thumbnailUrls.get(number))}
      <button type="button" class={['flex w-full flex-col items-center gap-1 rounded-sm p-2 text-xs tabular-nums hover:bg-sidebar-accent/60', number === pageNumber && 'bg-sidebar-accent']} onclick={() => goTo(number)}>
        {#if thumb}
          <img
            src={thumb.url}
            alt=""
            width={thumb.width}
            height={thumb.height}
            draggable="false"
            class="block bg-ziegel-paper shadow-paper"
          />
        {:else if defaultViewport}
          <span class="block bg-ziegel-paper shadow-paper" style:width="120px"
            style:height="{120 * defaultViewport.height / defaultViewport.width}px" {@attach (node) => observeThumbnail(node, number)}></span>
        {/if}
        <span class="max-w-full truncate" title={labelForPage(number)}>{labelForPage(number)}</span>
      </button>
    {/each}
  {/snippet}

  {#snippet highlightActions()}
    {#if citedRefs.length}
      <button type="button" class={icon} title="Cited references" aria-label="Cited references"
        aria-expanded={showCitedRefs} onclick={() => { expandedCitations = showCitedRefs ? undefined : popupHighlight; }}><BookMarked size={14} /></button>
    {/if}
  {/snippet}

  {#snippet overlay()}
    <PdfSemanticPeek bind:this={semanticPeek} {source} {attachment} index={activeIndex} {mode} width={readerWidth} height={readerHeight}
      {loadPage} {references} {openSource} {onOpenSourceReader} {onOpenSourceInspector} {onNotify}
      onJump={jumpToBox} {labelForPage} onShow={() => { selectionSequence++; dismiss(); }} />
  {/snippet}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users can scroll the PDF canvas.) -->
  <div role="region" aria-label="PDF pages" tabindex="0" class="pdf-view min-w-0 flex-1 overflow-auto bg-ziegel-canvas outline-none"
    data-page-mode={mode} data-pdf-scroll bind:this={scroll} onscroll={handleScroll}
    {@attach fromAction(selectPdfText, () => ({ wholeWords, disabled: drawMode, onDragStart: startTextDrag }))}>
    {#if loadError}
      <div class="grid h-full place-content-center justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground"><p>{loadError}</p><button type="button" class={paneButton} onclick={() => { retry++; }}>Retry</button></div>
    {:else if !defaultViewport}
      <div class="grid h-full place-content-center text-xs text-muted-foreground" role="status">Opening PDF…</div>
    {:else}
      <div class="mx-auto flex w-max min-w-full flex-col items-center gap-3 px-4 pt-4" style:padding-bottom="{Math.max(16, height * 0.32)}px">
        {#each pageNumbers as number (number)}
          {const page = $derived(pages.get(number))}
          <div class="shrink-0" data-pdf-page={number}>
            {#if page}
              <PdfPage {page} scale={percent / 100} renderScale={renderPercent / 100} {rotation} highlights={byPage.get(number)} {pulse} semanticIndex={activeIndex ?? null} retainText={isSelectedPage(number)}
                {drawMode} drawColor={controller.color} {drawStyle}
                onDrawStart={() => { startTextDrag(); closePeek(); scroll?.focus({ preventScroll: true }); }}
                onFreehandCreate={createFreehand}
                targetPulse={targetPulse?.rectsByPage.has(number) ? { rects: targetPulse.rectsByPage.get(number)!, nonce: targetPulse.nonce } : undefined}
                onTargetPulseEnd={targetPulse?.primaryPage === number ? clearTargetPulse : undefined}
                snippetTarget={pendingSnippet?.page === number ? pendingSnippet : undefined}
                onSnippetLocated={handleSnippetLocated}
                onCalloutHover={(target, anchor) => semanticPeek?.showCallout(target, readerAnchor(anchor))}
                onCalloutClick={(target, anchor) => semanticPeek?.showCallout(target, readerAnchor(anchor))}
                onCalloutLeave={() => semanticPeek?.scheduleClose()} onCalloutTargets={rememberCallouts}
                findHits={matchesByPage.get(number)}
                activeFindHit={activeMatch?.page === number ? activeMatch : undefined}
                onHighlight={(highlight, anchor) => controller.show(highlight, readerAnchor(anchor))}
                onFindRendered={() => settleMatch(number)} />
            {:else}
              {const size = $derived(placeholderSize(number))}
              <div class="pdf-page-placeholder grid shrink-0 place-content-center bg-ziegel-paper text-xs text-muted-foreground shadow-paper"
                style:width="{size.width}px"
                style:height="{size.height}px" {@attach (node) => loadNear(node, number)}>
                {#if page === null}Page unavailable{/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
</ReaderShell>

{#snippet referencesPanel()}
  <PdfReferencesPanel {source} {sources} {citationGraph} index={activeIndex} {references} {pageCallouts}
    {openSource} onGoTo={(page) => goTo(page)} {labelForPage} />
{/snippet}

{#snippet citationDetails()}
  <div class="max-h-64 divide-y overflow-auto">
    {#each citedRefs as bib}
      <div class="p-2">
        <PdfCitationCard {bib} {references} {openSource} {onOpenSourceReader} {onOpenSourceInspector} onClose={closePeek} />
      </div>
    {/each}
  </div>
{/snippet}

{#snippet semanticRows(items: SemanticOutlineItem[])}
  {#each items as item}
    {const title = $derived([item.number, item.title].filter(Boolean).join(' '))}
    {#if title}
      <button type="button" class="block w-full truncate rounded-sm py-1 pr-1 text-left text-xs hover:bg-sidebar-accent/60" style:padding-left="{8 + item.depth * 10}px" disabled={!item.page} {title} onclick={() => jumpToSection(item)}>{title}</button>
    {/if}
    {@render semanticRows(item.children)}
  {/each}
{/snippet}

{#snippet outlineRows(items: Outline, depth: number)}
  {#each items as item}
    <button type="button" class="block w-full truncate rounded-sm py-1 pr-1 text-left text-xs hover:bg-sidebar-accent/60" style:padding-left="{8 + depth * 10}px" title={item.title} onclick={() => goToOutline(item.dest)}>{item.title}</button>
    {@render outlineRows(item.items, depth + 1)}
  {/each}
{/snippet}

<style>
  .page-input { field-sizing: content; min-width: 32px; max-width: 112px; }
  .stroke-indicator { display: block; border-radius: 999px; background: var(--dot); transform: rotate(-28deg); }
  .stroke-indicator[data-style="highlighter"] { width: 12px; height: 5px; opacity: 0.6; }
  .stroke-indicator[data-style="pen"] { width: 12px; height: 2px; opacity: 0.95; }
  .pdf-view[data-page-mode="sepia"] .pdf-page-placeholder { background: #f2e8d4; }
  .pdf-view[data-page-mode="night"] { --ziegel-pdf-selection: oklch(0.85 0.03 70 / 0.25); }
  .pdf-view[data-page-mode="night"] .pdf-page-placeholder { background: oklch(0.18 0.01 55); }
</style>
