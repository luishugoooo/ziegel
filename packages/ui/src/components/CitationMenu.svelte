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
  {#each ranges as range, index}{text.slice(ranges[index - 1]?.to ?? 0, range.from)}<span class="match">{text.slice(range.from, range.to)}</span>{/each}{text.slice(ranges.at(-1)?.to ?? 0)}
{/snippet}

{#snippet citation(source: SourceItem)}
  <span class="title">{@render matched(source.title, query)}</span>
  <span class="metadata">
    <span class="key">@{@render matched(source.citekey, query)}</span>{#if referenceAuthors(source)}{' · '}{@render matched(referenceAuthors(source), query)}{/if}{#if source.year}{' · '}{@render matched(source.year, query)}{/if}
  </span>
{/snippet}

{#if touch}
  {#each sources as source (source.id)}
    <div class="touch-row">
      <button type="button" class="result" onclick={() => onCite(source, 'parenthetical')}>
        {@render citation(source)}
      </button>
      {#if allowInText}
        <button type="button" aria-label={`In-text citation for ${source.title} (@${source.citekey})`} onclick={() => onCite(source, 'intext')}>In-text</button>
      {/if}
    </div>
  {:else}
    <p>No matching sources.</p>
  {/each}
{:else}
<div class="menu">
  <div
    id={listboxId}
    role="listbox"
    class="options"
    aria-label="Citations"
  >
    {#each sources as source, index (source.id)}
      <button
        type="button"
        role="option"
        id={listboxId ? `${listboxId}-opt-${index}` : undefined}
        aria-selected={selected === index}
        title={source.title}
        class="result"
        data-selected={selected === index ? '' : undefined}
        onmousedown={(event) => event.preventDefault()}
        onpointerenter={() => onSelect?.(index)}
        onclick={(event) =>
          onCite(
            source,
            event.shiftKey && allowInText ? 'intext' : 'parenthetical',
          )}
      >
        {@render citation(source)}
      </button>
    {:else}
      <p class="empty">No matching sources.</p>
      {#if onAddSource}
        <button
          type="button"
          class="add"
          onmousedown={(event) => event.preventDefault()}
          onclick={onAddSource}
        >Add source…</button>
      {/if}
    {/each}
  </div>
  <div class="footer">
    <div class="actions" role="group" aria-label="Citation actions">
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
  .menu {
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: var(--ziegel-shadow-popover);
  }
  .options {
    max-height: min(260px, 35vh);
    overflow: auto;
    padding: 4px;
  }
  .result {
    display: flex;
    flex-direction: column;
    justify-content: center;
    width: 100%;
    min-width: 0;
    height: 36px;
    padding: 0 8px;
    border-radius: 4px;
    text-align: left;
  }
  .options .result:hover, .result[aria-selected="true"], .add:hover {
    background: var(--accent);
  }
  .title, .metadata {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    font-size: 0.8125rem;
    line-height: 1.125rem;
  }
  .metadata {
    font-size: 0.6875rem;
    line-height: 1rem;
    color: var(--muted-foreground);
  }
  .key {
    font-family: var(--font-mono);
    color: var(--ziegel-link);
  }
  .match {
    font-weight: 500;
    color: var(--foreground);
  }
  .touch-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .touch-row .result {
    flex: 1;
    height: auto;
    min-height: 44px;
    padding: 8px;
  }
  .touch-row .title {
    font-size: inherit;
    line-height: 1.45;
  }
  .touch-row .metadata {
    font-size: 0.8125rem;
    line-height: 1.45;
  }
  .empty {
    padding: 4px 8px;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }
  .add {
    margin: 0 4px;
    height: 24px;
    padding: 0 6px;
    border-radius: 4px;
    font-size: 0.75rem;
  }
  .footer {
    border-top: 1px solid var(--border);
    padding: 6px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    line-height: 1rem;
  }

  .cite-action {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.2rem 0.375rem;
    border-radius: 4px;
    font-size: 0.75rem;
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 1.125rem;
    min-width: 1.125rem;
    padding: 0 0.25rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--popover);
    color: var(--muted-foreground);
    font-size: 0.6875rem;
    line-height: 1;
  }
</style>
