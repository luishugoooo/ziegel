<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { NotebookText } from 'lucide-svelte';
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

  let noteActive = $derived(
    Boolean(
      source.notePath &&
        workbench.layout.activeTab?.kind === 'note' &&
        workbench.layout.activeTab.notePath === source.notePath,
    ),
  );
  let sourceActive = $derived(
    Boolean(
      workbench.layout.activeTab &&
        'sourceId' in workbench.layout.activeTab &&
        workbench.layout.activeTab.sourceId === source.id,
    ),
  );
  let selected = $derived(sourceActive || noteActive);
  let isRead = $derived(workbench.sources.isSourceRead(source));
  let menuOpen = $state(false);
  const actions = $derived(
    menuOpen ? sourceContextActions(source, collectionId) : [],
  );

  function openLinkedNote(event: MouseEvent) {
    event.stopPropagation();
    const active = workbench.layout.activeTab;
    const activeIsThisSource =
      active &&
      (active.kind === 'reader' || active.kind === 'source') &&
      active.sourceId === source.id;
    const target = event.altKey || activeIsThisSource ? 'sibling' : undefined;
    void workbench.openLinkedNote(source.id, undefined, target);
  }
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
        {#if source.notePath}
          <button
            type="button"
            draggable="false"
            title="Open linked note"
            aria-label={`Open linked note for ${source.title}`}
            class={cn(
              'relative z-10 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors duration-100 hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60',
              selected && !noteActive && 'hover:bg-foreground/10 hover:text-sidebar-accent-foreground',
              noteActive && 'bg-foreground/10 text-sidebar-accent-foreground',
            )}
            onclick={openLinkedNote}
          >
            <NotebookText size={12} strokeWidth={1.75} />
          </button>
        {/if}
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
