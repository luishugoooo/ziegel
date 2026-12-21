<script lang="ts">
  import type { SourceItem } from '@ziegel/shared';
  import { type CitationForm, matchRanges, referenceAuthors } from '@ziegel/editor/citations';

  interface Props {
    touch?: boolean;
    mode?: 'typst' | 'markdown';
    query: string;
    sources: SourceItem[];
    selected?: number;
    listboxId?: string;
    allowInText?: boolean;
    onSelect?: (index: number) => void;
    onCite: (source: SourceItem, form: CitationForm) => void;
    onCiteFromNote?: (source: SourceItem) => void;
    onAddSource?: () => void;
  }

  let {
    touch = false,
    mode = 'typst',
    query,
    sources,
    selected = 0,
    listboxId,
    allowInText = true,
    onSelect,
    onCite,
    onCiteFromNote,
    onAddSource,
  }: Props = $props();

  let current = $derived(sources[selected]);
</script>

{#snippet matched(text: string, term: string)}
  {const ranges = $derived(matchRanges(term, text))}
  {#each ranges as range, index}{text.slice(ranges[index - 1]?.to ?? 0, range.from)}<span class="font-medium text-foreground">{text.slice(range.from, range.to)}</span>{/each}{text.slice(ranges.at(-1)?.to ?? 0)}
{/snippet}

{#if touch}
  {#each sources as source (source.id)}
    <div class="row">
      <button type="button" class="entry" onclick={() => onCite(source, 'parenthetical')}>
        <span>{@render matched(source.title, query)}<small>{[`@${source.citekey}`, referenceAuthors(source), source.year].filter(Boolean).join(' · ')}</small></span>
      </button>
      {#if allowInText}
        <button type="button" aria-label={`In-text citation for ${source.title} (@${source.citekey})`} onclick={() => onCite(source, 'intext')}>In-text</button>
      {/if}
    </div>
  {:else}
    <p>No matching sources.</p>
  {/each}
{:else}
<div class="overflow-hidden rounded-md border bg-popover shadow-popover">
  <div
    id={listboxId}
    role="listbox"
    class="max-h-[min(252px,35vh)] overflow-auto p-1"
    aria-label="Citations"
  >
    {#each sources as source, index (source.id)}
      <button
        type="button"
        role="option"
        id={listboxId ? `${listboxId}-opt-${index}` : undefined}
        aria-selected={selected === index}
        title={source.title}
        class={[
          'flex h-9 w-full flex-col justify-center rounded-sm px-2 text-left hover:bg-accent',
          selected === index && 'bg-accent',
        ]}
        data-selected={selected === index ? '' : undefined}
        onmousedown={(event) => event.preventDefault()}
        onpointerenter={() => onSelect?.(index)}
        onclick={(event) =>
          onCite(
            source,
            event.shiftKey && allowInText ? 'intext' : 'parenthetical',
          )}
      >
        <span class="w-full truncate text-sm">{@render matched(source.title, query)}</span>
        <span class="w-full truncate text-2xs text-muted-foreground">
          <span class="font-mono text-ziegel-link">@{@render matched(source.citekey, query)}</span>{#if referenceAuthors(source)}{' · '}{@render matched(referenceAuthors(source), query)}{/if}{#if source.year}{' · '}{@render matched(source.year, query)}{/if}
        </span>
      </button>
    {:else}
      <p class="px-2 py-1 text-xs text-muted-foreground">No matching sources.</p>
      {#if onAddSource}
        <button
          type="button"
          class="mx-1 flex h-6 items-center rounded-sm px-1.5 text-xs hover:bg-accent"
          onmousedown={(event) => event.preventDefault()}
          onclick={onAddSource}
        >Add source…</button>
      {/if}
    {/each}
  </div>
  <div class="border-t px-1.5 py-1">
    <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Citation actions">
      <button
        type="button"
        class="cite-action primary"
        aria-keyshortcuts="Enter"
        disabled={!current}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => { if (current) onCite(current, 'parenthetical'); }}
      >
        Cite <kbd aria-hidden="true">↵</kbd>
      </button>
      <button
        type="button"
        class="cite-action"
        aria-keyshortcuts="Shift+Enter"
        disabled={!current || !allowInText}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => { if (current && allowInText) onCite(current, 'intext'); }}
      >
        In-text <kbd aria-hidden="true">⇧↵</kbd>
      </button>
      {#if onCiteFromNote}
      <button
        type="button"
        class="cite-action"
        aria-keyshortcuts="Tab"
        disabled={!current}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => { if (current) onCiteFromNote(current); }}
      >
        {mode === 'markdown' ? 'Highlights' : 'From note'} <kbd aria-hidden="true">⇥</kbd>
      </button>
      {/if}
    </div>
  </div>
</div>

{/if}

<style>
  .cite-action {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.2rem 0.375rem;
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  .cite-action:enabled:hover, .primary {
    background: var(--accent);
  }

  .primary {
    font-weight: 600;
  }

  .cite-action:disabled {
    opacity: 0.5;
  }

  kbd {
    padding: 0 0.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--popover);
    color: var(--muted-foreground);
    font-size: var(--text-2xs);
  }
</style>
