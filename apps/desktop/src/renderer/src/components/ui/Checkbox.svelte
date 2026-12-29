<script lang="ts">
  import { Checkbox } from 'bits-ui';
  import { Check, Minus } from 'lucide-svelte';
  import { cn } from './utils';

  let {
    checked = $bindable(false),
    indeterminate = false,
    label,
    disabled = false,
    onCheckedChange,
    class: classes,
  }: {
    checked?: boolean;
    indeterminate?: boolean;
    label: string;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    class?: string;
  } = $props();
</script>

<label
  class={cn(
    'flex w-fit items-center gap-2 select-none',
    disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
    classes,
  )}
>
  <Checkbox.Root
    bind:checked
    {indeterminate}
    {disabled}
    {onCheckedChange}
    aria-label={label}
    class="grid size-3.5 shrink-0 place-items-center rounded-[3px] border border-input outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground"
  >
    {#if indeterminate}
      <Minus size={11} strokeWidth={2} />
    {:else if checked}
      <Check size={12} strokeWidth={1.75} />
    {/if}
  </Checkbox.Root>
  <span>{label}</span>
</label>
