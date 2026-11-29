<script lang="ts">
  import { highlightPage, type NoteSummary, type SourceHighlight, type SourceItem } from '@ziegel/shared';
  import { ChevronLeft, Highlighter, NotebookText, X } from 'lucide-svelte';
  import { onDestroy, tick } from 'svelte';
  import { byline } from '../notes/note-markdown';
  import { cachedPdfPageLabels, cachePdfPageLabels, readPdfPageLabels } from '../pdf/pdf-document';
  import { pdfPageLabel } from '../pdf/pdf-model';
  import Select from '../ui/Select.svelte';
  import { formatQuote, noteExcerpts } from './quote-note';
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

  let scoped = $state<string | undefined>();
  let selectedSource = $derived(sources.find((candidate) => candidate.id === scoped));
  let tab = $state<'Highlights' | 'Notes'>('Highlights');
  let filter = $state('');
  let section = $state('');
  let pool = $derived(scoped ? sources.filter((candidate) => candidate.id === scoped) : sources);
  let sections = $derived([...new Set(pool.flatMap((candidate) =>
    candidate.highlights.flatMap((highlight) => highlight.section ? [highlight.section] : []),
  ))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  let sectionFilter = $derived(sections.includes(section) ? section : '');

  let active = $state(0);
  let reader = $state<NoteSummary>();
  let excerpts = $state<ReturnType<typeof noteExcerpts>>([]);
  let loading = $state(false);
  let failed = $state(false);
  let pendingQuote = $state.raw<Row>();
  let input = $state<HTMLInputElement>();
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
      (!sectionFilter || highlight.section === sectionFilter) &&
      (sourceMatches.has(candidate.id) || `${highlight.text} ${highlight.annotation ?? ''} ${highlight.section ?? ''}`.toLowerCase().includes(query)),
    ).map((highlight) => ({
      key: highlight.id, text: highlight.text, detail: scoped ? undefined : candidate.title, source: candidate, highlight,
    })));
  });

  $effect(() => { scoped = source?.id; section = ''; });
  onDestroy(() => { pendingQuote = undefined; });
  $effect(() => { input?.focus(); });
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
    pendingQuote = undefined;
    filter = '';
    active = 0;
    list?.scrollTo({ top: 0 });
    input?.focus();
  }

  function back() {
    if (reader) reader = undefined;
    else if (scoped) { scoped = undefined; section = ''; }
    else { onClose(); return; }
    reset();
  }

  async function choose(row: Row, block = false) {
    if (pendingQuote) return;
    if (row.insertion) onInsert(row.insertion);
    else if (row.highlight && row.source) {
      const { highlight, source } = row;
      const page = highlightPage(highlight);
      const sha = quotePdfSha(row);
      let labels = cachedPdfPageLabels(sha);
      if (page && sha && labels === undefined) {
        pendingQuote = row;
        labels = await readPdfPageLabels(source.id).catch(() => undefined);
        if (pendingQuote !== row) return;
        pendingQuote = undefined;
        const current = sources.find((candidate) => candidate.id === source.id);
        if (current?.attachment?.sha256 !== sha) return;
        if (labels !== undefined) cachePdfPageLabels(sha, labels);
      }
      onInsert(formatQuote(source, highlight, block, page ? pdfPageLabel(page, labels) : undefined));
    } else if (row.note) {
      reader = row.note;
      reset();
    }
  }

  function quotePdfSha(row: Row) {
    const attachment = row.source?.attachment;
    if (attachment?.kind === 'pdf' && row.highlight?.attachmentSha256 === attachment.sha256) {
      return attachment.sha256;
    }
  }

  function keyboard(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      back();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !(event.target instanceof HTMLSelectElement)) {
      if (!options.length) return;
      event.preventDefault();
      active = (active + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
      void tick().then(() => list?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' }));
    } else if (event.key === 'Enter' && !event.isComposing && (event.target === input || event.target instanceof HTMLButtonElement && event.target.dataset.quoteRow !== undefined)) {
      const index = event.target instanceof HTMLButtonElement ? Number(event.target.dataset.quoteRow) : active;
      const option = options[index];
      if (!option) return;
      event.preventDefault();
      void choose(option, event.shiftKey);
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="overflow-hidden rounded-md border bg-popover shadow-popover" onkeydown={keyboard}>
  <div class="flex h-8 items-center gap-1 border-b px-1.5 text-xs">
    {#if scoped || reader}
      <button type="button" class="grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent" title="Back" aria-label="Back" onclick={back}><ChevronLeft size={14} /></button>
    {/if}
    <span class="min-w-0 flex-1 truncate font-medium" title={reader?.title ?? selectedSource?.title}>
      {reader?.title || (selectedSource ? byline(selectedSource) || selectedSource.title : 'All sources')}
    </span>
    {#each (['Highlights', 'Notes'] as const) as choice (choice)}
      <button type="button" class="h-6 rounded-sm px-1.5 hover:bg-accent" class:bg-accent={tab === choice} aria-pressed={tab === choice} onclick={() => { tab = choice; reader = undefined; reset(); }}>
        {choice}
      </button>
    {/each}
    <button type="button" class="grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent" aria-label="Close inserter" title="Close inserter" onclick={onClose}><X size={14} /></button>
  </div>
  <div class="flex items-center border-b">
    <input type="search" class="ziegel-field-focus h-7 min-w-0 flex-1 bg-transparent px-2.5 text-xs" placeholder={reader ? 'Filter excerpts' : 'Filter'} aria-label="Filter quote or note" bind:this={input} bind:value={filter} oninput={() => { active = 0; list?.scrollTo({ top: 0 }); }} />
    {#if !reader && tab === 'Highlights' && (scoped || sections.length >= 2)}
      <Select
        label="Filter by section"
        class="mr-1 h-6 w-auto max-w-[45%] rounded-sm border-0 bg-transparent px-1.5 text-xs text-muted-foreground hover:bg-accent"
        value={sectionFilter}
        options={[
          { value: '', label: 'All sections' },
          ...sections.map((title) => ({ value: title, label: title })),
        ]}
        onValueChange={(value) => {
          section = value;
          active = 0;
          list?.scrollTo({ top: 0 });
        }}
      />
    {/if}
  </div>
  <div class="max-h-[min(240px,35vh)] overflow-auto p-1" bind:this={list}>
    {#each options as row, index (row.key)}
      <button type="button" class="flex w-full gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent/60" class:bg-accent={active === index} data-selected={active === index ? '' : undefined} data-quote-row={index} onpointerenter={() => { active = index; }} onclick={(event) => { void choose(row, event.shiftKey); }}>
        {#if row.highlight}
          <span class="w-[3px] shrink-0 rounded-full" style:background={`var(--hl-${row.highlight.color})`}></span>
        {:else}
          <NotebookText size={12} class="mt-0.5 shrink-0 text-muted-foreground" />
        {/if}
        <span class="min-w-0 flex-1">
          <span class="line-clamp-3 text-xs">{row.text}</span>
          {#if row.highlight?.annotation}<span class="mt-0.5 block truncate text-2xs text-muted-foreground">{row.highlight.annotation}</span>{/if}
          {#if row.detail}<span class="mt-0.5 block truncate text-2xs text-muted-foreground">{row.detail}</span>{/if}
        </span>
        {#if row.highlight}
          {@const page = highlightPage(row.highlight)}
          {@const labels = cachedPdfPageLabels(quotePdfSha(row))}
          {@const location = page ? (labels === undefined ? `PDF page ${page}` : `p. ${pdfPageLabel(page, labels)}`) : undefined}
          <span class="max-w-[45%] shrink-0 truncate text-2xs tabular-nums text-muted-foreground" title={row.highlight.section}>{[location, row.highlight.section].filter(Boolean).join(' · ')}</span>{/if}
      </button>
    {:else}
      <div class="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground" role="status">
        {#if tab === 'Highlights'}<Highlighter size={12} />{/if}
        {loading ? 'Reading note…' : failed ? 'Could not read the note.' : reader ? 'No matching excerpts.' : tab === 'Notes' ? 'No matching notes.' : 'No matching highlights.'}
      </div>
    {/each}
  </div>
  <div class="flex h-6 items-center border-t px-2 text-2xs text-muted-foreground">{pendingQuote ? 'Reading page labels…' : reader ? '↵ insert · esc back' : tab === 'Notes' ? '↵ browse note · esc back' : '↵ inline · ⇧↵ block · esc back'}</div>
</div>
