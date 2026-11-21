<script lang="ts" module>
  export type AddMode = 'identifier' | 'bibtex' | 'manual';
</script>

<script lang="ts">
  import { parseBibtex, type SourceItem } from '@maple/shared';
  import { Tabs } from 'bits-ui';
  import { FileUp } from 'lucide-svelte';
  import { extractPdfPaths, hasPdfFiles } from '../../lib/pdf-drop';
  import { collectionOptions } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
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
  ];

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
    }
  });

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
    const result = await window.maple.sources.lookup(input);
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
        await window.maple.sources.add({ ...entry, title: entry.title?.trim() ?? '', collectionIds });
        if (current === session) imported++;
      }
      workbench.notify(`Imported ${entries.length} ${entries.length === 1 ? 'source' : 'sources'}`, 'success');
    } else {
      const source = await window.maple.sources.add({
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

  function importPdfs(paths?: string[]) {
    const collectionId = collection || undefined;
    open = false;
    if (paths) void workbench.importPdfPaths(paths, { collectionId });
    else void workbench.importPdfsDialog(collectionId);
  }

  function handleFileDrag(event: DragEvent) {
    if (!open || !hasPdfFiles(event.dataTransfer) ||
      !(event.target instanceof Element && event.target.closest('.maple-add-source'))) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type !== 'drop' || busy) return;
    const paths = extractPdfPaths(event.dataTransfer);
    if (paths.length) importPdfs(paths);
  }
</script>

<svelte:window ondragovercapture={handleFileDrag} ondropcapture={handleFileDrag} />

<Dialog bind:open title="Add source" {busy} class="maple-add-source">
  <Tabs.Root bind:value={mode} onValueChange={() => { error = ''; }} class="grid gap-4">
    <Tabs.List aria-label="Source entry method" class="flex w-fit gap-0.5 rounded-md bg-muted p-0.5">
      {#each modes as item (item.value)}
        <Tabs.Trigger value={item.value} disabled={busy} class="h-6 rounded-sm px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=active]:bg-background data-[state=active]:font-medium">
          {item.label}
        </Tabs.Trigger>
      {/each}
    </Tabs.List>
    <form class="grid gap-4" onsubmit={(event) => { event.preventDefault(); void perform(mode === 'identifier' && !metadata ? lookup : add); }}>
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
                class="field-sizing-content min-h-7 max-h-[calc(4rem+10px)] min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-2 py-1 text-sm leading-4 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
                oninput={() => { metadata = null; pdfUrl = undefined; }}
                onkeydown={submitIdentifier}
              ></textarea>
              <Button type={metadata ? 'button' : 'submit'} variant={metadata ? 'outline' : 'default'} disabled={busy || !identifier.trim()} onclick={metadata ? () => void perform(lookup) : undefined}>Look up</Button>
            </div>
          </div>
          {#if metadata}<SourceFields {draft} details />{/if}
          {#if pdfUrl}<Checkbox label="Download PDF" bind:checked={attach} disabled={busy} />{/if}
        {/if}
      </Tabs.Content>
      <Tabs.Content value="bibtex" class="grid gap-2 outline-none">
        {#if mode === 'bibtex'}
        <label class="grid gap-1">
          <span class="text-xs text-muted-foreground">BibTeX entries</span>
          <textarea rows={7} bind:value={bibtex} disabled={busy} oninput={() => { imported = 0; }} required spellcheck="false" class="rounded-md border border-input bg-background p-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25" placeholder={"@article{…}"}></textarea>
        </label>
        {#if imported}<p class="text-xs text-muted-foreground">{imported} imported. Submit again to continue.</p>{/if}
        {/if}
      </Tabs.Content>
      <Tabs.Content value="manual" class="outline-none">
        {#if mode === 'manual'}<SourceFields {draft} />{/if}
      </Tabs.Content>
      <div class="grid gap-1">
        <span class="text-xs text-muted-foreground">Collection</span>
        <Select label="Collection" bind:value={collection} {options} />
      </div>
      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
      <div class="flex items-center justify-between gap-2">
        <Button disabled={busy} onclick={() => importPdfs()}>
          <FileUp size={14} strokeWidth={1.75} /> Import PDFs…
        </Button>
        {#if mode !== 'identifier' || metadata}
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
