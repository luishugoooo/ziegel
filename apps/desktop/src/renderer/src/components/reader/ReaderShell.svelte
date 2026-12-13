<script module lang="ts">
  export const readerIcon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40';
  export const readerButton = 'rounded-sm px-2 py-1 text-xs hover:bg-accent disabled:opacity-40';
  export type ReaderMode = 'paper' | 'sepia' | 'night';
</script>

<script lang="ts">
  import { modals } from '../../lib/stores/modals.svelte';
  import {readerId} from '../../lib/workspace-layout';
  import { sourceAttachments, attachmentMenuLabel,canEmbedHighlight, highlightsInReadingOrder, isFreehandHighlight, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { BookOpen, Check, ChevronDown, ChevronUp, CircleCheck, Ellipsis, Highlighter, LayoutGrid, ListTree, BookPlus, PanelLeft, Redo2, Search, Undo2, X } from 'lucide-svelte';
  import { type Snippet, tick, untrack } from 'svelte';
  import { type AutoReadTrackingOptions, startAutoReadTracking } from '../../lib/auto-read';
  import { formatShortcut } from '../../lib/platform';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { annotationText } from '../notes/comment-references';
  import { dragHighlight } from '../notes/highlight-transfer';
  import { colors } from '../pdf/pdf-model';
  import DropdownMenu, { type MenuEntry } from '../ui/DropdownMenu.svelte';
  import HighlightPopover from './HighlightPopover.svelte';
  import type { HighlightController } from './highlights.svelte';

  type Tracking = Pick<AutoReadTrackingOptions, 'kind' | 'scrollTargets' | 'sample'> & { frame?: Document };
  type Tab = 'annotations' | 'outline' | 'pages' | 'references';
  let {
    source, controller, onOpenSourceInspector,
    root = $bindable(), width = $bindable(0), height = $bindable(0),
    mode = $bindable('paper'), findOpen = $bindable(false), query = $bindable(''),
    findStatus, findCount, findUnavailable, onFindStep, onFindInput, focusContent,
    tracking, navigation, tools, options = [], children, overlay, outline, thumbnails,
    references, annotationLocation, onAnnotation, citation,
    highlightActions, highlightDetails, colorTools = false, onAutoHighlight,
    beforeEscape, afterEscape, onShortcut, keepHighlightOnPointerDown,
  }: {
    source: SourceItem;
    controller: HighlightController;
    onOpenSourceInspector: (sourceId: string) => void;
    root?: HTMLDivElement;
    width?: number;
    height?: number;
    mode?: ReaderMode;
    findOpen?: boolean;
    query?: string;
    findStatus: string;
    findCount: number;
    findUnavailable?: string;
    onFindStep: (direction: number) => void;
    onFindInput?: () => void;
    focusContent: () => void;
    tracking: () => Tracking | undefined;
    navigation: Snippet;
    tools?: Snippet;
    options?: MenuEntry[];
    children: Snippet;
    overlay?: Snippet;
    outline: Snippet;
    thumbnails?: Snippet;
    references?: Snippet;
    annotationLocation?: (highlight: SourceHighlight) => string | undefined;
    onAnnotation: (highlight: SourceHighlight) => void;
    citation: () => string;
    highlightActions?: Snippet;
    highlightDetails?: Snippet;
    colorTools?: boolean;
    onAutoHighlight?: () => void;
    beforeEscape?: () => boolean;
    afterEscape?: () => boolean;
    onShortcut?: (event: KeyboardEvent) => void;
    keepHighlightOnPointerDown?: (target: Element) => boolean;
  } = $props();

  let panel = $state(false);
  let tab = $state<Tab>('annotations');
  let findInput = $state<HTMLInputElement>();
  const isRead = $derived(workbench.sources.isSourceRead(source));
  const sourceId = $derived(source.id);
  const attachmentSha = $derived(source.attachment?.sha256 ?? '');
  const activeProjectId = $derived(workbench.project.snapshot?.project.meta.id);
  let filter = $state('');
  let color = $state<SourceHighlight['color']>();
  const entries = $derived(highlightsInReadingOrder(controller.highlights));
  const filtered = $derived.by(() => {
    const term = filter.trim().toLowerCase();
    return entries.filter(h => {
      if (color && h.color !== color) return false;
      if (!term) return true;
      return [h.text, h.annotation, annotationText(h.annotation ?? '', workbench.project.noteLinks, workbench.project.sourcesByCitekey), h.section, annotationLocation?.(h)]
        .some(value => value?.toLowerCase().includes(term));
    });
  });
  const tabs = $derived([
    { id: 'annotations' as const, label: 'Annotations', icon: Highlighter },
    { id: 'outline' as const, label: 'Outline', icon: ListTree },
    ...(thumbnails ? [{ id: 'pages' as const, label: 'Page thumbnails', icon: LayoutGrid }] : []),
    ...(references ? [{ id: 'references' as const, label: 'References and cited by', icon: BookOpen }] : []),
  ]);
  const activeTab = $derived(tabs.some(({ id }) => id === tab) ? tab : 'annotations');

  $effect(() => {
    const id = sourceId;
    const projectId = activeProjectId;
    const readerKey = workbench.sources.readUserKey;
    const enabled = workbench.sources.autoMarkAsRead && workbench.sources.canMarkSourceRead;
    const element = root;
    const override = workbench.sources.readOverrides[id];
    const suppressed = override?.reader === readerKey && override?.sha === attachmentSha && override?.suppressed;
    if (!enabled || isRead || suppressed || !element || !projectId || !readerKey) return;
    const config = tracking();
    if (!config) return;
    const { frame, ...options } = config;
    return startAutoReadTracking({
      ...options,
      sourceId: id, projectId, readerKey,
      sha: attachmentSha,
      targets: [element, frame],
      selectionTargets: frame ? [frame] : undefined,
      isActive: () =>
        document.visibilityState === 'visible' &&
        (document.hasFocus() || Boolean(frame?.hasFocus())) &&
        workbench.layout.focusedPane.activeId === readerId(id,attachmentSha) &&
        !element.closest('[hidden]') && element.offsetParent !== null,
      sample: () => untrack(options.sample),
      onMarkRead: () => workbench.sources.setSourceRead(id, true, { manual: false }),
    });
  });

  function annotationFallback(highlight: SourceHighlight) {
    if (!isFreehandHighlight(highlight) || highlight.anchor.kind !== 'pdf') return 'Annotation';
    return highlight.anchor.strokes?.[0]?.style === 'pen' ? 'Freehand drawing' : 'Freehand highlight';
  }

  function toggleFind(open = !findOpen) {
    findOpen = open;
    if (open) void tick().then(() => { findInput?.focus(); findInput?.select(); });
    else focusContent();
  }

  export function openFind() {
    toggleFind(true);
    return true;
  }

  function closeOutside(event: PointerEvent) {
    const target = event.target;
    if (!controller.popup || !(target instanceof Element)) return;
    if (root?.contains(target) &&
        (target.closest('[data-highlight-popup]') || keepHighlightOnPointerDown?.(target))) return;
    controller.saveComment();
    controller.dismiss();
  }

  export function handleKey(event: KeyboardEvent, inFrame = false) {
    if (event.defaultPrevented || event.isComposing || root?.closest('[hidden]')) return;
    if (!inFrame && workbench.layout.focusedPane.activeId !== readerId(source.id,attachmentSha)) return;
    const target = event.target as HTMLElement | null;
    if (!inFrame && target && target !== document.body && !root?.contains(target)) return;
    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    const editable = target?.isContentEditable || target?.closest?.('input,textarea,select');
    if (key === 'escape') {
      if (!beforeEscape?.()) {
        if (controller.composer) controller.cancelComment();
        else if (controller.popup) { controller.clearSelection(); controller.dismiss(); }
        else if (findOpen) toggleFind(false);
        else if (!afterEscape?.()) return;
      }
      event.preventDefault();
      return;
    }

    if (mod && !event.altKey && !editable && !controller.composer) {
      const direction = key === 'z' ? (event.shiftKey ? 'redo' : 'undo')
        : key === 'y' && event.ctrlKey && !event.shiftKey ? 'redo' : undefined;
      if (direction && (direction === 'undo' ? controller.canUndo : controller.canRedo)) {
        event.preventDefault();
        event.stopPropagation();
        void controller.replay(direction);
        return;
      }
    }

    if (inFrame) onShortcut?.(event);
    if (event.defaultPrevented || mod || event.altKey || editable || controller.composer) return;
    const swatch = colors[Number(key) - 1];
    if (swatch && (controller.popup || colorTools || controller.autoHighlight)) {
      event.preventDefault();
      if (controller.popup) void controller.save(swatch);
      else controller.color = swatch;
    } else if (key === 'c' && controller.popup) {
      event.preventDefault();
      controller.editComment();
    }
  }
</script>

<svelte:window onkeydown={(event) => handleKey(event)} onpointerdown={closeOutside} />

<div class="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
  bind:this={root} bind:clientWidth={width} bind:clientHeight={height}>
  <div class="chrome flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5 border-b px-1.5 py-0.5">
    <button type="button" class={readerIcon} title="Side panel" aria-label="Side panel" aria-pressed={panel} class:bg-accent={panel} onclick={() => { panel = !panel; }}><PanelLeft size={14} /></button>
    {#if source.additionalAttachments?.length && source.attachment}
      {@const currentFile = source.attachment}
      {@const originalSource = workbench.project.sourcesById.get(sourceId) ?? source}
      <DropdownMenu label="Switch attachment" class="h-6 w-auto max-w-32 px-1 text-xs"
        items={sourceAttachments(originalSource).map(file => ({
          label: attachmentMenuLabel(originalSource, file),
          icon: file.sha256 === attachmentSha ? Check : undefined,
          action: () => workbench.layout.openTab({ kind: 'reader', sourceId, attachmentSha256: file.sha256 }),
        }))}>
        {#snippet trigger()}
          <span class="truncate">{attachmentMenuLabel(originalSource, currentFile)}</span><ChevronDown class="shrink-0" size={12} />
        {/snippet}
      </DropdownMenu>
    {/if}
    {@render navigation()}
    <div class="flex items-center gap-0.5">
      {@render tools?.()}
      {#if colorTools || controller.autoHighlight}
        {#each colors as swatch, index (swatch)}
          <button type="button" class={readerIcon} title={`${swatch} (${index + 1})`} aria-label={`Select ${swatch}`} aria-pressed={controller.color === swatch} onclick={() => { controller.color = swatch; }}>
            <span class="hl-dot" data-active={controller.color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
          </button>
        {/each}
      {/if}
      <button type="button" class={readerIcon} title={`Find (${formatShortcut('F')})`} aria-label="Find" aria-pressed={findOpen} class:bg-accent={findOpen} onclick={() => toggleFind()}><Search size={14} /></button>
      <button type="button" class={readerIcon} title="Create note from source…" aria-label="Create note from source…" onclick={() => modals.createNoteFromSource(sourceId)}><BookPlus size={14} /></button>
      {#if workbench.sources.canMarkSourceRead}
        <button type="button" class={readerIcon} title={isRead ? 'Mark as unread' : 'Mark as read'}
          aria-label={isRead ? 'Mark as unread' : 'Mark as read'} aria-pressed={isRead}
          class:bg-accent={isRead} class:text-ziegel-success={isRead}
          onclick={() => void workbench.sources.setSourceRead(source.id, !isRead)}><CircleCheck size={14} /></button>
      {/if}
      <DropdownMenu label="Reader options" title="Reader options" align="end" items={[
        { label: 'Highlight on select', icon: controller.autoHighlight ? Check : undefined, action: () => {
          controller.autoHighlight = !controller.autoHighlight;
          if (controller.autoHighlight) onAutoHighlight?.();
        } },
        { label: 'Undo highlight change', icon: Undo2, shortcut: formatShortcut('Z'), disabled: controller.busy || !controller.canUndo, action: () => void controller.replay('undo') },
        { label: 'Redo highlight change', icon: Redo2, shortcut: formatShortcut('Shift', 'Z'), disabled: controller.busy || !controller.canRedo, action: () => void controller.replay('redo') },
        { separator: true },
        ...(['paper', 'sepia', 'night'] as const).map((value) => ({
          label: value[0].toUpperCase() + value.slice(1), icon: mode === value ? Check : undefined, action: () => { mode = value; },
        })),
        { separator: true },
        ...options,
        { label: 'Open externally', action: () => void workbench.project.run(() => window.ziegel.sources.openAttachmentExternal(source.id,attachmentSha)) },
        { label: 'Reveal in folder', action: () => void workbench.project.run(() => window.ziegel.sources.revealAttachment(source.id,attachmentSha)) },
        { label: 'Edit metadata', action: () => onOpenSourceInspector(source.id) },
      ]}>
        {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
      </DropdownMenu>
    </div>
  </div>

  {#if findOpen}
    <form class="flex h-8 shrink-0 items-center gap-1 border-b px-2" onsubmit={(event) => { event.preventDefault(); if (!findUnavailable) onFindStep(1); }}>
      {#if findUnavailable}
        <span class="flex-1 text-xs text-muted-foreground">{findUnavailable}</span>
      {:else}
        <input bind:this={findInput} bind:value={query} oninput={onFindInput}
          class="ziegel-field-focus h-6 w-56 min-w-0 rounded-sm border border-input px-2 text-xs"
          aria-label="Find in attachment" placeholder="Find in attachment"
          onkeydown={(event) => { if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); onFindStep(-1); } }} />
        <span class="whitespace-nowrap px-1 text-2xs tabular-nums text-muted-foreground" aria-live="polite">{findStatus}</span>
        <button type="button" class={readerIcon} aria-label="Previous match" disabled={!findCount} onclick={() => onFindStep(-1)}><ChevronUp size={14} /></button>
        <button type="submit" class={readerIcon} aria-label="Next match" disabled={!findCount}><ChevronDown size={14} /></button>
      {/if}
      <button type="button" class={readerIcon} aria-label="Close find" onclick={() => toggleFind(false)}><X size={14} /></button>
    </form>
  {/if}

  <div class="flex min-h-0 flex-1">
    {#if panel}
      <aside class="flex w-56 max-w-[45%] shrink-0 flex-col border-r bg-sidebar" aria-label="Reader side panel">
        <div class="flex h-7 shrink-0 justify-center border-b">
          {#each tabs as item (item.id)}
            <button type="button" class={readerIcon} aria-label={item.label} title={item.label} aria-pressed={activeTab === item.id} class:bg-accent={activeTab === item.id} onclick={() => { tab = item.id; }}>
              <item.icon size={14} />
            </button>
          {/each}
        </div>
        {#if activeTab === 'annotations' && entries.length}
          <div class="grid shrink-0 gap-1 border-b p-2 pb-1">
            <input type="search" aria-label="Filter annotations" placeholder="Filter annotations…" bind:value={filter}
              class="ziegel-field-focus h-6 w-full min-w-0 rounded-sm border bg-background px-1.5 text-xs" />
            <div class="flex flex-wrap items-center">
              <button type="button" class={readerButton} class:bg-accent={!color} aria-pressed={!color} onclick={() => {color = undefined;}}>All</button>
              {#each colors as swatch (swatch)}
                <button type="button" class={readerIcon} title={swatch} aria-label={`Filter by ${swatch}`} aria-pressed={color === swatch} onclick={() => {color = color === swatch ? undefined : swatch;}}>
                  <span class="hl-dot" data-active={color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
                </button>
              {/each}
              <span class="ml-auto text-2xs tabular-nums text-muted-foreground">{filtered.length}/{entries.length}</span>
            </div>
          </div>
        {/if}
        <div class="min-h-0 flex-1 overflow-auto p-1" data-pdf-scroll={thumbnails ? '' : undefined}>
          {#if activeTab === 'outline'}
            {@render outline()}
          {:else if activeTab === 'pages'}
            {@render thumbnails?.()}
          {:else if activeTab === 'references'}
            {@render references?.()}
          {:else}
            {#each filtered as highlight (highlight.id)}
              {@const current = controller.isCurrent(highlight)}
              {@const label = annotationLocation?.(highlight)}
              {@const comment = annotationText(highlight.annotation ?? '', workbench.project.noteLinks, workbench.project.sourcesByCitekey)}
              {@const draggable = current && !highlight.id.startsWith('__freehand_') && canEmbedHighlight(highlight)}
              <div class="group relative">
                <button type="button" class="flex w-full gap-2 rounded-sm px-2 py-1.5 text-left enabled:hover:bg-sidebar-accent/60 disabled:opacity-60"
                  {draggable} ondragstart={(event) => dragHighlight(event, highlight)}
                  title={draggable ? 'Drag to embed in a note' : undefined}
                  disabled={!current || highlight.id.startsWith('__freehand_')} onclick={() => onAnnotation(highlight)}>
                  <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${highlight.color})`}></span>
                  <span class="min-w-0 flex-1">
                    {#if label || draggable}
                      <span class="block h-5 truncate pr-5 text-2xs tabular-nums text-muted-foreground" title={label}>{label || 'Highlight'}</span>
                    {/if}
                    <span class="line-clamp-4 text-xs">{highlight.text || comment || annotationFallback(highlight)}</span>
                    {#if highlight.annotation && highlight.text}<span class="line-clamp-4 text-xs text-muted-foreground">{comment}</span>{/if}
                    {#if !current}<span class="block text-2xs text-muted-foreground">Original attachment changed</span>{/if}
                  </span>
                </button>
                {#if draggable}
                  <button type="button" class="{readerIcon} absolute right-1 top-0.5 opacity-0 focus-visible:opacity-100 group-hover:opacity-100" title="Add to note…" aria-label="Add to note…"
                    onclick={() => modals.addHighlightToNote(highlight)}><BookPlus size={13} /></button>
                {/if}
              </div>
            {:else}
              <p class="px-2 py-1 text-xs text-muted-foreground">{entries.length ? 'No matching annotations.' : 'No annotations yet.'}</p>
            {/each}
          {/if}
        </div>
      </aside>
    {/if}
    {@render children()}
  </div>

  <HighlightPopover {controller} {width} {height} {citation} actions={highlightActions} details={highlightDetails} />
  {@render overlay?.()}
</div>
