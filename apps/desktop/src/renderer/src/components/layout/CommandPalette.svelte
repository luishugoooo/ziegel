<script lang="ts" module>
  import type { Check } from 'lucide-svelte';
  export interface PaletteCommand {
    label: string;
    icon: typeof Check;
    action: () => void;
    shortcut?: string;
  }
</script>

<script lang="ts">
  import type { SemanticSearchHit } from '@maple/shared';
  import { Command } from 'bits-ui';
  import { BookOpen, FileCode2, NotebookText, Pencil, Search } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { authorYear } from '../../lib/sources';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Dialog from '../ui/Dialog.svelte';

  let { open = $bindable(false), quickOpen = false, commands }:
    { open?: boolean; quickOpen?: boolean; commands: PaletteCommand[] } = $props();
  let snapshot = $derived(workbench.snapshot);
  let projectId = $derived(snapshot?.project.meta.id);
  let search = $state('');
  let entriesOnly = $derived(quickOpen && !search.startsWith('>'));
  let actionsOnly = $derived(search.startsWith('>'));
  const zones = {
    abs: 'abstract', body: 'body', cap: 'caption', ref: 'reference', note: 'note',
  } satisfies Record<string, SemanticSearchHit['zone']>;
  let prefix = $derived(search.trim().match(/^(abs|body|cap|ref|note):/i)?.[1]?.toLowerCase() as keyof typeof zones | undefined);
  let hits = $state.raw<Array<SemanticSearchHit & { y?: number }>>([]);

  $effect(() => {
    hits = [];
    const raw = search.trim();
    if (!open || quickOpen || actionsOnly || !projectId || raw.length < 2) return;
    const query = prefix ? raw.slice(prefix.length + 1).trim() : raw;
    if (!query) return;
    const selectedZones = prefix ? [zones[prefix]] : undefined;
    let live = true;
    const timer = setTimeout(() => {
      void window.maple.semantic.search(query, selectedZones).then((results) => {
        if (live) hits = results;
      }).catch(() => {});
    }, 160);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  function openHit(hit: SemanticSearchHit & { y?: number }) {
    if (hit.notePath) {
      workbench.openTab({ kind: 'note', notePath: hit.notePath });
    } else if (hit.sourceId) {
      const source = snapshot?.project.sources.find(({ id }) => id === hit.sourceId);
      if (source?.pdfPath)
        workbench.jumpToLocation(source.id, { page: hit.page ?? 1, y: hit.y, highlightId: hit.highlightId });
      else if (source) workbench.openSource(source);
    }
  }

  const row = 'flex h-8 cursor-default items-center gap-2 rounded-sm px-2 text-sm outline-none data-selected:bg-accent data-selected:text-accent-foreground';

  $effect(() => {
    if (open) search = '';
  });

  async function choose(action: () => void) {
    open = false;
    await tick();
    action();
  }
</script>

<Dialog bind:open title={quickOpen ? 'Open a file' : 'Search or run a command'} compact class="top-[16vh] max-w-lg translate-y-0 gap-0 p-0">
  <Command.Root label="Workbench commands" loop vimBindings={false}>
    <div class="flex h-10 items-center gap-2 border-b px-3 text-muted-foreground">
      <Search size={14} strokeWidth={1.75} />
      <Command.Input aria-label={quickOpen ? 'Find a source or file' : 'Search or run a command'} bind:value={search} placeholder={quickOpen ? 'Find a source or file' : 'Search or run a command'} class="h-full min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
      <kbd class="text-2xs">Esc</kbd>
    </div>
    <Command.List class="max-h-[min(50dvh,320px)] overflow-auto p-1">
      <Command.Empty class="px-2 py-2 text-xs text-muted-foreground">No matches</Command.Empty>
      {#if !entriesOnly}
        <Command.Group>
          {#each commands as item (item.label)}
            <Command.Item value={item.label} keywords={[`> ${item.label}`]} class={row} onSelect={() => void choose(item.action)}>
              <item.icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
              <span class="truncate">{item.label}</span>
              {#if item.shortcut}<kbd class="ml-auto text-2xs text-muted-foreground">{item.shortcut}</kbd>{/if}
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}
      {#if snapshot && !actionsOnly}
        <Command.Group>
          {#each snapshot.project.sources as source (source.id)}
            {@const Icon = source.pdfPath ? BookOpen : Pencil}
            <Command.Item value={`source ${source.id} ${source.title}`} keywords={[source.citekey, authorYear(source)]} class={row} onSelect={() => void choose(() => workbench.openSource(source))}>
              <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
              <span class="min-w-0 flex-1 truncate">{source.title}</span>
              <span class="text-2xs text-muted-foreground tabular-nums">{authorYear(source)}</span>
            </Command.Item>
          {/each}
          {#each snapshot.notes as note (note.path)}
            <Command.Item value={`note ${note.path} ${note.title}`} class={row} onSelect={() => void choose(() => workbench.openTab({ kind: 'note', notePath: note.path }))}>
              <NotebookText size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
              <span class="truncate">{note.title}</span>
            </Command.Item>
          {/each}
          {#each snapshot.typstFiles as file (file.path)}
            <Command.Item value={file.path} class={row} onSelect={() => void choose(() => workbench.openTab({ kind: 'typst', filePath: file.path }))}>
              <FileCode2 size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
              <span class="truncate">{file.path.slice('typst/'.length)}</span>
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}
      {#if !quickOpen && !actionsOnly && hits.length}
        {#each [{ label: 'In PDFs', notes: false }, { label: 'In notes', notes: true }] as group (group.label)}
          {@const results = hits.filter((hit) => (hit.zone === 'note') === group.notes)}
          {#if results.length}
            <Command.Group>
              <Command.GroupHeading class="px-2 py-1 text-2xs text-muted-foreground">{group.label}</Command.GroupHeading>
              {#each results as hit, index (hit.id)}
                <Command.Item value={`${search} ${hit.sourceId} ${hit.page ?? 0} ${hit.zone} ${index}`} class={`${row} h-auto min-h-8 py-1`} onSelect={() => void choose(() => openHit(hit))}>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-baseline gap-2">
                      <span class="min-w-0 flex-1 truncate">{hit.title}</span>
                      <span class="max-w-[50%] truncate text-2xs text-muted-foreground tabular-nums">
                        {[hit.section || hit.zone, hit.page && `p. ${hit.page}`].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                    <div class="truncate text-xs text-muted-foreground">{hit.snippet}</div>
                  </div>
                </Command.Item>
              {/each}
            </Command.Group>
          {/if}
        {/each}
      {/if}
    </Command.List>
    {#if snapshot && !quickOpen && !actionsOnly && !prefix && search.trim().length >= 3}
      <div class="border-t px-3 py-1 text-2xs text-muted-foreground"><span class="font-mono">abs: body: cap: ref:</span> to narrow</div>
    {/if}
  </Command.Root>
</Dialog>
