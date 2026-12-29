<script lang="ts">
  import { Select } from 'bits-ui';
  import { Check, ChevronDown } from 'lucide-svelte';
  import { cn, menuItem, menuSurface } from './utils';

  let {
    value = $bindable(''),
    label,
    options,
    disabled = false,
    onValueChange,
    class: classes,
    contentClass,
  }: {
    value?: string;
    label: string;
    options: { value: string; label: string; triggerLabel?: string }[];
    disabled?: boolean;
    onValueChange?: (value: string) => void;
    class?: string;
    contentClass?: string;
  } = $props();
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let portalTarget = $derived(
    triggerEl?.closest<HTMLElement>('[role="dialog"], [data-select-portal]') ??
      undefined,
  );
  let selectedOption = $derived(
    options.find((option) => option.value === value),
  );
</script>

<Select.Root
  type="single"
  bind:value
  items={options}
  {disabled}
  {onValueChange}
  allowDeselect={false}
>
  <Select.Trigger
    bind:ref={triggerEl}
    aria-label={label}
    {disabled}
    class={cn(
      'flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-background px-2 text-left text-sm ziegel-field-focus disabled:pointer-events-none disabled:opacity-50',
      classes,
    )}
  >
    <span class="truncate">
      {selectedOption?.triggerLabel ?? selectedOption?.label ?? label}
    </span>
    <ChevronDown
      size={12}
      strokeWidth={1.75}
      class="shrink-0 text-muted-foreground"
    />
  </Select.Trigger>
  <Select.Portal to={portalTarget}>
    <Select.Content
      sideOffset={4}
      collisionPadding={8}
      loop
      class={cn(
        menuSurface,
        'max-h-60 min-w-[var(--bits-select-anchor-width)] overflow-auto',
        contentClass,
      )}
    >
      {#each options as option (option.value)}
        <Select.Item value={option.value} label={option.label} class={menuItem}>
          <span class="truncate">{option.label}</span>
          {#if value === option.value}<Check
              size={14}
              strokeWidth={1.75}
              class="ml-auto shrink-0"
            />{/if}
        </Select.Item>
      {/each}
    </Select.Content>
  </Select.Portal>
</Select.Root>
