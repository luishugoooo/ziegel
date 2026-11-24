<script lang="ts">
  import { generateBibtex, sourceOpenUrl, type SourceItem } from '@maple/shared';
  import { BookOpen, Copy, ExternalLink, FileUp, FolderOpen, LoaderCircle, NotebookText, Search } from 'lucide-svelte';
  import { authorYear, collectionPath } from '../../lib/sources';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import SourceFields, { sourceDraft, sourceInput } from './SourceFields.svelte';
  import type { SourceUpdateFields } from '../../../../shared/ipc';

  let { source }: { source: SourceItem } = $props();
  const currentSource = () => source;
  const initial = currentSource();
  let original = $state.raw(initial);
  let draft = $state(sourceDraft(initial));
  let selected = $state([...initial.collectionIds]);
  let busy = $state(false);
  let confirmDelete = $state(false);
  let collections = $derived(workbench.snapshot?.project.collections ?? []);
  let metadataChanged = $derived(JSON.stringify(draft) !== JSON.stringify(sourceDraft(original)));
  let collectionsChanged = $derived(JSON.stringify(selected) !== JSON.stringify(original.collectionIds));
  let projectSources = $derived(new Map(
    workbench.snapshot?.project.sources.map((item) => [item.id, item]) ?? [],
  ));
  let citedBy = $derived.by(() => {
    const papers = new Map<SourceItem, Set<number>>();
    for (const entry of workbench.citationGraph?.citedBySource[source.id] ?? []) {
      const paper = projectSources.get(entry.citingSourceId);
      if (!paper) continue;
      const pages = papers.get(paper) ?? new Set<number>();
      for (const context of entry.contexts) {
        if (context.page !== undefined) pages.add(context.page);
      }
      papers.set(paper, pages);
    }
    return [...papers].map(([paper, pages]) => ({ paper, pages: [...pages].sort((a, b) => a - b) }));
  });
  let cites = $derived([...new Set(
    (workbench.citationGraph?.referencesBySource[source.id] ?? []).flatMap(({ matchedSourceId }) => {
      const paper = matchedSourceId && projectSources.get(matchedSourceId);
      return paper && paper.id !== source.id ? [paper] : [];
    }),
  )]);
  let dirty = $derived(metadataChanged || collectionsChanged);
  const tab = { kind: 'source' as const, sourceId: initial.id };

  $effect(() => {
    if (source !== original && !dirty) {
      original = source;
      draft = sourceDraft(source);
      selected = [...source.collectionIds];
    }
  });

  $effect(() => {
    workbench.setTabDirty(tab, dirty);
  });

  async function perform(action: () => Promise<void>) {
    busy = true;
    await workbench.run(action);
    busy = false;
  }

  function toggleCollection(id: string, checked: boolean) {
    selected = checked ? [...new Set([...selected, id])] : selected.filter((entry) => entry !== id);
  }

  async function save() {
    const next = sourceInput(draft, original);
    const previous = sourceInput(sourceDraft(original), original);
    const changes: SourceUpdateFields = Object.fromEntries(
      (Object.keys(next) as (keyof typeof next)[]).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(previous[key]))
        .map((key) => [key, next[key]]),
    );
    if (draft.citekey !== original.citekey) changes.citekey = draft.citekey;
    if (collectionsChanged) changes.collectionIds = $state.snapshot(selected);
    const updated = await window.maple.sources.update(source.id, changes);
    original = updated;
    draft = sourceDraft(updated);
    selected = [...updated.collectionIds];
    workbench.notify('Source saved', 'success');
  }

  async function copy(value: string, message: string) {
    await workbench.run(async () => {
      await navigator.clipboard.writeText(value);
      workbench.notify(message, 'success');
    });
  }

  async function consolidate() {
    const result = await window.maple.sources.consolidate(source.id);
    if (!result?.upgraded) workbench.notify('Metadata already up to date');
    else workbench.notify(result.provider ? `Upgraded via ${result.provider}` : 'Metadata upgraded', 'success');
  }

  async function remove() {
    await window.maple.sources.delete(source.id);
    confirmDelete = false;
    workbench.notify('Source deleted', 'success');
  }
</script>

