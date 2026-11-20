<script lang="ts">
  import { Dialog } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { X } from 'lucide-svelte';
  import { cn } from './utils';

  let { open = $bindable(false), title, children, class: classes, compact = false, busy = false }:
    { open?: boolean; title: string; children: Snippet; class?: string; compact?: boolean; busy?: boolean } = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-40 bg-black/25 dark:bg-black/50" />
    <Dialog.Content
      onEscapeKeydown={(event) => { if (busy) event.preventDefault(); }}
      onInteractOutside={(event) => { if (busy) event.preventDefault(); }}
      class={cn('maple-pop-in fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 overflow-auto rounded-lg border bg-popover p-5 text-popover-foreground shadow-dialog outline-none', classes)}
    >
      <Dialog.Title class={compact ? 'sr-only' : 'pr-6 text-base font-semibold'}>{title}</Dialog.Title>
      {@render children()}
      {#if !compact}
        <Dialog.Close disabled={busy} aria-label="Close dialog" class="absolute top-4 right-4 grid size-6 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40">
          <X size={14} strokeWidth={1.75} />
        </Dialog.Close>
      {/if}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
