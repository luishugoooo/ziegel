<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { ChevronRight } from 'lucide-svelte';
  import { sourceContextActions } from '../../lib/source-actions';
  import { cn, menuItem, menuSurface } from '@ziegel/ui/utils';

  let { source, collectionId }: { source: SourceItem; collectionId?: string } = $props();
  const actions = $derived(sourceContextActions(source, collectionId));
</script>

{#each actions as item}
  {#if item.children}
    <ContextMenu.Sub>
      <ContextMenu.SubTrigger class={menuItem}>{item.label}<ChevronRight size={12} class="ml-auto" /></ContextMenu.SubTrigger>
      <ContextMenu.Portal>
        <ContextMenu.SubContent class={menuSurface}>
          {#each item.children as child}
            <ContextMenu.Item class={menuItem} onSelect={child.action}><span class="max-w-64 truncate">{child.label}</span></ContextMenu.Item>
          {/each}
        </ContextMenu.SubContent>
      </ContextMenu.Portal>
    </ContextMenu.Sub>
  {:else}
    <ContextMenu.Item class={cn(menuItem, item.destructive && 'text-destructive')} disabled={item.disabled} onSelect={item.action}>{item.label}</ContextMenu.Item>
  {/if}
{/each}
