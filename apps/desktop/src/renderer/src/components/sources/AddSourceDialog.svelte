<script lang="ts" module>
  export type AddMode = 'identifier' | 'bibtex' | 'manual' | 'project';
</script>

<script lang="ts">
  import { attachmentLabel } from '@ziegel/shared';
  import { detectDuplicateOrPreprint, parseBibtex, type SourceItem } from '@ziegel/shared';
  import { Tabs } from 'bits-ui';
  import { FileUp } from 'lucide-svelte';
  import { extractAttachmentPaths, hasAttachmentFiles } from '../../lib/pdf-drop';
  import { authorYear, collectionOptions, matchesSource } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import SourceFields, { sourceDraft, sourceInput } from './SourceFields.svelte';

  let { open = $bindable(false), initialMode = 'identifier', initialCollection = '' }:
    { open?: boolean; initialMode?: AddMode; initialCollection?: string } = $props();
  let mode = $state('identifier');
  const identifierLabel = 'DOI, arXiv ID, ISBN, URL, or citation';
  let identifier = $state('');
  let bibtex = $state('');
  let imported = $state(0);
  let draft = $state(sourceDraft());
  let collection = $state('');
  let metadata = $state.raw<Partial<SourceItem> | null>(null);
  let pdfUrl = $state<string>();
  let attach = $state(true);
  let busy = $state(false);
  let error = $state('');
  let session = 0;
  let options = $derived(collectionOptions(workbench.snapshot?.project.collections ?? [], 'Unfiled'));
  const modes = [
    { value: 'identifier', label: 'Look up' },
    { value: 'bibtex', label: 'BibTeX' },
    { value: 'manual', label: 'Manual' },
    { value: 'project', label: 'From project' },
  ];

  let destinationId = $derived(workbench.snapshot?.project.meta.id);
  let destinationSources = $derived(workbench.snapshot?.project.sources ?? []);
  let otherProjects = $derived(workbench.recentProjects.filter(({ id }) => id !== destinationId));
  let preferredProjectId = $state('');
  let selectedProjectId = $derived(otherProjects.find(({ id }) => id === preferredProjectId)?.id ?? otherProjects[0]?.id ?? '');
  let loadedProject = $state.raw<{ id: string; sources: SourceItem[] } | null>(null);
  let loadingSources = $state(false);
  let sourceLoadError = $state('');
  let sourceQuery = $state('');
  let selectedIds = $state.raw(new Set<string>());
  let includeHighlights = $state(true);
  let includeNote = $state(true);
  let includeDuplicates = $state(false);
  let destinationHashes = $derived(new Set(destinationSources.map(({ attachment }) => attachment?.sha256).filter(Boolean)));
  let sourceRows = $derived(
    (loadedProject && loadedProject.id === selectedProjectId ? loadedProject.sources : []).map((source) => ({
      source,
      duplicate: (!!source.attachment?.sha256 && destinationHashes.has(source.attachment?.sha256)) ||
        detectDuplicateOrPreprint(source, destinationSources) !== null,
    })),
  );
  let filteredSources = $derived(sourceRows.filter(({ source }) => matchesSource(source, sourceQuery)));
  let canCopy = $derived(!!destinationId && !!loadedProject && loadedProject.id === selectedProjectId && selectedIds.size > 0 && !loadingSources && !busy);

  $effect(() => {
    if (open) {
      session++;
      mode = initialMode;
      collection = initialCollection;
      identifier = bibtex = error = '';
      imported = 0;
      metadata = null;
      pdfUrl = undefined;
      draft = sourceDraft();
      busy = false;
      attach = true;
      preferredProjectId = sourceQuery = '';
      includeHighlights = includeNote = true;
      includeDuplicates = false;
    }
  });

  $effect(() => {
    const id = selectedProjectId;
    loadedProject = null;
    selectedIds = new Set();
    loadingSources = false;
    sourceLoadError = '';
    if (!open || mode !== 'project' || !id || !destinationId) return;

    let live = true;
    loadingSources = true;
    void window.ziegel.projects.listSources(id).then((sources) => {
      if (live) loadedProject = { id, sources };
    }).catch((failure) => {
      if (live) sourceLoadError = errorMessage(failure);
    }).finally(() => {
      if (live) loadingSources = false;
    });
    return () => { live = false; };
  });

  function selectAllSources() {
    const next = new Set(selectedIds);
    for (const { source, duplicate } of filteredSources) {
      if (!duplicate || includeDuplicates) next.add(source.id);
    }
    selectedIds = next;
  }

  function setSourceSelected(id: string, checked: boolean, duplicate: boolean) {
    const next = new Set(selectedIds);
    if (checked) {
      next.add(id);
      if (duplicate) includeDuplicates = true;
    } else {
      next.delete(id);
    }
    selectedIds = next;
  }

  function setIncludeDuplicates(checked: boolean) {
    includeDuplicates = checked;
    if (!checked) {
      const next = new Set(selectedIds);
      for (const { source, duplicate } of sourceRows) {
        if (duplicate) next.delete(source.id);
      }
      selectedIds = next;
    }
  }

  async function copySources() {
    const current = session;
    const { copied, skipped } = await window.ziegel.sources.copyFromProject({
      fromProjectId: selectedProjectId,
      sourceIds: [...selectedIds],
      includeHighlights,
      includeNote,
      targetCollectionId: collection || undefined,
      forceDuplicate: includeDuplicates,
    });
    const copiedLabel = `Copied ${copied.length} ${copied.length === 1 ? 'source' : 'sources'}`;
    const skippedLabel = `${skipped.length} duplicate ${skipped.length === 1 ? 'source' : 'sources'}`;
    const summary = skipped.length
      ? copied.length ? `${copiedLabel}, skipped ${skippedLabel}` : `Skipped ${skippedLabel}`
      : copiedLabel;
    workbench.notify(summary, copied.length ? 'success' : 'info');
    if (current === session) open = false;
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'project') {
      if (canCopy) void perform(copySources);
    } else {
      void perform(mode === 'identifier' && !metadata ? lookup : add);
    }
  }

  async function perform(action: () => Promise<void>) {
    const current = session;
    busy = true;
    error = '';
    try {
      await action();
    } catch (failure) {
      if (current === session && open) error = errorMessage(failure);
    } finally {
      if (current === session) busy = false;
    }
  }

  async function lookup() {
    const current = session;
    const input = identifier.trim();
    metadata = null;
    pdfUrl = undefined;
    const result = await window.ziegel.sources.lookup(input);
    if (current !== session || !open || input !== identifier.trim()) return;
    if (!result) throw new Error('No metadata found. Check the identifier or citation, or enter the source manually.');
    metadata = result.source;
    draft = sourceDraft(result.source);
    pdfUrl = result.pdfUrl;
    attach = true;
  }

  async function add() {
    const projectId = workbench.snapshot?.project.meta.id;
    const collectionIds = collection ? [collection] : [];
    const current = session;
    if (mode === 'bibtex') {
      const entries = parseBibtex(bibtex).filter((entry) => entry.title?.trim());
      if (!entries.length) throw new Error('Paste BibTeX entries that include titles.');
      const remaining = entries.slice(imported);
      for (const entry of remaining) {
        if (workbench.snapshot?.project.meta.id !== projectId || current !== session || !open) return;
        await window.ziegel.sources.add({ ...entry, title: entry.title?.trim() ?? '', collectionIds });
        if (current === session) imported++;
      }
      workbench.notify(`Imported ${entries.length} ${entries.length === 1 ? 'source' : 'sources'}`, 'success');
    } else {
      const source = await window.ziegel.sources.add({
        ...sourceInput(draft, metadata ?? undefined),
        tags: metadata?.tags ?? [],
        collectionIds,
        pdfUrl: mode === 'identifier' && attach ? pdfUrl : undefined,
      });
      if (workbench.snapshot?.project.meta.id === projectId && current === session && open)
        workbench.openSource(source);
    }
    if (current === session) open = false;
  }

  function submitIdentifier(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    if (!event.ctrlKey && !event.metaKey && identifier.includes('\n')) return;
    event.preventDefault();
    if (!busy && identifier.trim()) void perform(lookup);
  }

  function importFiles(paths?: string[]) {
    const collectionId = collection || undefined;
    open = false;
    if (paths) void workbench.importFilePaths(paths, { collectionId });
    else void workbench.importFilesDialog(collectionId);
  }

  function handleFileDrag(event: DragEvent) {
    if (!open || !hasAttachmentFiles(event.dataTransfer) ||
      !(event.target instanceof Element && event.target.closest('.ziegel-add-source'))) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type !== 'drop' || busy) return;
    const paths = extractAttachmentPaths(event.dataTransfer);
    if (paths.length) importFiles(paths);
  }
