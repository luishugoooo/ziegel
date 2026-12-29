<script lang="ts">
  import {readerId} from '../../lib/workspace-layout';
  import type { SourceAttachment, SourceHighlight, SourceItem } from '@ziegel/shared';
  import { ChevronLeft, ChevronRight, Globe, Minus, Plus } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import { computeSnapshotScrollMetrics, type AutoReadSample } from '../../lib/auto-read';
  import { collectReaderFontFaceCss } from '../../lib/reader-fonts';
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import type { ReaderManifest, ReaderSearchHit, ReaderSectionContent, ReaderTocItem } from '../../../../shared/ipc';
  import { type ReaderJumpLocation, workbench } from '../../lib/stores/workbench.svelte';
  import { theme } from '../../lib/stores/theme.svelte';
  import { formatApaCitation } from '@ziegel/editor/citations';
  import { colors } from '../pdf/pdf-model';
  import ReaderShell, { type ReaderMode, readerButton as paneButton, readerIcon as icon } from './ReaderShell.svelte';
  import { createHighlightController, type ReaderAnchor } from './highlights.svelte';
  import { applyHighlightMarks, buildCanonicalTextMap, captureSelectionAnchor, clearHighlightMarks, resolveTextQuoteAnchor } from './dom-anchoring';

  interface Props {
    source: SourceItem;
    attachment: SourceAttachment;
    onOpenSourceInspector: (id: string) => void;
    onShortcut?: (event: KeyboardEvent) => void;
  }

  let { source, attachment, onOpenSourceInspector, onShortcut }: Props = $props();
  type Location = { sectionIndex: number; fragment?: string; highlightId?: string; hit?: ReaderSearchHit; position?: { x: number; y: number }; nonce: number };

  let shell: ReturnType<typeof ReaderShell> | undefined;
  let root = $state<HTMLDivElement>();
  let palette = $state<HTMLSpanElement>();
  let frame = $state<HTMLIFrameElement>();
  let frameDoc = $state.raw<Document>();
  let style = $state.raw<HTMLStyleElement>();
  let readerWidth = $state(0);
  let readerHeight = $state(0);

  // Derive primitive identifiers so highlight updates never reload the iframe.
  let sourceId = $derived(source.id);
  let sha = $derived(attachment.sha256);
  let attachmentKind = $derived(attachment.kind);
  let epub = $derived(attachmentKind === 'epub');

  let manifest = $state.raw<ReaderManifest>();
  let content = $state.raw<ReaderSectionContent>();
  const positionKey = untrack(() => workspaceViewKey(workbench.workspace.snapshot?.workspace.meta.id ?? '', 'reader', source.id, sha));
  const savedPosition = readViewState(positionKey);
  const savedSection = typeof savedPosition.sectionIndex === 'number' && Number.isSafeInteger(savedPosition.sectionIndex)
    ? Math.max(0, savedPosition.sectionIndex) : 0;
  let navSeq = 1;
  let destination = $state.raw<Location>({
    sectionIndex: savedSection,
    position: {
      x: typeof savedPosition.x === 'number' && Number.isFinite(savedPosition.x) ? savedPosition.x : 0,
      y: typeof savedPosition.y === 'number' && Number.isFinite(savedPosition.y) ? savedPosition.y : 0,
    },
    nonce: 1,
  });
  let positionedNonce = 0;
  let sectionIndex = $derived(destination.sectionIndex);
  let error = $state('');
  let manifestError = $state(false);
  let retry = $state(0);

  let mode = $state<ReaderMode>('paper');
  let zoom = $state(typeof savedPosition.zoom === 'number' && Number.isFinite(savedPosition.zoom)
    ? Math.max(70, Math.min(200, savedPosition.zoom)) : 100);

  let findOpen = $state(false);
  let query = $state('');
  let searching = $state(false);
  let hits = $state.raw<ReaderSearchHit[]>([]);
  let hitIndex = $state(0);
  let activeHit = $derived(findOpen ? hits[hitIndex] : undefined);

  let selecting = false;
  const controller = createHighlightController({
    source: () => source,
    attachment: () => attachment,
    isCurrent,
    clearSelection: () => frameDoc?.getSelection()?.removeAllRanges(),
    focusContent: () => frame?.focus({ preventScroll: true }),
    notify: (message) => workbench.workspace.notify(message, 'error'),
  });
  const highlights = $derived(controller.highlights);
  const { dismiss } = controller;

  $effect(() => {
    const id = sourceId;
    const expected = sha;
    void retry;
    let current = true;
    manifestError = false;
    window.ziegel.sources.getReaderManifest(id,expected).then((result) => {
      if (!current) return;
      if (result?.attachmentSha256 === expected) {
        manifest = result;
        if (sectionIndex >= result.sectionCount) navigate({ sectionIndex: 0 });
      } else manifestError = true;
    }).catch(() => { if (current) manifestError = true; });
    return () => { current = false; };
  });

  $effect(() => {
    const id = sourceId;
    const expected = sha;
    const index = sectionIndex;
    void retry;
    let current = true;
    error = '';
    content = undefined;
    frameDoc = undefined;
    style = undefined;
    dismiss();
    window.ziegel.sources.readReaderSection(id, index, expected).then((result) => {
      if (!current) return;
      if (result?.attachmentSha256 === expected && result.sectionIndex === index) content = result;
      else error = 'Could not read this section.';
    }).catch(() => { if (current) error = 'Could not read this section.'; });
    return () => { current = false; };
  });

  $effect(() => {
    const stylesheet = style;
    if (!stylesheet) return;
    if (!palette) return;
    const matchesTheme = mode === (theme.dark ? 'night' : 'paper');
    const tokens = getComputedStyle(matchesTheme ? document.documentElement : palette);
    const token = (name: string) => tokens.getPropertyValue(name).trim();
    const p = {
      paper: token('--reader-paper') || token('--background'),
      surface: token('--muted'),
      border: token('--border'),
      ink: token('--foreground'),
      muted: token('--muted-foreground'),
      link: token('--ziegel-link'),
      selection: token('--ziegel-selection'),
      ring: token('--ring'),
      serif: token('--font-serif') || 'serif',
      sans: token('--font-sans') || 'sans-serif',
      mono: token('--font-mono') || 'monospace',
    };
    const fontFaces = collectReaderFontFaceCss(document);
    const markStyles = colors.map((color) => {
      const fill = `color-mix(in oklch, ${token(`--hl-${color}`)} 38%, transparent)`;
      return `mark[data-ziegel-color="${color}"] { background: ${fill} !important; }`;
    }).join('\n');
    stylesheet.textContent = `
      ${fontFaces}
      :root {
        color-scheme: ${mode === 'night' ? 'dark' : 'light'};
        background: ${p.paper} !important;
        font-size: ${zoom}% !important;
      }
      body {
        box-sizing: border-box;
        max-width: 72ch;
        min-width: 0;
        margin: 0 auto !important;
        padding: 2.25rem clamp(1.25rem, 5vw, 3rem) 5rem !important;
        background: ${p.paper} !important;
        color: ${p.ink} !important;
        font-family: ${p.serif} !important;
        font-size: 1.0625rem !important;
        line-height: 1.7 !important;
        overflow-wrap: break-word;
        -webkit-font-smoothing: antialiased;
      }
      ::selection { background: ${p.selection}; }
      a, [data-ziegel-external-href] {
        color: ${p.link} !important;
        text-decoration: underline;
        text-decoration-color: color-mix(in srgb, ${p.link} 40%, transparent);
        text-underline-offset: 2px;
        cursor: pointer;
      }
      a:hover, [data-ziegel-external-href]:hover {
        text-decoration-color: ${p.link};
      }
      img, video, svg { max-width: 100%; height: auto; }
      img:not([src]), img[src=""], img[src="data:,"] { display: none !important; }
      pre { overflow-x: auto; }

      /* Clean captured webpage article typography */
      body.ziegel-article {
        max-width: 68ch;
      }
      body.ziegel-article * {
        box-sizing: border-box;
      }
      body.ziegel-article .ziegel-article-header {
        margin: 0 0 1.75rem;
        padding-bottom: 1.25rem;
        border-bottom: 1px solid ${p.border};
      }
      body.ziegel-article .ziegel-article-kicker {
        margin: 0 0 0.5rem;
        font-family: ${p.sans};
        font-size: 0.78rem;
        font-weight: 500;
        letter-spacing: 0.01em;
        color: ${p.link};
      }
      body.ziegel-article .ziegel-article-header h1 {
        margin: 0 0 0.65rem;
        font-family: ${p.serif};
        font-size: 1.95rem;
        font-weight: 600;
        line-height: 1.22;
        letter-spacing: -0.015em;
        color: ${p.ink};
      }
      body.ziegel-article .ziegel-article-dek {
        margin: 0 0 0.85rem;
        font-size: 1.12rem;
        line-height: 1.55;
        color: ${p.muted};
      }
      body.ziegel-article .ziegel-article-meta {
        margin: 0;
        font-family: ${p.sans};
        font-size: 0.8rem;
        line-height: 1.45;
        color: ${p.muted};
      }
      body.ziegel-article h1,
      body.ziegel-article h2,
      body.ziegel-article h3,
      body.ziegel-article h4 {
        font-family: ${p.sans};
        font-weight: 600;
        line-height: 1.3;
        letter-spacing: -0.01em;
        color: ${p.ink};
        margin-top: 1.85em;
        margin-bottom: 0.55em;
      }
      body.ziegel-article .ziegel-article-header h1 {
        font-family: ${p.serif};
        margin-top: 0;
      }
      body.ziegel-article h2 { font-size: 1.3rem; }
      body.ziegel-article h3 { font-size: 1.08rem; }
      body.ziegel-article h4 { font-size: 0.98rem; }
      body.ziegel-article p { margin: 0 0 1em; }
      body.ziegel-article ul,
      body.ziegel-article ol {
        margin: 0 0 1.1em;
        padding-left: 1.5em;
      }
      body.ziegel-article li { margin: 0.3em 0; }
      body.ziegel-article blockquote {
        margin: 1.25em 0;
        padding: 0.2em 0 0.2em 1.1em;
        border-left: 3px solid ${p.border};
        color: ${p.muted};
      }
      body.ziegel-article blockquote p:last-child { margin-bottom: 0; }
      body.ziegel-article figure {
        margin: 1.5em 0;
        padding: 0;
      }
      body.ziegel-article figure img {
        display: block;
        margin: 0 auto;
        border-radius: 4px;
      }
      body.ziegel-article figcaption {
        margin-top: 0.55em;
        font-family: ${p.sans};
        font-size: 0.82rem;
        line-height: 1.45;
        color: ${p.muted};
      }
      body.ziegel-article pre {
        margin: 1.2em 0;
        padding: 0.9rem 1.05rem;
        border-radius: 6px;
        background: ${p.surface};
        border: 1px solid ${p.border};
        font-family: ${p.mono};
        font-size: 0.84rem;
        line-height: 1.55;
      }
      body.ziegel-article code {
        font-family: ${p.mono};
        font-size: 0.86em;
      }
      body.ziegel-article :not(pre) > code {
        padding: 0.12em 0.35em;
        border-radius: 4px;
        background: ${p.surface};
      }
      body.ziegel-article hr {
        border: 0;
        border-top: 1px solid ${p.border};
        margin: 1.75em 0;
      }
      body.ziegel-article table {
        width: 100%;
        border-collapse: collapse;
        margin: 1.35em 0;
        font-size: 0.92rem;
        line-height: 1.45;
        display: block;
        overflow-x: auto;
      }
      body.ziegel-article th,
      body.ziegel-article td {
        padding: 0.45em 0.65em;
        border: 1px solid ${p.border};
        text-align: left;
        vertical-align: top;
      }
      body.ziegel-article th {
        background: ${p.surface};
        font-family: ${p.sans};
        font-weight: 600;
        font-size: 0.84rem;
      }
      body.ziegel-article table.infobox {
        font-size: 0.86rem;
        background: ${p.surface};
        border-radius: 6px;
      }
      body.ziegel-article math[display="block"] {
        display: block;
        margin: 1.15em auto;
        overflow-x: auto;
        text-align: center;
      }
      body.ziegel-article sup, body.ziegel-article sub {
        font-size: 0.75em;
        line-height: 0;
      }

      /* Highlights: always readable foreground contrast, matching PDF reader palette */
      mark[data-ziegel-hl] {
        color: ${p.ink} !important;
        cursor: pointer;
        border-radius: 2px;
        padding: 0.04em 0;
        box-decoration-break: clone;
        -webkit-box-decoration-break: clone;
        --hl-ring: ${p.ring};
      }
      mark[data-ziegel-hl]:hover {
        box-shadow: 0 0 0 1px ${p.ring};
      }
      ${markStyles}
      mark[data-ziegel-active] { box-shadow: 0 0 0 1px ${p.ring}; }
    `;
  });

  $effect(() => {
    const doc = frameDoc;
    if (!doc) return;
    const index = sectionIndex;
    const hit = activeHit;
    const section = content;
    const scrollX = doc.defaultView?.scrollX ?? 0;
    const scrollY = doc.defaultView?.scrollY ?? 0;
    const ranges = highlights.filter(isCurrent).flatMap((highlight) => {
      const anchor = highlight.anchor;
      return anchor.kind !== 'pdf' && anchor.sectionIndex === index
        && (anchor.kind !== 'epub' || anchor.spineHref === section?.href) ? [{ highlight, quote: anchor.quote }] : [];
    });
    clearHighlightMarks(doc);
    const hasHit = Boolean(hit?.sectionIndex === index && section);
    if (ranges.length || hasHit) {
      const map = buildCanonicalTextMap(doc);
      const marks = ranges.flatMap(({ highlight, quote }) => {
        const range = resolveTextQuoteAnchor(map.text, quote);
        return range ? [{ ...range, id: highlight.id, color: highlight.color }] : [];
      });
      if (hit?.sectionIndex === index && section) {
        const text = section.canonicalText;
        const { start, end } = hit;
        const range = resolveTextQuoteAnchor(map.text, {
          start, end, exact: text.slice(start, end),
          prefix: text.slice(Math.max(0, start - 48), start), suffix: text.slice(end, end + 48),
        });
        if (range) {
          applyHighlightMarks(doc, map, [...marks, { ...range, id: '__find', color: 'amber', active: true }]);
        } else {
          applyHighlightMarks(doc, map, marks);
        }
      } else {
        applyHighlightMarks(doc, map, marks);
      }
    }
    // Preserve scroll position across in-place highlight DOM updates.
    if (doc.defaultView && (doc.defaultView.scrollX !== scrollX || doc.defaultView.scrollY !== scrollY)) {
      doc.defaultView.scrollTo(scrollX, scrollY);
    }
  });

  export function jump(target: ReaderJumpLocation) {
    const highlight = highlights.find(({ id }) => id === target.highlightId);
    if (highlight && !isCurrent(highlight)) {
      workbench.workspace.notify('Original attachment changed; highlight location unavailable', 'info');
    } else {
      const anchor = highlight?.anchor;
      navigate({
        sectionIndex: anchor && anchor.kind !== 'pdf' ? anchor.sectionIndex : target.sectionIndex ?? 0,
        fragment: target.fragment,
        highlightId: target.highlightId,
      });
    }
  }

  $effect(() => {
    const doc = frameDoc;
    const next = destination;
    if (!doc || content?.sectionIndex !== next.sectionIndex) return;
    const iframe = frame;
    let active = true;
    let observer: ResizeObserver | undefined;
    function applyLocation() {
      if (!active || doc !== frameDoc || next !== destination) return;
      if (next.position && iframe && !iframe.clientHeight) {
        observer = new ResizeObserver(() => {
          if (!iframe.clientHeight) return;
          observer?.disconnect();
          applyLocation();
        });
        observer.observe(iframe);
        return;
      }
      if (!doc) return;
      if (next.highlightId || next.hit) {
        const id = next.highlightId ?? '__find';
        const marks = doc.querySelectorAll<HTMLElement>(`mark[data-ziegel-hl="${CSS.escape(id)}"]`);
        const visibleMark = Array.from(marks).find((mark) => mark.getClientRects().length > 0);
        visibleMark?.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
        for (const mark of marks) {
          mark.setAttribute('data-ziegel-active', '');
          if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            mark.animate([
              { boxShadow: '0 0 0 2px var(--hl-ring)' },
              { boxShadow: '0 0 0 4px transparent' },
            ], { duration: 700, iterations: 2 });
          }
        }
        if (!visibleMark && next.highlightId) workbench.workspace.notify('Highlight location unavailable', 'info');
      } else if (next.fragment) {
        (doc.getElementById(next.fragment) ?? doc.getElementsByName(next.fragment)[0])?.scrollIntoView({ block: 'start' });
      } else {
        doc.defaultView?.scrollTo(next.position?.x ?? 0, next.position?.y ?? 0);
      }
      positionedNonce = next.nonce;
      savePosition();
    }
    void tick().then(applyLocation);
    return () => {
      active = false;
      observer?.disconnect();
    };
  });

  function savePosition() {
    const view = frameDoc?.defaultView;
    if (!view || !frame?.clientHeight || content?.sectionIndex !== sectionIndex || positionedNonce !== destination.nonce) return;
    saveViewState(positionKey, { sectionIndex, x: view.scrollX, y: view.scrollY, zoom });
  }

  function setZoom(value: number) {
    zoom = value;
    savePosition();
  }

  $effect(() => {
    const term = findOpen ? query.trim() : '';
    const id = sourceId;
    const expected = sha;
    hits = [];
    hitIndex = 0;
    searching = Boolean(term);
    if (!term) return;
    let current = true;
    const timer = setTimeout(() => {
      window.ziegel.sources.searchReaderDocument(id, term, expected).then((results) => {
        if (!current) return;
        hits = results;
        if (results.length) navigate({ sectionIndex: results[0].sectionIndex, hit: results[0] });
      }).catch(() => {
        if (current) workbench.workspace.notify('Could not search this attachment.', 'error');
      }).finally(() => { if (current) searching = false; });
    }, 140);
    return () => { current = false; clearTimeout(timer); };
  });

  let viewportMeasured = false;
  $effect(() => {
    const measured = Math.min(readerWidth, readerHeight) > 0;
    if (viewportMeasured && !untrack(() => controller.composer)) dismiss();
    viewportMeasured = measured;
  });

  function isCurrent(highlight: SourceHighlight) {
    return highlight.attachmentSha256 === sha && highlight.anchor.kind === attachmentKind;
  }

  function navigate(next: Omit<Location, 'nonce'>) {
    if (!Number.isInteger(next.sectionIndex) || next.sectionIndex < 0 ||
      (manifest && next.sectionIndex >= manifest.sectionCount)) return;
    dismiss();
    frameDoc?.getSelection()?.removeAllRanges();
    for (const mark of frameDoc?.querySelectorAll('mark[data-ziegel-active]') ?? []) {
      mark.removeAttribute('data-ziegel-active');
    }
    destination = { ...next, nonce: ++navSeq };
  }

  function onLoad() {
    const doc = frame?.contentDocument;
    if (!content || !doc?.body || !doc.head) return;
    const sheet = doc.querySelector<HTMLStyleElement>('style[data-ziegel-theme]') ?? doc.createElement('style');
    sheet.setAttribute('data-ziegel-theme', '');
    if (!sheet.isConnected) doc.head.appendChild(sheet);
    for (const link of doc.querySelectorAll<HTMLElement>('a[data-ziegel-external-href],a[data-ziegel-epub-section],a[data-ziegel-href]')) {
      link.tabIndex = 0;
      link.setAttribute('role', 'link');
    }
    style = sheet;
    frameDoc = doc;
  }

  function selectionEndAnchor(doc: Document): ReaderAnchor | undefined {
    const sel = doc.getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return undefined;
    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    if (!rects.length) {
      const fallback = range.getBoundingClientRect();
      return fallback.width > 0 || fallback.height > 0 ? frameAnchor(fallback) : undefined;
    }
    const forward = sel.anchorNode === range.startContainer && sel.anchorOffset === range.startOffset;
    const endRect = rects[forward ? rects.length - 1 : 0];
    return endRect ? frameAnchor(endRect) : undefined;
  }

  function inspectSelection() {
    const doc = frameDoc;
    const section = content;
    if (!doc || !section || selecting || controller.composer || controller.busy) return;
    const selection = captureSelectionAnchor(doc);
    const anchor = selection ? selectionEndAnchor(doc) : undefined;
    if (selection && anchor) {
      const { quote, text, section: heading } = selection;
      controller.select({
        attachmentSha256: sha,
        anchor: epub
          ? { kind: 'epub', sectionIndex: section.sectionIndex, spineHref: section.href, quote }
          : { kind: 'snapshot', sectionIndex: 0, quote },
        text,
        section: heading,
      }, anchor);
    } else if (controller.popup?.selection) dismiss();
  }

  function finishPointerSelection() {
    if (!selecting) return;
    selecting = false;
    const doc = frameDoc;
    queueMicrotask(() => { if (doc === frameDoc) inspectSelection(); });
  }

  $effect(() => {
    const doc = frameDoc;
    if (!doc) return;
    const frameWin = doc.defaultView;

    function onFramePointerDown(event: PointerEvent) {
      focusPane();
      if (event.button !== 0) return;
      selecting = true;
      controller.saveComment();
      dismiss();
    }

    function onFrameSelectionChange() {
      inspectSelection();
    }

    function onFrameKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const link = target?.closest?.<HTMLElement>('a[role="link"]');
      if (event.key === 'Enter' && link) {
        event.preventDefault();
        link.click();
      } else shell?.handleKey(event, true);
    }

    let scrollSaveTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingScroll:
      | { sectionIndex: number; x: number; y: number; zoom: number; nonce: number }
      | undefined;
    function onFrameScroll() {
      if (doc === frameDoc) {
        const view = doc?.defaultView;
        if (
          view &&
          frame?.clientHeight &&
          content?.sectionIndex === sectionIndex &&
          positionedNonce === destination.nonce
        ) {
          pendingScroll = {
            sectionIndex,
            x: view.scrollX,
            y: view.scrollY,
            zoom,
            nonce: destination.nonce,
          };
        }
        if (scrollSaveTimer !== undefined) clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(() => {
          scrollSaveTimer = undefined;
          const next = pendingScroll;
          pendingScroll = undefined;
          if (next && next.nonce === destination.nonce) {
            saveViewState(positionKey, {
              sectionIndex: next.sectionIndex,
              x: next.x,
              y: next.y,
              zoom: next.zoom,
            });
          } else if (doc === frameDoc) {
            savePosition();
          }
        }, 150);
      }
      if (controller.popup && !controller.composer) dismiss();
    }

    doc.addEventListener('selectionchange', onFrameSelectionChange);
    doc.addEventListener('focusin', focusPane);
    doc.addEventListener('pointerdown', onFramePointerDown);
    doc.addEventListener('pointerup', finishPointerSelection);
    doc.addEventListener('pointercancel', finishPointerSelection);
    doc.addEventListener('click', frameClick);
    if (frameWin) frameWin.addEventListener('keydown', onFrameKeyDown);
    else doc.addEventListener('keydown', onFrameKeyDown);
    doc.addEventListener('scroll', onFrameScroll);
    return () => {
      if (scrollSaveTimer !== undefined) {
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = undefined;
      }
      if (pendingScroll && pendingScroll.nonce === destination.nonce) {
        saveViewState(positionKey, {
          sectionIndex: pendingScroll.sectionIndex,
          x: pendingScroll.x,
          y: pendingScroll.y,
          zoom: pendingScroll.zoom,
        });
      }
      pendingScroll = undefined;
      selecting = false;
      doc.removeEventListener('selectionchange', onFrameSelectionChange);
      doc.removeEventListener('focusin', focusPane);
      doc.removeEventListener('pointerdown', onFramePointerDown);
      doc.removeEventListener('pointerup', finishPointerSelection);
      doc.removeEventListener('pointercancel', finishPointerSelection);
      doc.removeEventListener('click', frameClick);
      if (frameWin) frameWin.removeEventListener('keydown', onFrameKeyDown);
      else doc.removeEventListener('keydown', onFrameKeyDown);
      doc.removeEventListener('scroll', onFrameScroll);
    };
  });

  function tracking() {
    const doc = frameDoc;
    const currentManifest = manifest;
    if (!doc || !currentManifest) return;
    const frameWin = doc.defaultView;
    const kind = epub ? 'epub' as const : 'snapshot' as const;
    return {
      kind,
      frame: doc,
      scrollTargets: [doc],
      sample: (): AutoReadSample => {
        if (kind === 'epub') {
          return {
            unit: sectionIndex,
            progress: sectionIndex,
            metrics: { kind, sectionCount: currentManifest.sectionCount },
          };
        }
        const scrollEl = doc.scrollingElement ?? doc.documentElement;
        const { bucketCount, currentBucket, scrollFraction } = computeSnapshotScrollMetrics(
          frameWin?.scrollY ?? scrollEl?.scrollTop ?? 0,
          scrollEl?.scrollHeight ?? 0,
          frameWin?.innerHeight ?? frame?.clientHeight ?? 0,
        );
        return {
          unit: currentBucket,
          progress: scrollFraction,
          metrics: { kind, bucketCount, textLength: content?.canonicalText.length ?? 0 },
        };
      },
    };
  }

  function focusPane() {
    const pane = workbench.layout.panes.find((item) => item.activeId === readerId(sourceId,sha));
    if (pane) workbench.layout.focusPane(pane.id);
  }

  function frameAnchor(rect: DOMRectReadOnly): ReaderAnchor {
    const frameBounds = frame?.getBoundingClientRect();
    const rootBounds = root?.getBoundingClientRect();
    const offsetX = (frameBounds?.left ?? 0) - (rootBounds?.left ?? 0);
    const offsetY = (frameBounds?.top ?? 0) - (rootBounds?.top ?? 0);
    return {
      left: offsetX + rect.left,
      right: offsetX + rect.right,
      top: offsetY + rect.top,
      bottom: offsetY + rect.bottom,
    };
  }

  function openUrl(value: string) {
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        void workbench.workspace.run(() => window.ziegel.shell.openExternal(url.href));
      }
    } catch {
      // A malformed link has no destination.
    }
  }

  function frameClick(event: MouseEvent) {
    const target = event.target as Element | null;
    if (!target?.closest) return;
    const link = target.closest<HTMLElement>('[data-ziegel-external-href],[data-ziegel-epub-section],[data-ziegel-href],a[href]');
    if (link) event.preventDefault();
    if (frameDoc?.getSelection()?.isCollapsed === false) return;
    const mark = target.closest<HTMLElement>('mark[data-ziegel-active]:not([data-ziegel-hl="__find"])')
      ?? target.closest<HTMLElement>('mark[data-ziegel-hl]');
    const highlight = mark && highlights.find(({ id }) => id === mark.dataset.ziegelHl);
    if (highlight && mark) {
      controller.show(highlight, frameAnchor(mark.getBoundingClientRect()));
      return;
    }
    dismiss();
    if (!link) return;
    const external = link.dataset.ziegelExternalHref;
    if (external) return openUrl(external);
    const href = link.dataset.ziegelHref ?? link.getAttribute('href') ?? '';
    const hashAt = href.indexOf('#');
    const path = hashAt < 0 ? href : href.slice(0, hashAt);
    let fragment = link.dataset.ziegelFragment;
    try { if (fragment === undefined && hashAt >= 0) fragment = decodeURIComponent(href.slice(hashAt + 1)); } catch { return; }
    const index = link.dataset.ziegelEpubSection === undefined
      ? (path ? manifest?.sections.find(({ href }) => href === path)?.index : sectionIndex)
      : Number(link.dataset.ziegelEpubSection);
    if (index !== undefined) navigate({ sectionIndex: index, fragment });
  }

  export function openFind() {
    return shell?.openFind() ?? false;
  }

  function stepHit(direction: number) {
    if (!hits.length) return;
    hitIndex = (hitIndex + direction + hits.length) % hits.length;
    const hit = hits[hitIndex];
    navigate({ sectionIndex: hit.sectionIndex, hit });
  }

