<script lang="ts">
  import { buildSourceLink, canEmbedHighlight, formatHighlightEmbed, noteFromSourceMarkdown } from '@ziegel/shared';
  import { NotebookText, Plus } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import { relativeDocumentPath } from '../../lib/image-input';
  import { modals, type NoteDestination } from '../../lib/stores/modals.svelte';
  import { isReadOnly } from '../../lib/stores/sync.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { escapeMarkdownInline } from '../citations/markdown-citations';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';

  let { request }: { request: NoteDestination } = $props();
  const project = workbench.project;
  const key = untrack(() => project.projectKey);
  const source = $derived(project.sourcesById.get(request.sourceId));
  const count = $derived(source?.highlights.filter(canEmbedHighlight).length ?? 0);
  let creating = $state(untrack(() => request.kind === 'source'));
  let name = $state(untrack(() => creating ? suggestedName(source?.title ?? '') : ''));
  let query = $state('');
  let citation = $state(true);
  let highlights = $state(true);
  let busy = $state(false);
  let error = $state('');
  let active = $state(0);
  let list = $state<HTMLDivElement>();
  let input = $state<HTMLInputElement | null>(null);
  const matches = $derived.by(() => {
    const term = query.trim().toLowerCase();
    const options = project.noteLinkOptions;
    return term ? options.filter(({ note, detail }) =>
      `${note.title} ${detail} ${note.path}`.toLowerCase().includes(term)) : options;
  });
  const selected = $derived(Math.min(active, matches.length));
  const title = $derived(request.kind === 'source' ? 'Create note from source' : creating ? 'New note' : 'Add to note');

  function suggestedName(title: string) {
    const clean = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
    // Reserve room for a numeric suffix and the extension on disk.
    const base = new TextEncoder().encode(clean).length > 240
      ? Array.from(clean).slice(0, 60).join('').trimEnd()
      : clean || 'Untitled';
    let next = base;
    for (let i = 2; project.notesByPath.has(`notes/${next}.md`); i++) next = `${base} ${i}`;
    return next;
  }

  function close() {
    if (modals.noteDestination === request) modals.noteDestination = undefined;
  }

  $effect(() => {
    if (project.projectKey !== key || !source) close();
  });

  async function choose(path?: string) {
    if (!source || busy || project.loading || project.projectKey !== key) return;
    if (!path && !creating) {
      creating = true;
      name = query.trim();
      error = '';
      await tick();
      input?.focus();
      return;
    }
    if (isReadOnly(workbench.syncStatus)) {
      error = 'This project is read-only.';
      return;
    }
    busy = true;
    error = '';
    try {
      let block = '';
      if (request.kind === 'highlight') {
        if (!source.highlights.some(h => h.id === request.highlightId && canEmbedHighlight(h))) throw new Error('This highlight is no longer available.');
        block = formatHighlightEmbed(request.highlightId);
      }
      if (!path) {
        const heading = name.trim().replace(/\.md$/i, '').trim();
        if (!heading) throw new Error('Enter a note name.');
        const contents = request.kind === 'source'
          ? noteFromSourceMarkdown(source, { title: heading, citation, highlights })
          : `# ${escapeMarkdownInline(heading)}\n\n${block ? block + '\n\n' : ''}`;
        const note = await window.ziegel.notes.create(`notes/${heading}.md`, contents);
        if (project.projectKey !== key) return;
        path = note.path;
        block = '';
      }
      if (request.kind === 'figure') {
        const { label, caption, page, png } = request;
        const asset = await window.ziegel.notes.importImage(path, label + '.png', png);
        if (project.projectKey !== key) return;
        const text = escapeMarkdownInline(label);
        const description = caption ? text + ': ' + escapeMarkdownInline(caption.replace(/\s+/g, ' ')) : text;
        block = `![${text}](${relativeDocumentPath(path, asset)})\n*${description}* ([p. ${page}](${buildSourceLink(source.id, { page, attachmentSha256: request.attachmentSha256 })}))`;
      }
      const { layout } = workbench;
      const id = layout.openTab({ kind: 'note', notePath: path }, { target: 'sibling' });
      const tab = layout.findTabLocation(id)?.tab;
      if (!tab) throw new Error('Could not open the note.');
      if (block) layout.handles.dispatch(tab.instanceId, 'appendMarkdown', block);
      close();
    } catch (reason) {
      error = errorMessage(reason);
    } finally {
      busy = false;
    }
  }

  function navigate(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void choose(matches[selected]?.note.path);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const size = matches.length + 1;
      active = (selected + (event.key === 'ArrowDown' ? 1 : -1) + size) % size;
      list?.children[active]?.scrollIntoView({block:'nearest'});
    }
  }
</script>

<Dialog bind:open={() => true, open => { if (!open) close(); }} {title} {busy}>
  {#if creating}
    <form class="grid gap-4" onsubmit={event => {event.preventDefault(); void choose();}}>
      <label class="grid gap-1.5">Note name
        <Input bind:ref={input} bind:value={name} disabled={busy} />
      </label>
      {#if request.kind === 'source'}
        <div class="grid gap-2">
          <Checkbox label={`Include citation [@${source?.citekey}]`} bind:checked={citation} disabled={busy} />
          <Checkbox label={`Include current highlights (${count})`} bind:checked={highlights} disabled={busy || !count} />
          {#if count && highlights}
            <p class="text-xs text-muted-foreground">Edits to these highlights stay visible here. New highlights won’t be added automatically.</p>
          {/if}
        </div>
      {/if}
      <div class="flex justify-end gap-2">
        {#if request.kind !== 'source'}
          <Button disabled={busy} onclick={() => {creating = false; error = '';}}>Back</Button>
        {/if}
        <Button type="submit" variant="default" disabled={busy || !name.trim()}>Create note</Button>
      </div>
    </form>
  {:else}
    <Input type="search" aria-label="Find a note" placeholder="Find a note or type a new name…" bind:value={query} oninput={() => {active = 0; list?.scrollTo(0, 0);}} onkeydown={navigate} disabled={busy}/>
    <div bind:this={list} class="-mx-1 -mt-2 max-h-72 overflow-auto">
      {#each matches as {note, detail}, i (note.path)}
        <button type="button" class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent" class:bg-accent={selected === i} onpointermove={() => {active = i;}} disabled={busy} onclick={() => void choose(note.path)}>
          <NotebookText size={14} class="shrink-0 text-muted-foreground" />
          <span class="grid min-w-0"><span class="truncate">{note.title}</span><span class="truncate text-xs text-muted-foreground">{detail}</span></span>
        </button>
      {/each}
      <button type="button" class="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left hover:bg-accent" class:bg-accent={selected === matches.length} onpointermove={() => {active = matches.length;}} disabled={busy} onclick={() => void choose()}>
        <Plus size={14} class="shrink-0" /><span class="truncate">New note{query.trim() ? ` “${query.trim()}”` : '…'}</span>
      </button>
    </div>
  {/if}
  {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
</Dialog>
