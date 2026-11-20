<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements';
  import { cn } from './utils';

  let { value = $bindable(''), ref = $bindable(null), class: classes, ...rest }:
    Omit<HTMLInputAttributes, 'value' | 'type'> & {
      value?: string;
      type?: 'text' | 'search' | 'url' | 'email';
      ref?: HTMLInputElement | null;
    } = $props();
</script>

<input
  {...rest}
  bind:this={ref}
  bind:value
  class={cn('h-7 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:opacity-50', classes)}
/>
