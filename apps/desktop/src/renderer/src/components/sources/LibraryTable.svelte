<script lang="ts">
  import { projectViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { attachmentLabel } from '@ziegel/shared';
  import type { SourceItem } from '@ziegel/shared';
  import { untrack } from 'svelte';
  import { ContextMenu } from 'bits-ui';
  import { ArrowDown, ArrowUp, BookOpen, Globe, NotebookText, Pencil } from 'lucide-svelte';
  import { startNativeFileDrag } from '../../lib/native-drag';
  import { formatAuthorName } from '@ziegel/shared';
  import { collectionOptions, matchesSource } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';
  import SourceIcon from './SourceIcon.svelte';

  let { deleteSource }: { deleteSource: (source: SourceItem) => void } = $props();

  const columns = [{ key: 'title', label: 'Title' }, { key: 'author', label: 'Author' }, { key: 'year', label: 'Year' }] as const;
  type SortKey = typeof columns[number]['key'];
  const rowHeight = 26;
  const headerHeight = 29;
  const overscan = 12;
  let viewport = $state<HTMLDivElement>();
  let scrollTop = $state(0);
  let clientHeight = $state(0);

  let query = $state('');
  let collection = $state('');
  const sortKey = untrack(() => projectViewKey(workbench.snapshot!.project.meta.id, 'library-sort'));
  const savedSort = readViewState(sortKey);
  let sort = $state<SortKey>(columns.find(({ key }) => key === savedSort.sort)?.key ?? 'title');
  let descending = $state(savedSort.descending === true);
  let options = $derived(collectionOptions(workbench.snapshot?.project.collections ?? [], 'All collections'));
  let rows = $derived((workbench.snapshot?.project.sources ?? [])
    .filter((source) => (!collection || source.collectionIds.includes(collection)) && matchesSource(source, query))
    .map((source) => ({
      source,
      title: source.title,
      author: source.authors.map(formatAuthorName).join('; '),
      year: source.year ?? '',
    }))
    .sort((first, second) => (descending ? -1 : 1) * first[sort].localeCompare(second[sort], undefined, { numeric: true })));

  $effect(() => {
    if (collection && !options.some(({ value }) => value === collection)) collection = '';
  });

  let endIndex = $derived(Math.min(rows.length, Math.ceil((scrollTop + clientHeight) / rowHeight) + overscan));
  let startIndex = $derived(Math.min(endIndex, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)));

  $effect.pre(() => {
    // These inputs change the ordering or membership of the result list.
    [query, collection, sort, descending];
    untrack(() => {
      if (viewport) viewport.scrollTop = 0;
      scrollTop = 0;
    });
  });
  $effect.pre(() => {
    const maxScroll = Math.max(0, rows.length * rowHeight + headerHeight - clientHeight);
    if (scrollTop > maxScroll) scrollTop = maxScroll;
  });

  function sortBy(key: SortKey) {
    descending = sort === key && !descending;
    sort = key;
    saveViewState(sortKey, { sort, descending });
  }
</script>

