<script lang="ts">
  import { secondaryAttachmentName, sourceAttachment } from '@ziegel/shared';
  import { highlightPage, type NoteSummary, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { ChevronLeft, Highlighter, NotebookText, Search } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { annotationText, byline, highlightIndex } from '@ziegel/editor/markdown';
  import {
    formatApaCitation,
    formatApaGroupItem,
    formatMarkdownGroupItem,
    formatMarkdownHighlightCitation,
    formatMarkdownInlineQuote,
    pageLocator,
    rankFuzzy,
    referenceAuthors,
  } from '@ziegel/editor/citations';
  import { isMac } from '@ziegel/editor/core';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { pdfPageLabel } from '../pdf/pdf-model';
  import { formatHighlightCitation, formatQuote, noteExcerpts } from '../typst/quote-note';
  import { formatTypstCodeCitation } from '@ziegel/editor/typst';
  import Input from '../ui/Input.svelte';

  interface Props {
    mode?: 'typst' | 'markdown';
    livePreview?: boolean;
    inGroup?: boolean;
    typstCodeMode?: boolean;
    source?: SourceItem;
    sources: SourceItem[];
    notes?: NoteSummary[];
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
    notes = [],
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
      ? (workbench.workspace.sourcesById.get(scoped) ??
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
  const title = $derived(mode === 'markdown' ? 'Insert highlight' : 'Cite from note');
  let heading = $derived(
    reader
      ? reader.title || reader.name
      : selectedSource
        ? byline(selectedSource) || selectedSource.title
        : title,
  );
  let noteMarkdown = $state<string>();
  let highlightsById = $derived(highlightIndex(sources));
  let knownCitekeys = $derived(new Set(sources.map((candidate) => candidate.citekey)));
  let excerpts = $derived(
    noteMarkdown === undefined
      ? []
      : noteExcerpts(noteMarkdown, highlightsById, knownCitekeys),
  );
  let loading = $state(false);
  let failed = $state(false);
  let input = $state<HTMLInputElement | null>(null);
  let list = $state<HTMLDivElement>();
  let canEmbed = $derived(mode === 'markdown' && !inGroup && !!onEmbed);

  function noteFolderLabel(path: string): string | undefined {
    const clean = path.replace(/^notes\//, '').replace(/\.md$/i, '');
    const slash = clean.lastIndexOf('/');
    return slash >= 0 ? clean.slice(0, slash) : undefined;
  }

  function* candidates(): Generator<Row> {
    if (reader) {
      for (const [index, excerpt] of excerpts.entries()) yield { key: String(index), ...excerpt };
    } else if (tab === 'Notes') {
      for (const note of notes) {
        yield { key: note.path, text: note.title || note.name, detail: noteFolderLabel(note.path), note };
      }
    } else {
      for (const candidate of pool) {
        for (const highlight of candidate.highlights) {
          if (!highlight.text.trim() && !(canEmbed && highlight.annotation?.trim())) continue;
          yield {
            key: highlight.id,
            text: highlight.text,
            detail: scoped ? undefined : candidate.title,
            source: candidate,
            highlight,
          };
        }
      }
    }
  }

  const authorsBySource = $derived(
    new Map(pool.map((candidate) => [candidate.id, referenceAuthors(candidate)])),
  );

  // Parse linked comments once per workspace update, not on each keystroke.
  const renderedComments = $derived.by(() => {
    const comments = new Map<string, string>();
    for (const candidate of pool) {
      for (const { id, annotation } of candidate.highlights) {
        if (!annotation || !(annotation.includes('@') || annotation.includes('[['))) continue;
        comments.set(id, annotationText(annotation, workbench.workspace.noteLinks, workbench.workspace.sourcesByCitekey));
      }
    }
    return comments;
  });

  function searchFields({ text, note, source, highlight }: Row) {
    if (!source) return [text, note?.name, note?.path];
    return [
      text, highlight?.section, highlight?.annotation,
      highlight && renderedComments.get(highlight.id),
      source.title, source.citekey, authorsBySource.get(source.id), source.year,
    ];
  }

  let options = $derived(rankFuzzy(candidates(), filter, searchFields, MAX_CITE_OPTIONS));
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
    { action: 'inline', label: canEmbed ? 'Quote' : 'Inline quote', keys: 'Alt+Enter', shortcut: isMac ? '⌥↵' : 'Alt↵' },
  ] as const);
  let markdownGroupMode = $derived(mode === 'markdown' && inGroup);
  let codeMode = $derived(mode === 'typst' && typstCodeMode);
  let allowNotesTab = $derived(mode === 'typst' && !codeMode);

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
      const locator = pageLocator(startLabel, endLabel);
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
    tab = 'Highlights';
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
    const attachment = sourceAttachment(row.source, row.highlight?.attachmentSha256);
    if (attachment?.kind !== 'pdf' || row.highlight?.attachmentSha256 !== attachment.sha256) return;
    return workbench.semantic.pageLabels(row.source, attachment.sha256);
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
<div class="overflow-hidden rounded-md border bg-popover shadow-popover" role="group" aria-label={title} onkeydown={keyboard}>
  <div class="flex items-center gap-1.5 px-2.5 py-2 text-xs">
    {#if scoped || reader}
      <button type="button" class="grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent" title="Back" aria-label="Back" onclick={back}><ChevronLeft size={14} /></button>
    {/if}
    <div class="min-w-0 flex-1 truncate font-semibold" title={selectedSource && !reader ? selectedSource.title : heading}>{heading}</div>
    {#if allowNotesTab}
      <div class="flex shrink-0 gap-0.5 rounded-md bg-muted p-0.5 dark:bg-black/25" role="group" aria-label="Content">
        {#each (['Highlights', 'Notes'] as const) as choice (choice)}
          <button type="button" class="h-5 rounded-sm px-1.5 text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-2xs dark:aria-pressed:bg-accent" aria-pressed={tab === choice} onclick={() => { tab = choice; if (choice === 'Notes') scoped = undefined; reader = undefined; reset(); }}>
            {choice}
          </button>
        {/each}
      </div>
    {/if}
  </div>
  <div class="border-b px-2.5 pb-2">
    <div class="relative">
      <Search size={13} strokeWidth={1.75} class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground" />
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
  </div>
  <div class="max-h-[min(208px,35vh)] overflow-auto p-1.5" bind:this={list}>
    {#each options as row, index (row.key)}
      {const pageRange = $derived(highlightPageRange(row))}
      {const file = $derived(row.source && row.highlight && sourceAttachment(row.source, row.highlight.attachmentSha256))}
      {const detail = $derived([row.detail, file && row.source && secondaryAttachmentName(row.source, file), row.highlight?.section].filter(Boolean).join(' · '))}
      <button
        type="button"
        class={[
          'flex w-full gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 aria-pressed:bg-accent',
          row.note && active === index && 'bg-accent',
        ]}
        aria-pressed={row.note ? undefined : active === index}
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
          {#if row.highlight?.annotation}<span class="mt-0.5 block truncate text-2xs text-foreground/80">{renderedComments.get(row.highlight.id) ?? row.highlight.annotation}</span>{/if}
          {#if detail}<span class="mt-0.5 block truncate text-2xs text-muted-foreground/80" title={detail}>{detail}</span>{/if}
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
  <div class="border-t px-1.5 py-1.5">
    <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Insert actions">
      {#if tab === 'Highlights'}
        {#each highlightActions as { action, label, keys, shortcut } (action)}
          <button
            type="button"
            class={['insert-action', action === defaultAction && 'primary']}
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 1.125rem;
    min-width: 1.125rem;
    padding: 0 0.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--popover);
    color: var(--muted-foreground);
    font-size: var(--text-2xs);
    line-height: 1;
  }
</style>
