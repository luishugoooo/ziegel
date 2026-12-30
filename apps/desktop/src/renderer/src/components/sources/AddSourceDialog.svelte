<script lang="ts" module>
  export type AddMode = 'identifier' | 'bibtex' | 'manual' | 'workspace';
</script>

<script lang="ts">
  import {
    attachmentLabel, sourceAttachments,
    DuplicateMatcher,
    type SourceItem,
  } from '@ziegel/shared';
  import { Tabs } from 'bits-ui';
  import { BookDown, FileUp, FolderOpen, X } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import type {
    BulkImportDuplicatePolicy,
    ReferenceFileFormat,
  } from '../../../../shared/ipc';
  import { extractAttachmentPaths, hasAttachmentFiles } from '../../lib/pdf-drop';
  import { authorYear, collectionOptions, matchesSource } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import SegmentedControl from '../ui/SegmentedControl.svelte';
  import Select from '../ui/Select.svelte';
  import SourceFields from './SourceFields.svelte';
  import { sourceDraft, sourceInput } from '@ziegel/ui/source-draft';

  let {
    open = $bindable(false),
    initialMode = 'identifier',
    initialCollection = '',
    initialIdentifier = '',
    openZoteroImport,
  }: {
    open?: boolean;
    initialMode?: AddMode;
    initialCollection?: string;
    initialIdentifier?: string;
    openZoteroImport?: () => void;
  } = $props();
  let mode = $state('identifier');
  let form: HTMLFormElement;
  const identifierLabel = 'Identifier or citation';
  const identifierPlaceholder = '10.1145/…, arXiv:…, ISBN, or URL';
  let identifier = $state('');
  let referenceText = $state('');
  let referenceFormat = $state<ReferenceFileFormat>('bibtex');
  let manualFormat = $state(false);
  let referenceFiles = $state.raw<string[]>([]);
  let duplicatePolicy = $state<BulkImportDuplicatePolicy>('skip');
  let draft = $state(sourceDraft());
  let collection = $state('');
  let metadata = $state.raw<Partial<SourceItem> | null>(null);
  const editingFields = $derived(mode === 'manual' || (mode === 'identifier' && !!metadata));
  let pdfUrl = $state<string>();
  let attach = $state(true);
  let busy = $state(false);
  let error = $state('');
  let session = 0;
  let options = $derived(collectionOptions(workbench.workspace.snapshot?.workspace.collections ?? [], 'Unfiled'));
  const modes = [
    { value: 'identifier', label: 'Look up' },
    { value: 'bibtex', label: 'BibTeX / RIS' },
    { value: 'manual', label: 'Manual' },
    { value: 'workspace', label: 'From workspace' },
  ];
  const referenceFormats: Array<{ value: ReferenceFileFormat; label: string }> = [
    { value: 'bibtex', label: 'BibTeX' },
    { value: 'ris', label: 'RIS' },
    { value: 'csl-json', label: 'CSL-JSON' },
  ];
  const duplicatePolicies: Array<{
    value: BulkImportDuplicatePolicy;
    label: string;
  }> = [
    { value: 'skip', label: 'Skip' },
    { value: 'merge', label: 'Merge' },
    { value: 'keep-both', label: 'Keep both' },
  ];

  function detectReferenceFormat(text: string): ReferenceFileFormat | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (/^TY\s{1,2}-/m.test(trimmed)) return 'ris';
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) return 'csl-json';
    if (/@[A-Za-z]+\s*[{(]/.test(trimmed)) return 'bibtex';
    return null;
  }

  function fileBaseName(filePath: string): string {
    return filePath.split(/[\\/]/).at(-1) ?? filePath;
  }

  async function pickReferenceFiles() {
    if (busy) return;
    const current = session;
    try {
      const picked = await window.ziegel.import.pickReferenceFiles();
      if (current !== session || !open || !picked.length) return;
      const merged = [...referenceFiles];
      for (const path of picked) {
        if (!merged.includes(path)) merged.push(path);
      }
      referenceFiles = merged;
      error = '';
    } catch (failure) {
      if (current === session && open) error = errorMessage(failure);
    }
  }

  function removeReferenceFile(targetPath: string) {
    referenceFiles = referenceFiles.filter((p) => p !== targetPath);
  }

  let destinationId = $derived(workbench.workspace.snapshot?.workspace.meta.id);
  let destinationSources = $derived(workbench.workspace.snapshot?.workspace.sources ?? []);
  let otherWorkspaces = $derived(workbench.workspace.recentWorkspaces.filter(({ id }) => id !== destinationId));
  let preferredWorkspaceId = $state('');
  let selectedWorkspaceId = $derived(otherWorkspaces.find(({ id }) => id === preferredWorkspaceId)?.id ?? otherWorkspaces[0]?.id ?? '');
  let loadedWorkspace = $state.raw<{ id: string; sources: SourceItem[] } | null>(null);
  let loadingSources = $state(false);
  let sourceLoadError = $state('');
  let sourceQuery = $state('');
  let selectedIds = $state.raw(new Set<string>());
  let includeHighlights = $state(true);
  let includeDuplicates = $state(false);
  let destinationHashes = $derived(new Set(destinationSources.flatMap(sourceAttachments).map(file => file.sha256)));
  let duplicates = $derived(new DuplicateMatcher(destinationSources));
  let sourceRows = $derived(
    (loadedWorkspace && loadedWorkspace.id === selectedWorkspaceId ? loadedWorkspace.sources : []).map((source) => ({
      source,
      duplicate: (sourceAttachments(source).some(file => destinationHashes.has(file.sha256))) ||
        duplicates.hasMatch(source),
    })),
  );
  let filteredSources = $derived(sourceRows.filter(({ source }) => matchesSource(source, sourceQuery)));
  let canCopy = $derived(!!destinationId && !!loadedWorkspace && loadedWorkspace.id === selectedWorkspaceId && selectedIds.size > 0 && !loadingSources && !busy);

  $effect(() => {
    if (open) {
      session++;
      mode = initialMode;
      collection = initialCollection;
      const prefilled = initialMode === 'identifier' ? initialIdentifier.trim() : '';
      identifier = prefilled;
      referenceText = error = '';
      referenceFormat = 'bibtex';
      manualFormat = false;
      referenceFiles = [];
      duplicatePolicy = 'skip';
      metadata = null;
      pdfUrl = undefined;
      draft = sourceDraft();
      busy = false;
      attach = true;
      preferredWorkspaceId = sourceQuery = '';
      includeHighlights = true;
      includeDuplicates = false;
      if (prefilled) {
        untrack(() => {
          void perform(lookup);
        });
      }
    }
  });

  $effect(() => {
    const id = selectedWorkspaceId;
    loadedWorkspace = null;
    selectedIds = new Set();
    loadingSources = false;
    sourceLoadError = '';
    if (!open || mode !== 'workspace' || !id || !destinationId) return;

    let live = true;
    loadingSources = true;
    void window.ziegel.workspaces.listSources(id).then((sources) => {
      if (live) loadedWorkspace = { id, sources };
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
    const { copied, skipped } = await window.ziegel.sources.copyFromWorkspace({
      fromWorkspaceId: selectedWorkspaceId,
      sourceIds: [...selectedIds],
      includeHighlights,
      targetCollectionId: collection || undefined,
      forceDuplicate: includeDuplicates,
    });
    const copiedLabel = `Copied ${copied.length} ${copied.length === 1 ? 'source' : 'sources'}`;
    const skippedLabel = `${skipped.length} duplicate ${skipped.length === 1 ? 'source' : 'sources'}`;
    const summary = skipped.length
      ? copied.length ? `${copiedLabel}, skipped ${skippedLabel}` : `Skipped ${skippedLabel}`
      : copiedLabel;
    workbench.workspace.notify(summary, copied.length ? 'success' : 'info');
    if (current === session) open = false;
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'workspace') {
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
    const workspaceId = workbench.workspace.snapshot?.workspace.meta.id;
    const collectionIds = collection ? [collection] : [];
    const current = session;
    if (mode === 'bibtex') {
      const hasInline = Boolean(referenceText.trim());
      if (!hasInline && !referenceFiles.length) {
        throw new Error('Choose a reference file or paste BibTeX, RIS, or CSL-JSON entries.');
      }
      const result = await window.ziegel.import.importReferenceFiles({
        targetWorkspaceId: workspaceId,
        ...(referenceFiles.length ? { filePaths: referenceFiles } : {}),
        ...(hasInline
          ? { inline: { format: referenceFormat, content: referenceText } }
          : {}),
        targetCollectionId: collection || undefined,
        duplicatePolicy,
      });
      const parts: string[] = [];
      if (result.importedSources > 0) {
        parts.push(
          `Imported ${result.importedSources} ${result.importedSources === 1 ? 'source' : 'sources'}`,
        );
      }
      if (result.mergedSources > 0) {
        parts.push(`merged ${result.mergedSources}`);
      }
      if (result.skippedDuplicates > 0) {
        parts.push(
          `skipped ${result.skippedDuplicates} ${result.skippedDuplicates === 1 ? 'duplicate' : 'duplicates'}`,
        );
      }
      if (result.failedAttachments > 0) {
        parts.push(
          `${result.failedAttachments} ${result.failedAttachments === 1 ? 'attachment' : 'attachments'} failed`,
        );
      }
      const message = parts.length ? parts.join(', ') : 'No new sources imported';
      workbench.workspace.notify(
        message,
        result.failedAttachments > 0
          ? 'info'
          : result.importedSources > 0 || result.mergedSources > 0
            ? 'success'
            : 'info',
      );
    } else {
      const source = await window.ziegel.sources.add({
        ...sourceInput(draft, metadata ?? undefined),
        collectionIds,
        pdfUrl: mode === 'identifier' && attach ? pdfUrl : undefined,
      });
      if (workbench.workspace.snapshot?.workspace.meta.id === workspaceId && current === session && open)
        workbench.sources.openSource(source);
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
    if (paths) void workbench.sources.importFilePaths(paths, { collectionId });
    else void workbench.sources.importFilesDialog(collectionId);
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

{#snippet collectionField()}
  <div class="grid min-w-0 gap-1">
    <span class="text-xs text-muted-foreground">Collection</span>
    <Select label="Collection" bind:value={collection} {options} />
  </div>
{/snippet}

<Dialog
  bind:open
  title="Add source"
  {busy}
  class={editingFields ? 'ziegel-add-source max-w-2xl' : 'ziegel-add-source'}
  onOpenAutoFocus={(event) => {
    const field = form?.querySelector<HTMLTextAreaElement>('textarea');
    if (!field) return;
    event.preventDefault();
    field.focus();
  }}
>
  <Tabs.Root bind:value={mode} onValueChange={() => { error = ''; }} class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-4">
    <Tabs.List aria-label="Source entry method" class="flex w-fit gap-0.5 rounded-md bg-muted p-0.5 dark:bg-black/25">
      {#each modes as item (item.value)}
        <Tabs.Trigger value={item.value} disabled={busy} class="h-6 rounded-sm px-2 text-xs text-muted-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=active]:bg-background data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-2xs dark:data-[state=active]:bg-accent">
          {item.label}
        </Tabs.Trigger>
      {/each}
    </Tabs.List>
    <form bind:this={form} class="flex min-h-0 flex-col gap-4" onsubmit={submit}>
      <div class="min-h-0 overflow-y-auto scroll-p-0.5 p-0.5">
        <Tabs.Content value="identifier" class="grid gap-3 outline-none">
          {#if mode === 'identifier'}
            <div class="grid gap-1">
              <label for="source-identifier" class="text-xs text-muted-foreground">{identifierLabel}</label>
              <div class="flex items-start gap-2">
                <textarea
                  id="source-identifier"
                  bind:value={identifier}
                  placeholder={identifierPlaceholder}
                  rows={1}
                  required
                  disabled={busy}
                  class="field-sizing-content min-h-7 max-h-[calc(4rem+10px)] min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-2 py-1 text-sm leading-4 ziegel-field-focus"
                  oninput={() => { metadata = null; pdfUrl = undefined; }}
                  onkeydown={submitIdentifier}
                ></textarea>
                <Button type={metadata ? 'button' : 'submit'} variant={metadata ? 'outline' : 'default'} disabled={busy || !identifier.trim()} onclick={metadata ? () => void perform(lookup) : undefined}>Fetch</Button>
              </div>
            </div>
            {#if metadata}<SourceFields tags={workbench.sources.tags} bind:draft details {collectionField} />{/if}
            {#if pdfUrl}<Checkbox label="Download PDF" bind:checked={attach} disabled={busy} />{/if}
          {/if}
        </Tabs.Content>
        <Tabs.Content value="bibtex" class="grid gap-3 outline-none">
          {#if mode === 'bibtex'}
            <div class="flex items-center gap-1.5">
              <Button size="sm" variant="outline" disabled={busy} onclick={() => void pickReferenceFiles()}>
                <FolderOpen size={12} strokeWidth={1.75} /> Choose file…
              </Button>
              {#if openZoteroImport}
                <Button size="sm" variant="outline" disabled={busy} onclick={openZoteroImport}>
                  <BookDown size={12} strokeWidth={1.75} /> Zotero…
                </Button>
              {/if}
            </div>
            {#if referenceFiles.length}
              <ul aria-label="Selected reference files" class="flex flex-wrap gap-1">
                {#each referenceFiles as filePath (filePath)}
                  <li class="flex h-6 max-w-full items-center gap-1 rounded-sm border bg-muted/50 px-1.5 text-xs">
                    <span class="truncate" title={filePath}>{fileBaseName(filePath)}</span>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Remove ${fileBaseName(filePath)}`}
                      onclick={() => removeReferenceFile(filePath)}
                      class="rounded-sm text-muted-foreground hover:text-foreground"
                    >
                      <X size={12} strokeWidth={1.75} />
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
            <div class="grid gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <label for="source-reference-text" class="text-xs text-muted-foreground">
                  {referenceFiles.length ? 'Or paste additional entries' : 'Paste entries'}
                </label>
                <SegmentedControl
                  label="Reference text format"
                  size="xs"
                  disabled={busy}
                  bind:value={referenceFormat}
                  options={referenceFormats}
                  onValueChange={() => { manualFormat = true; }}
                />
              </div>
              <textarea
                id="source-reference-text"
                rows={6}
                bind:value={referenceText}
                disabled={busy}
                required={referenceFiles.length === 0}
                spellcheck="false"
                oninput={() => {
                  if (!manualFormat) {
                    const detected = detectReferenceFormat(referenceText);
                    if (detected) referenceFormat = detected;
                  }
                }}
                class="rounded-md border border-input bg-background p-2 font-mono text-xs ziegel-field-focus"
                placeholder={referenceFormat === 'ris'
                  ? 'TY  - JOUR\nTI  - …\nER  -'
                  : referenceFormat === 'csl-json'
                    ? '[{"title": "…"}]'
                    : '@article{…}'}
              ></textarea>
            </div>
            <div class="flex items-center gap-2 text-xs">
              <span class="text-muted-foreground">Duplicates</span>
              <SegmentedControl
                label="Duplicate handling"
                size="xs"
                disabled={busy}
                bind:value={duplicatePolicy}
                options={duplicatePolicies}
              />
            </div>
          {/if}
        </Tabs.Content>
        <Tabs.Content value="manual" class="outline-none">
          {#if mode === 'manual'}<SourceFields tags={workbench.sources.tags} bind:draft details {collectionField} />{/if}
        </Tabs.Content>
        <Tabs.Content value="workspace" class="grid gap-2 outline-none">
          {#if mode === 'workspace'}
            {#if !otherWorkspaces.length}
              <p class="text-xs text-muted-foreground">No other workspaces available to copy from.</p>
            {:else}
              <fieldset class="grid min-w-0 gap-1" disabled={busy}>
                <span class="text-xs text-muted-foreground">Source workspace</span>
                <Select label="Source workspace" bind:value={() => selectedWorkspaceId, (value) => { preferredWorkspaceId = value; error = ''; }}
                  options={otherWorkspaces.map(({ id, name }) => ({ value: id, label: name }))} />
              </fieldset>
              {#if loadingSources}
                <p role="status" class="text-xs text-muted-foreground">Loading sources…</p>
              {:else if sourceLoadError}
                <p role="alert" class="text-xs text-destructive">{sourceLoadError}</p>
              {:else if loadedWorkspace?.id === selectedWorkspaceId}
                {#if !sourceRows.length}
                  <p class="text-xs text-muted-foreground">This workspace has no sources.</p>
                {:else}
                  <div class="flex items-center gap-2">
                    <Input aria-label="Filter sources" placeholder="Filter sources…" bind:value={sourceQuery} disabled={busy} class="min-w-0 flex-1" />
                    <Button size="sm" disabled={busy || !filteredSources.length} onclick={selectAllSources}>Select all</Button>
                    <Button size="sm" disabled={busy || !selectedIds.size} onclick={() => { selectedIds = new Set(); }}>Clear</Button>
                  </div>
                  {#if filteredSources.length}
                    <ul aria-label="Sources to copy" class="max-h-[220px] overflow-auto rounded-md border">
                      {#each filteredSources as { source, duplicate } (source.id)}
                        <li class="border-b px-2 py-1.5 last:border-b-0 hover:bg-accent/60">
                          <Checkbox
                            label={source.title}
                            checked={selectedIds.has(source.id)}
                            disabled={busy}
                            onCheckedChange={(checked) => setSourceSelected(source.id, checked, duplicate)}
                            class="w-full items-start text-xs [&>button]:mt-0.5 [&>span]:min-w-0 [&>span]:flex-1 [&>span]:truncate"
                          />
                          <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5.5 text-2xs text-muted-foreground">
                            <span>{authorYear(source)}</span>
                            {#if source.attachments[0]}<span>{attachmentLabel(source.attachments[0].kind)}</span>{/if}
                            {#if source.highlights.length}<span>{source.highlights.length} {source.highlights.length === 1 ? 'highlight' : 'highlights'}</span>{/if}
                            {#if duplicate}<span class="text-ziegel-warning">Already in workspace</span>{/if}
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {:else}
                    <p class="text-xs text-muted-foreground">No matching sources.</p>
                  {/if}
                  <div class="flex flex-wrap gap-x-4 gap-y-2 text-xs">
                    <Checkbox label="Include highlights" bind:checked={includeHighlights} disabled={busy} />
                    <Checkbox label="Include duplicates" bind:checked={() => includeDuplicates, setIncludeDuplicates} disabled={busy} />
                  </div>
                {/if}
              {/if}
            {/if}
          {/if}
        </Tabs.Content>
      </div>
      {#if !editingFields}{@render collectionField()}{/if}
      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
      <div class={['flex shrink-0 items-center justify-between gap-2', editingFields && 'border-t pt-3']}>
        <Button variant="outline" title="PDF, EPUB, or HTML" disabled={busy} onclick={() => importFiles()}>
          <FileUp size={14} strokeWidth={1.75} /> Import files…
        </Button>
        {#if mode === 'workspace'}
          <Button type="submit" variant="default" disabled={!canCopy}>
            {busy ? 'Copying…' : !selectedIds.size ? 'Copy sources' : `Copy ${selectedIds.size} ${selectedIds.size === 1 ? 'source' : 'sources'}`}
          </Button>
        {:else if mode !== 'identifier' || metadata}
          <Button
            type="submit"
            variant="default"
            disabled={busy ||
              (mode === 'bibtex'
                ? !referenceText.trim() && referenceFiles.length === 0
                : !draft.title.trim())}
          >
            {mode === 'bibtex' ? (busy ? 'Importing…' : 'Import') : 'Add source'}
          </Button>
        {:else if busy}
          <span role="status" class="text-xs text-muted-foreground">Working…</span>
        {/if}
      </div>
    </form>
  </Tabs.Root>
</Dialog>