{#snippet citationRow(paper: SourceItem, pages: number[])}
  <div class="flex flex-wrap items-baseline gap-x-2 text-xs">
    <button type="button" class="min-w-0 truncate text-left text-maple-link hover:underline" title={paper.title} onclick={() => workbench.openSource(paper)}>{paper.title}</button>
    {#if authorYear(paper)}<span class="text-muted-foreground">{authorYear(paper)}</span>{/if}
    {#if paper.pdfPath && pages.length}
      <span class="text-muted-foreground tabular-nums">
        p. {#each pages as page, index (page)}{#if index}, {/if}<button type="button" aria-label={`Jump to page ${page} of ${paper.title}`} class="text-maple-link hover:underline" onclick={() => workbench.jumpToLocation(paper.id, { page })}>{page}</button>{/each}
      </span>
    {/if}
  </div>
{/snippet}

<div class="h-full overflow-auto">
  <form class="mx-auto grid max-w-[42rem] gap-4 p-4" onsubmit={(event) => { event.preventDefault(); if (dirty) void perform(save); }}>
    <div class="flex flex-wrap items-center gap-1">
      <Button size="sm" onclick={() => void copy(`@${source.citekey}`, 'Citation key copied')}>
        <Copy size={14} strokeWidth={1.75} /><span class="font-mono text-xs">@{source.citekey}</span>
      </Button>
      <Button size="sm" onclick={() => void copy(generateBibtex([source]), 'BibTeX copied')}>Copy BibTeX</Button>
      <Button size="sm" disabled={busy || dirty} onclick={() => void perform(consolidate)}>Look up metadata</Button>
    </div>
    <SourceFields bind:draft details showCitekey />
    {#if collections.length}
      <fieldset class="grid gap-2 border-t pt-2">
        <legend class="pr-2 text-xs text-muted-foreground">Collections</legend>
        {#each collections as collection (collection.id)}
          <Checkbox
            label={collectionPath(collections, collection.id)}
            bind:checked={() => selected.includes(collection.id), (checked) => toggleCollection(collection.id, checked)}
          />
        {/each}
      </fieldset>
    {/if}
    <div class="flex flex-wrap gap-1 border-t pt-2">
      {#if source.pdfPath}
        <Button onclick={() => workbench.openTab({ kind: 'pdf', sourceId: source.id })}><BookOpen size={14} strokeWidth={1.75} /> Open PDF</Button>
        <Button disabled={busy} onclick={() => void perform(async () => { await window.maple.sources.openPdfExternal(source.id); })}><ExternalLink size={14} strokeWidth={1.75} /> Open externally</Button>
        <Button disabled={busy} onclick={() => void perform(async () => { await window.maple.sources.revealPdf(source.id); })}><FolderOpen size={14} strokeWidth={1.75} /> Reveal in folder</Button>
        <Button disabled={busy} onclick={() => void perform(async () => { await window.maple.sources.detachPdf(source.id); })}>Detach PDF</Button>
      {:else}
        {@const fetchState = workbench.pdfFetchStatus[source.id]}
        {@const openUrl = fetchState?.openUrl ?? sourceOpenUrl(source)}
        <Button disabled={busy || fetchState?.status === 'fetching'} onclick={() => void workbench.findPdf(source.id)}>
          {#if fetchState?.status === 'fetching'}
            <LoaderCircle size={14} strokeWidth={1.75} class="animate-spin" /> Finding PDF…
          {:else}
            <Search size={14} strokeWidth={1.75} /> Find PDF
          {/if}
        </Button>
        {#if openUrl}
          <Button disabled={busy} onclick={() => void workbench.openSourceInBrowser(source.id)}>
            <ExternalLink size={14} strokeWidth={1.75} /> Open in browser
          </Button>
        {/if}
        <Button disabled={busy} onclick={() => void perform(async () => { await window.maple.sources.attachPdf(source.id); })}><FileUp size={14} strokeWidth={1.75} /> Attach PDF…</Button>
      {/if}
      <Button disabled={busy} onclick={() => void workbench.openLinkedNote(source.id)}><NotebookText size={14} strokeWidth={1.75} /> Open linked note</Button>
    </div>
    {#if citedBy.length}
      <section aria-label="Cited by in this project" class="grid gap-1 border-t pt-2">
        <h2 class="text-xs font-medium">Cited by in this project</h2>
        {#each citedBy as { paper, pages } (paper.id)}
          {@render citationRow(paper, pages)}
        {/each}
      </section>
    {/if}
    {#if cites.length}
      <section aria-label="Cites in this project" class="grid gap-1 border-t pt-2">
        <h2 class="text-xs font-medium">Cites in this project</h2>
        {#each cites as paper (paper.id)}
          {@render citationRow(paper, [])}
        {/each}
      </section>
    {/if}
    <div class="flex items-center justify-between gap-2 border-t pt-3">
      <Button class="text-destructive hover:text-destructive" disabled={busy} onclick={() => { confirmDelete = true; }}>Delete source…</Button>
      <Button variant="default" type="submit" disabled={busy || !dirty || !draft.title.trim() || !draft.citekey.trim()}>Save changes</Button>
    </div>
  </form>
</div>

<Dialog bind:open={confirmDelete} title="Delete source?" {busy}>
  <p class="break-words">Delete “{source.title}” from this project?</p>
  <div class="flex justify-end gap-2">
    <Button variant="outline" disabled={busy} onclick={() => { confirmDelete = false; }}>Cancel</Button>
    <Button variant="destructive" disabled={busy} onclick={() => void perform(remove)}>Delete source</Button>
  </div>
</Dialog>
