<script lang="ts">
  import type { HighlightColor, SourceHighlight, SourceItem } from '@ziegel/shared';
  import {
    ArrowUpRight,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronUp,
    CircleCheck,
    Copy,
    Ellipsis,
    Globe,
    Highlighter,
    ListTree,
    MessageSquare,
    MessageSquarePlus,
    Minus,
    NotebookText,
    PanelLeft,
    Plus,
    Quote,
    Redo2,
    Search,
    Trash2,
    Undo2,
    X,
  } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import {
    computeSnapshotScrollMetrics,
    startAutoReadTracking,
  } from '../../lib/auto-read';
  import { projectViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import type { HighlightInput, ReaderManifest, ReaderSearchHit, ReaderSectionContent, ReaderTocItem } from '../../../../shared/ipc';
  import { formatShortcut } from '../../lib/platform';
  import { type ReaderJumpLocation, workbench } from '../../lib/stores/workbench.svelte';
  import { colors } from '../pdf/pdf-model';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import { applyHighlightMarks, buildCanonicalTextMap, captureSelectionAnchor, clearHighlightMarks, resolveTextQuoteAnchor } from './dom-anchoring';

  interface Props {
    source: SourceItem;
    jumpTarget?: (ReaderJumpLocation & { nonce: number }) | null;
    onConsumeJumpTarget?: (nonce: number) => void;
    linkedNoteOpen?: boolean;
    onOpenLinkedNote: (id: string, highlightId?: string) => void;
    onOpenSourceInspector: (id: string) => void;
    onShortcut?: (event: KeyboardEvent) => void;
  }

  let { source, jumpTarget, onConsumeJumpTarget, linkedNoteOpen = false, onOpenLinkedNote, onOpenSourceInspector, onShortcut }: Props = $props();
  type Change = { before?: SourceHighlight; after?: SourceHighlight };
  type Selection = NonNullable<ReturnType<typeof captureSelectionAnchor>>;
  type ReaderAnchor = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
  type Popup = { anchor: ReaderAnchor; selection?: Selection; highlight?: SourceHighlight };
  type Location = { sectionIndex: number; fragment?: string; highlightId?: string; hit?: ReaderSearchHit; position?: { x: number; y: number }; nonce: number };

  const icon = 'reader-icon grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40';
  const paneButton = 'rounded-sm px-2 py-1 text-xs hover:bg-accent disabled:opacity-40';
  const modes = ['paper', 'sepia', 'night'] as const;
  const palettes = {
    paper: {
      paper: '#fbf9f5',
      surface: '#f3efe8',
      border: '#e5dfd5',
      ink: '#251c16',
      muted: '#6c6258',
      link: '#96402b',
      selection: 'rgba(167, 68, 48, 0.16)',
      hlInk: '#251c16',
      amber: 'rgba(240, 180, 60, 0.36)',
      ziegel: 'rgba(226, 104, 84, 0.28)',
      sage: 'rgba(120, 170, 105, 0.32)',
      slate: 'rgba(96, 140, 190, 0.30)',
      amberStrong: 'rgba(240, 180, 60, 0.68)',
      ziegelStrong: 'rgba(226, 104, 84, 0.54)',
      sageStrong: 'rgba(120, 170, 105, 0.58)',
      slateStrong: 'rgba(96, 140, 190, 0.56)',
      ring: 'rgba(150, 64, 43, 0.45)',
    },
    sepia: {
      paper: '#f4ead8',
      surface: '#ebdec6',
      border: '#dccdb2',
      ink: '#3a2b1d',
      muted: '#74604a',
      link: '#8c3d28',
      selection: 'rgba(140, 61, 40, 0.18)',
      hlInk: '#3a2b1d',
      amber: 'rgba(232, 168, 48, 0.38)',
      ziegel: 'rgba(218, 98, 76, 0.30)',
      sage: 'rgba(112, 160, 96, 0.34)',
      slate: 'rgba(92, 134, 180, 0.32)',
      amberStrong: 'rgba(232, 168, 48, 0.68)',
      ziegelStrong: 'rgba(218, 98, 76, 0.56)',
      sageStrong: 'rgba(112, 160, 96, 0.60)',
      slateStrong: 'rgba(92, 134, 180, 0.56)',
      ring: 'rgba(140, 61, 40, 0.45)',
    },
    night: {
      paper: '#1f1b18',
      surface: '#282320',
      border: '#3a332d',
      ink: '#e7e0d6',
      muted: '#a4988b',
      link: '#df8c76',
      selection: 'rgba(223, 140, 118, 0.28)',
      hlInk: '#f4eee6',
      amber: 'rgba(235, 179, 83, 0.30)',
      ziegel: 'rgba(232, 122, 101, 0.30)',
      sage: 'rgba(144, 184, 136, 0.28)',
      slate: 'rgba(128, 170, 206, 0.30)',
      amberStrong: 'rgba(235, 179, 83, 0.56)',
      ziegelStrong: 'rgba(232, 122, 101, 0.56)',
      sageStrong: 'rgba(144, 184, 136, 0.52)',
      slateStrong: 'rgba(128, 170, 206, 0.55)',
      ring: 'rgba(223, 140, 118, 0.55)',
    },
  };

  let root: HTMLDivElement;
  let frame = $state<HTMLIFrameElement>();
  let frameDoc = $state.raw<Document>();
  let style = $state.raw<HTMLStyleElement>();
  let readerWidth = $state(0);
  let readerHeight = $state(0);
  let popupWidth = $state(0);
  let popupHeight = $state(0);

  // Derive primitive identifiers so highlight updates never reload the iframe.
  let sourceId = $derived(source.id);
  let sha = $derived(source.attachment?.sha256 ?? '');
  let attachmentKind = $derived(source.attachment?.kind);
  let epub = $derived(attachmentKind === 'epub');

  let manifest = $state.raw<ReaderManifest>();
  let content = $state.raw<ReaderSectionContent>();
  const positionKey = untrack(() => projectViewKey(workbench.snapshot!.project.meta.id, 'reader', source.id, sha));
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

  let panel = $state(false);
  let tab = $state<'annotations' | 'outline'>('annotations');
  let mode = $state<(typeof modes)[number]>('paper');
  let zoom = $state(typeof savedPosition.zoom === 'number' && Number.isFinite(savedPosition.zoom)
    ? Math.max(70, Math.min(200, savedPosition.zoom)) : 100);

  let findOpen = $state(false);
  let findInput = $state<HTMLInputElement>();
  let query = $state('');
  let searching = $state(false);
  let hits = $state.raw<ReaderSearchHit[]>([]);
  let hitIndex = $state(0);
  let activeHit = $derived(findOpen ? hits[hitIndex] : undefined);

  let color = $state<HighlightColor>('amber');
  let autoHighlight = $state(false);
  let popup = $state.raw<Popup>();
  let composer = $state(false);
  let annotation = $state('');
  let commentInput = $state<HTMLTextAreaElement>();
  let busy = $state(false);
  let undo = $state.raw<Change[]>([]);
  let redo = $state.raw<Change[]>([]);

  // Optimistic highlight edits mirror PdfReader so marks appear immediately without reloading.
  let edits = $state.raw(new Map<string, SourceHighlight | null>());
  let highlights = $derived.by(() => {
    const result = new Map(source.highlights.map((highlight) => [highlight.id, highlight]));
    for (const [id, highlight] of edits) {
      if (highlight?.sourceId === sourceId) result.set(id, highlight);
      else if (highlight === null) result.delete(id);
    }
    return [...result.values()];
  });

  // Track active pointer drag inside the iframe so the menu never appears while selecting.
  let selecting = false;
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const current = new Map(source.highlights.map((entry) => [entry.id, entry]));
    const id = sourceId;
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

  $effect(() => {
    const latest = highlights;
    untrack(() => {
      if (!popup?.highlight || composer) return;
      const updated = latest.find((entry) => entry.id === popup?.highlight?.id);
      if (!updated || !isCurrent(updated)) dismiss();
      else if (updated !== popup.highlight) {
        popup = { ...popup, highlight: updated };
      }
    });
  });

  $effect(() => {
    const id = sourceId;
    const expected = sha;
    void retry;
    let current = true;
    manifestError = false;
    window.ziegel.sources.getReaderManifest(id).then((result) => {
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
    const p = palettes[mode];
    stylesheet.textContent = `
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
        font-family: "Source Serif 4 Variable", "Source Serif 4", "Iowan Old Style", Charter, Georgia, serif !important;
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
        font-family: "Inter Variable", "Inter", system-ui, -apple-system, sans-serif;
        font-size: 0.78rem;
        font-weight: 500;
        letter-spacing: 0.01em;
        color: ${p.link};
      }
      body.ziegel-article .ziegel-article-header h1 {
        margin: 0 0 0.65rem;
        font-family: "Source Serif 4 Variable", "Source Serif 4", "Iowan Old Style", Charter, Georgia, serif;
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
        font-family: "Inter Variable", "Inter", system-ui, -apple-system, sans-serif;
        font-size: 0.8rem;
        line-height: 1.45;
        color: ${p.muted};
      }
      body.ziegel-article h1,
      body.ziegel-article h2,
      body.ziegel-article h3,
      body.ziegel-article h4 {
        font-family: "Inter Variable", "Inter", system-ui, -apple-system, sans-serif;
        font-weight: 600;
        line-height: 1.3;
        letter-spacing: -0.01em;
        color: ${p.ink};
        margin-top: 1.85em;
        margin-bottom: 0.55em;
      }
      body.ziegel-article .ziegel-article-header h1 {
        font-family: "Source Serif 4 Variable", "Source Serif 4", "Iowan Old Style", Charter, Georgia, serif;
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
        font-family: "Inter Variable", "Inter", system-ui, -apple-system, sans-serif;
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
        font-family: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.84rem;
        line-height: 1.55;
      }
      body.ziegel-article code {
        font-family: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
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
        font-family: "Inter Variable", "Inter", system-ui, -apple-system, sans-serif;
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
        color: ${p.hlInk} !important;
        cursor: pointer;
        border-radius: 2px;
        padding: 0.04em 0;
        box-decoration-break: clone;
        -webkit-box-decoration-break: clone;
      }
      mark[data-ziegel-hl]:hover {
        box-shadow: 0 0 0 1px ${p.ring};
      }
      mark[data-ziegel-color="amber"] { background: ${p.amber} !important; --hl-fill: ${p.amber}; --hl-strong: ${p.amberStrong}; }
      mark[data-ziegel-color="ziegel"] { background: ${p.ziegel} !important; --hl-fill: ${p.ziegel}; --hl-strong: ${p.ziegelStrong}; }
      mark[data-ziegel-color="sage"] { background: ${p.sage} !important; --hl-fill: ${p.sage}; --hl-strong: ${p.sageStrong}; }
      mark[data-ziegel-color="slate"] { background: ${p.slate} !important; --hl-fill: ${p.slate}; --hl-strong: ${p.slateStrong}; }
      mark[data-ziegel-active] { box-shadow: 0 0 0 1px ${p.ring}; }
      mark[data-ziegel-pulse] { animation: ziegel-hl-pulse 700ms cubic-bezier(0.2, 0, 0, 1) 2; }
      @keyframes ziegel-hl-pulse {
        0% { background: var(--hl-strong, ${p.amberStrong}) !important; box-shadow: 0 0 0 0 ${p.ring}; }
        40% { box-shadow: 0 0 0 3px transparent; }
        100% { background: var(--hl-fill, ${p.amber}) !important; box-shadow: 0 0 0 0 transparent; }
      }
      @media (prefers-reduced-motion: reduce) {
        mark[data-ziegel-pulse] { animation: none; }
      }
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

  $effect(() => {
    const target = jumpTarget;
    if (!target) return;
    const highlight = highlights.find(({ id }) => id === target.highlightId);
    if (highlight && !isCurrent(highlight)) {
      workbench.notify('Original attachment changed; highlight location unavailable', 'info');
    } else {
      const anchor = highlight?.anchor;
      navigate({
        sectionIndex: anchor && anchor.kind !== 'pdf' ? anchor.sectionIndex : target.sectionIndex ?? 0,
        fragment: target.fragment,
        highlightId: target.highlightId,
      });
    }
    onConsumeJumpTarget?.(target.nonce);
  });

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
          mark.removeAttribute('data-ziegel-pulse');
          void mark.offsetWidth;
          mark.setAttribute('data-ziegel-pulse', '');
        }
        if (!visibleMark && next.highlightId) workbench.notify('Highlight location unavailable', 'info');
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
        if (current) workbench.notify('Could not search this attachment.', 'error');
      }).finally(() => { if (current) searching = false; });
    }, 140);
    return () => { current = false; clearTimeout(timer); };
  });

  let viewportMeasured = false;
  $effect(() => {
    const measured = Math.min(readerWidth, readerHeight) > 0;
    if (viewportMeasured && !untrack(() => composer)) dismiss();
    viewportMeasured = measured;
  });

  function isCurrent(highlight: SourceHighlight) {
    return highlight.attachmentSha256 === sha && highlight.anchor.kind === attachmentKind;
  }

  function dismiss() {
    popup = undefined;
    composer = false;
  }

  function navigate(next: Omit<Location, 'nonce'>) {
    if (!Number.isInteger(next.sectionIndex) || next.sectionIndex < 0 ||
      (manifest && next.sectionIndex >= manifest.sectionCount)) return;
    dismiss();
    frameDoc?.getSelection()?.removeAllRanges();
    for (const mark of frameDoc?.querySelectorAll('mark[data-ziegel-pulse]') ?? []) {
      mark.removeAttribute('data-ziegel-pulse');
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

  function inspectSelection(delay = 80) {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const doc = frameDoc;
      if (!doc || selecting || composer) return;
      const selection = captureSelectionAnchor(doc);
      const anchor = selection ? selectionEndAnchor(doc) : undefined;
      if (selection && anchor) {
        composer = false;
        popup = { selection, anchor };
        if (autoHighlight) void save(color);
      } else if (popup?.selection) {
        dismiss();
      }
    }, delay);
  }

  function finishPointerSelection() {
    if (!selecting) return;
    selecting = false;
    inspectSelection(80);
  }

  $effect(() => {
    const doc = frameDoc;
    if (!doc) return;
    const frameWin = doc.defaultView;

    function onFramePointerDown(event: PointerEvent) {
      focusPane();
      if (event.button !== 0) return;
      selecting = true;
      clearTimeout(selectionTimer);
      if (composer) saveComment();
      if (popup) dismiss();
    }

    function onFrameSelectionChange() {
      if (selecting || composer) return;
      const sel = doc!.getSelection();
      if ((!sel?.rangeCount || sel.isCollapsed) && popup?.selection) {
        dismiss();
      }
    }

    function onFrameKeyUp(event: KeyboardEvent) {
      if (selecting || composer) return;
      const mod = event.metaKey || event.ctrlKey;
      if (
        event.shiftKey ||
        event.key === 'Shift' ||
        (mod && event.key.toLowerCase() === 'a')
      ) {
        inspectSelection(120);
      }
    }

    function onFrameKeyDown(event: KeyboardEvent) {
      keydown(event, true);
    }

    function onFrameScroll() {
      if (doc === frameDoc) savePosition();
      if (!composer) dismiss();
    }

    doc.addEventListener('selectionchange', onFrameSelectionChange);
    doc.addEventListener('focusin', focusPane);
    doc.addEventListener('pointerdown', onFramePointerDown);
    doc.addEventListener('pointerup', finishPointerSelection);
    doc.addEventListener('pointercancel', finishPointerSelection);
    doc.addEventListener('click', frameClick);
    if (frameWin) frameWin.addEventListener('keydown', onFrameKeyDown);
    else doc.addEventListener('keydown', onFrameKeyDown);
    doc.addEventListener('keyup', onFrameKeyUp);
    doc.addEventListener('scroll', onFrameScroll);
    frameWin?.addEventListener('scroll', onFrameScroll);
    return () => {
      clearTimeout(selectionTimer);
      selecting = false;
      doc.removeEventListener('selectionchange', onFrameSelectionChange);
      doc.removeEventListener('focusin', focusPane);
      doc.removeEventListener('pointerdown', onFramePointerDown);
      doc.removeEventListener('pointerup', finishPointerSelection);
      doc.removeEventListener('pointercancel', finishPointerSelection);
      doc.removeEventListener('click', frameClick);
      if (frameWin) frameWin.removeEventListener('keydown', onFrameKeyDown);
      else doc.removeEventListener('keydown', onFrameKeyDown);
      doc.removeEventListener('keyup', onFrameKeyUp);
      doc.removeEventListener('scroll', onFrameScroll);
      frameWin?.removeEventListener('scroll', onFrameScroll);
    };
  });

  let isRead = $derived(workbench.isSourceRead(source));

  $effect(() => {
    const enabled = workbench.autoMarkAsRead && workbench.canMarkSourceRead;
    const alreadyRead = isRead;
    const id = sourceId;
    const currentSha = sha;
    const isEpub = epub;
    const currentManifest = manifest;
    const doc = frameDoc;
    const projectId = workbench.snapshot?.project.meta.id;
    const readerKey = workbench.readUserKey;
    void workbench.readOverrideSeq;
    if (!enabled || alreadyRead || !projectId || !readerKey || !doc || !currentManifest) return;

    const frameWin = doc.defaultView;
    return startAutoReadTracking({
      kind: isEpub ? 'epub' : 'snapshot',
      projectId,
      readerKey,
      sourceId: id,
      sha: currentSha,
      targets: [root, doc],
      scrollTargets: [doc, frameWin],
      selectionTargets: [doc],
      isActive: () =>
        document.visibilityState === 'visible' &&
        (document.hasFocus() || Boolean(doc.hasFocus())) &&
        workbench.focusedPane.activeId === `reader:${id}` &&
        Boolean(root && !root.closest('[hidden]') && root.offsetParent !== null),
      sample: () => {
        if (isEpub) {
          const currentSection = untrack(() => sectionIndex);
          return {
            unit: currentSection,
            progress: currentSection,
            metrics: { kind: 'epub', sectionCount: currentManifest.sectionCount },
          };
        }
        const scrollEl = doc.scrollingElement ?? doc.documentElement;
        const scrollY = frameWin?.scrollY ?? scrollEl?.scrollTop ?? 0;
        const scrollHeight = scrollEl?.scrollHeight ?? 0;
        const viewportHeight = frameWin?.innerHeight ?? frame?.clientHeight ?? 0;
        const { bucketCount, currentBucket, scrollFraction } =
          computeSnapshotScrollMetrics(scrollY, scrollHeight, viewportHeight);
        return {
          unit: currentBucket,
          progress: scrollFraction,
          metrics: {
            kind: 'snapshot',
            bucketCount,
            textLength: untrack(() => content?.canonicalText.length ?? 0),
          },
        };
      },
      onMarkRead: () => workbench.setSourceRead(id, true, { manual: false }),
    });
  });

  function focusPane() {
    const pane = workbench.panes.find((item) => item.activeId === `reader:${sourceId}`);
    if (pane) workbench.focusPane(pane.id);
  }

  function frameAnchor(rect: DOMRectReadOnly): ReaderAnchor {
    const frameBounds = frame?.getBoundingClientRect();
    const rootBounds = root.getBoundingClientRect();
    const offsetX = (frameBounds?.left ?? 0) - rootBounds.left;
    const offsetY = (frameBounds?.top ?? 0) - rootBounds.top;
    return {
      left: offsetX + rect.left,
      right: offsetX + rect.right,
      top: offsetY + rect.top,
      bottom: offsetY + rect.bottom,
    };
  }

  function clampOverlay(position: number, available: number, size: number) {
    return Math.max(8, Math.min(position, available - size - 8));
  }

  function openUrl(value: string) {
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        void workbench.run(() => window.ziegel.shell.openExternal(url.href));
      }
    } catch {
      // A malformed link has no destination.
    }
  }

  function openHighlight(highlight: SourceHighlight, anchor: ReaderAnchor) {
    frameDoc?.getSelection()?.removeAllRanges();
    composer = false;
    popup = { highlight, anchor };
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
      clearTimeout(selectionTimer);
      openHighlight(highlight, frameAnchor(mark.getBoundingClientRect()));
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

  function toggleLinkedNote() {
    const noteId = source.notePath && `note:${source.notePath}`;
    const sibling = noteId && workbench.panes.find(({ activeId }) => activeId === noteId);
    if (sibling && linkedNoteOpen) void workbench.closeTab(sibling.id, noteId);
    else onOpenLinkedNote(sourceId);
  }

  function toggleFind(open = !findOpen) {
    findOpen = open;
    if (open) void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
    else frame?.focus({ preventScroll: true });
  }

  export function openFind() {
    toggleFind(true);
    return true;
  }

  function stepHit(direction: number) {
    if (!hits.length) return;
    hitIndex = (hitIndex + direction + hits.length) % hits.length;
    const hit = hits[hitIndex];
    navigate({ sectionIndex: hit.sectionIndex, hit });
  }

  function keydown(event: KeyboardEvent, inFrame: boolean) {
    if (!inFrame && (root?.closest('[hidden]') ||
      workbench.panes.find(({ id }) => id === workbench.focusedPaneId)?.activeId !== `reader:${sourceId}`)) return;
    const modifier = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    const target = event.target as HTMLElement | null;
    const inEditable = Boolean(target?.isContentEditable || target?.closest?.('input, textarea, select'));

    if (inFrame && key === 'enter') {
      target?.closest<HTMLElement>('a[role="link"]')?.click();
      return;
    }
    if (event.key === 'Escape') {
      if (popup) {
        event.preventDefault();
        if (composer) {
          composer = false;
          frame?.focus({ preventScroll: true });
        } else {
          frameDoc?.getSelection()?.removeAllRanges();
          dismiss();
        }
      } else if (findOpen) {
        event.preventDefault();
        toggleFind(false);
      }
      return;
    }
    if (modifier && !event.altKey && !composer && !inEditable) {
      const direction = key === 'z' ? (event.shiftKey ? 'redo' : 'undo')
        : key === 'y' && event.ctrlKey && !event.shiftKey ? 'redo'
        : undefined;
      if (direction && (direction === 'undo' ? undo : redo).length) {
        event.preventDefault();
        event.stopPropagation();
        void replay(direction);
        return;
      }
    }
    if (inFrame) {
      onShortcut?.(event);
      if (event.defaultPrevented) return;
    }
    if (composer || modifier || event.altKey || inEditable) return;
    const selected = colors[Number(event.key) - 1];
    if (popup) {
      if (selected) {
        event.preventDefault();
        void save(selected);
      } else if (key === 'c') {
        event.preventDefault();
        editComment();
      }
    }
  }

  function record(change: Change) {
    undo = [...undo, change];
    redo = [];
  }

  async function save(selected: HighlightColor, comment?: string) {
    const current = popup;
    const section = content;
    if (!current || !section || busy) return;
    const before = current.highlight;
    const selection = current.selection;
    if (comment === undefined) color = selected;
    if (before && before.color === selected && (comment === undefined || (before.annotation ?? '') === comment)) {
      composer = false;
      return;
    }
    const changes = { color: selected, ...(comment !== undefined ? { annotation: comment } : {}) };
    const id = sourceId;
    busy = true;
    workbench.pinOpenTab({ kind: 'reader', sourceId: id });
    try {
      let after: SourceHighlight;
      if (before) {
        after = await window.ziegel.highlights.update(id, before.id, changes);
      } else if (selection) {
        const { quote, text, section: heading } = selection;
        const anchor: HighlightInput['anchor'] = epub
          ? { kind: 'epub', sectionIndex: section.sectionIndex, spineHref: section.href, quote }
          : { kind: 'snapshot', sectionIndex: 0, quote };
        after = await window.ziegel.highlights.add(id, { attachmentSha256: sha, anchor, text, section: heading, ...changes });
      } else return;
      if (sourceId !== id) return;
      edits = new Map(edits).set(after.id, after);
      record({ before, after });
      frameDoc?.getSelection()?.removeAllRanges();
      if (popup === current) {
        openHighlight(after, current.anchor);
      }
    } catch {
      workbench.notify('Could not save the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function remove() {
    const current = popup;
    const before = current?.highlight;
    if (!before || busy) return;
    busy = true;
    workbench.pinOpenTab({ kind: 'reader', sourceId: before.sourceId });
    try {
      await window.ziegel.highlights.delete(before.sourceId, before.id);
      if (sourceId !== before.sourceId) return;
      edits = new Map(edits).set(before.id, null);
      record({ before });
      if (popup === current) dismiss();
    } catch {
      workbench.notify('Could not delete the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function replay(direction: 'undo' | 'redo') {
    const history = direction === 'undo' ? undo : redo;
    const change = history.at(-1);
    if (busy || composer || !change) return;
    const [from, to] = direction === 'undo' ? [change.after, change.before] : [change.before, change.after];
    const id = sourceId;
    busy = true;
    workbench.pinOpenTab({ kind: 'reader', sourceId: id });
    clearTimeout(selectionTimer);
    frameDoc?.getSelection()?.removeAllRanges();
    dismiss();
    try {
      if (to) {
        const { id: highlightId, createdAt, attachmentSha256, anchor, text, section, color: hlColor, annotation: hlAnnotation, author } = to;
        const restored = from
          ? await window.ziegel.highlights.update(id, highlightId, { color: hlColor, annotation: hlAnnotation ?? '' })
          : await window.ziegel.highlights.add(
              id,
              { attachmentSha256, anchor, text, section, color: hlColor, annotation: hlAnnotation, ...(author ? { author } : {}) },
              { id: highlightId, createdAt },
            );
        if (sourceId !== id) return;
        edits = new Map(edits).set(highlightId, restored);
      } else if (from) {
        await window.ziegel.highlights.delete(id, from.id);
        if (sourceId !== id) return;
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
      workbench.notify(`Could not ${direction} the highlight change.`, 'error');
    } finally {
      busy = false;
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
    if (popup.highlight && trimmed === (popup.highlight.annotation ?? '').trim()) {
      composer = false;
      return;
    }
    void save(popup.highlight?.color ?? color, trimmed);
  }

  async function writeClipboard(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      frameDoc?.getSelection()?.removeAllRanges();
      dismiss();
    } catch {
      workbench.notify('Could not copy to the clipboard.', 'error');
    }
  }

  function popupText(): string {
    return popup?.highlight?.text ?? popup?.selection?.text ?? '';
  }

  function closeOutside(event: PointerEvent) {
    if (!(event.target instanceof Node)) return;
    const inPopup =
      event.target instanceof Element &&
      Boolean(event.target.closest('[data-dom-highlight-popup]'));
    if (popup && !inPopup) {
      if (composer) saveComment();
      dismiss();
    }
  }
</script>

<svelte:window
  onkeydown={(event) => keydown(event, false)}
  onpointerdown={closeOutside}
  onpointerup={finishPointerSelection}
  onpointercancel={finishPointerSelection}
  onresize={() => { if (!composer) dismiss(); }}
/>

{#snippet toc(items: ReaderTocItem[], depth: number)}
  {#each items as item (item.id)}
    <button
      type="button"
      class="block w-full truncate rounded-sm py-1 pr-1 text-left text-xs hover:bg-sidebar-accent/60"
      class:bg-sidebar-accent={item.sectionIndex === sectionIndex && !item.fragment}
      style:padding-left="{8 + depth * 10}px"
      title={item.label}
      onclick={() => navigate(item)}
    >{item.label}</button>
    {#if item.children?.length}{@render toc(item.children, depth + 1)}{/if}
  {/each}
{/snippet}

<div
  class="reader relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
  bind:this={root}
  bind:clientWidth={readerWidth}
  bind:clientHeight={readerHeight}
>
  <div class="dom-tools chrome flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5 border-b px-1.5 py-0.5">
    <button
      type="button"
      class={icon}
      title="Side panel"
      aria-label="Side panel"
      aria-pressed={panel}
      class:bg-accent={panel}
      onclick={() => { panel = !panel; }}
    ><PanelLeft size={14} /></button>

    <div class="flex min-w-0 items-center gap-0.5 text-xs tabular-nums">
      {#if epub}
        <button type="button" class={icon} title="Previous chapter" aria-label="Previous chapter" disabled={sectionIndex === 0} onclick={() => navigate({ sectionIndex: sectionIndex - 1 })}><ChevronLeft size={14} /></button>
        <span class="shrink-0 whitespace-nowrap px-0.5 text-muted-foreground">{sectionIndex + 1} / {manifest?.sectionCount ?? '–'}</span>
        <button type="button" class={icon} title="Next chapter" aria-label="Next chapter" disabled={!manifest || sectionIndex + 1 >= manifest.sectionCount} onclick={() => navigate({ sectionIndex: sectionIndex + 1 })}><ChevronRight size={14} /></button>
      {:else if source.url}
        <button type="button" class={icon} title="Open original URL" aria-label="Open original URL" onclick={() => openUrl(source.url!)}><Globe size={14} /></button>
      {/if}
      <button type="button" class={icon} title="Decrease font size" aria-label="Decrease font size" disabled={zoom <= 70} onclick={() => { setZoom(zoom - 10); }}><Minus size={14} /></button>
      <button type="button" class="{paneButton} shrink-0 px-1.5 tabular-nums" title="Reset font size" aria-label="Reset font size" onclick={() => { setZoom(100); }}>{zoom}%</button>
      <button type="button" class={icon} title="Increase font size" aria-label="Increase font size" disabled={zoom >= 200} onclick={() => { setZoom(zoom + 10); }}><Plus size={14} /></button>
    </div>

    <div class="flex items-center gap-0.5">
      {#each colors as swatch, index (swatch)}
        <button
          type="button"
          class="swatch-button grid size-5 place-items-center rounded-sm hover:bg-accent"
          title={`${swatch} (${index + 1})`}
          aria-label={`Select ${swatch}`}
          aria-pressed={color === swatch}
          onclick={() => { color = swatch; }}
        >
          <span class="swatch size-3" data-active={color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
        </button>
      {/each}
      <button
        type="button"
        class={icon}
        title="Highlight on select"
        aria-label="Highlight on select"
        aria-pressed={autoHighlight}
        class:bg-accent={autoHighlight}
        onclick={() => { autoHighlight = !autoHighlight; }}
      ><Highlighter size={14} /></button>
      <button
        type="button"
        class={icon}
        title={`Undo highlight change (${formatShortcut('Z')})`}
        aria-label="Undo highlight change"
        disabled={busy || !undo.length}
        onclick={() => void replay('undo')}
      ><Undo2 size={14} /></button>
      <button
        type="button"
        class={icon}
        title={`Redo highlight change (${formatShortcut('Shift', 'Z')})`}
        aria-label="Redo highlight change"
        disabled={busy || !redo.length}
        onclick={() => void replay('redo')}
      ><Redo2 size={14} /></button>
      <button
        type="button"
        class={icon}
        title={`Find (${formatShortcut('F')})`}
        aria-label="Find"
        aria-pressed={findOpen}
        class:bg-accent={findOpen}
        onclick={() => toggleFind()}
      ><Search size={14} /></button>
      <button
        type="button"
        class={icon}
        title="Linked note"
        aria-label="Linked note"
        aria-pressed={linkedNoteOpen}
        class:bg-accent={linkedNoteOpen}
        onclick={toggleLinkedNote}
      ><NotebookText size={14} /></button>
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
          ...(source.url ? [{ label: 'Open original URL', action: () => openUrl(source.url!) }] : []),
          { label: 'Open externally', action: () => void workbench.run(() => window.ziegel.sources.openAttachmentExternal(sourceId)) },
          { label: 'Reveal in folder', action: () => void workbench.run(() => window.ziegel.sources.revealAttachment(sourceId)) },
          { label: 'Edit metadata', action: () => onOpenSourceInspector(sourceId) },
        ]}
      >
        {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
      </DropdownMenu>
    </div>
  </div>

  {#if findOpen}
    <form class="flex h-8 shrink-0 items-center gap-1 border-b px-2" onsubmit={(event) => { event.preventDefault(); stepHit(1); }}>
      <input
        bind:this={findInput}
        bind:value={query}
        class="ziegel-field-focus h-6 w-56 min-w-0 rounded-sm border border-input px-2 text-xs"
        aria-label="Find in attachment"
        placeholder="Find in attachment"
        onkeydown={(event) => {
          if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); stepHit(-1); }
        }}
      />
      <span class="whitespace-nowrap px-1 text-2xs tabular-nums text-muted-foreground" aria-live="polite">
        {searching ? 'Searching…' : hits.length ? `${hitIndex + 1} / ${hits.length}` : query.trim() ? '0 / 0' : ''}
      </span>
      <button type="button" class={icon} aria-label="Previous result" title="Previous match" disabled={!hits.length} onclick={() => stepHit(-1)}><ChevronUp size={14} /></button>
      <button type="submit" class={icon} aria-label="Next result" title="Next match" disabled={!hits.length}><ChevronDown size={14} /></button>
      <button type="button" class={icon} aria-label="Close find" title="Close find" onclick={() => toggleFind(false)}><X size={14} /></button>
    </form>
  {/if}

  <div class="flex min-h-0 flex-1">
    {#if panel}
      <aside class="flex w-56 max-w-[45%] shrink-0 flex-col border-r bg-sidebar" aria-label="Reader side panel">
        <div class="flex h-7 shrink-0 justify-center border-b">
          <button type="button" class={icon} aria-label="Annotations" title="Annotations" aria-pressed={tab === 'annotations'} class:bg-accent={tab === 'annotations'} onclick={() => { tab = 'annotations'; }}><Highlighter size={14} /></button>
          <button type="button" class={icon} aria-label="Outline" title="Outline" aria-pressed={tab === 'outline'} class:bg-accent={tab === 'outline'} onclick={() => { tab = 'outline'; }}><ListTree size={14} /></button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto p-1">
          {#if tab === 'outline'}
            {#if manifest?.toc.length}
              {@render toc(manifest.toc, 0)}
            {:else if epub && manifest?.sections.length}
              {#each manifest.sections as section (section.index)}
                <button
                  type="button"
                  class="block w-full truncate rounded-sm px-2 py-1 text-left text-xs hover:bg-sidebar-accent/60"
                  class:bg-sidebar-accent={section.index === sectionIndex}
                  onclick={() => navigate({ sectionIndex: section.index })}
                >{section.title ?? `Chapter ${section.index + 1}`}</button>
              {/each}
            {:else}
              <p class="px-2 py-1 text-xs text-muted-foreground">No document outline.</p>
            {/if}
          {:else}
            {#each highlights as highlight (highlight.id)}
              {@const anchor = highlight.anchor}
              {@const current = isCurrent(highlight) && anchor.kind !== 'pdf'}
              <button
                type="button"
                class="flex w-full gap-2 rounded-sm px-2 py-1.5 text-left enabled:hover:bg-sidebar-accent/60 disabled:opacity-60"
                disabled={!current}
                onclick={() => {
                  if (anchor.kind !== 'pdf') navigate({ sectionIndex: anchor.sectionIndex, highlightId: highlight.id });
                }}
              >
                <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${highlight.color})`}></span>
                <span class="min-w-0 flex-1">
                  <span class="line-clamp-2 text-xs">{highlight.text || highlight.annotation || 'Annotation'}</span>
                  {#if highlight.annotation && highlight.text}<span class="line-clamp-2 text-xs text-muted-foreground">{highlight.annotation}</span>{/if}
                  {#if !current}<span class="block text-2xs text-muted-foreground">Original attachment changed</span>{/if}
                </span>
                {#if highlight.section}
                  <span class="max-w-[40%] shrink-0 truncate text-2xs text-muted-foreground" title={highlight.section}>{highlight.section}</span>
                {/if}
              </button>
            {:else}
              <p class="px-2 py-1 text-xs text-muted-foreground">No annotations yet.</p>
            {/each}
          {/if}
        </div>
      </aside>
    {/if}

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
  </div>

  {#if popup}
    <div
      class="absolute z-30 overflow-auto rounded-lg border bg-popover p-1 shadow-popover"
      class:w-72={composer}
      class:w-max={!composer}
      bind:offsetWidth={popupWidth}
      bind:offsetHeight={popupHeight}
      data-dom-highlight-popup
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
            if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-dom-highlight-popup]'))) saveComment();
          }}
          onkeydown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); saveComment(); }
            if (event.key === 'Escape') { event.stopPropagation(); composer = false; frame?.focus({ preventScroll: true }); }
          }}
        ></textarea>
        <div class="flex items-center justify-between gap-2 px-1">
          <span class="text-2xs text-muted-foreground">↵ save · ⇧↵ newline · esc</span>
          <button type="button" class={paneButton} disabled={busy} onclick={saveComment}>Save</button>
        </div>
      {:else}
        <div class="flex h-6 items-center gap-0.5">
          {#each colors as swatch (swatch)}
            <button
              type="button"
              class={icon}
              title={swatch}
              aria-label={`Highlight in ${swatch}`}
              disabled={busy}
              onclick={() => void save(swatch)}
            >
              <span class="swatch size-3.5" data-active={popup.highlight?.color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
            </button>
          {/each}
          <span class="mx-0.5 h-4 w-px bg-border"></span>
          {#if popup.highlight}
            {@const highlightId = popup.highlight.id}
            {#if popup.highlight.author?.name}
              <span class="max-w-28 truncate px-1 text-2xs text-muted-foreground" title={popup.highlight.author.name}>{popup.highlight.author.name}</span>
            {/if}
            <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => void writeClipboard(popupText())}><Copy size={14} /></button>
            <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={() => void writeClipboard(`@${source.citekey}`)}><Quote size={14} /></button>
            <button type="button" class={icon} title="Edit comment" aria-label="Edit comment" disabled={busy} onclick={editComment}><MessageSquare size={14} /></button>
            <button type="button" class={icon} title="Show in note" aria-label="Show in note" onclick={() => { onOpenLinkedNote(sourceId, highlightId); dismiss(); }}><ArrowUpRight size={14} /></button>
            <button type="button" class="{icon} text-destructive" title="Delete highlight" aria-label="Delete highlight" disabled={busy} onclick={() => void remove()}><Trash2 size={14} /></button>
          {:else}
            <button type="button" class={icon} title="Comment (C)" aria-label="Comment" disabled={busy} onclick={editComment}><MessageSquarePlus size={14} /></button>
            <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => void writeClipboard(popupText())}><Copy size={14} /></button>
            <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={() => void writeClipboard(`@${source.citekey}`)}><Quote size={14} /></button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .reader { container-type: inline-size; container-name: dom-reader; }
  @container dom-reader (max-width: 380px) {
    .dom-tools .reader-icon { width: 20px; }
    .dom-tools .swatch-button { width: 17px; }
  }
  .swatch { display: block; border-radius: 50%; background: var(--dot); box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.12); }
  .swatch[data-active] { outline: 1px solid var(--dot); outline-offset: 2px; }
</style>
