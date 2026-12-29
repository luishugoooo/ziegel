<script lang="ts">
  import { modals } from '../../lib/stores/modals.svelte';
  import { canEmbedHighlight } from '@ziegel/shared';
  import { BookPlus, ChevronRight, Copy, MessageSquarePlus, Quote, Trash2 } from 'lucide-svelte';
  import { type Snippet, tick } from 'svelte';
  import { annotationParts, commentLinkCompletion, dragHighlight } from '@ziegel/editor/markdown';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Swatches from '@ziegel/ui/Swatches.svelte';
  import { clampOverlay, type HighlightController } from './highlights.svelte';

  let { controller, width, height, citation, actions, details }: {
    controller: HighlightController;
    width: number;
    height: number;
    citation: () => string;
    actions?: Snippet;
    details?: Snippet;
  } = $props();

  let popupWidth = $state(0);
  let popupHeight = $state(0);
  const popup = $derived(controller.popup);
  const highlight = $derived(popup?.highlight);
  const embeddable = $derived(highlight && canEmbedHighlight(highlight));
  const icon = 'grid size-6 shrink-0 place-items-center rounded-sm hover:bg-accent disabled:opacity-40';

  const uses = $derived(highlight && workbench.workspace.highlightUses.get(highlight.id));

  let editOffset: number | undefined;

  function editAt(event: MouseEvent) {
    if (controller.busy || (event.target instanceof Element && event.target.closest('button'))) return;
    const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
    const span = caret?.offsetNode.parentElement?.closest<HTMLElement>('[data-comment-offset]');
    if (caret && span) editOffset = Number(span.dataset.commentOffset) + caret.offset;
    controller.editComment();
  }

  function focusComment(node: HTMLTextAreaElement) {
    const completion = commentLinkCompletion(node, () => workbench.workspace.noteLinkOptions, () => workbench.workspace.citationSources);
    node.after(completion.list);
    node.focus();
    const offset = editOffset;
    editOffset = undefined;
    if (offset !== undefined) void tick().then(() => node.setSelectionRange(offset, offset));
    return () => completion.list.remove();
  }
</script>

