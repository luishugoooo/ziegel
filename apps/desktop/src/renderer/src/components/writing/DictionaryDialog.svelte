<script lang="ts">
  import { Check, Pencil, Plus, Search, X } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import SegmentedControl from '../ui/SegmentedControl.svelte';

  let { open = $bindable(false), workspaceId, path, personal = false }: {
    open?: boolean;
    workspaceId?: string;
    path?: string;
    personal?: boolean;
  } = $props();

  type Tab = 'Workspace' | 'Personal' | 'Ignored here';
  let tab = $state<Tab>(untrack(() => personal || !workspaceId ? 'Personal' : 'Workspace'));
  let tabs = $derived<Tab[]>(path ? ['Workspace', 'Personal', 'Ignored here'] : ['Workspace', 'Personal']);
  let tabOptions = $derived(tabs.map(item => ({ value: item, label: item })));
  let scope = $derived(tab === 'Personal' ? {} : tab === 'Workspace' ? { workspaceId } : { workspaceId, path });
  let workspace = $derived(workspaceId ? spellcheck.state.workspaces[workspaceId] : undefined);
  let words = $derived(tab === 'Personal' ? spellcheck.state.words
    : tab === 'Workspace' ? workspace?.words ?? [] : workspace?.documents?.[path ?? '']?.ignored ?? []);
  let query = $state('');
  let needle = $derived(query.trim().normalize('NFC').toLowerCase());
  let matches = $derived(needle ? words.filter(word => word.toLowerCase().includes(needle)) : words);
  let limit = $state(150);
  let editing = $state<string | null>(null);
  let draft = $state('');
  let removed = $state('');
  let error = $state('');
  let busy = $state(false);
  let fileInput = $state<HTMLInputElement>();
  let searchInputEl = $state<HTMLInputElement | null>(null);

  function switchTab(next: Tab) {
    limit = 150;
    tab = next;
    editing = null;
    query = '';
    removed = '';
    error = '';
  }

  function edit(word = '') {
    editing = word;
    draft = word;
    error = '';
  }

  function focus(node: HTMLInputElement | HTMLTextAreaElement) {
    node.focus();
    node.select();
  }

  function cancel(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    editing = null;
    error = '';
  }

  async function save(source: string | File, previous?: string) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      if (typeof source !== 'string' && source.size > 8 * 1024 * 1024) {
        throw new Error('Choose a text file smaller than 8 MB.');
      }
      const text = typeof source === 'string' ? source : await source.text();
      const add = text.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean);
      if ((!add.length && !previous) || text.includes('\0')) {
        throw new Error('Enter one word per line.');
      }
      await spellcheck.update({ kind: 'words', scope, add, remove: previous ? [previous] : [] });
      removed = !add.length && previous ? previous : '';
      editing = null;
      if (add.length && !previous) {
        limit = 150;
        query = '';
      }
    } catch (reason) {
      error = errorMessage(reason);
    } finally {
      busy = false;
    }
  }

  function importWords() {
    if (!fileInput) return;
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) void save(file);
  }

  function exportWords() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([words.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' }));
    link.download = `ziegel-${tab.toLowerCase()}-dictionary.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
</script>

<Dialog
  bind:open
  title="Dictionary"
  {busy}
  onOpenAutoFocus={(event) => {
    event.preventDefault();
    searchInputEl?.focus({ preventScroll: true });
  }}
>
  <div class="grid min-w-0 gap-2 text-sm">
    {#if workspaceId}
      <SegmentedControl
        label="Dictionary scope"
        options={tabOptions}
        value={tab}
        disabled={busy}
        onValueChange={switchTab}
        class="mb-1"
      />
    {/if}
    <div class="flex items-center gap-2">
      <div class="relative min-w-0 flex-1">
        <Search size={13} class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground" />
        <Input bind:ref={searchInputEl} type="search" class="pl-7" placeholder="Search words…" aria-label="Search words" bind:value={query} oninput={() => { limit = 150; }} />
      </div>
      {#if tab !== 'Ignored here' && editing !== ''}
        <Button variant="outline" disabled={busy} onclick={() => edit()}>
          <Plus size={14} />Add word
        </Button>
      {/if}
    </div>

    {#if editing === ''}
      <form class="grid gap-1.5" onsubmit={(event) => { event.preventDefault(); void save(draft); }}>
        <textarea {@attach focus} rows="3" aria-label="New words" placeholder="Enter or paste one word per line…"
          class="ziegel-field-focus min-h-14 resize-none rounded-md border border-input bg-background px-2 py-1"
          bind:value={draft} disabled={busy}
          onkeydown={(event) => {
            cancel(event);
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && draft.trim()) {
              event.preventDefault();
              void save(draft);
            }
          }}></textarea>
        <div class="flex justify-end gap-1">
          <Button size="sm" disabled={busy} onclick={() => { editing = null; }}>Cancel</Button>
          <Button size="sm" variant="default" type="submit" disabled={busy || !draft.trim()}>Add</Button>
        </div>
      </form>
    {/if}

    <div class="h-[min(34vh,280px)] overflow-auto border-y py-1" role="list" aria-label={tab}>
      {#each matches.slice(0, limit) as word (word)}
        <div role="listitem" class="group flex h-7 items-center gap-1 rounded-sm pr-1 pl-2 hover:bg-accent/60 focus-within:bg-accent/60">
          {#if editing === word}
            <form class="flex min-w-0 flex-1 items-center gap-1"
              onsubmit={(event) => { event.preventDefault(); void save(draft, word); }}>
              <input {@attach focus} class="ziegel-field-focus h-6 min-w-0 flex-1 rounded-sm border bg-background px-1"
                aria-label="Edit {word}" bind:value={draft} disabled={busy} onkeydown={cancel} />
              <Button size="icon" type="submit" aria-label="Save word" disabled={busy || !draft.trim()}><Check size={14} /></Button>
              <Button size="icon" aria-label="Cancel edit" disabled={busy} onclick={() => { editing = null; }}><X size={14} /></Button>
            </form>
          {:else}
            <span class="min-w-0 flex-1 truncate" title={word}>{word}</span>
            <div class="flex text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
              {#if tab !== 'Ignored here'}
                <Button size="icon" aria-label="Edit {word}" disabled={busy} onclick={() => edit(word)}><Pencil size={13} /></Button>
              {/if}
              <Button size="icon" aria-label="Remove {word}" disabled={busy} onclick={() => save('', word)}><X size={14} /></Button>
            </div>
          {/if}
        </div>
      {:else}
        <div class="grid h-full place-items-center text-xs text-muted-foreground">
          {needle ? 'No matching words' : tab === 'Ignored here' ? 'No ignored words in this document' : 'No words yet'}
        </div>
      {/each}
      {#if matches.length > limit}
        <div role="listitem" class="flex justify-center">
          <Button size="sm" onclick={() => { limit += 150; }}>Show more words</Button>
        </div>
      {/if}
    </div>

    {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
    <div class="flex h-6 items-center gap-1 text-xs text-muted-foreground">
      <div class="mr-auto flex min-w-0 items-center gap-1" role="status">
        {#if removed}
          <span class="truncate">Removed “{removed}”</span>
          <Button size="sm" disabled={busy} onclick={() => save(removed)}>Undo</Button>
        {:else}
          {matches.length}{needle ? ` of ${words.length}` : ''} {words.length === 1 ? 'word' : 'words'}
        {/if}
      </div>
      {#if tab !== 'Ignored here'}
        <input bind:this={fileInput} hidden type="file" accept=".txt,text/plain" onchange={importWords} />
        <Button size="sm" disabled={busy} onclick={() => fileInput?.click()}>Import…</Button>
        <Button size="sm" disabled={!words.length} onclick={exportWords}>Export…</Button>
      {/if}
    </div>
  </div>
</Dialog>
