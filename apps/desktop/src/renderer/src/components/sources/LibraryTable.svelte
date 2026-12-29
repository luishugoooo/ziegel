<script lang="ts">
  import {
    attachmentLabel,
    formatAuthorName,
    matchesRules,
    sourceTypeLabels,
    type LibraryFilter,
    type SourceItem,
  } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { untrack } from 'svelte';
  import {
    ArrowDown,
    ArrowUp,
    BookOpen,
    Globe,
    Pencil,
    Columns3,
    Filter,
    Tags,
    Quote,
    ChevronDown,
    Search,
    X,
  } from 'lucide-svelte';
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { attachmentDrop, startSourceDrag } from '../../lib/source-actions';
  import { collectionOptions, matchesSource, naturalCollator } from '../../lib/sources';
  import { openAddSource, openCopyToWorkspace } from '../../lib/stores/modals.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import SourceMenuItems from './SourceMenuItems.svelte';
  import { cn, menuSurface, menuItem } from '../ui/utils';
  import SourceIcon from './SourceIcon.svelte';
  import LibraryFilters from './LibraryFilters.svelte';
  import LibraryActionDialog, { type ActionDialog } from './LibraryActionDialog.svelte';

  const columns = [
    { key: 'title', label: 'Title', width: 240 },
    { key: 'author', label: 'Author', width: 160 },
    { key: 'year', label: 'Year', width: 72 },
    { key: 'type', label: 'Type', width: 140 },
    { key: 'venue', label: 'Venue', width: 170 },
    { key: 'citekey', label: 'Citation key', width: 140 },
    { key: 'tags', label: 'Tags', width: 150 },
    { key: 'publisher', label: 'Publisher', width: 140 },
    { key: 'doi', label: 'DOI', width: 160 },
    { key: 'attachment', label: 'Attachment', width: 110 },
    { key: 'read', label: 'Read status', width: 110 },
    { key: 'createdAt', label: 'Date added', width: 120 },
  ] as const;
  type Key = (typeof columns)[number]['key'];
  const rowHeight = 26,
    headerHeight = 29,
    overscan = 12;
  const { workspace, sources } = workbench;
  const viewKey = untrack(() => workspaceViewKey(workspace.snapshot?.workspace.meta.id ?? '', 'library-sort'));
  const prefs = readViewState(viewKey);
  const defaults: Key[] = ['title', 'author', 'year'];
  let visible = $state<Key[]>(
    Array.isArray(prefs.visible)
      ? columns
          .filter((c) => c.key === 'title' || (prefs.visible as unknown[]).includes(c.key))
          .map((c) => c.key)
      : [...defaults],
  );
  const initialWidths: Partial<Record<Key, number>> = {};
  for (const { key } of columns) {
    const width = (prefs.widths as Record<string, unknown> | undefined)?.[key];
    if (typeof width === 'number' && width >= 56 && width <= 1200) initialWidths[key] = width;
  }
  let widths = $state(initialWidths);
  let sort = $state<Key>(columns.find((c) => c.key === prefs.sort)?.key ?? 'title');
  let descending = $state(prefs.descending === true);
  let paneWidth = $state(0);
  const shown = $derived(columns.filter((c) => visible.includes(c.key)).map((column) => {
    // Let the default columns share a split pane. Explicit widths always win.
    let width: number = column.width;
    if (column.key === 'title') width = 140;
    if (column.key === 'author') width = Math.min(width, Math.max(96, Math.round(paneWidth * 0.28)));
    if (column.key === 'year' && paneWidth < 480) width = 64;
    return { ...column, width: widths[column.key] ?? width };
  }));
  function persist() {
    saveViewState(viewKey, $state.snapshot({ sort, descending, visible, widths }));
  }
  function toggle(key: Key, checked: boolean) {
    visible = checked ? [...visible, key] : visible.filter((k) => k !== key);
    if (!visible.includes(sort)) {
      sort = 'title';
      descending = false;
    }
    persist();
  }
  function sortBy(key: Key) {
    descending = key === sort && !descending;
    sort = key;
    persist();
  }
  function resize(event: PointerEvent, key: Key) {
    const handle = event.currentTarget as HTMLElement;
    const initial = handle.parentElement?.offsetWidth ?? 100;
    const start = event.clientX;
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = (e) => {
      widths[key] = Math.max(56, Math.min(1200, initial + e.clientX - start));
    };
    handle.onlostpointercapture = () => {
      handle.onpointermove = null;
      persist();
    };
  }
  let viewport = $state<HTMLDivElement>();
  let scrollTop = $state(0),
    clientHeight = $state(0);
  let openMenuSourceId = $state('');
  let configuring = $state(false),
    filtering = $state(false);
  let dialog = $state.raw<{ kind: ActionDialog; ids: string[] }>();
  const empty: LibraryFilter = { query: '', collection: '', match: 'all', rules: [] };
  let draft = $state<LibraryFilter>({ ...empty });
  let smartId = $state('');
  const saved = $derived(sources.smartCollections.find((item) => item.id === smartId));
  const filter = $derived<LibraryFilter>(saved ?? draft);
  const options = $derived(collectionOptions(workspace.collections, 'All collections'));
  const active = $derived(Boolean(smartId || filter.query || filter.collection || filter.rules.length));
  function apply(next: LibraryFilter, id = '') {
    draft = {
      query: next.query,
      collection: next.collection,
      match: next.match,
      rules: next.rules.map((rule) => ({ ...rule })),
    };
    smartId = id;
    filtering = false;
  }
  $effect(() => {
    const request = sources.libraryRequest;
    if (!request) return;
    const item = sources.smartCollections.find((entry) => entry.id === request.id);
    if (item) apply(item, item.id);
    sources.libraryRequest = undefined;
  });
  $effect(() => {
    if (smartId && !saved) apply(empty);
    if (!smartId && filter.collection && !options.some((o) => o.value === filter.collection))
      apply({ ...filter, collection: '' });
  });
  function cell(s: SourceItem, key: Key): string {
    switch (key) {
      case 'author':
        return (s.authors.length ? s.authors : (s.editors ?? [])).map(formatAuthorName).join('; ');
      case 'type':
        return sourceTypeLabels[s.type];
      case 'tags':
        return s.tags.join(', ');
      case 'attachment':
        return s.attachments[0] ? attachmentLabel(s.attachments[0].kind) : '';
      case 'read':
        return sources.isSourceRead(s) ? 'Read' : 'Unread';
      case 'createdAt':
        return s.createdAt.slice(0, 10);
      default:
        return s[key] ?? '';
    }
  }
  const rows = $derived(
    workspace.sources
      .filter(
        (source) =>
          (!filter.collection || source.collectionIds.includes(filter.collection)) &&
          matchesSource(source, filter.query) &&
          matchesRules(source, filter, sources.isSourceRead(source)),
      )
      .map((source) => ({ source, value: cell(source, sort) }))
      .sort((a, b) => (descending ? -1 : 1) * naturalCollator.compare(a.value, b.value)),
  );
  const endIndex = $derived(
    Math.min(rows.length, Math.ceil((scrollTop + clientHeight) / rowHeight) + overscan),
  );
  const startIndex = $derived(Math.min(endIndex, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)));
  let selected = $state.raw(new Set<string>());
  let anchor = $state(''),
    cursor = $state('');
  const selection = $derived(
    !selected.size ? [] : rows.filter(({ source }) => selected.has(source.id)).map(({ source }) => source.id),
  );
  function clear() {
    selected = new Set();
    anchor = cursor = '';
  }
  $effect.pre(() => {
    [filter.query, filter.collection, filter.match, filter.rules, smartId, sort, descending];
    untrack(() => {
      scrollTop = 0;
      if (viewport) viewport.scrollTop = 0;
    });
  });
  $effect.pre(() => {
    const max = Math.max(0, rows.length * rowHeight + headerHeight - clientHeight);
    if (scrollTop > max) scrollTop = max;
    if (selected.size !== selection.length) {
      selected = new Set(selection);
      if (!selected.has(cursor)) cursor = selection.at(-1) ?? '';
      if (!selected.has(anchor)) anchor = cursor;
    }
  });
  function select(index: number, range = false, toggle = false) {
    const id = rows[index]?.source.id;
    if (!id) return;
    const start = range ? rows.findIndex((r) => r.source.id === anchor) : -1;
    const next = new Set(toggle ? selected : []);
    if (start >= 0) {
      for (let pos = Math.min(start, index); pos <= Math.max(start, index); pos++)
        next.add(rows[pos].source.id);
    } else {
      anchor = id;
      if (toggle && next.has(id)) next.delete(id);
      else next.add(id);
    }
    cursor = id;
    selected = next;
  }
  function rowClick(event: MouseEvent) {
    const target = event.target as HTMLElement;
    const index = target.closest<HTMLElement>('[data-index]')?.dataset.index;
    if (index === undefined || target.closest('[data-row-actions]')) return;
    viewport?.focus({ preventScroll: true });
    if (event.altKey) {
      sources.openSource(rows[Number(index)].source, { target: 'sibling' });
      return;
    }
    select(Number(index), event.shiftKey, event.ctrlKey || event.metaKey);
  }
  function keyboard(event: KeyboardEvent) {
    if (event.target !== viewport) return;
    const index = rows.findIndex((row) => row.source.id === cursor);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      selected = new Set(rows.map((r) => r.source.id));
      anchor = cursor = rows[0]?.source.id ?? '';
    } else if (event.key === 'Escape') clear();
    else if (event.key === 'Delete' && selection.length) show('delete');
    else if (event.key === 'Enter' && index >= 0) sources.openSource(rows[index].source);
    else if (event.key === ' ' && index >= 0) select(index, false, true);
    else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && rows.length) {
      const next = Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
      select(next, event.shiftKey);
      if (viewport)
        viewport.scrollTop = Math.max(
          (next + 1) * rowHeight + headerHeight - clientHeight,
          Math.min(scrollTop, next * rowHeight),
        );
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  function show(kind: ActionDialog) {
    dialog = { kind, ids: selection };
  }
  function cite() {
    sources.bibliography = { selection, filtered: rows.map((r) => r.source.id) };
  }
  const actions = $derived([
    { label: 'Add tag…', action: () => show('tag') },
    { label: 'Remove tag…', action: () => show('untag') },
    { label: 'Add to collection…', action: () => show('add') },
    { label: 'Remove from collection…', action: () => show('remove') },
    ...[true, false].map((read) => ({
      label: read ? 'Mark as read' : 'Mark as unread',
      disabled: !sources.canMarkSourceRead,
      action: () => void sources.bulk({ kind: 'read', ids: selection, read }),
    })),
    { label: 'Cite or export…', action: cite },
    {
      label: 'Copy to workspace…',
      action: () =>
        openCopyToWorkspace({ kind: 'sources', sourceIds: selection }),
    },
    { label: 'Delete sources…', destructive: true, action: () => show('delete') },
  ]);
</script>

<div class="@container flex h-full min-w-0 flex-col" bind:clientWidth={paneWidth}>
  <div class="chrome flex min-h-8 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-0.5">
    <div class="relative flex w-24 max-w-56 flex-1 items-center">
      <Search
        size={12}
        strokeWidth={1.75}
        class="pointer-events-none absolute left-2 text-muted-foreground"
      />
      <Input
        aria-label="Filter library"
        placeholder="Filter library"
        bind:value={
          () => filter.query,
          (v) => {
            apply({ ...filter, query: v });
          }
        }
        class="h-6 pl-6 text-xs"
      />
    </div>
    {#if workspace.collections.length}
      <Select
        label="Filter by collection"
        bind:value={
          () => filter.collection,
          (v) => {
            apply({ ...filter, collection: v });
          }
        }
        {options}
        class="hidden h-6 w-36 text-xs @[560px]:inline-flex"
      />
    {/if}
    <Button
      size="sm"
      aria-label="Library filters"
      title="Library filters"
      class={cn('max-w-44 text-xs @max-[480px]:size-6 @max-[480px]:px-0', active && 'bg-accent')}
      onclick={() => (filtering = true)}
    >
      <Filter size={13} class="shrink-0" /><span class="hidden truncate @[480px]:inline">
        {saved?.name ?? (filter.rules.length ? 'Filters (' + filter.rules.length + ')' : 'Filters')}
      </span>
    </Button>
    {#if active}<Button
        size="compact"
        aria-label="Clear filters"
        title="Clear filters"
        onclick={() => apply(empty)}
      >
        <X size={13} />
      </Button>{/if}
    <div class="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
      {#if selection.length}
        <DropdownMenu
          label="Selection actions"
          align="end"
          class="w-auto px-2 text-foreground bg-accent"
          items={actions}
        >
          {#snippet trigger()}{selection.length} selected<ChevronDown size={12} />{/snippet}
        </DropdownMenu>
      {:else}<span class="hidden px-1 tabular-nums @[420px]:inline">
          {rows.length}
          {rows.length === 1 ? 'source' : 'sources'}
        </span>{/if}
      <Button
        size="icon"
        aria-label="Manage tags"
        title="Manage tags"
        disabled={!sources.tags.length && !workspace.sources.length}
        onclick={() => show('manage')}
      >
        <Tags size={14} />
      </Button>
      <Button
        size="icon"
        aria-label="Cite or export"
        title="Cite or export"
        disabled={!workspace.sources.length}
        onclick={cite}
      >
        <Quote size={14} />
      </Button>
      <Button
        size="icon"
        aria-label="Choose columns"
        title="Choose columns"
        onclick={() => (configuring = true)}
      >
        <Columns3 size={14} />
      </Button>
    </div>
  </div>
  <div
    role="grid"
    aria-label="Library"
    aria-multiselectable="true"
    aria-rowcount={rows.length + 1}
    tabindex="0"
    class="min-h-0 overflow-auto outline-none [overflow-anchor:none] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
    bind:this={viewport}
    bind:clientHeight
    onscroll={(e) => (scrollTop = e.currentTarget.scrollTop)}
    onkeydown={keyboard}
    onclick={rowClick}
    ondblclick={(e) => {
      const target = e.target as HTMLElement;
      const index = target.closest<HTMLElement>('[data-index]')?.dataset.index;
      if (index !== undefined && !e.altKey && !target.closest('[data-row-actions]'))
        sources.openSource(rows[Number(index)].source);
    }}
  >
    <table
      class="chrome w-full table-fixed text-left"
      style:min-width={shown.reduce((sum, c) => sum + c.width, 56) + 'px'}
    >
      <thead class="sticky top-0 z-10 bg-sidebar text-xs text-muted-foreground">
        <tr class="border-b border-sidebar-border">
          {#each shown as column (column.key)}
            <th
              class="relative"
              scope="col"
              style:width={column.key === 'title' && !widths.title
                ? undefined
                : column.width + 'px'}
              aria-sort={sort === column.key ? (descending ? 'descending' : 'ascending') : 'none'}
            >
              <button
                class="flex h-7 w-full items-center gap-1 px-2 font-medium hover:bg-sidebar-accent/60"
                onclick={() => sortBy(column.key)}
              >
                <span class="truncate">{column.label}</span>
                {#if sort === column.key}{#if descending}<ArrowDown size={12} />{:else}<ArrowUp
                      size={12}
                    />{/if}{/if}
              </button>
              <button
                aria-label={'Resize ' + column.label}
                title="Drag to resize"
                class="absolute inset-y-0 -right-0.5 z-10 w-1.5 cursor-col-resize touch-none outline-none hover:bg-border focus-visible:ring-0 after:absolute after:inset-y-1.5 after:left-0.5 after:border-l after:border-border focus-visible:after:inset-y-0 focus-visible:after:left-[2px] focus-visible:after:w-0.5 focus-visible:after:border-l-0 focus-visible:after:bg-ring"
                onpointerdown={(e) => resize(e, column.key)}
                onkeydown={(e) => {
                  if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
                    e.preventDefault();
                    widths[column.key] = Math.max(
                      56,
                      Math.min(
                        1200,
                        (e.currentTarget.parentElement?.offsetWidth ?? column.width) +
                          (e.key === 'ArrowLeft' ? -12 : 12),
                      ),
                    );
                    persist();
                  }
                }}
              ></button>
            </th>
          {/each}
          <th scope="col" class="sticky right-0 z-20 w-14 bg-sidebar" style:width="56px">
            <span class="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {#if startIndex > 0}<tr aria-hidden="true" style:height={startIndex * rowHeight + 'px'}>
            <td colspan={shown.length + 1}></td>
          </tr>{/if}
        {#each rows.slice(startIndex, endIndex) as row, i (row.source.id)}
          {const source = $derived(row.source)}
          {const index = $derived(startIndex + i)}
          <ContextMenu.Root
            open={openMenuSourceId === source.id}
            onOpenChange={(open) => {
              if (open) {
                if (!selected.has(source.id)) select(index);
                openMenuSourceId = source.id;
              } else if (openMenuSourceId === source.id) openMenuSourceId = '';
            }}
          >
            <ContextMenu.Trigger>
              {#snippet child({ props })}
                <tr
                  {...props}
                  {@attach (node) => attachmentDrop(node, source.id)}
                  draggable="true"
                  ondragstart={(event) => startSourceDrag(event, source)}
                  aria-rowindex={index + 2}
                  aria-selected={selected.has(source.id)}
                  data-index={index}
                  class={cn(
                    'group h-6.5 border-b',
                    selected.has(source.id) ? 'bg-accent' : 'hover:bg-accent/50',
                  )}
                >
                  {#each shown as column, colIndex (column.key)}
                    {const value = $derived(cell(source, column.key))}
                    <td
                      class={cn(
                        'truncate px-2',
                        column.key !== 'title' && 'text-xs text-muted-foreground tabular-nums',
                        colIndex === 0 && selected.has(source.id) && 'shadow-[inset_2px_0_0_var(--primary)]',
                      )}
                      title={value}
                    >
                      {#if column.key === 'title'}<div class="flex items-center gap-1.5">
                          <SourceIcon {source} /><span class="truncate">{value}</span>
                        </div>{:else}{value}{/if}
                    </td>
                  {/each}
                  <td
                    class={cn(
                      'sticky right-0 w-14',
                      selected.has(source.id)
                        ? 'bg-accent'
                        : 'bg-background group-hover:bg-[color-mix(in_srgb,var(--accent)_50%,var(--background))]',
                    )}
                  >
                    <div data-row-actions class="flex justify-end gap-1 pr-1">
                      <Button
                        size="compact"
                        title="Open attachment"
                        aria-label="Open attachment"
                        disabled={!source.attachments.length}
                        class="disabled:opacity-25"
                        onclick={() => workbench.layout.openTab({ kind: 'reader', sourceId: source.id })}
                      >
                        {#if source.attachments[0]?.kind === 'snapshot'}<Globe size={12} />{:else}<BookOpen
                            size={12}
                          />{/if}
                      </Button>
                      <Button
                        size="compact"
                        title="Edit metadata"
                        aria-label="Edit metadata"
                        onclick={() => workbench.layout.openTab({ kind: 'source', sourceId: source.id })}
                      >
                        <Pencil size={12} />
                      </Button>
                    </div>
                  </td>
                </tr>
              {/snippet}
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content class={menuSurface}>
                {#if openMenuSourceId === source.id}
                  {#if selection.length > 1}
                    {#each actions as item}<ContextMenu.Item
                        class={cn(menuItem, 'destructive' in item && 'text-destructive')}
                        disabled={'disabled' in item && item.disabled}
                        onSelect={item.action}
                      >
                        {item.label}
                      </ContextMenu.Item>{/each}
                  {:else}<SourceMenuItems {source} collectionId={filter.collection || undefined} />{/if}
                {/if}
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        {/each}
        {#if endIndex < rows.length}<tr
            aria-hidden="true"
            style:height={(rows.length - endIndex) * rowHeight + 'px'}
          >
            <td colspan={shown.length + 1}></td>
          </tr>{/if}
        {#if !rows.length}<tr>
            <td colspan={shown.length + 1} class="px-2 py-8 text-center text-xs text-muted-foreground">
              {#if active}
                No matching sources ·
                <button
                  type="button"
                  class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                  onclick={() => apply(empty)}
                >
                  Clear filters
                </button>
              {:else}
                No sources yet ·
                <button
                  type="button"
                  class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                  onclick={() => openAddSource('identifier', filter.collection)}
                >
                  Add source
                </button>
                ·
                <button
                  type="button"
                  class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                  onclick={() => void workbench.sources.importFilesDialog()}
                >
                  Import files
                </button>
              {/if}
            </td>
          </tr>{/if}
      </tbody>
    </table>
  </div>
</div>
{#if filtering}<LibraryFilters initial={filter} {saved} {apply} close={() => (filtering = false)} />{/if}
{#if dialog}<LibraryActionDialog {...dialog} close={() => (dialog = undefined)} />{/if}
<Dialog title="Library columns" bind:open={configuring}>
  <div class="grid grid-cols-2 gap-2">
    {#each columns as c (c.key)}<Checkbox
        label={c.label}
        disabled={c.key === 'title'}
        bind:checked={() => visible.includes(c.key), (v) => toggle(c.key, v)}
      />{/each}
  </div>
  <div class="flex justify-between">
    <Button
      onclick={() => {
        visible = [...defaults];
        widths = {};
        sort = 'title';
        descending = false;
        persist();
      }}
    >
      Reset columns
    </Button><Button variant="default" onclick={() => (configuring = false)}>Done</Button>
  </div>
</Dialog>
