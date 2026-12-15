<script lang="ts">
  import { Tooltip } from 'bits-ui';
  import type { Snippet } from 'svelte';

  let { label, shortcut, trigger }:
    { label: string; shortcut?: string; trigger: Snippet<[Record<string, unknown>]> } = $props();
</script>

<Tooltip.Root>
  <Tooltip.Trigger>
    {#snippet child({ props })}{@render trigger(props)}{/snippet}
  </Tooltip.Trigger>
  <Tooltip.Portal>
    <Tooltip.Content sideOffset={5} class="ziegel-pop-in z-[60] rounded-sm bg-foreground px-2 py-1 text-xs text-background">
      {label}{#if shortcut}<kbd class="ml-2 opacity-60">{shortcut}</kbd>{/if}
    </Tooltip.Content>
  </Tooltip.Portal>
</Tooltip.Root>
