<script lang="ts">
  import { generateBibtex, sourceOpenUrl, type SourceItem } from '@ziegel/shared';
  import { BookOpen, Copy, ExternalLink, FileUp, FolderOpen, LoaderCircle, NotebookText, Search } from 'lucide-svelte';
  import { authorYear, collectionPath } from '../../lib/sources';
  import { onDestroy, untrack } from 'svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { documentSave } from '../notes/document-save';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import SourceFields, { sourceDraft, sourceInput, type SourceDraft } from './SourceFields.svelte';
  import type { SourceUpdateFields } from '../../../../shared/ipc';

  let { source }: { source: SourceItem } = $props();
  const currentSource = () => source;
  const initial = currentSource();
  let original = initial;
  let observed = initial;
  let draft = $state(sourceDraft(initial));
  let selected = $state([...initial.collectionIds]);
  let busy = $state(false);
  let confirmDelete = $state(false);
  let collections = $derived(workbench.snapshot?.project.collections ?? []);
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
  type Edit = { draft: SourceDraft; collectionIds: string[] };
  const tab = { kind: 'source' as const, sourceId: initial.id };
  let status = $state<'saved' | 'pending' | 'saving' | 'error'>('saved');
  let saveError = $state('');
  let dirty = $derived(status !== 'saved');
  let serialized = $derived(JSON.stringify({ draft, collectionIds: selected }));
  let submitted = JSON.stringify({ draft: sourceDraft(initial), collectionIds: initial.collectionIds });

  const autosave = documentSave(
    async (content, previous) => {
      const edit: Edit = JSON.parse(content);
      const base: Edit = JSON.parse(previous);
      const title = edit.draft.title.trim();
      const citekey = edit.draft.citekey.trim();
      if (!title) throw new Error('Enter a title to save changes.');
      if (edit.draft.citekey !== base.draft.citekey && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(citekey)) {
        throw new Error('Use letters, numbers, periods, underscores, colons, or hyphens in the citation key. Start with a letter or number.');
      }

      const next = sourceInput(edit.draft, original);
      const prior = sourceInput(base.draft, original);
      const changes: SourceUpdateFields = Object.fromEntries(
        (Object.keys(next) as (keyof typeof next)[])
          .filter((key) => JSON.stringify(next[key]) !== JSON.stringify(prior[key]))
          .map((key) => [key, next[key]]),
      );
      if (citekey !== base.draft.citekey.trim()) changes.citekey = citekey;
      if (JSON.stringify(edit.collectionIds) !== JSON.stringify(base.collectionIds)) {
        changes.collectionIds = edit.collectionIds;
      }
      if (Object.keys(changes).length) {
        const updated = await window.ziegel.sources.update(initial.id, changes);
        // Leave unrelated fields for the snapshot effect to reconcile with the draft.
        for (const key of Object.keys(changes) as (keyof SourceUpdateFields)[]) {
          original = { ...original, [key]: updated[key] };
        }
      }
    },
    (value) => {
      status = value;
      if (value !== 'error') saveError = '';
      workbench.setTabDirty(tab, value !== 'saved');
    },
    (error) => { saveError = errorMessage(error); },
  );
  autosave.accept(submitted, (_base, _local, incoming) => incoming);

  function queueEdit() {
    if (serialized === submitted) return;
    submitted = serialized;
    autosave.edit(submitted);
  }

  let destroyed = false;

  async function flush() {
    queueEdit();
    while (!destroyed && dirty) {
      if (!await autosave.flush() && status === 'error') return;
      if (!destroyed) queueEdit();
    }
  }

  const unregister = workbench.registerTabSave(tab, flush);
  onDestroy(() => {
    destroyed = true;
    unregister();
    autosave.discard();
  });

  $effect(() => {
    const incoming = source;
    const content = serialized;
    const saving = dirty;
    untrack(() => {
      if (content !== submitted) {
        queueEdit();
      } else if (!saving && incoming !== observed) {
        observed = incoming;
        const previous = sourceDraft(original);
        const next = sourceDraft(incoming);
        // Keep the text as typed after our own save, including trailing spaces.
        for (const key of Object.keys(next) as (keyof SourceDraft)[]) {
          if (next[key] !== previous[key]) Object.assign(draft, { [key]: next[key] });
        }
        if (JSON.stringify(incoming.collectionIds) !== JSON.stringify(original.collectionIds)) {
          selected = [...incoming.collectionIds];
        }
        original = incoming;
        submitted = serialized;
        autosave.accept(submitted, (_base, _local, value) => value);
      }
    });
  });

  async function perform(action: () => Promise<void>) {
    busy = true;
    await workbench.run(action);
    busy = false;
  }

  function toggleCollection(id: string, checked: boolean) {
    selected = checked ? [...new Set([...selected, id])] : selected.filter((entry) => entry !== id);
  }

  async function copy(value: string, message: string) {
    await workbench.run(async () => {
      await navigator.clipboard.writeText(value);
      workbench.notify(message, 'success');
    });
  }

  async function consolidate() {
    const result = await window.ziegel.sources.consolidate(source.id);
    if (!result?.upgraded) workbench.notify('Metadata already up to date');
    else workbench.notify(result.provider ? `Upgraded via ${result.provider}` : 'Metadata upgraded', 'success');
  }

  async function remove() {
    await window.ziegel.sources.delete(source.id);
    confirmDelete = false;
    workbench.notify('Source deleted', 'success');
  }
