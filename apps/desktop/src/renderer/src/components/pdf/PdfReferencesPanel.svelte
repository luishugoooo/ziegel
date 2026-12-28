<script lang="ts">
  import { noscoBibItemToSourceFields, type NoscoBibItem, type WorkspaceCitationGraph, type SemanticPdfIndex, type SourceItem } from '@ziegel/shared';
  import { ArrowUpRight, LoaderCircle, Plus } from 'lucide-svelte';
  import { readerButton as paneButton, readerIcon as icon } from '../reader/ReaderShell.svelte';
  import { pdfPageLabel } from './pdf-model';
  import { paperDetails, type PdfReferences } from './pdf-references.svelte';
  import { calloutParagraphs, type CalloutTarget, resolveBibItems } from './semantic-overlay';

  let { source, sources, citationGraph, index: activeIndex, references: actions, pageCallouts, openSource, onGoTo, labelForPage }: {
    source: SourceItem;
    sources: SourceItem[];
    citationGraph?: WorkspaceCitationGraph | null;
    index?: SemanticPdfIndex | null;
    references: PdfReferences;
    pageCallouts: Map<number, CalloutTarget[]>;
    openSource: (source: SourceItem, page?: number) => void;
    onGoTo: (page: number) => void;
    labelForPage: (page: number) => string;
  } = $props();

  let references = $derived(activeIndex?.document.references ?? []);
  let sourcesById = $derived(new Map(sources.map((item) => [item.id, item])));
  let citedBy = $derived.by(() => {
    const citing = new Map<string, { source: SourceItem; pages: Set<number>; details: string; haystack: string }>();
    for (const entry of citationGraph?.citedBySource[source.id] ?? []) {
      const paper = sourcesById.get(entry.citingSourceId);
      if (!paper) continue;
      let item = citing.get(paper.id);
      if (!item) {
        const details = paperDetails(paper);
        item = {
          source: paper,
          pages: new Set<number>(),
          details,
          haystack: `${paper.title} ${details}`.toLowerCase(),
        };
        citing.set(paper.id, item);
      }
      for (const context of entry.contexts) if (context.page) item.pages.add(context.page);
    }
    return [...citing.values()];
  });
  let docReferencePages = $derived.by(() => {
    const result = new Map<NoscoBibItem, Set<number>>();
    const doc = activeIndex?.document;
    if (!doc) return result;
    for (const paragraph of calloutParagraphs(doc)) {
      // Nosco locates paragraphs. A multi-page paragraph starts on its first box.
      const page = paragraph.bboxes?.[0]?.page;
      if (!page) continue;
      for (const callout of paragraph.callouts ?? []) {
        for (const bib of resolveBibItems(callout, doc)) {
          let pages = result.get(bib);
          if (!pages) {
            pages = new Set<number>();
            result.set(bib, pages);
          }
          pages.add(page);
        }
      }
    }
    return result;
  });
  let referencePages = $derived.by(() => {
    const doc = activeIndex?.document;
    if (!doc || !pageCallouts.size) return docReferencePages;
    const result = new Map<NoscoBibItem, Set<number>>();
    for (const [bib, pages] of docReferencePages) result.set(bib, new Set(pages));
    for (const [page, targets] of pageCallouts) {
      for (const target of targets) {
        for (const bib of resolveBibItems(target.callout, doc)) {
          let pages = result.get(bib);
          if (!pages) {
            pages = new Set<number>();
            result.set(bib, pages);
          }
          pages.add(page);
        }
      }
    }
    return result;
  });
  let referenceRows = $derived(
    references.map((bib) => {
      const paper = noscoBibItemToSourceFields(bib, bib.raw_citation || bib.label || 'Reference');
      const details = paperDetails(paper);
      return {
        bib,
        paper,
        details,
        haystack: `${paper.title ?? ''} ${details} ${bib.raw_citation ?? ''}`.toLowerCase(),
      };
    }),
  );
  let referenceTab = $state<'references' | 'citedBy'>('references');
  let referenceView = $derived(!references.length ? 'citedBy' : !citedBy.length ? 'references' : referenceTab);
  let referenceFilter = $state('');
  let expanded = $state.raw<NoscoBibItem>();
  let normalizedFilter = $derived(referenceFilter.trim().toLowerCase());
  let filteredReferences = $derived(
    normalizedFilter
      ? referenceRows.filter((row) => row.haystack.includes(normalizedFilter))
      : referenceRows,
  );
  let filteredCitedBy = $derived(
    normalizedFilter
      ? citedBy.filter((row) => row.haystack.includes(normalizedFilter))
      : citedBy,
  );

