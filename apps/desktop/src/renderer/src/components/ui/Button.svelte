<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { cn } from './utils';

  let {
    variant = 'ghost', size = 'default', class: classes, children, type = 'button', ...rest
  }: HTMLButtonAttributes & {
    variant?: 'ghost' | 'default' | 'outline' | 'destructive';
    size?: 'default' | 'sm' | 'lg' | 'icon' | 'compact';
    children?: Snippet;
  } = $props();

  const variants = {
    ghost: 'hover:bg-accent/60 hover:text-accent-foreground',
    default:
      'bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100',
    outline: 'border border-input bg-background hover:bg-accent/60',
    destructive:
      'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  };
  const sizes = {
    default: 'h-7 px-2.5', sm: 'h-6 px-2', lg: 'h-8 px-3',
    icon: 'size-6 shrink-0', compact: 'size-5 shrink-0',
  };
</script>

<button
  {...rest}
  {type}
  class={cn(
    'window-no-drag inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap outline-none transition-colors duration-100 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50',
    variants[variant], sizes[size], classes,
  )}
>
  {@render children?.()}
</button>
