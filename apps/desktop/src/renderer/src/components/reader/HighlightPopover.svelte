<script lang="ts">
  import { isFreehandHighlight } from '@ziegel/shared';
  import { ArrowUpRight, Copy, MessageSquare, MessageSquarePlus, Quote, Trash2 } from 'lucide-svelte';
  import type { Snippet } from 'svelte';
  import { colors } from '../pdf/pdf-model';
  import { clampOverlay, type HighlightController } from './highlights.svelte';

  let { controller, width, height, citation, onOpenNote, actions, details }: {
    controller: HighlightController;
    width: number;
    height: number;
    citation: () => string;
    onOpenNote: (id: string) => void;
    actions?: Snippet;
    details?: Snippet;
  } = $props();

  let popupWidth = $state(0);
  let popupHeight = $state(0);
  const popup = $derived(controller.popup);
  const highlight = $derived(popup?.highlight);
  const freehand = $derived(highlight ? isFreehandHighlight(highlight) : false);
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent disabled:opacity-40';

  function focusComment(node: HTMLTextAreaElement) {
    node.focus();
  }
</script>

{#if popup}
  <div
    class="absolute z-30 overflow-auto rounded-lg border bg-popover p-1 shadow-popover"
    class:w-72={controller.composer || !!details}
    class:w-max={!controller.composer && !details}
    bind:offsetWidth={popupWidth}
    bind:offsetHeight={popupHeight}
    data-highlight-popup
    style:max-height="{Math.max(0, height - 16)}px"
    style:max-width="{Math.max(0, width - 16)}px"
    style:left="{clampOverlay(popup.anchor.right - 20, width, popupWidth)}px"
    style:top="{clampOverlay(
      popup.anchor.top >= popupHeight + 16 ? popup.anchor.top - popupHeight - 8 : popup.anchor.bottom + 8,
      height, popupHeight
    )}px"
  >
    {#if controller.composer}
      <textarea
        use:focusComment
        class="block min-h-10 max-h-40 w-full resize-none bg-transparent px-1 py-0.5 text-sm outline-none [field-sizing:content]"
        placeholder="Add a comment…"
        aria-label="Highlight comment"
        bind:value={controller.annotation}
        onblur={(event) => {
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-highlight-popup]'))) controller.saveComment();
        }}
        onkeydown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            controller.saveComment();
          }
          if (event.key === 'Escape') {
            event.stopPropagation();
            controller.cancelComment();
          }
        }}
      ></textarea>
      <div class="flex justify-end px-1">
        <button type="button" class="rounded-sm px-2 py-1 text-xs hover:bg-accent" disabled={controller.busy} onclick={controller.saveComment}>Save</button>
      </div>
    {:else}
      <div class="flex h-6 items-center gap-0.5">
        {#each colors as swatch (swatch)}
          <button type="button" class={icon} title={swatch} aria-label={`Highlight in ${swatch}`} disabled={controller.busy} onclick={() => void controller.save(swatch)}>
            <span class="hl-dot" data-active={highlight?.color === swatch ? '' : undefined} style:--dot={`var(--hl-${swatch})`}></span>
          </button>
        {/each}
        <span class="mx-0.5 h-4 w-px bg-border"></span>
        {#if highlight?.author?.name}
          <span class="max-w-28 truncate px-1 text-2xs text-muted-foreground" title={highlight.author.name}>{highlight.author.name}</span>
        {/if}
        {@render actions?.()}
        {#if !highlight}
          <button type="button" class={icon} title="Comment (C)" aria-label="Comment" disabled={controller.busy} onclick={controller.editComment}><MessageSquarePlus size={14} /></button>
        {/if}
        {#if !freehand}
          <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => void controller.copy(highlight?.text ?? popup?.selection?.text ?? '')}><Copy size={14} /></button>
        {/if}
        <button type="button" class={icon} title="Copy citation" aria-label="Copy citation" onclick={() => void controller.copy(citation())}><Quote size={14} /></button>
        {#if highlight}
          <button type="button" class={icon} title="Edit comment" aria-label="Edit comment" disabled={controller.busy} onclick={controller.editComment}><MessageSquare size={14} /></button>
          {#if !freehand || highlight.annotation?.trim()}
            <button type="button" class={icon} title="Show in note" aria-label="Show in note" onclick={() => { onOpenNote(highlight.id); controller.dismiss(); }}><ArrowUpRight size={14} /></button>
          {/if}
          <button type="button" class="{icon} text-destructive" title="Delete highlight" aria-label="Delete highlight" disabled={controller.busy} onclick={() => void controller.remove()}><Trash2 size={14} /></button>
        {/if}
      </div>
      {@render details?.()}
    {/if}
  </div>
{/if}
