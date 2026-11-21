<script lang="ts">
  import { Select } from 'bits-ui';
  import { Check, ChevronDown } from 'lucide-svelte';
  import { cn, menuItem, menuSurface } from './utils';

  let { value = $bindable(''), label, options, class: classes }:
    { value?: string; label: string; options: { value: string; label: string }[]; class?: string } = $props();
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let portalTarget = $derived(triggerEl?.closest<HTMLElement>('[role="dialog"]') ?? undefined);
</script>

<Select.Root type="single" bind:value items={options} allowDeselect={false}>
  <Select.Trigger bind:ref={triggerEl} aria-label={label} class={cn('flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-background px-2 text-left text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25', classes)}>
    <span class="truncate">{options.find((option) => option.value === value)?.label ?? label}</span>
    <ChevronDown size={12} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
  </Select.Trigger>
  <Select.Portal to={portalTarget}>
    <Select.Content sideOffset={4} loop class={cn(menuSurface, 'max-h-60 min-w-[var(--bits-select-anchor-width)] overflow-auto')}>
      {#each options as option (option.value)}
        <Select.Item value={option.value} label={option.label} class={menuItem}>
          <span class="truncate">{option.label}</span>
          {#if value === option.value}<Check size={14} strokeWidth={1.75} class="ml-auto shrink-0" />{/if}
        </Select.Item>
      {/each}
    </Select.Content>
  </Select.Portal>
</Select.Root>
