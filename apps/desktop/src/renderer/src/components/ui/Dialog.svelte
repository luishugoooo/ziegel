<script lang="ts">
  import { Dialog } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { X } from 'lucide-svelte';
  import { cn } from './utils';

  let {
    open = $bindable(false),
    title,
    children,
    class: classes,
    compact = false,
    flush = false,
    busy = false,
    onOpenAutoFocus,
  }: {
    open?: boolean;
    title: string;
    children: Snippet;
    class?: string;
    compact?: boolean;
    flush?: boolean;
    busy?: boolean;
    onOpenAutoFocus?: (event: Event) => void;
  } = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-40 bg-black/25 dark:bg-black/50" />
    <Dialog.Content
      preventScroll={false}
      {onOpenAutoFocus}
      onEscapeKeydown={(event) => { if (busy) event.preventDefault(); }}
      onInteractOutside={(event) => { if (busy) event.preventDefault(); }}
      class={cn('ziegel-pop-in fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 grid-cols-1 rounded-lg border bg-popover text-popover-foreground shadow-dialog outline-none', compact ? 'gap-4 overflow-auto p-5' : 'overflow-visible', classes)}
    >
      {#if compact}
        <Dialog.Title class="sr-only">{title}</Dialog.Title>
        {@render children()}
      {:else if flush}
        <Dialog.Title class="sr-only">{title}</Dialog.Title>
        {@render children()}
        <Dialog.Close disabled={busy} aria-label="Close dialog" class="absolute top-2 right-2.5 z-10 grid size-6 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50">
          <X size={14} strokeWidth={1.75} />
        </Dialog.Close>
      {:else}
        <div class="grid max-h-[calc(100dvh-2rem)] grid-cols-1 gap-4 overflow-auto p-5">
          <Dialog.Title class="pr-6 text-base font-semibold">{title}</Dialog.Title>
          {@render children()}
        </div>
        <Dialog.Close disabled={busy} aria-label="Close dialog" class="absolute top-4 right-4 grid size-6 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50">
          <X size={14} strokeWidth={1.75} />
        </Dialog.Close>
      {/if}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
