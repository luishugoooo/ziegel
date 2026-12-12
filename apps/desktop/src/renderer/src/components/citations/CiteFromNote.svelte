<script lang="ts">
  import { highlightPage, type NoteSummary, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { ChevronLeft, Highlighter, NotebookText, Search } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { annotationText } from '../../../../shared/note-links';
  import { isMac } from '../../lib/platform';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { highlightIndex } from '../notes/note-highlights';
  import { byline } from '../notes/note-markdown';
  import { pdfPageLabel } from '../pdf/pdf-model';
  import { formatHighlightCitation, formatQuote, noteExcerpts } from '../typst/quote-note';
  import { formatTypstCodeCitation } from '../typst/typst-markup';
  import { rankSources } from '../typst/typst-language';
  import Input from '../ui/Input.svelte';
  import { formatApaCitation, formatApaGroupItem } from './apa';
  import {
    formatMarkdownGroupItem,
    formatMarkdownHighlightCitation,
    formatMarkdownInlineQuote,
    formatPageLocator,
    markdownNoteExcerpts,
    unescapeMarkdownLocator,
  } from './markdown-citations';

  interface Props {
    mode?: 'typst' | 'markdown';
    livePreview?: boolean;
    inGroup?: boolean;
    typstCodeMode?: boolean;
    source?: SourceItem;
    sources: SourceItem[];
    notes: NoteSummary[];
    preferEmbed?: boolean;
    onEmbed?: (id: string) => void;
    onInsert: (text: string) => void;
    onClose: () => void;
  }
  let {
    mode = 'typst',
    livePreview = true,
    inGroup = false,
    typstCodeMode = false,
    source,
    sources,
    notes,
    preferEmbed = false,
    onEmbed,
    onInsert,
    onClose,
  }: Props = $props();

  type Row = {
    key: string;
    text: string;
    detail?: string;
    source?: SourceItem;
    highlight?: SourceHighlight;
    insertion?: string;
    note?: NoteSummary;
  };

  type HighlightAction = 'cite' | 'intext' | 'inline' | 'embed';

  const MAX_CITE_OPTIONS = 100;
  let scoped = $state<string | undefined>();
  let selectedSource = $derived(
    scoped
      ? (workbench.project.sourcesById.get(scoped) ??
        sources.find((candidate) => candidate.id === scoped))
      : undefined,
  );
  let tab = $state<'Highlights' | 'Notes'>('Highlights');
  let filter = $state('');
  let pool = $derived(
    scoped ? (selectedSource ? [selectedSource] : []) : sources,
  );

  let active = $state(0);
  let hoveredAction = $state<HighlightAction | null>(null);
  let reader = $state<NoteSummary>();
  let heading = $derived(
    reader
      ? reader.title || reader.name
      : selectedSource
        ? byline(selectedSource) || selectedSource.title
        : 'Cite from note',
  );
  let noteMarkdown = $state<string>();
  let highlightsById = $derived(highlightIndex(sources));
  let knownCitekeys = $derived(new Set(sources.map((candidate) => candidate.citekey)));
  let excerpts = $derived(
    noteMarkdown === undefined
      ? []
      : mode === 'markdown'
        ? markdownNoteExcerpts(noteMarkdown, highlightsById)
        : noteExcerpts(noteMarkdown, highlightsById, knownCitekeys),
  );
  let loading = $state(false);
  let failed = $state(false);
  let input = $state<HTMLInputElement | null>(null);
  let list = $state<HTMLDivElement>();
  let canEmbed = $derived(mode === 'markdown' && !inGroup && !!onEmbed);
  let options = $derived.by((): Row[] => {
    const query = filter.trim().toLowerCase();
    const results: Row[] = [];
    if (reader) {
      for (let index = 0; index < excerpts.length; index++) {
        const excerpt = excerpts[index];
        if (query && !excerpt.text.toLowerCase().includes(query)) continue;
        results.push({ key: String(index), ...excerpt });
        if (results.length >= MAX_CITE_OPTIONS) break;
      }
      return results;
    }
    if (tab === 'Notes') {
      for (const note of notes) {
        if (
          scoped &&
          note.sourceId !== scoped &&
          note.path !== selectedSource?.notePath
        )
          continue;
        if (query && !`${note.title} ${note.name}`.toLowerCase().includes(query))
          continue;
        results.push({
          key: note.path,
          text: note.title || note.name,
          detail: note.path,
          note,
        });
        if (results.length >= MAX_CITE_OPTIONS) break;
      }
      return results;
    }
    const sourceMatches = query
      ? new Set(rankSources(pool, query).map(({ id }) => id))
      : null;
    for (const candidate of pool) {
      const matchWholeSource = !query || sourceMatches!.has(candidate.id);
      for (const highlight of candidate.highlights) {
        if (!highlight.text.trim() && !(canEmbed && highlight.annotation?.trim())) continue;
        if (
          !matchWholeSource &&
          !`${highlight.text} ${highlight.annotation ?? ''} ${highlight.section ?? ''}`
            .toLowerCase()
            .includes(query)
        )
          continue;
        results.push({
          key: highlight.id,
          text: highlight.text,
          detail: scoped ? undefined : candidate.title,
          source: candidate,
          highlight,
        });
        if (results.length >= MAX_CITE_OPTIONS) return results;
      }
    }
    return results;
  });
  let selected = $derived(options[active]);
  let selectedPage = $derived(selected?.highlight && highlightPage(selected.highlight));

  function highlightPageRange(row: Row) {
    const highlight = row.highlight;
    if (!highlight) return undefined;
    const page = highlightPage(highlight);
    if (page === undefined) return undefined;
    const labels = pageLabels(row);
    const startLabel = pdfPageLabel(page, labels);
    const lastPage =
      highlight.anchor.kind === 'pdf'
        ? highlight.anchor.continuations?.at(-1)?.page
        : undefined;
    const endLabel =
      lastPage !== undefined && lastPage !== page
        ? pdfPageLabel(lastPage, labels)
        : undefined;
    return { startLabel, endLabel };
  }

  let defaultAction: 'embed' | 'cite' = $derived(
    canEmbed && (preferEmbed || (selected?.highlight && !selected.highlight.text.trim()))
      ? 'embed'
      : 'cite',
  );
  let alternateAction: 'embed' | 'cite' = $derived(defaultAction === 'embed' ? 'cite' : 'embed');
  const secondary = { keys: isMac ? 'Meta+Enter' : 'Control+Enter', shortcut: isMac ? '⌘↵' : 'Ctrl ↵' };
  const primary = { keys: 'Enter', shortcut: '↵' };
  const highlightActions = $derived([
    { action: defaultAction, label: defaultAction === 'embed' ? 'Embed' : 'Cite page', ...primary },
    ...(canEmbed ? [{ action: alternateAction, label: alternateAction === 'embed' ? 'Embed' : 'Cite page', ...secondary }] : []),
    { action: 'intext', label: 'In-text', keys: 'Shift+Enter', shortcut: '⇧↵' },
    { action: 'inline', label: canEmbed ? 'Quote' : 'Inline quote', keys: 'Alt+Enter', shortcut: isMac ? '⌥↵' : 'Alt ↵' },
  ] as const);
  let markdownGroupMode = $derived(mode === 'markdown' && inGroup);
  let codeMode = $derived(mode === 'typst' && typstCodeMode);
  let allowNotesTab = $derived(!markdownGroupMode && !codeMode);

  function actionAllowed(action: HighlightAction) {
    if (action === 'embed') return canEmbed;
    if (selected?.highlight && !selected.highlight.text.trim()) return false;
    if (markdownGroupMode) return action === 'cite';
    if (codeMode) return action !== 'inline';
    return true;
  }

  function formatHighlightInsertion(
    targetSource: SourceItem,
    highlight: SourceHighlight,
    action: HighlightAction,
    startLabel?: string,
    endLabel?: string,
  ) {
    if (mode === 'markdown') {
      if (markdownGroupMode) {
        return formatMarkdownGroupItem(targetSource.citekey, startLabel, endLabel);
      }
      if (action === 'inline') {
        return formatMarkdownInlineQuote(targetSource, highlight, startLabel, endLabel);
      }
      return formatMarkdownHighlightCitation(
        targetSource,
        highlight,
        action === 'intext' ? 'intext' : 'parenthetical',
        startLabel,
        endLabel,
      );
    }
    if (codeMode) {
      return formatTypstCodeCitation(
        targetSource.citekey,
        action === 'intext' ? 'intext' : 'parenthetical',
        startLabel,
        endLabel,
      );
    }
    if (action === 'inline') {
      return formatQuote(targetSource, highlight, startLabel, endLabel);
    }
    return formatHighlightCitation(
      targetSource,
      highlight,
      startLabel,
      action === 'intext' ? 'intext' : 'parenthetical',
      endLabel,
    );
  }

  function formatActionPreview(
    targetSource: SourceItem,
    highlight: SourceHighlight,
    action: HighlightAction,
    startLabel?: string,
    endLabel?: string,
  ) {
    if (action === 'embed') return `Linked highlight · ${byline(targetSource) || targetSource.title}`;
    if (mode === 'markdown' && livePreview) {
      const rawLocator = formatPageLocator(startLabel, endLabel);
      const locator = rawLocator ? unescapeMarkdownLocator(rawLocator) : undefined;
      if (markdownGroupMode) {
        return formatApaGroupItem(targetSource, locator);
      }
      if (action === 'inline') {
        const passage = highlight.text.trim().replace(/\s+/g, ' ');
        return `"${passage}" ${formatApaCitation(targetSource, 'parenthetical', locator)}`;
      }
      return formatApaCitation(
        targetSource,
        action === 'intext' ? 'intext' : 'parenthetical',
        locator,
      );
    }
    return formatHighlightInsertion(targetSource, highlight, action, startLabel, endLabel);
  }

  let preview = $derived.by(() => {
    if (!selected?.highlight || !selected.source) return;
    const range = highlightPageRange(selected);
    return formatActionPreview(
      selected.source,
      selected.highlight,
      hoveredAction ?? defaultAction,
      range?.startLabel,
      range?.endLabel,
    );
  });

  $effect(() => {
    scoped = source?.id;
    reader = undefined;
    if (!allowNotesTab) {
      tab = 'Highlights';
      return;
    }
    if (source) {
      const hasHighlights = source.highlights.some((h) => h.text.trim() || (canEmbed && h.annotation?.trim()));
      const hasNote = notes.some(
        (note) => note.sourceId === source.id || note.path === source.notePath,
      );
      tab = !hasHighlights && hasNote ? 'Notes' : 'Highlights';
    }
  });
  $effect(() => { input?.focus(); });
  $effect(() => {
    active = Math.min(active, Math.max(0, options.length - 1));
  });
  $effect(() => {
    const note = reader;
    noteMarkdown = undefined;
    failed = false;
    loading = Boolean(note);
    if (!note) return;
    let live = true;
    void window.ziegel.notes.read(note.path).then((markdown) => {
      if (live) noteMarkdown = markdown;
    }).catch(() => { if (live) failed = true; })
      .finally(() => { if (live) loading = false; });
    return () => { live = false; };
  });

  function reset() {
    filter = '';
    active = 0;
    hoveredAction = null;
    list?.scrollTo({ top: 0 });
    input?.focus();
  }

  function back() {
    if (reader) reader = undefined;
    else if (scoped) scoped = undefined;
    else { onClose(); return; }
    reset();
  }

  function pageLabels(row: Row) {
    if (!row.source) return;
    const { attachment } = row.source;
    if (attachment?.kind !== 'pdf' || row.highlight?.attachmentSha256 !== attachment.sha256) return;
    const index = workbench.semantic.semanticIndices[row.source.id];
    return attachment.pageLabels ?? (index?.sha256 === attachment.sha256 ? index.pageLabels : undefined);
  }

  function choose(row = selected, action: HighlightAction = defaultAction) {
    if (!row) return;
    if (row.insertion) onInsert(row.insertion);
    else if (row.highlight && row.source) {
      if (!actionAllowed(action)) return;
      if (action === 'embed') {
        onEmbed?.(row.highlight.id);
        return;
      }
      const range = highlightPageRange(row);
      onInsert(
        formatHighlightInsertion(
          row.source,
          row.highlight,
          action,
          range?.startLabel,
          range?.endLabel,
        ),
      );
    }
    else if (row.note) {
      reader = row.note;
      reset();
    }
  }

  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      back();
      return;
    }
    if (!options.length) return;
    const rowFocused = event.target instanceof HTMLButtonElement && event.target.hasAttribute('data-note-row');
    if (event.target !== input && !rowFocused) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key === 'Enter' && canEmbed && selected?.highlight) {
        event.preventDefault();
        choose(selected, alternateAction);
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      active = (active + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
      void tick().then(() => {
        const row = list?.querySelector<HTMLButtonElement>('[data-selected]');
        if (rowFocused) row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: 'nearest' });
      });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void choose(selected, event.shiftKey ? 'intext' : event.altKey ? 'inline' : defaultAction);
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Shortcuts are delegated from the filter and buttons.) -->
<div class="overflow-hidden rounded-md border bg-popover shadow-popover" role="group" aria-label="Cite from note" onkeydown={keyboard}>
  <div class="flex items-center gap-1.5 px-2.5 py-2 text-xs">
    {#if scoped || reader}
      <button type="button" class="grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent" title="Back" aria-label="Back" onclick={back}><ChevronLeft size={14} /></button>
    {/if}
    <div class="min-w-0 flex-1 truncate font-semibold" title={selectedSource && !reader ? selectedSource.title : heading}>{heading}</div>
    {#if allowNotesTab}
      <div class="flex shrink-0 gap-0.5 rounded-md bg-muted p-0.5" role="group" aria-label="Content">
        {#each (['Highlights', 'Notes'] as const) as choice (choice)}
          <button type="button" class="h-5 rounded-sm px-1.5 aria-pressed:bg-popover aria-pressed:text-foreground text-muted-foreground hover:text-foreground" aria-pressed={tab === choice} onclick={() => { tab = choice; reader = undefined; reset(); }}>
            {choice}
          </button>
        {/each}
      </div>
    {/if}
  </div>
  <div class="relative mx-2.5">
    <Search size={13} class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground" />
    <Input
      type="search"
      class="bg-transparent pl-7 text-xs"
      placeholder={reader ? 'Filter excerpts…' : tab === 'Notes' ? 'Filter notes…' : 'Filter highlights…'}
      aria-label={reader ? 'Filter excerpts' : `Filter ${tab.toLowerCase()}`}
      bind:ref={input}
      bind:value={filter}
      oninput={() => { active = 0; list?.scrollTo({ top: 0 }); }}
    />
  </div>
  <div class="max-h-[min(208px,35vh)] overflow-auto p-1.5" bind:this={list}>
    {#each options as row, index (row.key)}
      {@const pageRange = highlightPageRange(row)}
      {@const detail = [row.detail, row.highlight?.section].filter(Boolean).join(' · ')}
      <button
        type="button"
        class="flex w-full gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 aria-pressed:bg-accent"
        aria-pressed={row.note ? undefined : active === index}
        class:bg-accent={row.note && active === index}
        data-selected={active === index ? '' : undefined}
        data-note-row
        onfocus={() => { active = index; }}
        onclick={() => {
          active = index;
          if (row.note) choose(row);
          else input?.focus({ preventScroll: true });
        }}
        ondblclick={() => { if (!row.note) choose(row); }}
      >
        {#if row.highlight}
          <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${row.highlight.color})`}></span>
        {:else}
          <NotebookText size={12} class="mt-0.5 shrink-0 text-muted-foreground" />
        {/if}
        <span class="min-w-0 flex-1">
          <span class="line-clamp-3 text-xs">{row.text}</span>
          {#if row.highlight?.annotation}<span class="mt-0.5 block truncate text-2xs text-muted-foreground">{annotationText(row.highlight.annotation, workbench.project.noteLinks)}</span>{/if}
          {#if detail}<span class="mt-0.5 block truncate text-2xs text-muted-foreground" title={detail}>{detail}</span>{/if}
        </span>
        {#if pageRange}
          <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {pageRange.endLabel ? `pp. ${pageRange.startLabel}–${pageRange.endLabel}` : `p. ${pageRange.startLabel}`}
          </span>
        {/if}
      </button>
    {:else}
      <div class="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground" role="status">
        {#if tab === 'Highlights'}<Highlighter size={12} />{/if}
        {loading ? 'Reading note…' : failed ? 'Could not read the note.' : reader ? 'No matching excerpts.' : tab === 'Notes' ? 'No matching notes.' : 'No matching highlights.'}
      </div>
    {/each}
  </div>
  <div class="border-t px-1.5 py-1">
    <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Insert actions">
      {#if tab === 'Highlights'}
        {#each highlightActions as { action, label, keys, shortcut } (action)}
          <button
            type="button"
            class="insert-action"
            class:primary={action === defaultAction}
            title={action === 'embed' ? 'Embed highlight with synced comment' : undefined}
            aria-keyshortcuts={keys}
            disabled={!selected || !actionAllowed(action)}
            onpointerenter={() => { if (actionAllowed(action)) hoveredAction = action; }}
            onpointerleave={() => { if (hoveredAction === action) hoveredAction = null; }}
            onfocus={() => { if (actionAllowed(action)) hoveredAction = action; }}
            onblur={() => { if (hoveredAction === action) hoveredAction = null; }}
            onclick={() => choose(selected, action)}
          >
            {action === 'cite' && selected && selectedPage === undefined ? 'Cite source' : label}
            <kbd aria-hidden="true">{shortcut}</kbd>
          </button>
        {/each}
      {:else}
        <button type="button" class="insert-action primary" aria-keyshortcuts="Enter" disabled={!selected} onclick={() => choose()}>
          {reader ? 'Note text' : 'Open note'} <kbd aria-hidden="true">↵</kbd>
        </button>
      {/if}
    </div>
    {#if preview}
      <div class="flex items-baseline gap-2 px-1 pt-1 text-2xs text-muted-foreground">
        <span>Preview</span>
        {#if mode === 'markdown' && livePreview}
          <span class="truncate text-foreground" title={preview}>{preview}</span>
        {:else}
          <code class="truncate text-foreground" title={preview}>{preview}</code>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .insert-action {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.2rem 0.375rem;
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  .insert-action:enabled:hover, .primary {
    background: var(--accent);
  }

  .primary {
    font-weight: 600;
  }

  .insert-action:disabled {
    opacity: 0.5;
  }

  kbd {
    padding: 0 0.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--popover);
    color: var(--muted-foreground);
    font-size: var(--text-2xs);
  }
</style>
