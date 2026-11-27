<script lang="ts">
  import { attachmentLabel } from '@ziegel/shared';
  import type { SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { Book, BookOpen, File, Globe } from 'lucide-svelte';
  import { startNativeFileDrag } from '../../lib/native-drag';
  import { authorYear } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let { source, level, collectionId, trail, deleteSource }:
    { source: SourceItem; level: number; collectionId?: string; trail?: string; deleteSource: (source: SourceItem) => void } = $props();
  let selected = $derived(
    workbench.activeTab &&
      'sourceId' in workbench.activeTab &&
      workbench.activeTab.sourceId === source.id,
  );
  let Icon = $derived(source.attachment?.kind === 'snapshot' ? Globe : source.attachment ? BookOpen : source.type === 'webpage' ? Globe : source.type === 'book' ? Book : File);
  const actions = $derived([
    { label: source.attachment ? `Open ${attachmentLabel(source.attachment.kind)}` : 'Open attachment', disabled: !source.attachment?.path, action: () => workbench.openTab({ kind: 'reader', sourceId: source.id }) },
    { label: 'Edit metadata', action: () => workbench.openTab({ kind: 'source', sourceId: source.id }) },
    { label: 'Open linked note', action: () => void workbench.openLinkedNote(source.id) },
    { label: 'Reveal in folder', disabled: !source.attachment?.path, action: () => void workbench.run(() => window.ziegel.sources.revealAttachment(source.id)) },
    ...(collectionId ? [{
      label: 'Remove from collection',
      action: () => void workbench.run(() => window.ziegel.sources.update(source.id, {
        collectionIds: source.collectionIds.filter((id) => id !== collectionId),
      })),
    }] : []),
  ]);
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        title={source.title}
        class={cn('ziegel-sidebar-row ziegel-sidebar-leaf', selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium')}
        style:--sidebar-depth={level}
        draggable="true"
        onclick={(event) => {
          if (event.altKey) {
            workbench.openSource(source, { target: 'sibling' });
          } else if (event.detail <= 1) {
            workbench.openSource(source, { preview: true });
          }
        }}
        ondblclick={(event) => {
          if (!event.altKey) workbench.openSource(source);
        }}
        ondragstart={(event) => {
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'copy';
            event.dataTransfer.setData('application/x-ziegel-source', source.id);
          }
          if (source.attachment?.path) {
            startNativeFileDrag(event, { kind: 'source', sourceId: source.id }, {
              onError: (error) => workbench.notify(errorMessage(error), 'error'),
            });
          }
        }}
      >
        <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
        <span class="min-w-0 flex-1 truncate">{source.title}</span>
        {#if workbench.sidebarWidth >= 232}
          <span class="max-w-[46%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums">{trail ?? authorYear(source)}</span>
        {/if}
      </button>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      {#each actions as item (item.label)}
        <ContextMenu.Item class={menuItem} disabled={item.disabled} onSelect={item.action}>{item.label}</ContextMenu.Item>
      {/each}
      <ContextMenu.Separator class="my-1 h-px bg-border" />
      <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteSource(source)}>Delete source…</ContextMenu.Item>
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