</script>

<svelte:window ondragovercapture={handleFileDrag} ondropcapture={handleFileDrag} />

<Dialog bind:open title="Add source" {busy} class="ziegel-add-source">
  <Tabs.Root bind:value={mode} onValueChange={() => { error = ''; }} class="grid gap-4">
    <Tabs.List aria-label="Source entry method" class="flex w-fit gap-0.5 rounded-md bg-muted p-0.5">
      {#each modes as item (item.value)}
        <Tabs.Trigger value={item.value} disabled={busy} class="h-6 rounded-sm px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=active]:bg-background data-[state=active]:font-medium">
          {item.label}
        </Tabs.Trigger>
      {/each}
    </Tabs.List>
    <form class="grid gap-4" onsubmit={submit}>
      <Tabs.Content value="identifier" class="grid gap-3 outline-none">
        {#if mode === 'identifier'}
          <div class="grid gap-1">
            <label for="source-identifier" class="text-xs text-muted-foreground">{identifierLabel}</label>
            <div class="flex items-start gap-2">
              <textarea
                id="source-identifier"
                bind:value={identifier}
                placeholder={identifierLabel}
                rows={1}
                required
                disabled={busy}
                class="field-sizing-content min-h-7 max-h-[calc(4rem+10px)] min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-2 py-1 text-sm leading-4 ziegel-field-focus"
                oninput={() => { metadata = null; pdfUrl = undefined; }}
                onkeydown={submitIdentifier}
              ></textarea>
              <Button type={metadata ? 'button' : 'submit'} variant={metadata ? 'outline' : 'default'} disabled={busy || !identifier.trim()} onclick={metadata ? () => void perform(lookup) : undefined}>Look up</Button>
            </div>
          </div>
          {#if metadata}<SourceFields bind:draft details />{/if}
          {#if pdfUrl}<Checkbox label="Download PDF" bind:checked={attach} disabled={busy} />{/if}
        {/if}
      </Tabs.Content>
      <Tabs.Content value="bibtex" class="grid gap-2 outline-none">
        {#if mode === 'bibtex'}
        <label class="grid gap-1">
          <span class="text-xs text-muted-foreground">BibTeX entries</span>
          <textarea rows={7} bind:value={bibtex} disabled={busy} oninput={() => { imported = 0; }} required spellcheck="false" class="rounded-md border border-input bg-background p-2 font-mono text-xs ziegel-field-focus" placeholder={"@article{…}"}></textarea>
        </label>
        {#if imported}<p class="text-xs text-muted-foreground">{imported} imported. Submit again to continue.</p>{/if}
        {/if}
      </Tabs.Content>
      <Tabs.Content value="manual" class="outline-none">
        {#if mode === 'manual'}<SourceFields bind:draft />{/if}
      </Tabs.Content>
      <Tabs.Content value="project" class="grid gap-2 outline-none">
        {#if mode === 'project'}
          {#if !otherProjects.length}
            <p class="text-xs text-muted-foreground">No other projects available to copy from.</p>
          {:else}
            <fieldset class="grid min-w-0 gap-1" disabled={busy}>
              <span class="text-xs text-muted-foreground">Source project</span>
              <Select label="Source project" bind:value={() => selectedProjectId, (value) => { preferredProjectId = value; error = ''; }}
                options={otherProjects.map(({ id, name }) => ({ value: id, label: name }))} />
            </fieldset>
            {#if loadingSources}
              <p role="status" class="text-xs text-muted-foreground">Loading sources…</p>
            {:else if sourceLoadError}
              <p role="alert" class="text-xs text-destructive">{sourceLoadError}</p>
            {:else if loadedProject?.id === selectedProjectId}
              <div class="flex items-center gap-2">
                <Input aria-label="Filter sources" placeholder="Filter sources…" bind:value={sourceQuery} disabled={busy} class="min-w-0 flex-1" />
                <Button size="sm" disabled={busy || !filteredSources.length} onclick={selectAllSources}>Select all</Button>
                <Button size="sm" disabled={busy || !selectedIds.size} onclick={() => { selectedIds = new Set(); }}>Clear</Button>
              </div>
              {#if filteredSources.length}
                <ul aria-label="Sources to copy" class="max-h-[220px] overflow-auto rounded-md border">
                  {#each filteredSources as { source, duplicate } (source.id)}
                    <li class="border-b last:border-b-0">
                      <label class="flex cursor-pointer items-start gap-2 px-2 py-1.5 hover:bg-accent/60">
                        <input type="checkbox" class="mt-0.5 size-3.5 shrink-0 accent-primary" checked={selectedIds.has(source.id)} disabled={busy}
                          onchange={(event) => setSourceSelected(source.id, event.currentTarget.checked, duplicate)} />
                        <span class="grid min-w-0 flex-1 gap-0.5">
                          <span class="truncate text-xs" title={source.title}>{source.title}</span>
                          <span class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                            <span>{authorYear(source)}</span>
                            {#if source.attachment}<span>{attachmentLabel(source.attachment.kind)}</span>{/if}
                            {#if source.highlights.length}<span>{source.highlights.length} {source.highlights.length === 1 ? 'highlight' : 'highlights'}</span>{/if}
                            {#if source.notePath}<span>Note</span>{/if}
                            {#if duplicate}<span class="text-ziegel-warning">Already in project</span>{/if}
                          </span>
                        </span>
                      </label>
                    </li>
                  {/each}
                </ul>
              {:else}
                <p class="text-xs text-muted-foreground">{sourceQuery.trim() ? 'No matching sources.' : 'This project has no sources.'}</p>
              {/if}
              <div class="flex flex-wrap gap-x-4 gap-y-2 text-xs">
                <Checkbox label="Include highlights" bind:checked={includeHighlights} disabled={busy} />
                <Checkbox label="Include linked note" bind:checked={includeNote} disabled={busy} />
                <Checkbox label="Include duplicates" bind:checked={() => includeDuplicates, setIncludeDuplicates} disabled={busy} />
              </div>
            {/if}
          {/if}
        {/if}
      </Tabs.Content>
      <div class="grid gap-1">
        <span class="text-xs text-muted-foreground">Collection</span>
        <Select label="Collection" bind:value={collection} {options} />
      </div>
      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
      <div class="flex items-center justify-between gap-2">
        <Button title="PDF, EPUB, or HTML" disabled={busy} onclick={() => importFiles()}>
          <FileUp size={14} strokeWidth={1.75} /> Import files…
        </Button>
        {#if mode === 'project'}
          <Button type="submit" variant="default" disabled={!canCopy}>
            {busy ? 'Copying…' : `Copy ${selectedIds.size} ${selectedIds.size === 1 ? 'source' : 'sources'}`}
          </Button>
        {:else if mode !== 'identifier' || metadata}
          <Button type="submit" variant="default" disabled={busy || (mode !== 'bibtex' && !draft.title.trim())}>
            {mode === 'bibtex' ? 'Import' : 'Add source'}
          </Button>
        {:else if busy}
          <span role="status" class="text-xs text-muted-foreground">Working…</span>
        {/if}
      </div>
    </form>
  </Tabs.Root>
</Dialog>
