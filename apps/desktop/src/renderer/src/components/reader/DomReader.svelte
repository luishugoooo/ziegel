<script lang="ts">
  import type { HighlightColor, SourceHighlight, SourceItem } from '@ziegel/shared';
  import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Ellipsis, Globe, Highlighter, MessageSquarePlus, Minus, NotebookText, PanelLeft, Plus, Redo2, Search, Undo2, X } from 'lucide-svelte';
  import { tick } from 'svelte';
  import type { HighlightInput, ReaderManifest, ReaderSearchHit, ReaderSectionContent, ReaderTocItem } from '../../../../shared/ipc';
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
  }

  let { source, jumpTarget, onConsumeJumpTarget, linkedNoteOpen, onOpenLinkedNote, onOpenSourceInspector }: Props = $props();
  type Change = { before?: SourceHighlight; after?: SourceHighlight };
  type Selection = NonNullable<ReturnType<typeof captureSelectionAnchor>>;
  type Location = { sectionIndex: number; fragment?: string; highlightId?: string; hit?: ReaderSearchHit };
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40';
  const button = 'rounded-sm px-2 py-1 hover:bg-accent disabled:opacity-40';
  const modes = ['paper', 'sepia', 'night'] as const;
  const palettes = {
    paper: ['#faf8f4', '#292522', '#8c452e', '#f4d681', '#edb09b', '#c0d6ad', '#bdccda'],
    sepia: ['#f3e7d2', '#473626', '#8c452e', '#e8c573', '#e6a48c', '#b7ca9e', '#b1c3d0'],
    night: ['#24201e', '#e4d9cf', '#f0aa91', '#665025', '#743f35', '#435538', '#3d505f'],
  };
  let root: HTMLDivElement;
  let frame = $state<HTMLIFrameElement>();
  let frameDoc = $state.raw<Document>();
  let style = $state.raw<HTMLStyleElement>();
  let sha = $derived(source.attachment?.sha256 ?? '');
  let epub = $derived(source.attachment?.kind === 'epub');
  let manifest = $state.raw<ReaderManifest>();
  let content = $state.raw<ReaderSectionContent>();
  let destination = $state.raw<Location>({ sectionIndex: 0 });
  let sectionIndex = $derived(destination.sectionIndex);
  let error = $state('');
  let manifestError = $state(false);
  let retry = $state(0);
  let panel = $state<'annotations' | 'outline' | null>(null);
  let mode = $state<(typeof modes)[number]>('paper');
  let zoom = $state(100);
  let findOpen = $state(false);
  let findInput = $state<HTMLInputElement>();
  let query = $state('');
  let searching = $state(false);
  let hits = $state.raw<ReaderSearchHit[]>([]);
  let hitIndex = $state(0);
  let activeHit = $derived(findOpen ? hits[hitIndex] : undefined);
  let color = $state<HighlightColor>('amber');
  let popup = $state.raw<{ rect: DOMRectReadOnly; selection?: Selection; highlight?: SourceHighlight }>();
  let composer = $state(false);
  let comment = $state('');
  let commentInput = $state<HTMLTextAreaElement>();
  let busy = $state(false);
  let undo = $state.raw<Change[]>([]);
  let redo = $state.raw<Change[]>([]);
  let highlights = $derived(source.highlights);

  $effect(() => {
    const id = source.id;
    const expected = sha;
    void retry;
    let current = true;
    manifestError = false;
    window.ziegel.sources.getReaderManifest(id).then((result) => {
      if (!current) return;
      if (result?.attachmentSha256 === expected) manifest = result;
      else manifestError = true;
    }).catch(() => { if (current) manifestError = true; });
    return () => { current = false; };
  });

  $effect(() => {
    const id = source.id;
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
    const [paper, ink, link, amber, ziegel, sage, slate] = palettes[mode];
    stylesheet.textContent = `
      :root { color-scheme: ${mode === 'night' ? 'dark' : 'light'}; background: ${paper} !important; font-size: ${zoom}% !important; }
      body { box-sizing: border-box; max-width: 72ch; min-width: 0; margin: 0 auto !important; padding: 2rem clamp(1rem, 5vw, 3rem) 4rem !important; background: ${paper} !important; color: ${ink} !important; font: 1.075rem/1.7 Georgia, serif !important; overflow-wrap: break-word; }
      a, [data-ziegel-external-href] { color: ${link} !important; cursor: pointer; }
      img, video, svg { max-width: 100%; height: auto; }
      pre { overflow-x: auto; }
      mark[data-ziegel-hl] { color: inherit; cursor: pointer; border-radius: 2px; }
      mark[data-ziegel-color="amber"] { background: ${amber}; }
      mark[data-ziegel-color="ziegel"] { background: ${ziegel}; }
      mark[data-ziegel-color="sage"] { background: ${sage}; }
      mark[data-ziegel-color="slate"] { background: ${slate}; }
      mark[data-ziegel-active] { outline: 1px solid ${link}; }
      mark[data-ziegel-pulse] { animation: pulse 1.1s ease-out; }
      @keyframes pulse { 35% { background: ${link}; color: ${paper}; } }
      @media (prefers-reduced-motion: reduce) { mark[data-ziegel-pulse] { animation: none; } }
    `;
  });

  $effect(() => {
    const doc = frameDoc;
    if (!doc) return;
    const index = sectionIndex;
    const hit = activeHit;
    const section = content;
    const ranges = highlights.filter(isCurrent).flatMap((highlight) => {
      const anchor = highlight.anchor;
      return anchor.kind !== 'pdf' && anchor.sectionIndex === index
        && (anchor.kind !== 'epub' || anchor.spineHref === section?.href) ? [{ highlight, quote: anchor.quote }] : [];
    });
    clearHighlightMarks(doc);
    const hasHit = Boolean(hit?.sectionIndex === index && section);
    if (!ranges.length && !hasHit) return;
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
        return;
      }
    }
    applyHighlightMarks(doc, map, marks);
  });

  $effect(() => {
    const target = jumpTarget;
    if (!target) return;
    const highlight = source.highlights.find(({ id }) => id === target.highlightId);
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
    void tick().then(() => {
      if (doc !== frameDoc || next !== destination) return;
      if (next.highlightId || next.hit) {
        const id = next.highlightId ?? '__find';
        const marks = doc.querySelectorAll<HTMLElement>(`mark[data-ziegel-hl="${CSS.escape(id)}"]`);
        const visibleMark = Array.from(marks).find((mark) => mark.getClientRects().length > 0);
        visibleMark?.scrollIntoView({ block: 'center' });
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
        doc.defaultView?.scrollTo(0, 0);
      }
    });
  });

  $effect(() => {
    const term = findOpen ? query.trim() : '';
    const id = source.id;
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

  function isCurrent(highlight: SourceHighlight) {
    return highlight.attachmentSha256 === sha && highlight.anchor.kind === source.attachment?.kind;
  }

  function dismiss() {
    popup = undefined;
    composer = false;
  }

  function navigate(next: Location) {
    if (!Number.isInteger(next.sectionIndex) || next.sectionIndex < 0 ||
      (manifest && next.sectionIndex >= manifest.sectionCount)) return;
    dismiss();
    frameDoc?.getSelection()?.removeAllRanges();
    for (const mark of frameDoc?.querySelectorAll('mark[data-ziegel-pulse]') ?? []) {
      mark.removeAttribute('data-ziegel-pulse');
      mark.removeAttribute('data-ziegel-active');
    }
    destination = next;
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

  $effect(() => {
    const doc = frameDoc;
    if (!doc) return;
    let selectionTimer: ReturnType<typeof setTimeout>;
    function inspect() {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        if (composer) return;
        const selection = captureSelectionAnchor(doc!);
        const rect = doc!.getSelection()?.rangeCount ? doc!.getSelection()?.getRangeAt(0).getBoundingClientRect() : undefined;
        if (selection && rect) popup = { selection, rect: parentRect(rect) };
        else if (popup?.selection) dismiss();
      }, 65);
    }
    doc.addEventListener('selectionchange', inspect);
    doc.addEventListener('focusin', focusPane);
    doc.addEventListener('pointerdown', focusPane);
    doc.addEventListener('click', frameClick);
    doc.addEventListener('keydown', keydown);
    doc.addEventListener('scroll', dismiss);
    return () => {
      clearTimeout(selectionTimer);
      doc.removeEventListener('selectionchange', inspect);
      doc.removeEventListener('focusin', focusPane);
      doc.removeEventListener('pointerdown', focusPane);
      doc.removeEventListener('click', frameClick);
      doc.removeEventListener('keydown', keydown);
      doc.removeEventListener('scroll', dismiss);
    };
  });

  function focusPane() {
    const pane = workbench.panes.find((item) => item.activeId === `reader:${source.id}`);
    if (pane) workbench.focusPane(pane.id);
  }

  function parentRect(rect: DOMRectReadOnly) {
    const bounds = frame?.getBoundingClientRect();
    return new DOMRect((bounds?.left ?? 0) + rect.left, (bounds?.top ?? 0) + rect.top, rect.width, rect.height);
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
      composer = false;
      popup = { highlight, rect: parentRect(mark.getBoundingClientRect()) };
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
    else onOpenLinkedNote(source.id);
  }

  function toggleFind() {
    findOpen = !findOpen;
    if (findOpen) void tick().then(() => findInput?.select());
    else frame?.focus();
  }

  function stepHit(direction: number) {
    if (!hits.length) return;
    hitIndex = (hitIndex + direction + hits.length) % hits.length;
    const hit = hits[hitIndex];
    navigate({ sectionIndex: hit.sectionIndex, hit });
  }

  function keydown(event: KeyboardEvent) {
    const inFrame = (event.target as Node | null)?.ownerDocument === frameDoc;
    if (!inFrame && (root?.closest('[hidden]') ||
      workbench.panes.find(({ id }) => id === workbench.focusedPaneId)?.activeId !== `reader:${source.id}`)) return;
    const modifier = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (inFrame && key === 'enter') {
      (event.target as HTMLElement | null)?.closest<HTMLElement>('a[role="link"]')?.click();
    } else if (modifier && key === 'f') {
      event.preventDefault();
      if (!findOpen) toggleFind();
      else findInput?.select();
    } else if (key === 'escape' && (popup || findOpen)) {
      event.preventDefault();
      if (popup) dismiss();
      else toggleFind();
    } else if (modifier && !composer && !(event.target as Element | null)?.closest?.('input,textarea,[contenteditable]') &&
      (key === 'z' || key === 'y')) {
      event.preventDefault();
      void replay(key === 'y' || event.shiftKey ? 'redo' : 'undo');
    }
  }

  function record(change: Change) {
    undo = [...undo, change];
    redo = [];
  }

  async function save(selected: HighlightColor, annotation?: string) {
    const current = popup;
    const section = content;
    if (!current || !section || busy) return;
    const before = current.highlight;
    const selection = current.selection;
    if (before?.color === selected && (annotation === undefined || annotation === (before.annotation ?? ''))) {
      composer = false;
      return;
    }
    const changes = { color: selected, ...(annotation !== undefined ? { annotation } : {}) };
    const id = source.id;
    color = selected;
    busy = true;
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
      workbench.pinOpenTab({ kind: 'reader', sourceId: id });
      record({ before, after });
      frameDoc?.getSelection()?.removeAllRanges();
      if (popup === current) {
        composer = false;
        popup = { highlight: after, rect: current.rect };
      }
    } catch {
      workbench.notify('Could not save the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function remove() {
    const before = popup?.highlight;
    if (!before || busy) return;
    busy = true;
    try {
      await window.ziegel.highlights.delete(source.id, before.id);
      record({ before });
      dismiss();
    } catch {
      workbench.notify('Could not delete the highlight.', 'error');
    } finally {
      busy = false;
    }
  }

  async function replay(direction: 'undo' | 'redo') {
    const history = direction === 'undo' ? undo : redo;
    const change = history.at(-1);
    if (busy || !change) return;
    const [from, to] = direction === 'undo' ? [change.after, change.before] : [change.before, change.after];
    busy = true;
    try {
      if (to) {
        const { id, createdAt, updatedAt: _updatedAt, sourceId, ...input } = to;
        if (from)
          await window.ziegel.highlights.update(sourceId, id, { color: to.color, annotation: to.annotation ?? '' });
        else await window.ziegel.highlights.add(sourceId, input, { id, createdAt });
      } else if (from) {
        await window.ziegel.highlights.delete(from.sourceId, from.id);
      }
      if (direction === 'undo') {
        undo = undo.slice(0, -1);
        redo = [...redo, change];
      } else {
        redo = redo.slice(0, -1);
        undo = [...undo, change];
      }
      dismiss();
    } catch {
      workbench.notify(`Could not ${direction} the highlight change.`, 'error');
    } finally {
      busy = false;
    }
  }

  function editAnnotation() {
    comment = popup?.highlight?.annotation ?? '';
    composer = true;
    void tick().then(() => commentInput?.focus());
  }

  function copyQuote() {
    const quote = popup?.highlight?.text ?? popup?.selection?.text;
    if (quote) void workbench.run(async () => {
      await navigator.clipboard.writeText(quote);
      frameDoc?.getSelection()?.removeAllRanges();
      dismiss();
    });
  }

  function closeOutside(event: PointerEvent) {
    if (popup && !(event.target as Element | null)?.closest?.('[data-dom-highlight-popup]')) dismiss();
  }

  function popupStyle(rect: DOMRectReadOnly) {
    const bounds = root.getBoundingClientRect();
    const width = Math.min(304, bounds.width - 12);
    const top = rect.top - bounds.top;
    const left = Math.min(bounds.width - width - 6, Math.max(6, rect.left + rect.width / 2 - bounds.left - width / 2));
    return `width:${width}px;left:${left}px;${top > (composer ? 190 : 110)
      ? `bottom:${bounds.bottom - rect.top + 6}px` : `top:${rect.bottom - bounds.top + 6}px`}`;
  }
</script>

<svelte:window onkeydown={keydown} onpointerdown={closeOutside} onresize={dismiss} />

{#snippet toc(items: ReaderTocItem[], depth: number)}
  <ul>
    {#each items as item (item.id)}
      <li>
        <button class="w-full rounded px-2 py-1 text-left hover:bg-accent" style:padding-left={`${8 + depth * 12}px`}
          class:bg-accent={item.sectionIndex === sectionIndex} onclick={() => navigate(item)}>{item.label}</button>
        {#if item.children?.length}{@render toc(item.children, depth + 1)}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

<div class="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background" bind:this={root}>
  <div class="flex h-9 shrink-0 items-center gap-0.5 border-b px-1.5 text-xs">
    <button class={icon} title="Sidebar" aria-label="Sidebar" aria-pressed={panel !== null} onclick={() => panel = panel ? null : 'annotations'}><PanelLeft size={14} /></button>
    {#if epub}
      <button class={icon} title="Previous chapter" aria-label="Previous chapter" disabled={sectionIndex === 0} onclick={() => navigate({ sectionIndex: sectionIndex - 1 })}><ChevronLeft size={14} /></button>
      <span class="shrink-0 tabular-nums">Ch. {sectionIndex + 1} / {manifest?.sectionCount ?? '…'}</span>
      <button class={icon} title="Next chapter" aria-label="Next chapter" disabled={!manifest || sectionIndex + 1 >= manifest.sectionCount} onclick={() => navigate({ sectionIndex: sectionIndex + 1 })}><ChevronRight size={14} /></button>
      <span class="min-w-0 truncate text-muted-foreground" title={content?.title}>{content?.title}</span>
    {:else if source.url}
      <button class={icon} title="Open original URL" aria-label="Open original URL" onclick={() => openUrl(source.url!)}><Globe size={14} /></button>
    {/if}
    <div class="flex-1"></div>
    <button class={icon} title="Decrease font size" aria-label="Decrease font size" disabled={zoom <= 70} onclick={() => zoom -= 10}><Minus size={13} /></button>
    <button class="{button} shrink-0 px-1 tabular-nums" title="Reset font size" aria-label="Reset font size" onclick={() => zoom = 100}>{zoom}%</button>
    <button class={icon} title="Increase font size" aria-label="Increase font size" disabled={zoom >= 200} onclick={() => zoom += 10}><Plus size={13} /></button>
    <DropdownMenu class="w-auto px-1" label="Reader theme" title="Reader theme" align="end" items={modes.map((item) => ({
      label: item.charAt(0).toUpperCase() + item.slice(1), action: () => mode = item,
    }))}>
      {#snippet trigger()}<span class="capitalize">{mode}</span>{/snippet}
    </DropdownMenu>
    <button class={icon} title="Find" aria-label="Find" aria-pressed={findOpen} onclick={toggleFind}><Search size={14} /></button>
    <button class={icon} title="Linked note" aria-label="Linked note" aria-pressed={linkedNoteOpen ?? false} class:bg-accent={linkedNoteOpen} onclick={toggleLinkedNote}><NotebookText size={14} /></button>
    <DropdownMenu label="Reader menu" align="end" items={[
      { label: 'Source details', action: () => onOpenSourceInspector(source.id) },
      { label: 'Open externally', action: () => void workbench.run(() => window.ziegel.sources.openAttachmentExternal(source.id)) },
      { label: 'Reveal in folder', action: () => void workbench.run(() => window.ziegel.sources.revealAttachment(source.id)) },
      { separator: true },
      { label: 'Undo highlight change', disabled: !undo.length || busy, action: () => void replay('undo') },
      { label: 'Redo highlight change', disabled: !redo.length || busy, action: () => void replay('redo') },
    ]}>
      {#snippet trigger()}<Ellipsis size={15} />{/snippet}
    </DropdownMenu>
  </div>
  {#if findOpen}
    <div class="flex shrink-0 items-center gap-1 border-b px-2 py-1 text-xs">
      <input bind:this={findInput} bind:value={query} class="h-6 min-w-0 flex-1 rounded-sm border bg-background px-2" aria-label="Find in attachment" placeholder="Find in attachment" onkeydown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); stepHit(event.shiftKey ? -1 : 1); }
      }} />
      <span class="shrink-0 text-muted-foreground" aria-live="polite">{searching ? 'Searching…' : hits.length ? `${hitIndex + 1} / ${hits.length}` : query.trim() ? 'No matches' : ''}</span>
      <button class={icon} aria-label="Previous result" disabled={!hits.length} onclick={() => stepHit(-1)}><ChevronUp size={14} /></button>
      <button class={icon} aria-label="Next result" disabled={!hits.length} onclick={() => stepHit(1)}><ChevronDown size={14} /></button>
      <button class={icon} aria-label="Close find" onclick={toggleFind}><X size={14} /></button>
    </div>
  {/if}
  <div class="flex min-h-0 flex-1">
    {#if panel}
      <aside class="flex w-44 max-w-[44%] shrink-0 flex-col border-r bg-sidebar text-xs">
        <div class="flex items-center gap-1 border-b p-1">
          <button class={button} aria-pressed={panel === 'annotations'} class:bg-accent={panel === 'annotations'} onclick={() => panel = 'annotations'}>Annotations</button>
          <button class={button} aria-pressed={panel === 'outline'} class:bg-accent={panel === 'outline'} onclick={() => panel = 'outline'}>Outline</button>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto p-1">
          {#if panel === 'outline'}
            {#if manifest?.toc.length}
              {@render toc(manifest.toc, 0)}
            {:else if epub && manifest?.sections.length}
              {#each manifest.sections as section (section.index)}
                <button class="w-full rounded px-2 py-1 text-left hover:bg-accent" onclick={() => navigate({ sectionIndex: section.index })}>{section.title ?? `Chapter ${section.index + 1}`}</button>
              {/each}
            {:else}
              <p class="p-2 text-muted-foreground">No document outline.</p>
            {/if}
          {:else}
            {#each highlights as highlight (highlight.id)}
              {@const anchor = highlight.anchor}
              {@const current = isCurrent(highlight) && anchor.kind !== 'pdf'}
              <button class="flex w-full gap-2 rounded px-2 py-1.5 text-left enabled:hover:bg-accent" disabled={!current} onclick={() => {
                if (anchor.kind !== 'pdf') navigate({ sectionIndex: anchor.sectionIndex, highlightId: highlight.id });
              }}>
                <span class="w-[3px] shrink-0 rounded" style:background={`var(--hl-${highlight.color})`}></span>
                <span class="min-w-0">
                  <span class="line-clamp-2">{highlight.text || highlight.annotation || 'Annotation'}</span>
                  {#if highlight.annotation && highlight.text}<span class="line-clamp-2 text-muted-foreground">{highlight.annotation}</span>{/if}
                  {#if !current}<span class="block text-muted-foreground">Original attachment changed</span>{/if}
                </span>
              </button>
            {:else}
              <p class="p-2 text-muted-foreground">No annotations yet.</p>
            {/each}
          {/if}
        </div>
      </aside>
    {/if}
    {#if error || (manifestError && !content)}
      <div class="grid flex-1 place-content-center gap-2 text-center text-sm text-muted-foreground">
        <p>{error || 'Could not open this attachment.'}</p>
        <button class={button} onclick={() => retry++}>Try again</button>
      </div>
    {:else if content}
      {#key content}
        <iframe bind:this={frame} title={content.title ?? source.title} sandbox="allow-same-origin" referrerpolicy="no-referrer" srcdoc={content.html} onload={onLoad} class="h-full min-w-0 flex-1 border-0"></iframe>
      {/key}
    {:else}
      <div class="grid flex-1 place-content-center text-sm text-muted-foreground" role="status">Loading…</div>
    {/if}
  </div>
  {#if popup}
    <div class="absolute z-10 rounded-md border bg-popover p-1.5 text-xs text-popover-foreground shadow-md" style={popupStyle(popup.rect)} data-dom-highlight-popup>
      {#if popup.highlight?.annotation && !composer}<p class="line-clamp-4 px-2 py-1">{popup.highlight.annotation}</p>{/if}
      <div class="flex flex-wrap items-center gap-0.5">
        {#each colors as swatch (swatch)}
          <button class="grid size-6 place-items-center rounded hover:bg-accent" title={swatch} aria-label={`Highlight in ${swatch}`}
            aria-pressed={(popup.highlight?.color ?? color) === swatch} disabled={busy}
            onclick={() => composer ? color = swatch : void save(swatch)}>
            <span class="size-3 rounded-full ring-1 ring-border" style:background={`var(--hl-${swatch})`}></span>
          </button>
        {/each}
        {#if popup.highlight}
          <button class={button} disabled={busy} onclick={() => void remove()}>Delete</button>
          <button class={icon} title="Undo" aria-label="Undo" disabled={busy || !undo.length} onclick={() => void replay('undo')}><Undo2 size={13} /></button>
          <button class={icon} title="Redo" aria-label="Redo" disabled={busy || !redo.length} onclick={() => void replay('redo')}><Redo2 size={13} /></button>
        {:else}
          <button class={icon} title="Highlight" aria-label="Highlight" disabled={busy} onclick={() => void save(color)}><Highlighter size={14} /></button>
        {/if}
        <button class={icon} title={popup.highlight?.annotation ? 'Edit note' : 'Add note'} aria-label={popup.highlight?.annotation ? 'Edit note' : 'Add note'} onclick={editAnnotation}><MessageSquarePlus size={14} /></button>
        <button class={button} onclick={copyQuote}>Copy quote</button>
      </div>
      {#if composer}
        <textarea bind:this={commentInput} bind:value={comment} rows="3" aria-label="Annotation" class="mt-1 w-full resize-none rounded border bg-background p-2"></textarea>
        <div class="flex justify-end gap-1">
          <button class={button} onclick={() => composer = false}>Cancel</button>
          <button class="{button} bg-accent" disabled={busy || (!popup.highlight && !comment.trim())}
            onclick={() => void save(color, comment.trim())}>Save note</button>
        </div>
      {/if}
    </div>
  {/if}
</div>
