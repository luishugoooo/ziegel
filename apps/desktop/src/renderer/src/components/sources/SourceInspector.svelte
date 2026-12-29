<script lang="ts">
  import { modals } from '../../lib/stores/modals.svelte';
  import { attachmentDrop } from '../../lib/source-actions';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import { buildSourceLink, attachmentMenuLabel, sourceAttachments, type SourceAttachment, attachmentLabel } from '@ziegel/shared';
  import { attachmentDisplayName, generateBibtex, sourceOpenUrl, type SourceItem } from '@ziegel/shared';
  import { Ellipsis, Star, Copy, ExternalLink, FileUp, LoaderCircle, BookPlus, Search } from 'lucide-svelte';
  import { attachmentTooltip, authorYear, collectionPath } from '../../lib/sources';
  import { onDestroy, untrack } from 'svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { documentSave } from '../../lib/document-save';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import SourceFields from './SourceFields.svelte';
  import { sourceDraft, sourceInput, type SourceDraft } from '@ziegel/ui/source-draft';
  import type { SourceUpdateFields } from '../../../../shared/ipc';

  let { source, deleteSource }: { source: SourceItem; deleteSource: (source: SourceItem) => void } = $props();
  const currentSource = () => source;
  const initial = currentSource();
  let original = initial;
  let observed = initial;
  let draft = $state(sourceDraft(initial));
  let selected = $state([...initial.collectionIds]);
  let busy = $state(false);
  let collections = $derived(workbench.workspace.collections);
  let workspaceSources = $derived(workbench.workspace.sourcesById);
  let citedBy = $derived.by(() => {
    const papers = new Map<SourceItem, Set<number>>();
    for (const entry of workbench.semantic.citationGraph?.citedBySource[source.id] ?? []) {
      const paper = workspaceSources.get(entry.citingSourceId);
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
    (workbench.semantic.citationGraph?.referencesBySource[source.id] ?? []).flatMap(({ matchedSourceId }) => {
      const paper = matchedSourceId && workspaceSources.get(matchedSourceId);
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
        if (changes.citekey) {
          const documents = workbench.layout.allTabs.filter(tab => tab.kind === 'note' || tab.kind === 'typst');
          if ((await workbench.layout.flushTabSaves(documents))?.includes(false))
            throw new Error('Save open documents before renaming a citation key.');
        }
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
      workbench.layout.setTabDirty(tab, value !== 'saved');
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
      if (!await autosave.flush() && status === 'error') return false;
      if (!destroyed) queueEdit();
    }
    return !destroyed;
  }

  const unregister = workbench.layout.registerTabSave(tab, flush);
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
    await workbench.workspace.run(action);
    busy = false;
  }

  function toggleCollection(id: string, checked: boolean) {
    selected = checked ? [...new Set([...selected, id])] : selected.filter((entry) => entry !== id);
  }

  async function copy(value: string, message: string) {
    await workbench.workspace.run(async () => {
      await navigator.clipboard.writeText(value);
      workbench.workspace.notify(message, 'success');
    });
  }

  async function consolidate() {
    const result = await window.ziegel.sources.consolidate(source.id);
    if (!result?.upgraded) workbench.workspace.notify('Metadata already up to date');
    else workbench.workspace.notify(result.provider ? `Upgraded via ${result.provider}` : 'Metadata upgraded', 'success');
  }

  const files = $derived(sourceAttachments(source));

  function fileActions(file: SourceAttachment) {
    const id = source.id;
    const hash = file.sha256;
    const name = attachmentDisplayName(source, file);
    const api = window.ziegel.sources;
    return [
      { label: 'Open in split pane', action: () => workbench.layout.openTab({ kind: 'reader', sourceId: id, attachmentSha256: hash }, { target: 'sibling' }) },
      { label: 'Copy attachment link', action: () => void copy(buildSourceLink(id, { workspaceId: workbench.workspace.snapshot?.workspace.meta.id, attachmentSha256: hash }), 'Attachment link copied') },
      { label: 'Open externally', action: () => void workbench.workspace.run(() => api.openAttachmentExternal(id, hash)) },
      { label: 'Reveal in folder', action: () => void workbench.workspace.run(() => api.revealAttachment(id, hash)) },
      { label: 'Set as primary', disabled: hash === source.attachments[0]?.sha256, action: () => void workbench.workspace.run(() => api.changeAttachment(id, hash, 'primary')) },
      { label: 'Rename…', action: () => modals.prompt({
        title: 'Rename attachment', label: 'Display name', initial: name ?? '', actionLabel: 'Rename',
        async action(value) {
          await api.changeAttachment(id, hash, 'rename', value);
          return true;
        },
      }) },
      { label: 'Detach…', destructive: true, action: () => modals.prompt({
        title: 'Detach attachment?', actionLabel: 'Detach', destructive: true,
        message: () => `Remove ${name ? `“${name}”` : 'the primary attachment'} from this source? The workspace copy will be deleted unless another source uses it.`,
        warning: () => source.highlights.some(item => item.attachmentSha256 === hash)
          ? 'Highlights will be kept. Reattach this exact file to open their locations again.' : undefined,
        async action() {
          await api.detachAttachment(id, hash);
          return true;
        },
      }) },
    ];
  }
</script>

{#snippet citationRow(paper: SourceItem, pages: number[])}
  <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs">
    <button type="button" class="min-w-0 max-w-full truncate text-left text-ziegel-link hover:underline" title={paper.title} onclick={() => workbench.sources.openSource(paper, { target: 'sibling' })}>{paper.title}</button>
    {#if authorYear(paper)}<span class="shrink-0 text-muted-foreground">{authorYear(paper)}</span>{/if}
    {#if paper.attachments[0]?.kind === 'pdf' && pages.length}
      <span class="min-w-0 text-muted-foreground tabular-nums">
        p. {#each pages as page, index (page)}{#if index}, {/if}<button type="button" aria-label={`Jump to page ${page} of ${paper.title}`} class="text-ziegel-link hover:underline" onclick={() => workbench.jumpToLocation(paper.id, { page }, { target: 'sibling' })}>{page}</button>{/each}
      </span>
    {/if}
  </div>
{/snippet}

<div class="h-full overflow-auto">
  <form {@attach (node) => attachmentDrop(node, source.id)} class="mx-auto grid max-w-[42rem] grid-cols-1 gap-4 p-4 [&>*]:min-w-0" onsubmit={(event) => { event.preventDefault(); void flush(); }}>
    <div class="flex flex-wrap items-center gap-1">
      <Button size="sm" class="-ml-2 max-w-full" title={`@${source.citekey}`} onclick={() => void copy(`@${source.citekey}`, 'Citation key copied')}>
        <Copy size={14} strokeWidth={1.75} /><span class="truncate font-mono">@{source.citekey}</span>
      </Button>
      <Button size="sm" disabled={dirty} onclick={() => { workbench.sources.bibliography = { selection: [source.id] }; }}>Cite or export…</Button>
      <Button size="sm" onclick={() => void copy(generateBibtex([source]), 'BibTeX copied')}>Copy BibTeX</Button>
      <Button size="sm" disabled={busy || dirty} onclick={() => void perform(consolidate)}>Look up metadata</Button>
    </div>
    <SourceFields tags={workbench.sources.tags} bind:draft details showCitekey />
    {#if collections.length}
      <section aria-label="Collections" class="grid grid-cols-1 gap-2 border-t pt-2">
        <h2 class="text-xs font-medium">Collections</h2>
        {#each collections as collection (collection.id)}
          <Checkbox
            label={collectionPath(collections, collection.id)}
            bind:checked={() => selected.includes(collection.id), (checked) => toggleCollection(collection.id, checked)}
          />
        {/each}
      </section>
    {/if}
    <section aria-label="Attachments" class="grid grid-cols-1 gap-1 border-t pt-2">
      <div class="flex items-center justify-between">
        <h2 class="text-xs font-medium">Attachments</h2>
        <Button size="sm" class="-mr-2" disabled={busy} onclick={() => void perform(async () => { await window.ziegel.sources.attachFile(source.id); })}><FileUp size={14} strokeWidth={1.75} /> Attach files…</Button>
      </div>
      {#each files as file (file.sha256)}
        <div class="flex min-w-0 items-center gap-1 rounded-sm hover:bg-accent/60">
          <button type="button" class="flex min-w-0 flex-1 items-center gap-2 px-1 py-1 text-left text-xs" title={attachmentTooltip(file)}
            onclick={(event) => workbench.layout.openTab({ kind: 'reader', sourceId: source.id, attachmentSha256: file.sha256 }, { target: event.altKey ? 'sibling' : 'focused' })}>
            <span class="w-14 shrink-0 text-muted-foreground">{attachmentLabel(file.kind)}</span>
            <span class="truncate">{attachmentDisplayName(source, file) ?? 'Primary'}</span>
            {#if files.length > 1 && file === source.attachments[0]}<Star aria-label="Primary attachment" class="shrink-0 text-primary" size={12} fill="currentColor" />{/if}
          </button>
          <DropdownMenu label={`Actions for ${attachmentMenuLabel(source, file)}`} items={fileActions(file)} align="end">
            {#snippet trigger()}<Ellipsis size={14} />{/snippet}
          </DropdownMenu>
        </div>
      {/each}
      {#if !files.some(file => file.kind === 'pdf')}
        {const fetchState = $derived(workbench.sources.pdfFetchStatus[source.id])}
        {const openUrl = $derived(fetchState?.openUrl ?? sourceOpenUrl(source))}
        <div class="flex flex-wrap items-center gap-1 pt-1">
          <Button size="sm" class="-ml-2" disabled={busy || fetchState?.status === 'fetching'} onclick={() => void workbench.sources.findPdf(source.id)}>
            {#if fetchState?.status === 'fetching'}
              <LoaderCircle size={14} strokeWidth={1.75} class="animate-spin" /> Finding PDF…
            {:else}
              <Search size={14} strokeWidth={1.75} /> Find PDF
            {/if}
          </Button>
          {#if openUrl}
            <Button size="sm" disabled={busy} onclick={() => void workbench.sources.openSourceInBrowser(source.id)}>
              <ExternalLink size={14} strokeWidth={1.75} /> Open in browser
            </Button>
          {/if}
        </div>
      {/if}
    </section>
    <div class="flex flex-wrap gap-1 border-t pt-2">
      <Button size="sm" class="-ml-2" disabled={busy} onclick={() => modals.createNoteFromSource(source.id)}><BookPlus size={14} strokeWidth={1.75} /> Create note from source…</Button>
    </div>
    {#if citedBy.length}
      <section aria-label="Cited by in this workspace" class="grid grid-cols-1 gap-1 border-t pt-2">
        <h2 class="text-xs font-medium">Cited by in this workspace</h2>
        {#each citedBy as { paper, pages } (paper.id)}
          {@render citationRow(paper, pages)}
        {/each}
      </section>
    {/if}
    {#if cites.length}
      <section aria-label="Cites in this workspace" class="grid grid-cols-1 gap-1 border-t pt-2">
        <h2 class="text-xs font-medium">Cites in this workspace</h2>
        {#each cites as paper (paper.id)}
          {@render citationRow(paper, [])}
        {/each}
      </section>
    {/if}
    <div class="flex items-center justify-between gap-2 border-t pt-3">
      <Button size="sm" class="-ml-2 text-destructive hover:text-destructive" disabled={busy} onclick={() => deleteSource(source)}>Delete source…</Button>
      <div class="flex items-center gap-2">
        <span role="status" class="text-xs {saveError ? 'text-destructive' : 'text-muted-foreground'}">
          {saveError || (dirty ? 'Saving…' : '')}
        </span>
        {#if saveError}<Button type="submit" disabled={busy}>Retry save</Button>{/if}
      </div>
    </div>
  </form>
</div>
