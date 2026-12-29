<script lang="ts">
  import Input from '../ui/Input.svelte';
  let {
    value = $bindable(''),
    tags = [],
    multiple = false,
    label = 'Tags',
  }: { tags?: readonly string[]; value?: string; multiple?: boolean; label?: string } = $props();
  const uid = $props.id();
  let active = $state(false);
  let index = $state(-1);
  let listbox = $state<HTMLDivElement>();
  let prefix = $derived(multiple ? value.slice(0, value.lastIndexOf(',') + 1) : '');
  let query = $derived(value.slice(prefix.length).trim().toLowerCase());
  const suggestions = $derived.by(() => {
    if (!active) return [];
    const existing = new Set(prefix.split(',').map((s) => s.trim()));
    const found: string[] = [];
    for (const tag of tags) {
      if (tag.toLowerCase().includes(query) && !existing.has(tag) && tag !== value.trim()) found.push(tag);
      if (found.length === 8) break;
    }
    return found;
  });
  $effect(() => {
    listbox?.showPopover();
  });
  $effect(() => {
    if (index >= 0) listbox?.children[index]?.scrollIntoView({ block: 'nearest' });
  });
  function choose(tag: string) {
    value = (prefix ? prefix + ' ' : '') + tag + (multiple ? ', ' : '');
    active = false;
    index = -1;
  }
  function navigate(event: KeyboardEvent) {
    if (!suggestions.length) return;
    if (event.key === 'ArrowDown') index = (index + 1) % suggestions.length;
    else if (event.key === 'ArrowUp') index = index <= 0 ? suggestions.length - 1 : index - 1;
    else if (event.key === 'Enter' && suggestions[index]) choose(suggestions[index]);
    else if (event.key === 'Escape') active = false;
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<div class="min-w-0" style:--tag-anchor={`--tag-${uid}`}>
  <Input
    style="anchor-name: var(--tag-anchor)"
    bind:value
    aria-label={label}
    role="combobox"
    aria-controls={uid}
    aria-expanded={suggestions.length > 0}
    aria-autocomplete="list"
    aria-activedescendant={suggestions[index] ? uid + index : undefined}
    placeholder={multiple ? 'Separate tags with commas' : 'Tag'}
    onfocus={() => (active = true)}
    oninput={() => {
      active = true;
      index = -1;
    }}
    onblur={() => {
      active = false;
      index = -1;
    }}
    onkeydown={navigate}
  />
  {#if suggestions.length}
    <div
      bind:this={listbox}
      id={uid}
      role="listbox"
      tabindex="-1"
      popover="manual"
      onmousedown={(e) => e.preventDefault()}
      class="tag-options overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-popover"
    >
      {#each suggestions as tag, i (tag)}
        <button
          id={uid + i}
          role="option"
          aria-selected={index === i}
          type="button"
          tabindex="-1"
          class="block h-6 w-full truncate rounded-sm px-2 text-left hover:bg-accent aria-selected:bg-accent"
          onclick={() => choose(tag)}
        >
          {tag}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .tag-options {
    position-anchor: var(--tag-anchor);
    position-area: bottom;
    position-try-fallbacks: flip-block;
    position-visibility: anchors-visible;
    inset: auto;
    margin: 4px 0;
    width: anchor-size(width);
    max-height: calc(50dvh - 24px);
  }
</style>
