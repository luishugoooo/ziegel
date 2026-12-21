<script lang="ts">
  import type { NoteSummary } from '@ziegel/shared';
  import { NotebookText } from 'lucide-svelte';

  let { note, detail, selected = false, onSelect, disabled = false, choose, touch = false }:
    { note: NoteSummary; detail: string; selected?: boolean; onSelect?: () => void;
      disabled?: boolean; choose: () => void; touch?: boolean } = $props();
</script>

<button type="button" class={{ touch, selected }} onpointermove={onSelect} {disabled} onclick={choose}>
  <span class="icon"><NotebookText size={touch ? 18 : 14} /></span>
  <span class="label">
    <span>{note.title}</span>
    {#if detail}<small>{detail}</small>{/if}
  </span>
</button>

<style>
  button {
    display: flex;
    align-items: center;
    width: 100%;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 4px;
    text-align: left;
  }
  .touch {
    min-height: 44px;
    padding: 8px;
    gap: 12px;
  }
  .selected, button:not(.touch):hover {
    background: var(--accent);
  }
  .icon {
    display: flex;
    flex: none;
    color: var(--muted-foreground);
  }
  .label {
    display: grid;
    min-width: 0;
  }
  .label > * {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  small {
    color: var(--muted-foreground);
    font-size: 0.75rem;
    line-height: 1rem;
  }
  .touch small {
    font-size: 0.8125rem;
  }
</style>