</script>

<div class="flex justify-center gap-0.5 rounded-sm bg-muted p-0.5">
  <button type="button" class={[paneButton, referenceView === 'references' && 'bg-background']} aria-pressed={referenceView === 'references'} disabled={!references.length} onclick={() => { referenceTab = 'references'; }}>References ({references.length})</button>
  <button type="button" class={[paneButton, referenceView === 'citedBy' && 'bg-background']} aria-pressed={referenceView === 'citedBy'} disabled={!citedBy.length} onclick={() => { referenceTab = 'citedBy'; }}>Cited by ({citedBy.length})</button>
</div>
<input type="search" class="ziegel-field-focus my-1 h-6 w-full rounded-sm border border-input px-2 text-xs" aria-label="Filter references" placeholder="Filter references…" bind:value={referenceFilter} />
{#if referenceView === 'references'}
  {#each filteredReferences as { bib, paper, details } (bib)}
    {const matched = $derived(actions.match(bib))}
    <div class="group rounded-sm hover:bg-sidebar-accent/60 focus-within:bg-sidebar-accent/60">
      <div class="flex items-center">
        <button type="button" class="min-w-0 flex-1 px-2 py-1 text-left text-xs" aria-expanded={expanded === bib} onclick={() => { expanded = expanded === bib ? undefined : bib; }}>
          <span class="block truncate" title={paper.title}>{paper.title}</span>
          <span class="block truncate text-2xs text-muted-foreground">{details}</span>
        </button>
        {#if matched || actions.canAdd}
          <button type="button" class="{icon} opacity-0 group-hover:opacity-100 focus-visible:opacity-100" disabled={actions.isAdding(bib)} title={matched ? 'Open source' : 'Add to workspace'} aria-label={matched ? 'Open source' : 'Add to workspace'} onclick={() => matched ? openSource(matched) : void actions.add(bib)}>
            {#if matched}<ArrowUpRight size={14} />{:else if actions.isAdding(bib)}<LoaderCircle size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
          </button>
        {/if}
      </div>
      {#if expanded === bib}
        {const citedPages = $derived([...(referencePages.get(bib) ?? [])].sort((a, b) => a - b))}
        <div class="px-2 pb-1 text-2xs text-muted-foreground">
          {#if citedPages.length}
            Cited on
            {#each citedPages as page}<button type="button" class="mr-1 text-ziegel-link hover:underline" onclick={() => onGoTo(page)}>p. {labelForPage(page)}</button>{/each}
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
  {#each filteredCitedBy as citing (citing.source.id)}
    <div class="rounded-sm px-2 py-1 text-xs hover:bg-sidebar-accent/60">
      <button type="button" class="block w-full truncate text-left" title={citing.source.title} onclick={() => openSource(citing.source)}>{citing.source.title}</button>
      <p class="truncate text-2xs text-muted-foreground">{citing.details}</p>
      {#each [...citing.pages].sort((a, b) => a - b) as page}
        <button type="button" class="mr-1 text-2xs text-ziegel-link hover:underline" onclick={() => openSource(citing.source, page)}>p. {pdfPageLabel(page, citing.source.attachments[0]?.pageLabels)}</button>
      {/each}
    </div>
  {:else}
    <p class="px-2 py-1 text-xs text-muted-foreground">No matching sources.</p>
  {/each}
{/if}
