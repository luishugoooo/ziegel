<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { X } from 'lucide-svelte';
  import Tool from './Tool.svelte';
  let { title, close, children }: { title: string; close: () => void; children: Snippet } = $props();
  let modal: HTMLDialogElement;
  onMount(() => {
    modal.showModal();
    const field = modal.querySelector<HTMLElement>(
      'form input:not([type=hidden]):not([disabled]):not([readonly]), form textarea:not([disabled]):not([readonly])',
    );
    (field ?? modal).focus({ preventScroll: true });
    return () => modal.close();
  });
</script>

<dialog bind:this={modal} tabindex="-1" oncancel={close}>
  <header><strong>{title}</strong><Tool label="Close" icon={X} onclick={close} /></header>
  {@render children()}
</dialog>
