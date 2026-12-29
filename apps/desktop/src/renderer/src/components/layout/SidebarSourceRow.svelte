<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { attachmentDrop, startSourceDrag } from '../../lib/source-actions';
  import { authorYear } from '../../lib/sources';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import SourceIcon from '../sources/SourceIcon.svelte';
  import SourceMenuItems from '../sources/SourceMenuItems.svelte';
  import { cn, menuSurface } from '../ui/utils';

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
  let meta = $derived(authorYear(source));
  let tooltip = $derived(
    [source.title, meta, trail, isRead ? 'Read' : ''].filter(Boolean).join(' · '),
  );
  let menuOpen = $state(false);
</script>

<ContextMenu.Root bind:open={menuOpen}>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <div
        {...props}
        class={cn(
          'ziegel-sidebar-row ziegel-sidebar-leaf relative gap-1',
          trail && 'h-auto min-h-6.5 py-1',
          selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium',
        )}
        style:--sidebar-depth={level}
        {@attach (node) => attachmentDrop(node, source.id)} draggable="true"
        ondragstart={(event) => startSourceDrag(event, source)}
      >
        <button
          type="button"
          title={tooltip}
          aria-current={selected ? 'page' : undefined}
          class={cn(
            'flex h-full min-w-0 flex-1 text-left outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-1 focus-visible:before:ring-inset focus-visible:before:ring-sidebar-ring/60',
            trail ? 'items-start gap-1.5' : 'items-center gap-1.5',
          )}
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
          <span class={cn('flex shrink-0 items-center', trail && 'h-4')}>
            <SourceIcon {source} size={14} strokeWidth={1.75} />
          </span>
          {#if trail}
            <span class="flex min-w-0 flex-1 flex-col leading-tight">
              <span class="truncate">{source.title}</span>
              <span class="truncate text-2xs font-normal text-muted-foreground">{trail}</span>
            </span>
          {:else}
            <span class="min-w-0 flex-1 truncate">{source.title}</span>
            {#if workbench.layout.showSidebarMeta && meta}
              <span class="max-w-[36%] shrink-0 truncate text-2xs font-normal text-muted-foreground tabular-nums">{meta}</span>
            {/if}
          {/if}
        </button>
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      {#if menuOpen}<SourceMenuItems {source} {collectionId} />{/if}
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
