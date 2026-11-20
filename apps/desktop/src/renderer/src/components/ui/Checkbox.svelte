<script lang="ts">
  import { Checkbox } from 'bits-ui';
  import { Check } from 'lucide-svelte';
  let { checked = $bindable(false), label, disabled = false }:
    { checked?: boolean; label: string; disabled?: boolean } = $props();
</script>

<label class="flex w-fit items-center gap-2">
  <Checkbox.Root bind:checked {disabled} aria-label={label} class="grid size-3.5 shrink-0 place-items-center rounded-[3px] border border-input outline-none focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground">
    {#if checked}<Check size={12} strokeWidth={1.75} />{/if}
  </Checkbox.Root>
  {label}
</label>
