<script lang="ts" module>
  import type { Check } from 'lucide-svelte';
  export type MenuEntry =
    | { label: string; action: () => void; icon?: typeof Check; shortcut?: string; disabled?: boolean; destructive?: boolean }
    | { separator: true };
</script>

<script lang="ts">
  import { DropdownMenu } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { cn, menuItem, menuSurface } from './utils';

  let { label, trigger, items, align = 'start', class: classes, title, onOpenChange, onCloseAutoFocus }:
    { label: string; trigger: Snippet; items: MenuEntry[]; align?: 'start' | 'end'; class?: string; title?: string; onOpenChange?: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void } = $props();
</script>

<DropdownMenu.Root {onOpenChange}>
  <DropdownMenu.Trigger aria-label={label} {title} class={cn('window-no-drag inline-flex size-6 shrink-0 items-center justify-center gap-1.5 rounded-md outline-none transition-colors duration-100 motion-reduce:transition-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-accent/60', classes)}>
    {@render trigger()}
  </DropdownMenu.Trigger>
  <DropdownMenu.Portal>
    <DropdownMenu.Content {align} sideOffset={4} loop {onCloseAutoFocus} class={menuSurface}>
      {#each items as item}
        {#if 'separator' in item}
          <DropdownMenu.Separator class="my-1 h-px bg-border" />
        {:else}
          <DropdownMenu.Item class={cn(menuItem, item.destructive && 'text-destructive')} disabled={item.disabled} onSelect={item.action}>
            {#if item.icon}<item.icon size={14} strokeWidth={1.75} />{/if}
            <span class="truncate">{item.label}</span>
            {#if item.shortcut}<kbd class="ml-auto pl-3 text-2xs text-muted-foreground">{item.shortcut}</kbd>{/if}
          </DropdownMenu.Item>
        {/if}
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>
