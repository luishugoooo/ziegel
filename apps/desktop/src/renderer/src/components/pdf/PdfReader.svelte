<script module lang="ts">
  // The sibling may still be loading when the source-opening callback returns.
  let citedPageRequest: { sourceId: string; page: number; expires: number } | undefined;
</script>

<script lang="ts">
  import { attachmentLabel, buildSemanticOutline, formatTableAsMarkdown, formatTableAsTypst, isFreehandHighlight, matchBibItemToSources, noscoBibItemToSourceFields, reconcileSelectionText, resolveSearchChunkBBoxes } from '@ziegel/shared';
  import type { FreehandStroke, FreehandTool, HighlightColor, HighlightRect, NoscoBBox, NoscoBibItem, NoscoFigure, NoscoFootnote, NoscoTable, SourceHighlight, ProjectCitationGraph, SemanticOutlineItem, SemanticPdfIndex, SourceItem } from '@ziegel/shared';
  import { ArrowUpRight, BookMarked, BookOpen, Check, ChevronDown, ChevronUp, CircleCheck, Copy, Ellipsis, Highlighter, Image, LayoutGrid, ListTree, LoaderCircle, MessageSquare, MessageSquarePlus, Minus, NotebookText, PanelLeft, Pencil, Plus, Quote, Redo2, Search, Trash2, Undo2, WholeWord, X } from 'lucide-svelte';
  import type { PDFDocumentProxy, PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist';
  import { flushSync, tick, untrack } from 'svelte';
  import {
    resolveEffectivePdfPageCount,
    startAutoReadTracking,
  } from '../../lib/auto-read';
  import {
    createPdfPresenceClient,
    type PdfViewerPresence,
  } from '../../lib/collab-codemirror';
  import { projectViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { formatShortcut } from '../../lib/platform';
  import { type ReaderJumpLocation, workbench } from '../../lib/stores/workbench.svelte';
  import { formatPageCitation } from '../typst/typst-markup';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Select from '../ui/Select.svelte';
  import Tooltip from '../ui/Tooltip.svelte';
  import PdfPage from './PdfPage.svelte';
  import { cachedPdfPageLabels, cachePdfPageLabels, openPdfDocument } from './pdf-document';
  import { clampZoom, colors, type FindHit, type PdfAnchoredHighlight, hitTestFreehandHighlight, normalizedRects, pdfPageLabel, resolvePdfPageInput, rotateRect, stepZoom, zoomFromWheel, zoomSteps } from './pdf-model';
  import { selectPdfText } from './pdf-text-selection';
  import { createPdfWheelScroll } from './pdf-wheel-scroll';

  import { calloutParagraphs, type CalloutTarget, findCalloutsInHighlight, matchesSnippetText, noscoBBoxToNormalizedRect, renderBBoxCropToPng, resolveBibItems, resolveFigureOrTable, resolveFootnote } from './semantic-overlay';

  interface Props {
    source: SourceItem;
    sources?: SourceItem[];
    semanticIndex?: SemanticPdfIndex | null;
    citationGraph?: ProjectCitationGraph | null;
    jumpTarget?: (ReaderJumpLocation & { nonce: number }) | null;
    onConsumeJumpTarget?: (nonce: number) => void;
    linkedNoteOpen?: boolean;
    onOpenLinkedNote: (sourceId: string, highlightId?: string) => void;
    onOpenSourceInspector: (sourceId: string) => void;
    onOpenSourceReader?: (sourceId: string) => void;
    onAddReferenceSource?: (bibItem: NoscoBibItem) => Promise<SourceItem | null>;
    onHighlightCreated?: (highlight: SourceHighlight) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let { source, sources = [], semanticIndex, citationGraph, jumpTarget, onConsumeJumpTarget, linkedNoteOpen = false, onOpenLinkedNote, onOpenSourceInspector, onOpenSourceReader, onAddReferenceSource, onHighlightCreated, onNotify }: Props = $props();

  type Outline = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>;
  type Passage = { page: number; text: string; rects: HighlightRect[]; section?: string };
  type ReaderAnchor = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
  type Popup = { anchor: ReaderAnchor; passage: Passage; highlight?: PdfAnchoredHighlight };
  type HighlightChange = { before?: SourceHighlight; after?: SourceHighlight };
  type Visual = { kind: 'Figure'; item: NoscoFigure } | { kind: 'Table'; item: NoscoTable };
  type Peek = { anchor: ReaderAnchor } & ({ bibs: NoscoBibItem[] } | { visual: Visual } | { footnote: NoscoFootnote });
  type Zoom = 'width' | 'page' | number;
  type ZoomAnchor = { x: number; y: number; page?: HTMLElement | null };
  const icon = 'reader-icon grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40';
  const paneButton = 'rounded-sm px-2 py-1 text-xs hover:bg-accent';
  let root: HTMLDivElement;
  let scroll = $state<HTMLDivElement>();
  let pdf = $state.raw<PDFDocumentProxy>();
  let pages = $state.raw<PDFPageProxy[]>([]);
  let pageLabels = $state.raw<string[] | null>(null);
  let outline = $state.raw<Outline>([]);
  let loadError = $state('');
  let retry = $state(0);
  let sourceId = $derived(source.id);
  let pdfPath = $derived(source.attachment?.kind === 'pdf' ? source.attachment.path : undefined);
  let pdfSha = $derived(source.attachment?.sha256);
  const positionKey = untrack(() => projectViewKey(workbench.snapshot!.project.meta.id, 'pdf', source.id, pdfSha ?? ''));
  let savedPosition = readViewState(positionKey);
  let positionReady = false;
  let pageNumber = $state(1);
  let pageInput = $state('1');
  let hasCustomPageLabels = $derived(pageLabels?.some((_, index) => labelForPage(index + 1) !== String(index + 1)) ?? false);
  let width = $state(0);
  let height = $state(0);
  let paneWidth = 0;
  let paneHeight = 0;
  let lastScrollTop = 0;
  let rotation = $state(0);
  let zoom = $state<Zoom>('width');
  let fitPage = $state(1);
  let pinchBasePercent = $state<number | null>(null);
  let pinchTimer: ReturnType<typeof setTimeout> | undefined;
  let viewport = $derived(pages[fitPage - 1]?.getViewport({ scale: 1, rotation: (pages[fitPage - 1].rotate + rotation) % 360 }));
  let percent = $derived(typeof zoom === 'number' ? zoom : viewport ? Math.max(10, Math.floor(100 * Math.min((width - 32) / viewport.width, zoom === 'page' ? (height - 32) / viewport.height : Infinity))) : 100);
  let renderPercent = $derived(pinchBasePercent ?? percent);
  let displayPercent = $derived(Math.round(percent));
  let customZoom = $derived(typeof zoom === 'number' && !zoomSteps.includes(displayPercent) ? displayPercent : null);
  let mode = $state<'paper' | 'sepia' | 'night'>('paper');
  let panel = $state(false);
  let tab = $state<'annotations' | 'outline' | 'pages' | 'references'>('annotations');
  let color = $state<HighlightColor>('amber');
  let autoHighlight = $state(false);
  let wholeWords = $state(true);
  let drawMode = $state(false);
  let drawStyle = $state<FreehandTool>('highlighter');
  let freehandTempSeq = 0;
  let popup = $state.raw<Popup>();
  let composer = $state(false);
  let popupWidth = $state(0);
  let popupHeight = $state(0);
  let annotation = $state('');
  let commentInput = $state<HTMLTextAreaElement>();
  let busy = $state(false);
  let undo = $state.raw<HighlightChange[]>([]);
  let redo = $state.raw<HighlightChange[]>([]);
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
  let pendingFindHit: FindHit | undefined;
  let edits = $state.raw(new Map<string, SourceHighlight | null>());
  let highlights = $derived.by(() => {
    const result = new Map(source.highlights.map((highlight) => [highlight.id, highlight]));
    for (const [id, highlight] of edits) {
      if (highlight?.sourceId === source.id) result.set(id, highlight);
      else if (highlight === null) result.delete(id);
    }
    return [...result.values()];
  });
  function isCurrentHighlight(highlight: SourceHighlight): highlight is PdfAnchoredHighlight {
    return highlight.anchor.kind === 'pdf' && highlight.attachmentSha256 === source.attachment?.sha256;
  }

  let byPage = $derived.by(() => {
    const groups = new Map<number, PdfAnchoredHighlight[]>();
    for (const highlight of highlights) {
      if (!isCurrentHighlight(highlight)) continue;
      const group = groups.get(highlight.anchor.page) ?? [];
      group.push(highlight);
      groups.set(highlight.anchor.page, group);
    }
    return new Map([...groups].sort(([a], [b]) => a - b));
  });

  let fetchedIndex = $state.raw<SemanticPdfIndex | null | undefined>(undefined);
  let activeIndex = $derived(semanticIndex !== undefined ? semanticIndex : fetchedIndex);
  let semanticOutline = $derived(!outline.length && activeIndex ? buildSemanticOutline(activeIndex.document) : []);
  let visuals = $derived<Visual[]>([
    ...(activeIndex?.document.figures ?? []).map((item) => ({ kind: 'Figure' as const, item })),
    ...(activeIndex?.document.tables ?? []).map((item) => ({ kind: 'Table' as const, item })),
  ]);
  let references = $derived(activeIndex?.document.references ?? []);
  let citedBy = $derived.by(() => {
    const citing = new Map<string, { source: SourceItem; pages: Set<number> }>();
    for (const entry of citationGraph?.citedBySource[source.id] ?? []) {
      const paper = sources.find(({ id }) => id === entry.citingSourceId);
      if (!paper) continue;
      const item = citing.get(paper.id) ?? { source: paper, pages: new Set<number>() };
      for (const context of entry.contexts) if (context.page) item.pages.add(context.page);
      citing.set(paper.id, item);
    }
    return [...citing.values()];
  });
  let referencePages = $derived.by(() => {
    const result = new Map<NoscoBibItem, Set<number>>();
    const doc = activeIndex?.document;
    if (!doc) return result;
    for (const paragraph of calloutParagraphs(doc)) {
      // Nosco locates paragraphs. A multi-page paragraph starts on its first box.
      const page = paragraph.bboxes?.[0]?.page;
      if (!page) continue;
      for (const callout of paragraph.callouts ?? []) {
        for (const bib of resolveBibItems(callout, doc)) {
          const pages = result.get(bib) ?? new Set<number>();
          pages.add(page);
          result.set(bib, pages);
        }
      }
    }
    for (const [page, targets] of pageCallouts) {
      for (const target of targets) {
        for (const bib of resolveBibItems(target.callout, doc)) {
          const pages = result.get(bib) ?? new Set<number>();
          pages.add(page);
          result.set(bib, pages);
        }
      }
    }
    return result;
  });
  let referenceTab = $state<'references' | 'citedBy'>('references');
  let referenceView = $derived(!references.length ? 'citedBy' : !citedBy.length ? 'references' : referenceTab);
  let referenceFilter = $state('');
  let expanded = $state.raw<NoscoBibItem>();
  let imported = $state.raw(new Map<NoscoBibItem, SourceItem>());
  let importing = $state.raw(new Set<NoscoBibItem>());
  let pageCallouts = $state.raw(new Map<number, CalloutTarget[]>());
  let citedRefs = $derived(popup?.highlight && activeIndex
    ? findCalloutsInHighlight(popup.highlight, activeIndex, pageCallouts.get(popup.highlight.anchor.page))
    : []);
  let showCitedRefs = $state(false);
  let peek = $state.raw<Peek>();
  let peekElement = $state<HTMLDivElement>();
  let peekHeight = $state(0);
  let peekWidth = $state(0);
  let readerWidth = $state(0);
  let readerHeight = $state(0);
  let peekTimer: ReturnType<typeof setTimeout>;
  let peekBusy = $state(false);
  let crop = $derived.by(() => {
    if (!peek || !('visual' in peek)) return;
    const bbox = peek.visual.item.bboxes?.[0];
    const page = bbox && pages[bbox.page - 1];
    if (!page || !bbox) return;
    const { item, kind } = peek.visual;
    const key = `${activeIndex?.sha256}:${kind}:${item.id ?? item.label}:${bbox.page}:${bbox.x}:${bbox.y}:${bbox.width}:${bbox.height}`;
    return renderBBoxCropToPng(page, bbox, mode, 2, key);
  });
  let targetPulse = $state.raw<{ rectsByPage: Map<number, HighlightRect[]>; primaryPage: number; nonce: number }>();
  let pendingSnippet = $state.raw<{ page: number; snippet: string; nonce: number; searchedCover?: boolean }>();
  let targetPulseSeq = 0;
  let jumpedNonce: number | undefined;
  let highlightedJumpNonce: number | undefined;
  let remoteViewers = $state<PdfViewerPresence[]>([]);
  let activePdfPresence = $state.raw<ReturnType<typeof createPdfPresenceClient>>();

  $effect(() => {
    const linkedProject = workbench.syncRemoteProjectId;
    const id = sourceId;
    remoteViewers = [];
    activePdfPresence = undefined;
    if (!linkedProject) return;
    let alive = true;
    let client: ReturnType<typeof createPdfPresenceClient> | undefined;
    let offEphemeral: (() => void) | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    void window.ziegel.sync
      ?.getAccount()
      .then((account) => {
        if (!alive || !account.user) return;
        const user = {
          id: account.user.id,
          name: account.user.name || account.user.email,
        };
        client = createPdfPresenceClient({
          user,
          onBroadcast: (payload) => {
            void window.ziegel.sync?.sendEphemeral('meta', payload).catch(() => {});
          },
        });
        activePdfPresence = client;
        client.setViewing(id, untrack(() => pageNumber));
        offEphemeral = window.ziegel.events.onSyncEphemeral?.((event) => {
          if (!alive || event.docId !== 'meta' || !client) return;
          client.applyRemote(event.payload);
          remoteViewers = client.getViewersForSource(id);
        });
        heartbeatTimer = setInterval(() => {
          if (!alive || !client) return;
          client.setViewing(id, untrack(() => pageNumber));
          remoteViewers = client.getViewersForSource(id);
        }, 15_000);
      })
      .catch(() => {});
    return () => {
      alive = false;
      clearInterval(heartbeatTimer);
      offEphemeral?.();
      client?.clear();
      if (activePdfPresence === client) activePdfPresence = undefined;
      remoteViewers = [];
    };
  });

  let isRead = $derived(workbench.isSourceRead(source));
  let effectivePdfPages = $derived(
    pages.length ? resolveEffectivePdfPageCount(pages.length, activeIndex) : 0,
  );

  $effect(() => {
    const enabled = workbench.autoMarkAsRead && workbench.canMarkSourceRead;
    const alreadyRead = isRead;
    const id = sourceId;
    const sha = pdfSha ?? '';
    const totalPages = pages.length;
    const projectId = workbench.snapshot?.project.meta.id;
    const readerKey = workbench.readUserKey;
    const scrollEl = scroll;
    void workbench.readOverrideSeq;
    if (!enabled || alreadyRead || !projectId || !readerKey || !totalPages) return;

    return startAutoReadTracking({
      kind: 'pdf',
      projectId,
      readerKey,
      sourceId: id,
      sha,
      targets: [root],
      scrollTargets: [scrollEl],
      isActive: () =>
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        workbench.focusedPane.activeId === `reader:${id}` &&
        Boolean(root && !root.closest('[hidden]') && root.offsetParent !== null),
      sample: () => {
        const currentPage = untrack(() => pageNumber);
        const effectivePages = untrack(() => effectivePdfPages) || totalPages;
        return {
          unit: currentPage,
          progress: currentPage,
          metrics: { kind: 'pdf', effectivePages },
        };
      },
      onMarkRead: () => workbench.setSourceRead(id, true, { manual: false }),
    });
  });

  $effect(() => {
    const page = pageNumber;
    const id = sourceId;
    activePdfPresence?.setViewing(id, page);
  });

  $effect(() => {
    const name =
      workbench.syncAccount?.user?.name || workbench.syncAccount?.user?.email;
    if (name) activePdfPresence?.setUserName(name);
  });

  $effect(() => {
    const latest = highlights;
    untrack(() => {
      if (!popup?.highlight || composer) return;
      const updated = latest.find((entry) => entry.id === popup?.highlight?.id);
      if (!updated || !isCurrentHighlight(updated)) dismiss();
      else if (updated !== popup.highlight) {
        popup = { ...popup, highlight: updated, passage: { ...updated, ...updated.anchor } };
      }
    });
  });

  $effect(() => {
    const id = sourceId;
    fetchedIndex = undefined;
    if (!pdfPath || semanticIndex !== undefined) return;
    let current = true;
    let receivedUpdate = false;
    const unsubscribe = window.ziegel.events.onSemanticIndexUpdated((event) => {
      if (event.sourceId !== id) return;
      receivedUpdate = true;
      fetchedIndex = event.index;
    });
    void window.ziegel.semantic.getIndex(id).then((index) => {
      if (current && !receivedUpdate) fetchedIndex = index;
    }).catch(() => {
      if (current && !receivedUpdate) fetchedIndex = null;
    });
    return () => { current = false; unsubscribe(); };
  });

  $effect(() => {
    const id = sourceId;
    const loaded = pages;
    function applyCitedPage() {
      const request = citedPageRequest;
      if (request?.sourceId !== id || !loaded.length || request.expires < Date.now()) return;
      citedPageRequest = undefined;
      void tick().then(() => {
        if (pages === loaded && sourceId === id) goTo(request.page);
      });
    }
    applyCitedPage();
    window.addEventListener('ziegel:cited-page', applyCitedPage);
    return () => window.removeEventListener('ziegel:cited-page', applyCitedPage);
  });

  $effect(() => {
    void activeIndex;
    untrack(() => {
      pageCallouts = new Map();
      imported = new Map();
      expanded = undefined;
      closePeek();
    });
  });

  $effect(() => {
    const id = sourceId;
    const path = pdfPath;
    // Annotation updates replace the source record without changing the PDF.
    const sha = pdfSha;
    void retry;
    pdf = undefined;
    pages = [];
    pageLabels = null;
    outline = [];
    textPages = [];
    matchIndex = 0;
    loadError = '';
    positionReady = false;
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
    closePeek();
    targetPulse = undefined;
    pendingSnippet = undefined;
    jumpedNonce = undefined;
    highlightedJumpNonce = undefined;
    referenceFilter = '';
    lastScrollTop = 0;
    untrack(() => { if (scroll) scroll.scrollTop = 0; });
    if (!path) return;
    let stopped = false;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      try {
        const bytes = await window.ziegel.sources.readPdf(id);
        if (stopped) return;
        if (!bytes) throw new Error('The attached PDF could not be read.');
        task = openPdfDocument(bytes);
        const document = await task.promise;
        if (stopped) return;
        const labelsPromise = document.getPageLabels().catch(() => undefined);
        const result: PDFPageProxy[] = [];
        for (let start = 1; start <= document.numPages; start += 32) {
          const batch = await Promise.all(Array.from(
            { length: Math.min(32, document.numPages - start + 1) },
            (_, index) => document.getPage(start + index),
          ));
          if (stopped) return;
          result.push(...batch);
        }
        const labels = await labelsPromise;
        if (stopped) return;
        if (sha && labels !== undefined) cachePdfPageLabels(sha, labels);
        pageLabels = labels ?? null;
        const savedFitPage = savedPosition.fitPage;
        if (typeof savedFitPage === 'number' && Number.isSafeInteger(savedFitPage)) {
          fitPage = Math.max(1, Math.min(result.length, savedFitPage));
        }
        pageInput = labelForPage(1);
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
      clearTimeout(peekTimer);
      void task?.destroy().catch(() => {});
    };
  });

  $effect(() => {
    const current = new Map(source.highlights.map((entry) => [entry.id, entry]));
    const id = source.id;
    for (const [key, value] of edits) {
      const authoritative = current.get(key);
      const synced = value && authoritative && (
        authoritative.updatedAt > value.updatedAt ||
        (authoritative.updatedAt === value.updatedAt &&
          authoritative.color === value.color && authoritative.annotation === value.annotation)
      );
      if (value === null ? !authoritative : value.sourceId !== id || synced) {
        const next = new Map(edits);
        next.delete(key);
        edits = next;
      }
    }
  });

  function extractPageText(page: PDFPageProxy) {
    return page.getTextContent().then((content) =>
      content.items.flatMap((item) => 'str' in item ? [item.str] : []).join(' '),
    ).catch(() => '');
  }

  $effect(() => {
    const target = jumpTarget;
    const loaded = pages;
    const index = activeIndex;
    if (!target || !loaded.length) return;
    if (highlightedJumpNonce === target.nonce) return;

    const requested = highlights.find(({ id }) => id === target.highlightId);
    if (requested && !isCurrentHighlight(requested)) {
      onConsumeJumpTarget?.(target.nonce);
      onNotify?.('Original attachment changed; highlight location unavailable', 'info');
      return;
    }
    const targetPage = requested?.anchor.kind === 'pdf' ? requested.anchor.page : target.page ?? 1;
    if (target.highlightId) {
      jumpedNonce = target.nonce;
      highlightedJumpNonce = target.nonce;
      pendingSnippet = undefined;
      onConsumeJumpTarget?.(target.nonce);
      void tick().then(() => {
        if (pages === loaded && highlightedJumpNonce === target.nonce) goTo(targetPage, target.highlightId, true, target.y);
      });
      return;
    }

    const resolvedBoxes = target.bboxes?.length
      ? target.bboxes
      : target.chunkIds?.length && index?.document
        ? resolveSearchChunkBBoxes(index.document, source.id, target.chunkIds)
        : [];
    if (resolvedBoxes.length) {
      const rectsByPage = new Map<number, HighlightRect[]>();
      for (const box of resolvedBoxes) {
        const page = loaded[box.page - 1];
        if (!page) continue;
        const rect = boxRect(page, box);
        if (rect.width <= 0 || rect.height <= 0) continue;
        const group = rectsByPage.get(box.page) ?? [];
        group.push(rect);
        rectsByPage.set(box.page, group);
      }
      if (rectsByPage.size) {
        const defaultPage = rectsByPage.has(targetPage)
          ? targetPage
          : rectsByPage.keys().next().value!;
        const jumpToResolved = (chosenPage: number) => {
          const rects = rectsByPage.get(chosenPage) ?? rectsByPage.get(defaultPage)!;
          jumpedNonce = target.nonce;
          highlightedJumpNonce = target.nonce;
          pendingSnippet = undefined;
          onConsumeJumpTarget?.(target.nonce);
          const top = Math.min(...rects.map((rect) => rotateRect(rect, rotation).y));
          void tick().then(() => {
            if (pages === loaded && highlightedJumpNonce === target.nonce) goTo(chosenPage, undefined, true, top, rects, rectsByPage);
          });
        };
        if (rectsByPage.size > 1 && target.snippet) {
          const snippet = target.snippet;
          const candidatePages = [...rectsByPage.keys()];
          jumpedNonce = target.nonce;
          void (async () => {
            let chosen = defaultPage;
            for (const candidate of candidatePages) {
              const text = await extractPageText(loaded[candidate - 1]);
              if (jumpTarget !== target || pages !== loaded) return;
              if (matchesSnippetText(snippet, text)) {
                chosen = candidate;
                break;
              }
            }
            if (jumpTarget !== target || pages !== loaded) return;
            jumpToResolved(chosen);
          })();
          return;
        }
        jumpToResolved(defaultPage);
        return;
      }
    }

    if (target.y !== undefined) {
      jumpedNonce = target.nonce;
      highlightedJumpNonce = target.nonce;
      pendingSnippet = undefined;
      onConsumeJumpTarget?.(target.nonce);
      void tick().then(() => {
        if (pages === loaded && highlightedJumpNonce === target.nonce) goTo(targetPage, undefined, true, target.y);
      });
      return;
    }

    if (jumpedNonce !== target.nonce) {
      jumpedNonce = target.nonce;
      void tick().then(() => {
        if (jumpTarget === target && pages === loaded && highlightedJumpNonce !== target.nonce) goTo(targetPage);
      });
    }

    if (target.chunkIds?.length && index === undefined) return;

    if (target.snippet) {
      pendingSnippet = { page: targetPage, snippet: target.snippet, nonce: target.nonce };
    } else {
      highlightedJumpNonce = target.nonce;
      onConsumeJumpTarget?.(target.nonce);
    }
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
    pendingFindHit = hit;
    if (!hit) return;
    void tick().then(() => {
      if (activeMatch !== hit || pendingFindHit !== hit) return;
      if (!settleMatch(hit.page)) goTo(hit.page);
    });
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
    const page = resolvePdfPageInput(pageInput, pageNumber, pages.length, pageLabels);
    if (page !== undefined) goTo(page);
    pageInput = labelForPage(pageNumber);
  }

  function copyPassageCitation() {
    if (popup) void writeClipboard(formatPageCitation(source.citekey, labelForPage(popup.passage.page)));
  }

  function goTo(page: number, highlightId?: string, animate = false, y?: number, rects?: HighlightRect[], rectsByPage?: Map<number, HighlightRect[]>) {
    if (!scroll || !pages.length) return;
    const number = Math.max(1, Math.min(pages.length, page));
    const element = pageElement(number);
    if (!element) return;
    const highlight = highlightId && byPage.get(number)?.find((entry) => entry.id === highlightId);
    const top = highlight
      ? Math.min(...highlight.anchor.rects.map((rect) => rotateRect(rect, rotation).y))
      : rects?.length
        ? Math.min(...rects.map((rect) => rotateRect(rect, rotation).y))
        : y !== undefined
          ? Math.max(0, Math.min(1, y))
          : 0;
    const hasTargetY = Boolean(highlight || rects?.length || y !== undefined);
    const position = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      + (highlight
        ? top * element.offsetHeight - scroll.clientHeight * 0.3
        : rects?.length
          ? top * element.offsetHeight - Math.min(scroll.clientHeight * 0.25, 160)
          : y !== undefined
            ? top * element.offsetHeight - 80
            : -16);
    const targetBounds = highlight ? highlight.anchor.rects : rects;
    let leftPosition: number | undefined;
    if (targetBounds?.length && scroll.scrollWidth > scroll.clientWidth) {
      const rotatedBounds = targetBounds.map((rect) => rotateRect(rect, rotation));
      const minX = Math.min(...rotatedBounds.map((rect) => rect.x));
      const maxX = Math.max(...rotatedBounds.map((rect) => rect.x + rect.width));
      const pageLeft = element.getBoundingClientRect().left - scroll.getBoundingClientRect().left + scroll.scrollLeft;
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
    const nearby = Math.abs(position - scroll.scrollTop) < scroll.clientHeight * 1.5;
    scroll.scrollTo({
      top: position,
      ...(leftPosition !== undefined ? { left: leftPosition } : {}),
      behavior: animate && nearby && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
    });
    pageNumber = number;
    pageInput = labelForPage(number);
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
    targetPulse = undefined;
    pulse = undefined;
    clearTimeout(pulseTimer);
    const pulseNonce = ++targetPulseSeq;
    void tick().then(() => {
      pulse = highlight ? highlight.id : undefined;
      targetPulse = pulseMap ? { rectsByPage: pulseMap, primaryPage: number, nonce: pulseNonce } : undefined;
      pulseTimer = setTimeout(() => {
        pulse = undefined;
        if (targetPulse?.nonce === pulseNonce) targetPulse = undefined;
      }, pulseMap ? 10_000 : 1450);
    });
  }

  function handleSnippetLocated(page: number, nonce: number, rects: HighlightRect[]) {
    const current = pendingSnippet;
    if (current?.nonce !== nonce || jumpTarget?.nonce !== nonce) return;
    if (rects.length) {
      pendingSnippet = undefined;
      highlightedJumpNonce = nonce;
      onConsumeJumpTarget?.(nonce);
      const top = Math.min(...rects.map((rect) => rotateRect(rect, rotation).y));
      goTo(page, undefined, true, top, rects);
      return;
    }
    if (!current.searchedCover && page === 1 && pages.length > 1) {
      const loaded = pages;
      const snippet = current.snippet;
      const limit = Math.min(loaded.length, 3);
      pendingSnippet = undefined;
      void (async () => {
        for (let candidate = 2; candidate <= limit; candidate++) {
          const text = await extractPageText(loaded[candidate - 1]);
          if (jumpTarget?.nonce !== nonce || pages !== loaded) return;
          if (matchesSnippetText(snippet, text)) {
            goTo(candidate);
            pendingSnippet = { page: candidate, snippet, nonce, searchedCover: true };
            return;
          }
        }
        if (jumpTarget?.nonce === nonce) {
          highlightedJumpNonce = nonce;
          onConsumeJumpTarget?.(nonce);
        }
      })();
      return;
    }
    pendingSnippet = undefined;
    highlightedJumpNonce = nonce;
    onConsumeJumpTarget?.(nonce);
  }

  function pageAt(reference: number) {
    let low = 1;
    let high = pages.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((pageElement(middle)?.getBoundingClientRect().top ?? Infinity) <= reference) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function trackPage() {
    if (!scroll || !pages.length) return;
    const number = pageAt(scroll.getBoundingClientRect().top + scroll.clientHeight * 0.28);
    if (pageNumber !== number) {
      pageNumber = number;
      pageInput = labelForPage(number);
    }
  }

  // Fit zoom needs the pane dimensions before the saved page has its final size.
  $effect(() => {
    const container = scroll;
    if (!container || !pages.length || !width || !height || !container.clientHeight || positionReady) return;
    untrack(() => {
      const { page, offset, left } = savedPosition;
      if (!jumpTarget && jumpedNonce === undefined && typeof page === 'number' && Number.isSafeInteger(page)) {
        const element = pageElement(Math.max(1, Math.min(pages.length, page)));
        if (element) {
          const bounds = element.getBoundingClientRect();
          const fraction = typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
          container.scrollTop += bounds.top + bounds.height * fraction
            - container.getBoundingClientRect().top - container.clientHeight * 0.28;
          if (typeof left === 'number' && Number.isFinite(left)) container.scrollLeft = left;
          lastScrollTop = container.scrollTop;
          trackPage();
        }
      }
      positionReady = true;
    });
  });

  function savePosition() {
    if (!positionReady || !scroll?.clientHeight || !pages.length) return;
    const reference = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.28;
    const page = pageAt(reference);
    const bounds = pageElement(page)?.getBoundingClientRect();
    if (!bounds?.height) return;
    saveViewState(positionKey, {
      page,
      offset: (reference - bounds.top) / bounds.height,
      left: scroll.scrollLeft,
      zoom,
      fitPage,
    });
  }

  function handleScroll() {
    if (scroll && scroll.offsetWidth === paneWidth && scroll.offsetHeight === paneHeight) {
      lastScrollTop = scroll.scrollTop;
      trackPage();
      savePosition();
    }
    closePeek();
    if (!composer) dismiss();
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
      const page = pages.length ? pageElement(pageAt(reference)) : undefined;
      const bounds = page?.getBoundingClientRect();
      const ratio = bounds?.height ? Math.max(0, Math.min(1, (reference - bounds.top) / bounds.height)) : 0;
      // Keep any gap or padding at the viewport edge in CSS pixels.
      const offset = bounds ? bounds.top + bounds.height * ratio - reference : 0;
      flushSync(() => {
        width = nextWidth;
        height = nextHeight;
        closePeek();
        if (!composer) dismiss();
      });
      if (page?.isConnected) {
        const next = page.getBoundingClientRect();
        const delta = next.top + next.height * ratio - top - offset;
        if (Math.abs(delta) >= 0.5) container.scrollTop += delta;
      }
      lastScrollTop = container.scrollTop;
      trackPage();
    });
    observer.observe(container);
    return () => observer.disconnect();
  });

  function clearPinch() {
    clearTimeout(pinchTimer);
    pinchTimer = undefined;
    pinchBasePercent = null;
  }

  $effect(() => {
    const container = scroll;
    if (!container) return;
    const scrollWheel = createPdfWheelScroll(container);
    function wheel(event: WheelEvent) {
      scrollWheel(event);
      if (!event.ctrlKey || !pages.length) return;
      event.preventDefault();
      if (!event.deltaY) return;
      const next = zoomFromWheel(percent, event.deltaY, event.deltaMode);
      if (next === percent && typeof zoom === 'number') return;
      if (pinchBasePercent === null) pinchBasePercent = percent;
      const page = event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-pdf-page]')
        : null;
      const anchor = { x: event.clientX, y: event.clientY, page: page ?? pageElement(pageNumber) };
      changeZoom(next, anchor);
      clearTimeout(pinchTimer);
      pinchTimer = setTimeout(() => {
        pinchTimer = undefined;
        pinchBasePercent = null;
        if (typeof zoom === 'number') {
          const rounded = Math.round(zoom);
          if (rounded !== zoom) changeZoom(rounded, anchor);
        }
      }, 140);
    }
    container.addEventListener('wheel', wheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', wheel);
      clearPinch();
    };
  });

  function changeZoom(value: Zoom, anchor?: ZoomAnchor) {
    if (!anchor) clearPinch();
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
      savePosition();
      return;
    }
    const next = target.getBoundingClientRect();
    container.scrollLeft += next.left + next.width * ratio.x - point.x;
    container.scrollTop += next.top + next.height * ratio.y - point.y;
    lastScrollTop = container.scrollTop;
    trackPage();
    savePosition();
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

  function boxRect(page: PDFPageProxy, bbox: NoscoBBox, angle = page.rotate) {
    const [x0, y0, x1, y1] = page.view;
    return noscoBBoxToNormalizedRect(bbox, [x0, y0, x1, y1], angle);
  }

  function jumpToBox(bbox: NoscoBBox) {
    const page = pages[bbox.page - 1];
    if (!page) return;
    const rect = boxRect(page, bbox);
    closePeek();
    goTo(bbox.page, undefined, true, rotateRect(rect, rotation).y, rect.width && rect.height ? [rect] : undefined);
  }

  function jumpToSection(item: SemanticOutlineItem) {
    if (!item.page) return;
    const page = pages[item.page - 1];
    if (item.y !== undefined && page) {
      jumpToBox({ page: item.page, x: page.view[0], y: item.y, width: page.view[2] - page.view[0], height: 0 });
    } else goTo(item.page);
  }

  function rememberCallouts(page: number, targets: CalloutTarget[]) {
    untrack(() => { pageCallouts = new Map(pageCallouts).set(page, targets); });
  }

  function matchedSource(bib: NoscoBibItem) {
    const added = imported.get(bib);
    return (added && (sources.find(({ id }) => id === added.id) ?? added)) ?? matchBibItemToSources(bib, sources);
  }

  function openSource(paper: SourceItem, page?: number) {
    if (paper.id === source.id && page !== undefined) {
      goTo(page);
    } else if (paper.attachment?.path && onOpenSourceReader) {
      if (page !== undefined && paper.attachment.kind === 'pdf') citedPageRequest = { sourceId: paper.id, page, expires: Date.now() + 30_000 };
      onOpenSourceReader(paper.id);
      if (page !== undefined) window.dispatchEvent(new Event('ziegel:cited-page'));
    } else onOpenSourceInspector(paper.id);
    closePeek();
  }

  async function addReference(bib: NoscoBibItem) {
    if (importing.has(bib) || !onAddReferenceSource) return;
    const id = source.id;
    importing = new Set(importing).add(bib);
    try {
      const added = await onAddReferenceSource(bib);
      if (added && source.id === id) imported = new Map(imported).set(bib, added);
    } catch {
      onNotify?.('Could not add the reference.', 'error');
    } finally {
      const remaining = new Set(importing);
      remaining.delete(bib);
      importing = remaining;
    }
  }

  function paperDetails(paper: Partial<SourceItem>) {
    return [paper.authors?.map(({ first, last, literal }) => literal || [first, last].filter(Boolean).join(' ')).join(', '),
      paper.year, paper.venue].filter(Boolean).join(' · ');
  }

  function matchesFilter(paper: Partial<SourceItem>, raw = '') {
    return `${paper.title} ${paperDetails(paper)} ${raw}`.toLowerCase().includes(referenceFilter.trim().toLowerCase());
  }

  function visualLabel({ kind, item }: Visual) {
    return item.label ? (/^\D/u.test(item.label) ? item.label : `${kind} ${item.label}`) : item.header || kind;
  }

  function cancelPeekClose() {
    clearTimeout(peekTimer);
  }

  function closePeek() {
    cancelPeekClose();
    peek = undefined;
  }

  function schedulePeekClose() {
    cancelPeekClose();
    peekTimer = setTimeout(closePeek, 180);
  }

  function readerAnchor(anchor: DOMRect): ReaderAnchor {
    const { left, top } = root.getBoundingClientRect();
    return {
      left: anchor.left - left,
      right: anchor.right - left,
      top: anchor.top - top,
      bottom: anchor.bottom - top,
    };
  }

  function clampOverlay(position: number, available: number, size: number) {
    return Math.max(8, Math.min(position, available - size - 8));
  }

  function openVisual(visual: Visual, anchor: DOMRect) {
    cancelPeekClose();
    dismiss();
    peek = { visual, anchor: readerAnchor(anchor) };
  }

  function openCallout(target: CalloutTarget, anchor: DOMRect) {
    const doc = activeIndex?.document;
    if (!doc) return;
    const bibs = resolveBibItems(target.callout, doc);
    const visual = resolveFigureOrTable(target.callout, doc);
    const footnote = !bibs.length && !visual ? resolveFootnote(target.callout, doc) : undefined;
    if (!bibs.length && !visual && !footnote) return;
    clearTimeout(selectTimer);
    if (bibs.length) {
      cancelPeekClose();
      dismiss();
      peek = { bibs, anchor: readerAnchor(anchor) };
    } else if (visual) openVisual(visual, anchor);
    else if (footnote) {
      cancelPeekClose();
      dismiss();
      peek = { footnote, anchor: readerAnchor(anchor) };
    }
  }

  async function captureVisual(visual: Visual, image: Awaited<ReturnType<typeof renderBBoxCropToPng>>, clip: boolean) {
    const bbox = visual.item.bboxes?.[0];
    if (!bbox || peekBusy) return;
    peekBusy = true;
    try {
      if (clip) {
        await window.ziegel.semantic.clipFigure({ sourceId: source.id, pngBase64: image.base64,
          page: bbox.page, label: visualLabel(visual), caption: visual.item.caption });
      } else {
        const blob = new Blob([Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0))], { type: 'image/png' });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      }
      onNotify?.(clip ? 'Clipped figure to note' : 'Copied image', 'success');
    } catch {
      onNotify?.(clip ? 'Could not clip to the note.' : 'Could not copy the image.', 'error');
    } finally {
      peekBusy = false;
    }
  }

  function closeOutside(event: PointerEvent) {
    if (!(event.target instanceof Node)) return;
    if (event.button === 0 && scroll?.contains(event.target)) clearTimeout(selectTimer);
    if (peek && !peekElement?.contains(event.target)) closePeek();
    const inPopup =
      event.target instanceof Element &&
      Boolean(event.target.closest('[data-highlight-popup]'));
    if (showCitedRefs && !inPopup) {
      showCitedRefs = false;
    }
    if (popup && !inPopup && !scroll?.contains(event.target)) {
      if (composer) saveComment();
      dismiss();
    }
  }

  function dismiss() {
    popup = undefined;
    composer = false;
    showCitedRefs = false;
  }

  function startTextDrag() {
    if (composer) saveComment();
    dismiss();
  }

  function openHighlight(highlight: PdfAnchoredHighlight, anchor: ReaderAnchor) {
    if (highlight.id.startsWith('__freehand_')) return;
    getSelection()?.removeAllRanges();
    composer = false;
    showCitedRefs = false;
    popup = { passage: { ...highlight, ...highlight.anchor }, highlight, anchor };
  }

  function inspectSelection(event: PointerEvent) {
    if (drawMode || !(event.target instanceof Element) || !scroll?.contains(event.target) || event.button !== 0) return;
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
        const hit = page ? Array.from(page.querySelectorAll<HTMLElement>('.hl-rect[data-highlight]')).reverse().find((node) => {
          const rect = node.getBoundingClientRect();
          return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
        }) : undefined;
        const entry = highlights.find((highlight) => highlight.id === hit?.dataset.highlight);
        if (entry && hit && isCurrentHighlight(entry)) {
          openHighlight(entry, readerAnchor(hit.getBoundingClientRect()));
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
              openHighlight(candidate, readerAnchor(new DOMRect(clientX - 6, clientY - 6, 12, 12)));
              return;
            }
          }
        }
        dismiss();
        return;
      }
      if (!startPage || startPage !== endPage || !scroll?.contains(startPage)) return;
      const range = selection.getRangeAt(0);
      const clientRects = range.getClientRects();
      const rects = normalizedRects(clientRects, startPage.getBoundingClientRect()).map((rect) => rotateRect(rect, -rotation));
      const forward = selection.anchorNode === range.startContainer && selection.anchorOffset === range.startOffset;
      const visibleRects = Array.from(clientRects).filter((rect) => rect.width > 0 && rect.height > 0);
      const anchor = forward ? visibleRects.at(-1) : visibleRects[0];
      if (!rects.length || !anchor) return;
      composer = false;
      const number = Number(startPage.dataset.pdfPage);
      const page = pages[number - 1];
      const size = page && { width: Math.max(1, page.view[2] - page.view[0]), height: Math.max(1, page.view[3] - page.view[1]) };
      const absoluteRects = page && size ? rects.map((rect) => {
        const unrotated = rotateRect(rect, -page.rotate);
        return { ...unrotated, x: unrotated.x + page.view[0] / size.width, y: unrotated.y + page.view[1] / size.height };
      }) : undefined;
      const reconciled = reconcileSelectionText(text, activeIndex?.document, number, absoluteRects, size);
      popup = { anchor: readerAnchor(anchor), passage: { page: number, text: reconciled.text, rects, section: reconciled.section } };
      if (autoHighlight) void saveHighlight(color);
    }, 80);
  }

  function recordHighlightChange(change: HighlightChange) {
    undo = [...undo, change];
    redo = [];
  }

  async function createFreehand(page: number, strokes: FreehandStroke[], rects: HighlightRect[]) {
    const id = source.id;
    const attachmentSha256 = source.attachment?.sha256;
    if (!attachmentSha256) return;
    const anchor = { kind: 'pdf' as const, page, rects, strokes };
    const selectedColor = color;
    const tempId = `__freehand_${++freehandTempSeq}`;
    const timestamp = new Date().toISOString();
    const optimistic: SourceHighlight = {
      id: tempId,
      sourceId: id,
      attachmentSha256,
      anchor,
      text: '',
      color: selectedColor,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    edits = new Map(edits).set(tempId, optimistic);
    workbench.pinOpenTab({ kind: 'reader', sourceId: id });
    try {
      const created = await window.ziegel.highlights.add(id, {
        attachmentSha256,
        anchor,
        text: '',
        color: selectedColor,
      });
      if (source.id !== id) return;
      const next = new Map(edits);
      next.delete(tempId);
      next.set(created.id, created);
      edits = next;
      recordHighlightChange({ after: created });
      onHighlightCreated?.(created);
    } catch {
      const next = new Map(edits);
      next.delete(tempId);
      edits = next;
      onNotify?.('Could not save the annotation.', 'error');
    }
  }

  async function replayHighlight(direction: 'undo' | 'redo') {
    const history = direction === 'undo' ? undo : redo;
    const change = history.at(-1);
    if (busy || composer || !change) return;
    const [from, to] = direction === 'undo'
      ? [change.after, change.before]
      : [change.before, change.after];
    const id = source.id;
    busy = true;
    workbench.pinOpenTab({ kind: 'reader', sourceId: id });
    clearTimeout(selectTimer);
    getSelection()?.removeAllRanges();
    dismiss();
    scroll?.focus({ preventScroll: true });
    try {
      if (to) {
        const { id: highlightId, createdAt, attachmentSha256, anchor, text, section, color, annotation, author } = to;
        const restored = from
          ? await window.ziegel.highlights.update(id, highlightId, { color, annotation })
          : await window.ziegel.highlights.add(
              id,
              { attachmentSha256, anchor, text, section, color, annotation, ...(author ? { author } : {}) },
              { id: highlightId, createdAt },
            );
        if (source.id !== id) return;
        edits = new Map(edits).set(highlightId, restored);
      } else if (from) {
        await window.ziegel.highlights.delete(id, from.id);
        if (source.id !== id) return;
        edits = new Map(edits).set(from.id, null);
      }
      if (direction === 'undo') {
        undo = undo.slice(0, -1);
        redo = [...redo, change];
      } else {
        redo = redo.slice(0, -1);
        undo = [...undo, change];
      }
    } catch {
      onNotify?.(`Could not ${direction} the highlight change.`, 'error');
    } finally {
      busy = false;
    }
  }

  async function saveHighlight(selected: HighlightColor, comment?: string) {
    const current = popup;
    if (!current || busy) return;
    const id = source.id;
    const before = current.highlight;
    const attachmentSha256 = source.attachment?.sha256;
    if (!attachmentSha256) return;
    const { page, rects, text, section } = current.passage;
    if (comment === undefined) color = selected;
    if (before && before.color === selected && (comment === undefined || before.annotation === comment)) {
      return;
    }
    busy = true;
    workbench.pinOpenTab({ kind: 'reader', sourceId: id });
    const changes = { color: selected, ...(comment !== undefined ? { annotation: comment } : {}) };
    try {
      const highlight = before
        ? await window.ziegel.highlights.update(id, before.id, changes)
        : await window.ziegel.highlights.add(id, { attachmentSha256, anchor: { kind: 'pdf', page, rects }, text, section, ...changes });
      if (source.id !== id) return;
      edits = new Map(edits).set(highlight.id, highlight);
      recordHighlightChange({ before, after: highlight });
      if (popup === current && isCurrentHighlight(highlight)) {
        const focused = document.activeElement;
        if (focused === document.body || focused?.closest('[data-highlight-popup]')) {
          scroll?.focus({ preventScroll: true });
        }
        openHighlight(highlight, current.anchor);
      }
      if (!before) onHighlightCreated?.(highlight);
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
    workbench.pinOpenTab({ kind: 'reader', sourceId: highlight.sourceId });
    try {
      await window.ziegel.highlights.delete(highlight.sourceId, highlight.id);
      if (source.id !== highlight.sourceId) return;
      edits = new Map(edits).set(highlight.id, null);
      recordHighlightChange({ before: highlight });
      if (popup === current) {
        scroll?.focus({ preventScroll: true });
        dismiss();
      }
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
    if (busy || !popup) return;
    annotation = popup.highlight?.annotation ?? '';
    composer = true;
    void tick().then(() => commentInput?.focus());
  }

  function saveComment() {
    if (!composer || busy || !popup) return;
    const trimmed = annotation.trim();
    if (!popup.highlight && !trimmed) {
      composer = false;
      return;
    }
    if (
      popup.highlight &&
      trimmed === (popup.highlight.annotation ?? '').trim()
    ) {
      composer = false;
      return;
    }
    void saveHighlight(popup.highlight?.color ?? color, trimmed);
  }

  function toggleFind(open = !findOpen) {
    findOpen = open;
    if (open) void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
    else scroll?.focus({ preventScroll: true });
  }

  export function openFind() {
    toggleFind(true);
    return true;
  }

  function findNext(direction: number) {
    if (matches.length) matchIndex = (matchIndex + direction + matches.length) % matches.length;
  }

  function settleMatch(page: number) {
    const container = scroll;
    const match = activeMatch;
    if (match?.page !== page || match !== pendingFindHit || !container) return false;
    const rect = pageElement(page)?.querySelector('.find-hit')?.getBoundingClientRect();
    if (!rect) return false;
    pendingFindHit = undefined;
    container.scrollTop += rect.top - container.getBoundingClientRect().top - container.clientHeight * 0.3;
    return true;
  }

  function keydown(event: KeyboardEvent) {
    if (!(event.target instanceof Node) || !root?.contains(event.target)) {
      if (event.target !== document.body || (!popup && !peek && !drawMode && !(event.key === 'Escape' && findOpen))) return;
    }
    const target = event.target;
    if (
      (event.ctrlKey || event.metaKey) && !event.altKey && !event.defaultPrevented &&
      target instanceof HTMLElement && root?.contains(target) && !target.isContentEditable &&
      !target.closest('input, textarea, select') && !composer
    ) {
      const key = event.key.toLowerCase();
      const direction = key === 'z' ? (event.shiftKey ? 'redo' : 'undo')
        : key === 'y' && event.ctrlKey && !event.shiftKey ? 'redo'
        : undefined;
      if (direction && (direction === 'undo' ? undo : redo).length) {
        event.preventDefault();
        event.stopPropagation();
        void replayHighlight(direction);
        return;
      }
    }
    if (event.key === 'Escape') {
      if (peek) closePeek();
      else if (showCitedRefs) showCitedRefs = false;
      else if (popup) {
        if (composer) composer = false;
        else {
          getSelection()?.removeAllRanges();
          dismiss();
        }
      } else if (findOpen) toggleFind(false);
      else if (drawMode) drawMode = false;
      return;
    }
    if (composer || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
    const selected = colors[Number(event.key) - 1];
    if (popup) {
      if (selected) {
        event.preventDefault();
        void saveHighlight(selected);
      } else if (event.key.toLowerCase() === 'c') {
        event.preventDefault();
        editComment();
      }
    } else if (drawMode && selected) {
      event.preventDefault();
      color = selected;
    }
  }
</script>

<svelte:window onpointerdown={closeOutside} onpointerup={inspectSelection} onkeydown={keydown} />

<div class="reader relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background" bind:this={root} bind:clientWidth={readerWidth} bind:clientHeight={readerHeight}>
    <div class="pdf-tools chrome flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5 border-b px-1.5 py-0.5">
      <button type="button" class={icon} title="Side panel" aria-label="Side panel" aria-pressed={panel} class:bg-accent={panel} onclick={() => { panel = !panel; }}><PanelLeft size={14} /></button>
      <div class="flex items-center gap-0.5 text-xs tabular-nums">
        <form class="flex items-center gap-1" onsubmit={submitPageInput}>
          <input aria-label="Page number" title={hasCustomPageLabels ? 'Enter a page label or # followed by the PDF page number' : 'Go to page'} inputmode={hasCustomPageLabels ? 'text' : 'numeric'} class="ziegel-field-focus page-input h-6 rounded-sm border border-input text-center" bind:value={pageInput} onblur={() => { pageInput = labelForPage(pageNumber); }} disabled={!pages.length} />
          {#if hasCustomPageLabels}
            <span class="whitespace-nowrap text-muted-foreground" title="Position in PDF">({pageNumber}/{pages.length})</span>
          {:else}
            <span class="whitespace-nowrap text-muted-foreground">/ {pages.length || '–'}</span>
          {/if}
        </form>
        <button type="button" class={icon} title="Zoom out" aria-label="Zoom out" onclick={() => changeZoom(stepZoom(percent, -1))}><Minus size={14} /></button>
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
        <button type="button" class={icon} title="Zoom in" aria-label="Zoom in" onclick={() => changeZoom(stepZoom(percent, 1))}><Plus size={14} /></button>
      </div>
      <div class="flex items-center gap-0.5">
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
        {#each colors as swatch, index (swatch)}
          <button type="button" class="swatch-button grid size-5 place-items-center rounded-sm hover:bg-accent" title={`${swatch} (${index + 1})`} aria-label={`Select ${swatch}`} aria-pressed={color === swatch} onclick={() => { color = swatch; }}>
            <span class="swatch size-3" data-active={color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
          </button>
        {/each}
        <button type="button" class={icon} title="Select whole words" aria-label="Select whole words" aria-pressed={wholeWords} class:bg-accent={wholeWords} onclick={() => { wholeWords = !wholeWords; }}><WholeWord size={14} /></button>
        <button type="button" class={icon} title="Highlight on select" aria-label="Highlight on select" aria-pressed={autoHighlight} class:bg-accent={autoHighlight} onclick={() => { autoHighlight = !autoHighlight; if (autoHighlight) drawMode = false; }}><Highlighter size={14} /></button>
        <button
          type="button"
          class={icon}
          title="Freehand annotate"
          aria-label="Freehand annotate"
          aria-pressed={drawMode}
          class:bg-accent={drawMode}
          onclick={() => {
            drawMode = !drawMode;
            if (drawMode) {
              autoHighlight = false;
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
            <span class="stroke-indicator" data-style={drawStyle} style:--dot={`var(--hl-${color})`}></span>
          </button>
        {/if}
        <button type="button" class="{icon} disabled:opacity-40" title={`Undo highlight change (${formatShortcut('Z')})`} aria-label="Undo highlight change" disabled={busy || !undo.length} onclick={() => replayHighlight('undo')}><Undo2 size={14} /></button>
        <button type="button" class="{icon} disabled:opacity-40" title={`Redo highlight change (${formatShortcut('Shift', 'Z')})`} aria-label="Redo highlight change" disabled={busy || !redo.length} onclick={() => replayHighlight('redo')}><Redo2 size={14} /></button>
        <button type="button" class={icon} title={`Find (${formatShortcut('F')})`} aria-label="Find" aria-pressed={findOpen} class:bg-accent={findOpen} onclick={() => toggleFind()}><Search size={14} /></button>
        <button type="button" class={icon} title="Linked note" aria-label="Linked note" aria-pressed={linkedNoteOpen} class:bg-accent={linkedNoteOpen} onclick={() => onOpenLinkedNote(source.id)}><NotebookText size={14} /></button>
        {#if workbench.canMarkSourceRead}
          <button
            type="button"
            class={icon}
            title={isRead ? 'Marked as read — click to mark as unread' : 'Mark as read'}
            aria-label={isRead ? 'Mark as unread' : 'Mark as read'}
            aria-pressed={isRead}
            class:bg-accent={isRead}
            class:text-ziegel-success={isRead}
            onclick={() => void workbench.setSourceRead(source.id, !isRead)}
          ><CircleCheck size={14} /></button>
        {/if}
        <DropdownMenu
          label="Reader options"
          title="Reader options"
          align="end"
          class="reader-icon"
          items={[
            { label: 'Paper', icon: mode === 'paper' ? Check : undefined, action: () => { mode = 'paper'; } },
            { label: 'Sepia', icon: mode === 'sepia' ? Check : undefined, action: () => { mode = 'sepia'; } },
            { label: 'Night', icon: mode === 'night' ? Check : undefined, action: () => { mode = 'night'; } },
            { separator: true },
            { label: 'Rotate clockwise', action: () => { rotation = (rotation + 90) % 360; changeZoom(zoom); } },
            {
              label: 'Open externally',
              action: () => {
                void window.ziegel.sources.openAttachmentExternal(source.id).catch(() => {
                  onNotify?.('Could not open the PDF externally.', 'error');
                });
              },
            },
            {
              label: 'Reveal in folder',
              action: () => {
                void window.ziegel.sources.revealAttachment(source.id).catch(() => {
                  onNotify?.('Could not reveal the PDF in folder.', 'error');
                });
              },
            },
            { label: 'Edit metadata', action: () => onOpenSourceInspector(source.id) },
          ]}
        >
          {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
        </DropdownMenu>
      </div>
    </div>

    {#if findOpen}
      {#if activeIndex?.isScanned && !textPages.some((text) => text.trim())}
        <div class="flex min-h-8 shrink-0 items-center justify-between border-b px-2 text-xs text-muted-foreground">
          <span>Scanned PDF — text search unavailable</span>
          <button type="button" class={icon} aria-label="Close find" onclick={() => toggleFind(false)}><X size={14} /></button>
        </div>
      {:else}
      <form class="flex h-8 shrink-0 items-center gap-1 border-b px-2" onsubmit={(event) => { event.preventDefault(); findNext(1); }}>
        <input class="ziegel-field-focus h-6 w-56 min-w-0 rounded-sm border border-input px-2 text-xs" aria-label="Find in PDF" placeholder="Find in PDF" bind:this={findInput} bind:value={query} oninput={() => { matchIndex = 0; }} onkeydown={(event) => { if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); findNext(-1); } }} />
        <span class="whitespace-nowrap px-1 text-2xs tabular-nums text-muted-foreground" aria-live="polite">{indexing ? 'Indexing…' : `${matches.length ? matchIndex + 1 : 0} / ${matches.length}`}</span>
        <button type="button" class={icon} aria-label="Previous match" title="Previous match" onclick={() => findNext(-1)}><ChevronUp size={14} /></button>
        <button type="submit" class={icon} aria-label="Next match" title="Next match"><ChevronDown size={14} /></button>
        <button type="button" class={icon} aria-label="Close find" title="Close find" onclick={() => toggleFind(false)}><X size={14} /></button>
      </form>
      {/if}
    {/if}

    <div class="flex min-h-0 flex-1">
      {#if panel}
        <aside class="flex w-56 max-w-[45%] shrink-0 flex-col border-r bg-sidebar" aria-label="PDF side panel">
          <div class="flex h-7 shrink-0 justify-center border-b">
            <button type="button" class={icon} aria-label="Annotations" title="Annotations" aria-pressed={tab === 'annotations'} class:bg-accent={tab === 'annotations'} onclick={() => { tab = 'annotations'; }}><Highlighter size={14} /></button>
            <button type="button" class={icon} aria-label="Outline" title="Outline" aria-pressed={tab === 'outline'} class:bg-accent={tab === 'outline'} onclick={() => { tab = 'outline'; }}><ListTree size={14} /></button>
            <button type="button" class={icon} aria-label="Page thumbnails" title="Page thumbnails" aria-pressed={tab === 'pages'} class:bg-accent={tab === 'pages'} onclick={() => { tab = 'pages'; }}><LayoutGrid size={14} /></button>
            {#if references.length || citedBy.length}
              <button type="button" class={icon} aria-label="References and cited by" title="References and cited by" aria-pressed={tab === 'references'} class:bg-accent={tab === 'references'} onclick={() => { tab = 'references'; }}><BookOpen size={14} /></button>
            {/if}
          </div>
          <div class="min-h-0 flex-1 overflow-auto p-1" data-pdf-scroll>
            {#if tab === 'annotations'}
              {#each byPage as [page, entries] (page)}
                <div class="mb-1">
                  {#each entries as highlight (highlight.id)}
                    {@const freehand = isFreehandHighlight(highlight)}
                    <button type="button" class="flex w-full gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-sidebar-accent/60" onclick={() => goTo(page, highlight.id, true)}>
                      <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${highlight.color})`}></span>
                      <span class="min-w-0 flex-1">
                        {#if freehand}
                          {#if highlight.annotation}
                            <span class="line-clamp-2 text-xs">{highlight.annotation}</span>
                          {:else}
                            <span class="line-clamp-1 text-xs text-muted-foreground">{highlight.anchor.strokes?.[0]?.style === 'pen' ? 'Freehand drawing' : 'Freehand highlight'}</span>
                          {/if}
                        {:else}
                          <span class="line-clamp-2 text-xs">{highlight.text}</span>
                          {#if highlight.annotation}<span class="line-clamp-2 text-xs text-muted-foreground">{highlight.annotation}</span>{/if}
                        {/if}
                      </span>
                      <span class="max-w-[45%] shrink-0 truncate text-2xs tabular-nums text-muted-foreground" title={[highlight.author?.name, highlight.section].filter(Boolean).join(' · ')}>{highlight.author?.name ? `${highlight.author.name} · ` : ''}p. {labelForPage(page)}{highlight.section ? ` · ${highlight.section}` : ''}</span>
                    </button>
                  {/each}
                </div>
              {/each}
              {#each highlights.filter((highlight) => !isCurrentHighlight(highlight)) as highlight (highlight.id)}
                <div class="px-2 py-1 text-xs text-muted-foreground">
                  <div class="line-clamp-2">{highlight.text || highlight.annotation || 'Freehand annotation'}</div>
                  <div class="text-2xs">Original attachment changed</div>
                </div>
              {/each}
              {#if !highlights.length}<p class="px-2 py-1 text-xs text-muted-foreground">No annotations yet.</p>{/if}
            {:else if tab === 'outline'}
              {@render outlineRows(outline, 0)}
              {#if !outline.length}{@render semanticRows(semanticOutline)}{/if}
              {#if !outline.length && !semanticOutline.length}<p class="px-2 py-1 text-xs text-muted-foreground">No document outline.</p>{/if}
              {#if visuals.length}
                <details class="mt-1 border-t pt-1">
                  <summary class="cursor-pointer px-2 py-1 text-xs font-medium">Figures &amp; tables</summary>
                  {#each visuals as visual}
                    {@const bbox = visual.item.bboxes?.[0]}
                    <div class="flex items-center rounded-sm hover:bg-sidebar-accent/60">
                      <button type="button" class="min-w-0 flex-1 px-2 py-1 text-left text-xs" onclick={(event) => bbox ? jumpToBox(bbox) : openVisual(visual, event.currentTarget.getBoundingClientRect())}>
                        <span>{visualLabel(visual)}</span>
                        {#if bbox}<span class="ml-1 text-2xs text-muted-foreground">p. {labelForPage(bbox.page)}</span>{/if}
                        <span class="block truncate text-muted-foreground">{visual.item.caption ?? ''}</span>
                      </button>
                      <button type="button" class={icon} title="Peek" aria-label={`Peek at ${visualLabel(visual)}`} onclick={(event) => openVisual(visual, event.currentTarget.getBoundingClientRect())}><Image size={14} /></button>
                    </div>
                  {/each}
                </details>
              {/if}
            {:else if tab === 'references' && (references.length || citedBy.length)}
              <div class="flex justify-center gap-0.5 rounded-sm bg-muted p-0.5">
                <button type="button" class={paneButton} class:bg-background={referenceView === 'references'} aria-pressed={referenceView === 'references'} disabled={!references.length} onclick={() => { referenceTab = 'references'; }}>References ({references.length})</button>
                <button type="button" class={paneButton} class:bg-background={referenceView === 'citedBy'} aria-pressed={referenceView === 'citedBy'} disabled={!citedBy.length} onclick={() => { referenceTab = 'citedBy'; }}>Cited by ({citedBy.length})</button>
              </div>
              <input type="search" class="ziegel-field-focus my-1 h-6 w-full rounded-sm border border-input px-2 text-xs" aria-label="Filter references" placeholder="Filter references…" bind:value={referenceFilter} />
              {#if referenceView === 'references'}
                {#each references.filter((bib) => matchesFilter(noscoBibItemToSourceFields(bib, bib.raw_citation ?? ''), bib.raw_citation)) as bib}
                  {@const paper = noscoBibItemToSourceFields(bib, bib.raw_citation || bib.label || 'Reference')}
                  {@const matched = matchedSource(bib)}
                  <div class="group rounded-sm hover:bg-sidebar-accent/60 focus-within:bg-sidebar-accent/60">
                    <div class="flex items-center">
                      <button type="button" class="min-w-0 flex-1 px-2 py-1 text-left text-xs" aria-expanded={expanded === bib} onclick={() => { expanded = expanded === bib ? undefined : bib; }}>
                        <span class="block truncate" title={paper.title}>{paper.title}</span>
                        <span class="block truncate text-2xs text-muted-foreground">{paperDetails(paper)}</span>
                      </button>
                      {#if matched || onAddReferenceSource}
                        <button type="button" class="{icon} opacity-0 group-hover:opacity-100 focus-visible:opacity-100" disabled={importing.has(bib)} title={matched ? 'Open source' : 'Add to project'} aria-label={matched ? 'Open source' : 'Add to project'} onclick={() => matched ? openSource(matched) : void addReference(bib)}>
                          {#if matched}<ArrowUpRight size={14} />{:else if importing.has(bib)}<LoaderCircle size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
                        </button>
                      {/if}
                    </div>
                    {#if expanded === bib}
                      {@const citedPages = [...(referencePages.get(bib) ?? [])].sort((a, b) => a - b)}
                      <div class="px-2 pb-1 text-2xs text-muted-foreground">
                        {#if citedPages.length}
                          Cited on
                          {#each citedPages as page}<button type="button" class="mr-1 text-ziegel-link hover:underline" onclick={() => goTo(page)}>p. {labelForPage(page)}</button>{/each}
                        {:else}
                          No citation pages available.
                        {/if}
                      </div>
                    {/if}
                  </div>
                {:else}
                  <p class="px-2 py-1 text-xs text-muted-foreground">No matching references.</p>
                {/each}
              {:else}
                {#each citedBy.filter(({ source }) => matchesFilter(source)) as citing (citing.source.id)}
                  <div class="rounded-sm px-2 py-1 text-xs hover:bg-sidebar-accent/60">
                    <button type="button" class="block w-full truncate text-left" title={citing.source.title} onclick={() => openSource(citing.source)}>{citing.source.title}</button>
                    <p class="truncate text-2xs text-muted-foreground">{paperDetails(citing.source)}</p>
                    {#each [...citing.pages].sort((a, b) => a - b) as page}
                      <button type="button" class="mr-1 text-2xs text-ziegel-link hover:underline" onclick={() => openSource(citing.source, page)}>p. {pdfPageLabel(page, cachedPdfPageLabels(citing.source.attachment?.sha256))}</button>
                    {/each}
                  </div>
                {:else}
                  <p class="px-2 py-1 text-xs text-muted-foreground">No matching sources.</p>
                {/each}
              {/if}
            {:else}
              {#each pages as page (page.pageNumber)}
                <button type="button" class="flex w-full flex-col items-center gap-1 rounded-sm p-2 text-xs tabular-nums hover:bg-sidebar-accent/60" class:bg-sidebar-accent={page.pageNumber === pageNumber} onclick={() => goTo(page.pageNumber)}>
                  <PdfPage {page} scale={75 / page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 }).width} {rotation} thumbnail />
                  <span class="max-w-full truncate" title={labelForPage(page.pageNumber)}>{labelForPage(page.pageNumber)}</span>
                </button>
              {/each}
            {/if}
          </div>
        </aside>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users can scroll the PDF canvas.) -->
      <div role="region" aria-label="PDF pages" tabindex="0" class="pdf-view min-w-0 flex-1 overflow-auto [overflow-anchor:none] bg-ziegel-canvas outline-none" data-page-mode={mode} data-pdf-scroll bind:this={scroll} onscroll={handleScroll} use:selectPdfText={{ wholeWords, disabled: drawMode, onDragStart: startTextDrag }}>
        {#if loadError}
          <div class="grid h-full place-content-center justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground"><p>{loadError}</p><button type="button" class={paneButton} onclick={() => { retry++; }}>Retry</button></div>
        {:else if !pages.length}
          <div class="grid h-full place-content-center text-xs text-muted-foreground" role="status">Opening PDF…</div>
        {:else}
          <div class="mx-auto flex w-max min-w-full flex-col items-center gap-3 px-4 pt-4" style:padding-bottom="{Math.max(16, height * 0.32)}px">
            {#each pages as page (page.pageNumber)}
              <PdfPage {page} scale={percent / 100} renderScale={renderPercent / 100} {rotation} highlights={byPage.get(page.pageNumber)} {pulse} semanticIndex={activeIndex ?? null}
                {drawMode} drawColor={color} {drawStyle}
                onDrawStart={() => { if (composer) saveComment(); dismiss(); closePeek(); scroll?.focus({ preventScroll: true }); }}
                onFreehandCreate={createFreehand}
                targetPulse={targetPulse?.rectsByPage.has(page.pageNumber) ? { rects: targetPulse.rectsByPage.get(page.pageNumber)!, nonce: targetPulse.nonce } : undefined}
                onTargetPulseEnd={targetPulse?.primaryPage === page.pageNumber ? clearTargetPulse : undefined}
                snippetTarget={pendingSnippet?.page === page.pageNumber ? pendingSnippet : undefined}
                onSnippetLocated={handleSnippetLocated}
                onCalloutHover={openCallout} onCalloutClick={openCallout} onCalloutLeave={schedulePeekClose} onCalloutTargets={rememberCallouts}
                findHit={activeMatch?.page === page.pageNumber ? activeMatch : undefined} onHighlight={(highlight, anchor) => openHighlight(highlight, readerAnchor(anchor))} onRendered={() => settleMatch(page.pageNumber)} />
            {/each}
          </div>
        {/if}
      </div>
    </div>

  {#if popup}
    <div
      class="absolute z-30 overflow-auto rounded-lg border bg-popover p-1 shadow-popover"
      class:w-72={composer || showCitedRefs}
      class:w-max={!composer && !showCitedRefs}
      bind:offsetWidth={popupWidth}
      bind:offsetHeight={popupHeight}
      data-highlight-popup
      style:max-height="{Math.max(0, readerHeight - 16)}px"
      style:max-width="{Math.max(0, readerWidth - 16)}px"
      style:left="{clampOverlay(popup.anchor.right - 20, readerWidth, popupWidth)}px"
      style:top="{clampOverlay(
        popup.anchor.top >= popupHeight + 16 ? popup.anchor.top - popupHeight - 8 : popup.anchor.bottom + 8,
        readerHeight, popupHeight
      )}px"
    >
      {#if composer}
        <textarea
          class="block min-h-10 max-h-40 w-full resize-none bg-transparent px-1 py-0.5 text-sm outline-none [field-sizing:content]"
          placeholder="Add a comment…"
          aria-label="Highlight comment"
          bind:this={commentInput}
          bind:value={annotation}
          onblur={(event) => {
            if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-highlight-popup]'))) saveComment();
          }}
          onkeydown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); saveComment(); }
            if (event.key === 'Escape') { event.stopPropagation(); composer = false; scroll?.focus({ preventScroll: true }); }
          }}
        ></textarea>
        <div class="flex items-center justify-between gap-2 px-1">
          <span class="text-2xs text-muted-foreground">↵ save · ⇧↵ newline · esc</span>
          <button type="button" class={paneButton} disabled={busy} onclick={saveComment}>Save</button>
        </div>
      {:else}
        <div class="flex h-6 items-center gap-0.5">
          {#each colors as swatch (swatch)}
            <button type="button" class={icon} title={swatch} aria-label={`Highlight in ${swatch}`} disabled={busy} onclick={() => saveHighlight(swatch)}>
              <span class="swatch size-3.5" data-active={popup.highlight?.color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
            </button>
          {/each}
          <span class="mx-0.5 h-4 w-px bg-border"></span>
          {#if popup.highlight}
            {@const highlightId = popup.highlight.id}
            {@const freehand = isFreehandHighlight(popup.highlight)}
            {#if popup.highlight.author?.name}
              <span class="max-w-28 truncate px-1 text-2xs text-muted-foreground" title={popup.highlight.author.name}>{popup.highlight.author.name}</span>
            {/if}
            {#if citedRefs.length}
              <button type="button" class={icon} title={`Cites ${citedRefs.length} references`} aria-label={`Cites ${citedRefs.length} references`} aria-expanded={showCitedRefs} onclick={() => { showCitedRefs = !showCitedRefs; }}><BookMarked size={14} /></button>
            {/if}
            {#if !freehand}
              <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => { if (popup) void writeClipboard(popup.passage.text); }}><Copy size={14} /></button>
            {/if}
            <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={copyPassageCitation}><Quote size={14} /></button>
            <button type="button" class={icon} title="Edit comment" aria-label="Edit comment" disabled={busy} onclick={editComment}><MessageSquare size={14} /></button>
            {#if !freehand || popup.highlight.annotation?.trim()}
              <button type="button" class={icon} title="Show in note" aria-label="Show in note" onclick={() => { onOpenLinkedNote(source.id, highlightId); dismiss(); }}><ArrowUpRight size={14} /></button>
            {/if}
            <button type="button" class="{icon} text-destructive" title="Delete highlight" aria-label="Delete highlight" disabled={busy} onclick={removeHighlight}><Trash2 size={14} /></button>
          {:else}
            <button type="button" class={icon} title="Comment (C)" aria-label="Comment" disabled={busy} onclick={editComment}><MessageSquarePlus size={14} /></button>
            <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => { if (popup) void writeClipboard(popup.passage.text); }}><Copy size={14} /></button>
            <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={copyPassageCitation}><Quote size={14} /></button>
          {/if}
        </div>
        {#if showCitedRefs && citedRefs.length}
          <div class="max-h-64 divide-y overflow-auto">
            {#each citedRefs as bib}
              <div class="p-2">{@render citationCard(bib)}</div>
            {/each}
          </div>
        {/if}
      {/if}
    </div>
  {/if}

  {#if peek}
    <div
      role="group"
      aria-label={'bibs' in peek ? 'Citation' : 'footnote' in peek ? `Note ${peek.footnote.label ?? ''}`.trim() : visualLabel(peek.visual)}
      class="absolute z-40 w-80 overflow-auto rounded-lg border bg-popover p-2.5 shadow-popover"
      bind:this={peekElement}
      bind:offsetWidth={peekWidth}
      bind:offsetHeight={peekHeight}
      style:max-width="{Math.max(0, readerWidth - 16)}px"
      style:max-height="{Math.max(0, readerHeight - 16)}px"
      style:left="{clampOverlay(peek.anchor.left, readerWidth, peekWidth)}px"
      style:top="{clampOverlay(
        peek.anchor.bottom + 6 + peekHeight <= readerHeight - 8 ? peek.anchor.bottom + 6 : peek.anchor.top - peekHeight - 6,
        readerHeight, peekHeight
      )}px"
      onpointerenter={cancelPeekClose}
      onpointerleave={schedulePeekClose}
    >
      {#if 'bibs' in peek}
        {#if peek.bibs.length === 1}
          {@render citationCard(peek.bibs[0])}
        {:else}
          <div class="divide-y">
            {#each peek.bibs as bib}
              <div class="py-2 first:pt-0 last:pb-0">{@render citationCard(bib)}</div>
            {/each}
          </div>
        {/if}
      {:else if 'footnote' in peek}
        {#if peek.footnote.label}<p class="text-xs font-medium text-muted-foreground">Note {peek.footnote.label}</p>{/if}
        {#if peek.footnote.text}<p class="mt-0.5 text-xs">{peek.footnote.text}</p>{/if}
      {:else}
        {@const visual = peek.visual}
        {@const bbox = visual.item.bboxes?.[0]}
        <p class="text-sm font-semibold">{visualLabel(visual)}</p>
        {#if visual.item.caption}<p class="mt-1 text-xs text-muted-foreground">{visual.item.caption}</p>{/if}
        {#if crop}
          {#await crop}
            <p class="py-2 text-xs text-muted-foreground" role="status">Loading preview…</p>
          {:then image}
            <img class="mt-2 max-h-60 max-w-full object-contain" src={image.dataUrl} alt={visualLabel(visual)} />
            <div class="mt-1 flex flex-wrap gap-0.5">
              {#if bbox}<button type="button" class="{paneButton} flex items-center gap-1" onclick={() => jumpToBox(bbox)}><ArrowUpRight size={12} />Jump to p. {labelForPage(bbox.page)}</button>{/if}
              <button type="button" class="{paneButton} flex items-center gap-1" disabled={peekBusy} onclick={() => captureVisual(visual, image, false)}><Copy size={12} />Copy image</button>
              <button type="button" class="{paneButton} flex items-center gap-1" disabled={peekBusy} onclick={() => captureVisual(visual, image, true)}><NotebookText size={12} />Clip to note</button>
            </div>
          {:catch}
            <p class="py-2 text-xs text-muted-foreground">Preview unavailable.</p>
            {#if bbox}<button type="button" class={paneButton} onclick={() => jumpToBox(bbox)}>Jump to p. {labelForPage(bbox.page)}</button>{/if}
          {/await}
        {/if}
        {#if visual.kind === 'Table' && visual.item.rows?.length}
          <div class="mt-1 flex flex-wrap gap-0.5">
            <button type="button" class={paneButton} onclick={() => writeClipboard(formatTableAsMarkdown(visual.item))}>Copy Markdown</button>
            <button type="button" class={paneButton} onclick={() => writeClipboard(formatTableAsTypst(visual.item))}>Copy Typst</button>
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</div>

{#snippet citationCard(bib: NoscoBibItem)}
  {@const paper = noscoBibItemToSourceFields(bib, bib.raw_citation || bib.label || 'Reference')}
  {@const matched = matchedSource(bib)}
  <p class="line-clamp-2 text-sm font-semibold" title={paper.title}>{paper.title}</p>
  {#if paperDetails(paper)}<p class="mt-0.5 text-xs text-muted-foreground">{paperDetails(paper)}</p>{/if}
  {#if bib.raw_citation && (!bib.title || !paperDetails(paper))}<p class="mt-1 text-xs text-muted-foreground">{bib.raw_citation}</p>{/if}
  <div class="mt-1 flex flex-wrap items-center gap-2">
    {#if paper.doi}
      {@const doi = paper.doi}
      <button type="button" class="text-xs text-ziegel-link hover:underline" title={paper.doi} onclick={() => window.ziegel.shell.openExternal(`https://doi.org/${encodeURI(doi)}`)}>DOI <span aria-hidden="true">↗</span></button>
    {/if}
    {#if paper.arxivId}
      <button type="button" class="text-xs text-ziegel-link hover:underline" onclick={() => window.ziegel.shell.openExternal(`https://arxiv.org/abs/${paper.arxivId}`)}>arXiv <span aria-hidden="true">↗</span></button>
    {/if}
    {#if matched}
      <span class="ml-auto text-2xs text-muted-foreground">In project</span>
      <button type="button" class="{paneButton} bg-muted font-medium" onclick={() => openSource(matched)}>{matched.attachment && onOpenSourceReader ? `Open ${attachmentLabel(matched.attachment.kind)}` : 'Open source'}</button>
      {#if matched.attachment?.path && onOpenSourceReader}
        <button type="button" class={icon} title="Inspect" aria-label="Inspect" onclick={() => { onOpenSourceInspector(matched.id); closePeek(); }}><ArrowUpRight size={14} /></button>
      {/if}
    {:else if onAddReferenceSource}
      <button type="button" class="{paneButton} ml-auto flex items-center gap-1 bg-muted font-medium" disabled={importing.has(bib)} onclick={() => addReference(bib)}>
        {#if importing.has(bib)}<LoaderCircle size={12} class="animate-spin" />{/if}
        Add to project
      </button>
    {/if}
  </div>
{/snippet}

{#snippet semanticRows(items: SemanticOutlineItem[])}
  {#each items as item}
    {@const title = [item.number, item.title].filter(Boolean).join(' ')}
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
  .reader { container-type: inline-size; container-name: pdf-reader; }
  .page-input { field-sizing: content; min-width: 32px; max-width: 112px; }
  @container pdf-reader (max-width: 380px) {
    .pdf-tools .reader-icon { width: 20px; }
    .pdf-tools .swatch-button { width: 17px; }
    .pdf-tools .page-input { min-width: 24px; max-width: 80px; }
  }
  .swatch { display: block; border-radius: 50%; background: var(--dot); box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.12); }
  .swatch[data-active] { outline: 1px solid var(--dot); outline-offset: 2px; }
  .stroke-indicator { display: block; border-radius: 999px; background: var(--dot); transform: rotate(-28deg); }
  .stroke-indicator[data-style="highlighter"] { width: 12px; height: 5px; opacity: 0.6; }
  .stroke-indicator[data-style="pen"] { width: 12px; height: 2px; opacity: 0.95; }
  .pdf-view[data-page-mode="night"] { --ziegel-pdf-selection: oklch(0.85 0.03 70 / 0.25); }
</style>
