<script lang="ts">
  import type { NoteSummary } from '@ziegel/shared';
  import { NotebookText } from 'lucide-svelte';

  let { note, detail, selected = false, onSelect, disabled = false, choose, touch = false }:
    { note: NoteSummary; detail: string; selected?: boolean; onSelect?: () => void;
      disabled?: boolean; choose: () => void; touch?: boolean } = $props();
</script>

<button type="button"
  class={[
    touch ? 'entry' : 'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent',
    selected && 'bg-accent',
  ]} onpointermove={onSelect} {disabled} onclick={choose}>
  <NotebookText size={touch ? 18 : 14} class="shrink-0 text-muted-foreground" />
  <span class="grid min-w-0">
    <span class="truncate">{note.title}</span>
    {#if detail}<small class="truncate text-xs text-muted-foreground">{detail}</small>{/if}
  </span>
</button>