</script>

<svelte:window
  onpointerup={finishPointerSelection}
  onpointercancel={finishPointerSelection}
  onresize={() => { if (!controller.composer) dismiss(); }}
/>

{#snippet toc(items: ReaderTocItem[], depth: number)}
  {#each items as item (item.id)}
    <button
      type="button"
      class={[
        'block w-full truncate rounded-sm py-1 pr-1 text-left text-xs hover:bg-sidebar-accent/60',
        item.sectionIndex === sectionIndex && !item.fragment && 'bg-sidebar-accent',
      ]}
      style:padding-left="{8 + depth * 10}px"
      title={item.label}
      onclick={() => navigate(item)}
    >{item.label}</button>
    {#if item.children?.length}{@render toc(item.children, depth + 1)}{/if}
  {/each}
{/snippet}

<ReaderShell bind:this={shell} bind:root bind:width={readerWidth} bind:height={readerHeight}
  bind:mode bind:findOpen bind:query {source} {attachment} {controller}
  {onOpenSourceInspector} {onShortcut} {tracking}
  findStatus={searching ? 'Searching…' : hits.length ? `${hitIndex + 1} / ${hits.length}` : query.trim() ? '0 / 0' : ''}
  findCount={hits.length} onFindStep={stepHit} focusContent={() => frame?.focus({ preventScroll: true })}
  options={source.url ? [{ label: 'Open original URL', action: () => openUrl(source.url!) }] : []}
  annotationLocation={(highlight) => highlight.section}
  onAnnotation={(highlight) => {
    if (highlight.anchor.kind !== 'pdf') navigate({ sectionIndex: highlight.anchor.sectionIndex, highlightId: highlight.id });
  }}
  citation={() => formatApaCitation(source, 'intext')}
>
  {#snippet navigation()}
    <div class="flex min-w-0 items-center gap-0.5 text-xs tabular-nums">
      {#if epub}
        <button type="button" class={icon} title="Previous chapter" aria-label="Previous chapter" disabled={sectionIndex === 0} onclick={() => navigate({ sectionIndex: sectionIndex - 1 })}><ChevronLeft size={14} /></button>
        <span class="shrink-0 whitespace-nowrap px-0.5 text-muted-foreground">{sectionIndex + 1} / {manifest?.sectionCount ?? '–'}</span>
        <button type="button" class={icon} title="Next chapter" aria-label="Next chapter" disabled={!manifest || sectionIndex + 1 >= manifest.sectionCount} onclick={() => navigate({ sectionIndex: sectionIndex + 1 })}><ChevronRight size={14} /></button>
      {:else if source.url}
        <button type="button" class={icon} title="Open original URL" aria-label="Open original URL" onclick={() => openUrl(source.url!)}><Globe size={14} /></button>
        <span class="mx-0.5 h-4 w-px bg-border"></span>
      {/if}
      <button type="button" class={icon} title="Decrease font size" aria-label="Decrease font size" disabled={zoom <= 70} onclick={() => { setZoom(zoom - 10); }}><Minus size={14} /></button>
      <button type="button" class="{paneButton} shrink-0 px-1.5 tabular-nums" title="Reset font size" aria-label="Reset font size" onclick={() => { setZoom(100); }}>{zoom}%</button>
      <button type="button" class={icon} title="Increase font size" aria-label="Increase font size" disabled={zoom >= 200} onclick={() => { setZoom(zoom + 10); }}><Plus size={14} /></button>
    </div>
  {/snippet}
  {#snippet outline()}
    {#if manifest?.toc.length}
      {@render toc(manifest.toc, 0)}
    {:else if epub && manifest?.sections.length}
      {#each manifest.sections as section (section.index)}
        <button
          type="button"
          class={[
            'block w-full truncate rounded-sm px-2 py-1 text-left text-xs hover:bg-sidebar-accent/60',
            section.index === sectionIndex && 'bg-sidebar-accent',
          ]}
          onclick={() => navigate({ sectionIndex: section.index })}
        >{section.title ?? `Chapter ${section.index + 1}`}</button>
      {/each}
    {:else}
      <p class="px-2 py-1 text-xs text-muted-foreground">No document outline.</p>
    {/if}
  {/snippet}

  <span hidden class={[mode === 'night' ? 'dark' : 'reader-light', mode === 'sepia' && 'reader-sepia']} data-reader-palette bind:this={palette}></span>
  {#if error || (manifestError && !content)}
    <div class="grid flex-1 place-content-center justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground">
      <p>{error || 'Could not open this attachment.'}</p>
      <button type="button" class={paneButton} onclick={() => { retry++; }}>Retry</button>
    </div>
  {:else if content}
    {#key content}
      <iframe
        bind:this={frame}
        title={content.title ?? source.title}
        sandbox="allow-same-origin"
        referrerpolicy="no-referrer"
        srcdoc={content.html}
        onload={onLoad}
        class="h-full min-w-0 flex-1 border-0"
      ></iframe>
    {/key}
  {:else}
    <div class="grid flex-1 place-content-center text-xs text-muted-foreground" role="status">Loading…</div>
  {/if}
</ReaderShell>