</script>

{#snippet citationRow(paper: SourceItem, pages: number[])}
  <div class="flex flex-wrap items-baseline gap-x-2 text-xs">
    <button type="button" class="min-w-0 truncate text-left text-ziegel-link hover:underline" title={paper.title} onclick={() => workbench.openSource(paper, { target: 'sibling' })}>{paper.title}</button>
    {#if authorYear(paper)}<span class="text-muted-foreground">{authorYear(paper)}</span>{/if}
    {#if paper.pdfPath && pages.length}
      <span class="text-muted-foreground tabular-nums">
        p. {#each pages as page, index (page)}{#if index}, {/if}<button type="button" aria-label={`Jump to page ${page} of ${paper.title}`} class="text-ziegel-link hover:underline" onclick={() => workbench.jumpToLocation(paper.id, { page }, { target: 'sibling' })}>{page}</button>{/each}
      </span>
    {/if}
  </div>
{/snippet}

<div class="h-full overflow-auto">
  <form class="mx-auto grid max-w-[42rem] gap-4 p-4" onsubmit={(event) => { event.preventDefault(); void flush(); }}>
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
        <Button disabled={busy} onclick={() => void perform(async () => { await window.ziegel.sources.openPdfExternal(source.id); })}><ExternalLink size={14} strokeWidth={1.75} /> Open externally</Button>
        <Button disabled={busy} onclick={() => void perform(async () => { await window.ziegel.sources.revealPdf(source.id); })}><FolderOpen size={14} strokeWidth={1.75} /> Reveal in folder</Button>
        <Button disabled={busy} onclick={() => void perform(async () => { await window.ziegel.sources.detachPdf(source.id); })}>Detach PDF</Button>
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
        <Button disabled={busy} onclick={() => void perform(async () => { await window.ziegel.sources.attachPdf(source.id); })}><FileUp size={14} strokeWidth={1.75} /> Attach PDF…</Button>
      {/if}
      <Button disabled={busy} onclick={() => void workbench.openLinkedNote(source.id, undefined, 'sibling')}><NotebookText size={14} strokeWidth={1.75} /> Open linked note</Button>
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
      <div class="flex items-center gap-2">
        <span role="status" class="text-xs {saveError ? 'text-destructive' : 'text-muted-foreground'}">
          {saveError || (dirty ? 'Saving…' : '')}
        </span>
        {#if saveError}<Button type="submit" disabled={busy}>Retry save</Button>{/if}
      </div>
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
