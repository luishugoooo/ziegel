<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { sourceContextActions, startSourceDrag } from '../../lib/source-actions';
  import { authorYear } from '../../lib/sources';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import SourceIcon from '../sources/SourceIcon.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let { source, level, collectionId, trail }: {
    source: SourceItem;
    level: number;
    collectionId?: string;
    trail?: string;
  } = $props();

  let selected = $derived(
    Boolean(
      workbench.layout.activeTab &&
        'sourceId' in workbench.layout.activeTab &&
        workbench.layout.activeTab.sourceId === source.id,
    ),
  );
  let isRead = $derived(workbench.sources.isSourceRead(source));
  let menuOpen = $state(false);
  const actions = $derived(
    menuOpen ? sourceContextActions(source, collectionId) : [],
  );

</script>

<ContextMenu.Root bind:open={menuOpen}>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <div
        {...props}
        class={cn(
          'ziegel-sidebar-row ziegel-sidebar-leaf relative gap-1',
          selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium',
        )}
        style:--sidebar-depth={level}
        draggable="true"
        ondragstart={(event) => startSourceDrag(event, source)}
      >
        <button
          type="button"
          title={isRead ? `${source.title} (Read)` : source.title}
          class="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-1 focus-visible:before:ring-inset focus-visible:before:ring-sidebar-ring/60"
          onclick={(event) => {
            if (event.altKey) {
              workbench.sources.openSource(source, { target: 'sibling' });
            } else if (event.detail <= 1) {
              workbench.sources.openSource(source, { preview: true });
            }
          }}
          ondblclick={(event) => {
            if (!event.altKey) workbench.sources.openSource(source);
          }}
        >
          <SourceIcon {source} size={14} strokeWidth={1.75} />
          <span class="min-w-0 flex-1 truncate">{source.title}</span>
          {#if workbench.layout.sidebarWidth >= 232}
            <span class="max-w-[44%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums">{trail ?? authorYear(source)}</span>
          {/if}
        </button>
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      {#each actions as item}
        <ContextMenu.Item class={cn(menuItem, item.destructive && 'text-destructive')} disabled={item.disabled} onSelect={item.action}>{item.label}</ContextMenu.Item>
      {/each}
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
