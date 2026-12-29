<script lang="ts" generics="T extends string">
  import { RadioGroup } from 'bits-ui';
  import { cn } from './utils';

  let {
    value = $bindable(),
    label,
    options,
    disabled = false,
    size = 'sm',
    onValueChange,
    class: classes,
  }: {
    value: T;
    label: string;
    options: ReadonlyArray<{ value: T; label: string }>;
    disabled?: boolean;
    size?: 'sm' | 'xs';
    onValueChange?: (value: T) => void;
    class?: string;
  } = $props();
</script>

<RadioGroup.Root
  orientation="horizontal"
  aria-label={label}
  {disabled}
  value={value}
  onValueChange={(next) => {
    value = next as T;
    onValueChange?.(next as T);
  }}
  class={cn(
    'flex w-fit flex-wrap gap-0.5 rounded-md bg-muted p-0.5 dark:bg-black/25',
    classes,
  )}
>
  {#each options as option (option.value)}
    <RadioGroup.Item
      value={option.value}
      class={cn(
        'rounded-sm text-muted-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=checked]:bg-background data-[state=checked]:font-medium data-[state=checked]:text-foreground data-[state=checked]:shadow-2xs dark:data-[state=checked]:bg-accent',
        size === 'sm' ? 'h-6 px-2 text-xs' : 'h-5 px-2 text-2xs',
      )}
    >
      {option.label}
    </RadioGroup.Item>
  {/each}
</RadioGroup.Root>
