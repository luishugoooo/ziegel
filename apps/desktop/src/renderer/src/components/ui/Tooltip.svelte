<script lang="ts">
  import { Tooltip } from 'bits-ui';
  import type { Snippet } from 'svelte';

  let {
    label,
    shortcut,
    side = 'top',
    trigger,
  }: {
    label: string;
    shortcut?: string;
    side?: 'top' | 'bottom' | 'left' | 'right';
    trigger: Snippet<[Record<string, unknown>]>;
  } = $props();
</script>

<Tooltip.Root>
  <Tooltip.Trigger>
    {#snippet child({ props })}{@render trigger(props)}{/snippet}
  </Tooltip.Trigger>
  <Tooltip.Portal>
    <Tooltip.Content
      {side}
      sideOffset={5}
      collisionPadding={8}
      class="ziegel-pop-in z-[60] rounded-sm bg-foreground px-2 py-1 text-xs text-background shadow-popover"
    >
      {label}{#if shortcut}<kbd class="ml-2 opacity-60">{shortcut}</kbd>{/if}
    </Tooltip.Content>
  </Tooltip.Portal>
</Tooltip.Root>