{#if popup}
  <div
    class={[
      'absolute z-30 overflow-auto rounded-lg border bg-popover p-1.5 shadow-popover',
      controller.composer || details ? 'w-72' : 'w-max',
    ]}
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
        {@attach focusComment}
        class="block min-h-10 max-h-40 w-full resize-none bg-transparent px-1 py-0.5 text-xs outline-none [field-sizing:content]"
        placeholder="Add a comment…"
        aria-label="Highlight comment"
        bind:value={controller.annotation}
        onblur={(event) => {
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-highlight-popup]'))) controller.saveComment();
        }}
        onkeydown={(event) => {
          if (event.defaultPrevented) return;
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
      <div class="flex h-6 items-center justify-between gap-2">
        <div class="flex items-center gap-0.5">
          <Swatches color={highlight?.color} disabled={controller.busy} choose={(color) => void controller.save(color)} />
        </div>
        <div class="flex items-center gap-0.5">
          {#if !highlight?.annotation?.trim()}
            <button type="button" class={icon} title="Comment (C)" aria-label="Comment" disabled={controller.busy} onclick={controller.editComment}><MessageSquarePlus size={14} /></button>
          {/if}
          {#if highlight?.author?.name}
            <span class="max-w-20 truncate px-1 text-2xs text-muted-foreground" title={highlight.author.name}>{highlight.author.name}</span>
          {/if}
          {@render actions?.()}
          {#if highlight && embeddable}
            <button type="button" class={icon} title="Copy highlight or drag to a note" aria-label="Copy highlight" draggable="true"
              ondragstart={(event) => dragHighlight(event, highlight)}
              onclick={() => void controller.copy(highlight)}><Copy size={14} /></button>
          {:else if !highlight}
            <button type="button" class={icon} title="Copy" aria-label="Copy" onclick={() => void controller.copy(popup?.selection?.text ?? '')}><Copy size={14} /></button>
          {/if}
          <button type="button" class={icon} title="Copy APA citation" aria-label="Copy citation" onclick={() => void controller.copy(citation())}><Quote size={14} /></button>
          {#if highlight}
            {#if embeddable}
              <button type="button" class={icon} title="Add to note…" aria-label="Add to note…" onclick={() => { modals.addHighlightToNote(highlight); controller.dismiss(); }}><BookPlus size={14} /></button>
            {/if}
            <button type="button" class="{icon} text-destructive" title="Delete highlight" aria-label="Delete highlight" disabled={controller.busy} onclick={() => void controller.remove()}><Trash2 size={14} /></button>
          {/if}
        </div>
      </div>
      {#if highlight?.annotation?.trim()}
        <div
          role="textbox"
          aria-label="Edit comment"
          aria-readonly="true"
          tabindex="0"
          class="mt-1.5 max-h-32 max-w-72 cursor-text overflow-auto border-t px-1 pt-1.5 text-xs whitespace-pre-wrap text-muted-foreground hover:text-foreground"
          onclick={editAt}
          onkeydown={(event) => {
            if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
            event.preventDefault();
            controller.editComment();
          }}
        >
          {#each annotationParts(highlight.annotation, workbench.workspace.noteLinks, workbench.workspace.sourcesByCitekey) as part, index (index)}{#if part.note?.path}<button type="button" class="text-ziegel-link hover:underline" onclick={() => {
            if (part.note?.path) workbench.layout.openTab({kind: 'note', notePath: part.note.path}, {target: 'sibling'});
            controller.dismiss();
          }}>{part.text}</button>{:else if part.source}<button type="button" title={part.source.title} class="text-ziegel-link hover:underline" onclick={(event) => {
            const source = part.source && workbench.workspace.sourcesById.get(part.source.id);
            const target = event.metaKey || event.ctrlKey ? 'focused' : 'sibling';
            if (source?.attachments[0]?.kind === 'pdf' && part.source?.page)
              workbench.jumpToLocation(source.id, {page: part.source.page}, {target});
            else if (source) workbench.sources.openSource(source, {target});
            controller.dismiss();
          }}>{part.text}</button>{:else}<span data-comment-offset={part.from}>{part.text}</span>{/if}{/each}
        </div>
      {/if}
      {#if highlight && uses?.size}
        {#key highlight.id}
          <details class="group/uses mt-1.5 max-w-72 border-t pt-1 text-xs">
            <summary class="flex cursor-pointer list-none items-center gap-1 rounded-sm px-1 py-0.5 text-muted-foreground hover:bg-accent/60 hover:text-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRight size={12} strokeWidth={1.75} class="shrink-0 transition-transform duration-150 group-open/uses:rotate-90" />
              <span>Used in {uses.size} {uses.size === 1 ? 'note' : 'notes'}</span>
            </summary>
            <div class="mt-0.5 max-h-36 overflow-auto pb-0.5">
              {#each uses as [note, count] (note.path)}
                {#each Array(count) as _, occurrence (occurrence)}
                  <button type="button" class="flex w-full gap-1 rounded-sm px-1.5 py-1 text-left hover:bg-accent" title={note.path}
                    onclick={() => {
                      workbench.openNoteAtHighlight(note.path, highlight.id, occurrence, 'sibling');
                      controller.dismiss();
                    }}>
                    <span class="min-w-0 flex-1 truncate">{note.title}</span>
                    {#if count > 1}<span class="text-muted-foreground">{occurrence + 1}/{count}</span>{/if}
                  </button>
                {/each}
              {/each}
            </div>
          </details>
        {/key}
      {/if}
      {@render details?.()}
    {/if}
  </div>
{/if}

<style>
  [data-highlight-popup] :global(.note-comment-completions) {
    position: static;
    width: 100%;
    max-height: 9rem;
    box-shadow: none;
  }
</style>
