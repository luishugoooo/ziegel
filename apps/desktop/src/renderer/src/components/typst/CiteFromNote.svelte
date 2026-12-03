<script lang="ts">
  import { highlightPage, type NoteSummary, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { ChevronLeft, Highlighter, NotebookText, Search } from 'lucide-svelte';
  import { onDestroy, tick } from 'svelte';
  import { isMac } from '../../lib/platform';
  import { byline } from '../notes/note-markdown';
  import { cachedPdfPageLabels, cachePdfPageLabels, readPdfPageLabels } from '../pdf/pdf-document';
  import { pdfPageLabel } from '../pdf/pdf-model';
  import Input from '../ui/Input.svelte';
  import { formatHighlightCitation, formatQuote, noteExcerpts } from './quote-note';
  import { rankSources } from './typst-language';

  interface Props {
    source?: SourceItem;
    sources: SourceItem[];
    notes: NoteSummary[];
    onInsert: (text: string) => void;
    onClose: () => void;
  }
  let { source, sources, notes, onInsert, onClose }: Props = $props();

  type Row = {
    key: string;
    text: string;
    detail?: string;
    source?: SourceItem;
    highlight?: SourceHighlight;
    insertion?: string;
    note?: NoteSummary;
  };

  type HighlightAction = 'cite' | 'inline' | 'block';

  const highlightActions = [
    { action: 'cite', label: 'Cite page', keys: 'Enter', shortcut: '↵' },
    { action: 'inline', label: 'Inline quote', keys: 'Alt+Enter', shortcut: isMac ? '⌥↵' : 'Alt ↵' },
    { action: 'block', label: 'Block quote', keys: 'Shift+Enter', shortcut: '⇧↵' },
  ] as const;
  const readingLabels = new Map<string, ReturnType<typeof readPdfPageLabels>>();

  let scoped = $state<string | undefined>();
  let selectedSource = $derived(sources.find((candidate) => candidate.id === scoped));
  let tab = $state<'Highlights' | 'Notes'>('Highlights');
  let filter = $state('');
  let pool = $derived(scoped ? sources.filter((candidate) => candidate.id === scoped) : sources);

  let active = $state(0);
  let reader = $state<NoteSummary>();
  let heading = $derived(reader
    ? reader.title || reader.name
    : selectedSource ? byline(selectedSource) || selectedSource.title : 'Cite from note');
  let excerpts = $state<ReturnType<typeof noteExcerpts>>([]);
  let loading = $state(false);
  let failed = $state(false);
  let pendingInsertion = $state.raw<Row>();
  let input = $state<HTMLInputElement | null>(null);
  let list = $state<HTMLDivElement>();
  let options = $derived.by((): Row[] => {
    const query = filter.trim().toLowerCase();
    if (reader) return excerpts.map((excerpt, index) => ({ key: String(index), ...excerpt }))
      .filter((row) => row.text.toLowerCase().includes(query));
    if (tab === 'Notes') return notes.filter((note) =>
      (!scoped || note.sourceId === scoped || note.path === selectedSource?.notePath)
      && `${note.title} ${note.name}`.toLowerCase().includes(query),
    ).map((note) => ({ key: note.path, text: note.title || note.name, detail: note.path, note }));
    const sourceMatches = new Set(rankSources(pool, query).map(({ id }) => id));
    return pool.flatMap((candidate) => candidate.highlights.filter((highlight) =>
      highlight.text.trim().length > 0 &&
      (sourceMatches.has(candidate.id) || `${highlight.text} ${highlight.annotation ?? ''} ${highlight.section ?? ''}`.toLowerCase().includes(query)),
    ).map((highlight) => ({
      key: highlight.id, text: highlight.text, detail: scoped ? undefined : candidate.title, source: candidate, highlight,
    })));
  });
  let selected = $derived(options[active]);
  let selectedPage = $derived(selected?.highlight && highlightPage(selected.highlight));
  let preview = $derived.by(() => {
    if (!selected?.highlight || !selected.source) return;
    const sha = attachmentSha(selected);
    const labels = cachedPdfPageLabels(sha);
    if (sha && labels === undefined) return;
    const label = selectedPage === undefined ? undefined : pdfPageLabel(selectedPage, labels);
    return formatHighlightCitation(selected.source, selected.highlight, label);
  });

  onDestroy(() => { pendingInsertion = undefined; });
  $effect(() => { scoped = source?.id; });
  $effect(() => { input?.focus(); });
  $effect(() => {
    if (selectedPage === undefined || !selected?.source) return;
    const sha = attachmentSha(selected);
    if (sha && cachedPdfPageLabels(sha) === undefined) {
      void loadPageLabels(selected.source.id, sha);
    }
  });
  $effect(() => {
    active = Math.min(active, Math.max(0, options.length - 1));
  });
  $effect(() => {
    const note = reader;
    excerpts = [];
    failed = false;
    loading = Boolean(note);
    if (!note) return;
    let live = true;
    void window.ziegel.notes.read(note.path).then((markdown) => {
      if (live) excerpts = noteExcerpts(markdown);
    }).catch(() => { if (live) failed = true; })
      .finally(() => { if (live) loading = false; });
    return () => { live = false; };
  });

  function reset() {
    pendingInsertion = undefined;
    filter = '';
    active = 0;
    list?.scrollTo({ top: 0 });
    input?.focus();
  }

  function back() {
    if (reader) reader = undefined;
    else if (scoped) scoped = undefined;
    else { onClose(); return; }
    reset();
  }

  function attachmentSha(row: Row) {
    const attachment = row.source?.attachment;
    if (attachment?.kind === 'pdf' && row.highlight?.attachmentSha256 === attachment.sha256) {
      return attachment.sha256;
    }
  }

  function loadPageLabels(sourceId: string, sha: string) {
    const pending = readingLabels.get(sha);
    if (pending) return pending;
    const request = readPdfPageLabels(sourceId).then((labels) => {
      const current = sources.find((candidate) => candidate.id === sourceId);
      if (current?.attachment?.sha256 !== sha) return;
      if (labels !== undefined) cachePdfPageLabels(sha, labels);
      return labels;
    }).catch(() => undefined).finally(() => readingLabels.delete(sha));
    readingLabels.set(sha, request);
    return request;
  }

  async function choose(row = selected, action: HighlightAction = 'cite') {
    if (!row || pendingInsertion) return;
    if (row.insertion) onInsert(row.insertion);
    else if (row.highlight && row.source) {
      const { highlight, source } = row;
      const page = highlightPage(highlight);
      const sha = attachmentSha(row);
      let labels = cachedPdfPageLabels(sha);
      if (page !== undefined && sha && labels === undefined) {
        pendingInsertion = row;
        labels = await loadPageLabels(source.id, sha);
        if (pendingInsertion !== row) return;
        pendingInsertion = undefined;
        const current = sources.find((candidate) => candidate.id === source.id);
        if (current?.attachment?.sha256 !== sha) return;
      }
      const label = page === undefined ? undefined : pdfPageLabel(page, labels);
      onInsert(action === 'cite'
        ? formatHighlightCitation(source, highlight, label)
        : formatQuote(source, highlight, action === 'block', label));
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
    if (event.ctrlKey || event.metaKey || !options.length) return;
    const rowFocused = event.target instanceof HTMLButtonElement && event.target.hasAttribute('data-note-row');
    if (event.target !== input && !rowFocused) return;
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
      void choose(selected, event.shiftKey ? 'block' : event.altKey ? 'inline' : 'cite');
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
    <div class="flex shrink-0 gap-0.5 rounded-md bg-muted p-0.5" role="group" aria-label="Content">
      {#each (['Highlights', 'Notes'] as const) as choice (choice)}
        <button type="button" class="h-5 rounded-sm px-1.5 aria-pressed:bg-popover aria-pressed:text-foreground text-muted-foreground hover:text-foreground" aria-pressed={tab === choice} onclick={() => { tab = choice; reader = undefined; reset(); }}>
          {choice}
        </button>
      {/each}
    </div>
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
      {@const page = row.highlight && highlightPage(row.highlight)}
      {@const sha = attachmentSha(row)}
      {@const labels = cachedPdfPageLabels(sha)}
      {@const detail = [row.detail, row.highlight?.section].filter(Boolean).join(' · ')}
      <button type="button" class="flex w-full gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 aria-pressed:bg-accent" aria-pressed={row.note ? undefined : active === index} class:bg-accent={row.note && active === index} data-selected={active === index ? '' : undefined} data-note-row onfocus={() => { active = index; }} onclick={() => { active = index; if (row.note) choose(row); }}>
        {#if row.highlight}
          <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${row.highlight.color})`}></span>
        {:else}
          <NotebookText size={12} class="mt-0.5 shrink-0 text-muted-foreground" />
        {/if}
        <span class="min-w-0 flex-1">
          <span class="line-clamp-3 text-xs">{row.text}</span>
          {#if row.highlight?.annotation}<span class="mt-0.5 block truncate text-2xs text-muted-foreground">{row.highlight.annotation}</span>{/if}
          {#if detail}<span class="mt-0.5 block truncate text-2xs text-muted-foreground" title={detail}>{detail}</span>{/if}
        </span>
        {#if page !== undefined}
          <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">{sha && labels === undefined ? `PDF page ${page}` : `p. ${pdfPageLabel(page, labels)}`}</span>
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
          <button type="button" class="insert-action" class:primary={action === 'cite'} aria-keyshortcuts={keys} disabled={!selected || !!pendingInsertion} onclick={() => choose(selected, action)}>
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
    {#if pendingInsertion}
      <div class="px-1 pt-1 text-2xs text-muted-foreground" role="status">Reading page labels…</div>
    {:else if preview}
      <div class="flex items-baseline gap-2 px-1 pt-1 text-2xs text-muted-foreground">
        <span>Preview</span>
        <code class="truncate text-foreground" title={preview}>{preview}</code>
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