<div class="flex h-full min-w-0 flex-col">
  <div class="chrome flex h-8 shrink-0 items-center gap-2 border-b px-2">
    <Input aria-label="Filter library" placeholder="Filter library" bind:value={query} class="h-6 max-w-56 text-xs" />
    <Select label="Filter by collection" bind:value={collection} {options} class="h-6 w-44 max-w-[50%] text-xs" />
  </div>
  <div class="min-h-0 overflow-auto [overflow-anchor:none]" bind:this={viewport} bind:clientHeight onscroll={(event) => { scrollTop = event.currentTarget.scrollTop; }}>
    <table class="w-full min-w-76 table-fixed text-left">
      <thead class="chrome sticky top-0 z-10 bg-sidebar text-xs text-muted-foreground">
        <tr class="border-b border-sidebar-border">
          {#each columns as column (column.key)}
            <th scope="col" class={column.key === 'year' ? 'w-16' : column.key === 'author' ? 'w-1/4' : ''} aria-sort={sort === column.key ? (descending ? 'descending' : 'ascending') : 'none'}>
              <button class="flex h-7 w-full items-center gap-1 px-2 text-left font-medium hover:bg-sidebar-accent/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60" onclick={() => sortBy(column.key)}>
                {column.label}
                {#if sort === column.key}
                  {#if descending}<ArrowDown class="shrink-0" size={12} strokeWidth={1.75} />{:else}<ArrowUp class="shrink-0" size={12} strokeWidth={1.75} />{/if}
                {/if}
              </button>
            </th>
          {/each}
          <th scope="col" class="w-20"><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {#if startIndex > 0}
          <tr aria-hidden="true" style:height={`${startIndex * rowHeight}px`}><td colspan="4"></td></tr>
        {/if}
        {#each rows.slice(startIndex, endIndex) as row (row.source.id)}
          <ContextMenu.Root>
            <ContextMenu.Trigger>
              {#snippet child({ props })}
                <tr
                  {...props}
                  draggable="true"
                  class="h-6.5 border-b hover:bg-accent/60"
                  ondragstart={(event) => {
                    if (event.dataTransfer) {
                      event.dataTransfer.effectAllowed = 'copy';
                      event.dataTransfer.setData('application/x-ziegel-source', row.source.id);
                    }
                    if (row.source.attachment?.path) {
                      startNativeFileDrag(event, { kind: 'source', sourceId: row.source.id }, {
                        onError: (error) => workbench.notify(errorMessage(error), 'error'),
                      });
                    }
                  }}
                  ondblclick={(event) => {
                    if (event.altKey) return;
                    if ((event.target as HTMLElement | null)?.closest('[data-row-actions], [data-row-title]')) return;
                    workbench.openTab({ kind: 'source', sourceId: row.source.id });
                  }}
                >
                  <td class="px-2">
                    <button
                      data-row-title
                      class="flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60"
                      title={workbench.isSourceRead(row.source) ? `${row.title} (Read)` : row.title}
                      onclick={(event) => {
                        if (event.altKey) {
                          workbench.openSource(row.source, { target: 'sibling' });
                        } else if (event.detail <= 1) {
                          workbench.openSource(row.source, { preview: true });
                        }
                      }}
                      ondblclick={(event) => {
                        if (!event.altKey) workbench.openSource(row.source);
                      }}
                    >
                      <SourceIcon source={row.source} size={14} strokeWidth={1.75} />
                      <span class="min-w-0 flex-1 truncate">{row.title}</span>
                    </button>
                  </td>
                  <td class="truncate px-2 text-xs text-muted-foreground" title={row.author}>{row.author}</td>
                  <td class="truncate px-2 text-xs text-muted-foreground tabular-nums">{row.year}</td>
                  <td>
                    <div class="flex items-center gap-0.5" data-row-actions>
                      <Button size="compact" title={row.source.attachment ? `Open ${attachmentLabel(row.source.attachment.kind)}` : 'Open attachment'} aria-label={row.source.attachment ? `Open ${attachmentLabel(row.source.attachment.kind)}` : 'Open attachment'} disabled={!row.source.attachment?.path} onclick={() => workbench.openTab({ kind: 'reader', sourceId: row.source.id })}>{#if row.source.attachment?.kind === 'snapshot'}<Globe size={12} strokeWidth={1.75} />{:else}<BookOpen size={12} strokeWidth={1.75} />{/if}</Button>
                      <Button size="compact" title="Open linked note" aria-label="Open linked note" onclick={() => void workbench.openLinkedNote(row.source.id)}><NotebookText size={12} strokeWidth={1.75} /></Button>
                      <Button size="compact" title="Edit metadata" aria-label="Edit metadata" onclick={() => workbench.openTab({ kind: 'source', sourceId: row.source.id })}><Pencil size={12} strokeWidth={1.75} /></Button>
                    </div>
                  </td>
                </tr>
              {/snippet}
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content class={menuSurface}>
                <ContextMenu.Item class={menuItem} disabled={!row.source.attachment?.path} onSelect={() => workbench.openTab({ kind: 'reader', sourceId: row.source.id })}>{row.source.attachment ? `Open ${attachmentLabel(row.source.attachment.kind)}` : 'Open attachment'}</ContextMenu.Item>
                <ContextMenu.Item class={menuItem} onSelect={() => workbench.openTab({ kind: 'source', sourceId: row.source.id })}>Edit metadata</ContextMenu.Item>
                <ContextMenu.Item class={menuItem} onSelect={() => void workbench.openLinkedNote(row.source.id)}>Open linked note</ContextMenu.Item>
                {#if workbench.canMarkSourceRead}
                  {@const rowRead = workbench.isSourceRead(row.source)}
                  <ContextMenu.Item class={menuItem} onSelect={() => void workbench.setSourceRead(row.source.id, !rowRead)}>{rowRead ? 'Mark as unread' : 'Mark as read'}</ContextMenu.Item>
                {/if}
                <ContextMenu.Item class={menuItem} disabled={!row.source.attachment?.path} onSelect={() => void workbench.run(() => window.ziegel.sources.revealAttachment(row.source.id))}>Reveal in folder</ContextMenu.Item>
                <ContextMenu.Separator class="my-1 h-px bg-border" />
                <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteSource(row.source)}>Delete source…</ContextMenu.Item>
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        {/each}
        {#if endIndex < rows.length}
          <tr aria-hidden="true" style:height={`${(rows.length - endIndex) * rowHeight}px`}><td colspan="4"></td></tr>
        {/if}
        {#if rows.length === 0}
          <tr><td colspan="4" class="px-3 py-2 text-xs text-muted-foreground">{query || collection ? 'No matching sources' : 'No sources yet'}</td></tr>
        {/if}
      </tbody>
    </table>
  </div>
</div>
