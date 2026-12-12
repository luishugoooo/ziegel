<script lang="ts">
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Input from '../ui/Input.svelte';
  let {
    value = $bindable(''),
    multiple = false,
    label = 'Tags',
  }: { value?: string; multiple?: boolean; label?: string } = $props();
  const uid = $props.id();
  let active = $state(false);
  let index = $state(-1);
  let prefix = $derived(multiple ? value.slice(0, value.lastIndexOf(',') + 1) : '');
  let query = $derived(value.slice(prefix.length).trim().toLowerCase());
  const suggestions = $derived.by(() => {
    if (!active) return [];
    const existing = new Set(prefix.split(',').map((s) => s.trim()));
    const found: string[] = [];
    for (const tag of workbench.sources.tags) {
      if (tag.toLowerCase().includes(query) && !existing.has(tag) && tag !== value.trim()) found.push(tag);
      if (found.length === 8) break;
    }
    return found;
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

<div class="relative min-w-0">
  <Input
    bind:value
    aria-label={label}
    role="combobox"
    aria-controls={uid}
    aria-expanded={suggestions.length > 0}
    aria-autocomplete="list"
    aria-activedescendant={index >= 0 ? uid + index : undefined}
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
      id={uid}
      role="listbox"
      class="absolute inset-x-0 top-full z-20 mt-1 rounded-md border bg-popover p-1 shadow-popover"
    >
      {#each suggestions as tag, i (tag)}
        <button
          id={uid + i}
          role="option"
          aria-selected={index === i}
          type="button"
          tabindex="-1"
          class="block h-6 w-full truncate rounded-sm px-2 text-left hover:bg-accent aria-selected:bg-accent"
          onmousedown={(e) => e.preventDefault()}
          onclick={() => choose(tag)}
        >
          {tag}
        </button>
      {/each}
    </div>
  {/if}
</div>
