<script lang="ts">
  import { untrack } from 'svelte';
  import type { SourceItem } from '@ziegel/shared';
  import SourceFields, { sourceDraft, sourceInput } from '@ziegel/ui/SourceFields.svelte';
  import type { Project } from './project';
  import Dialog from './Dialog.svelte';
  let { source, project, close }: { source: SourceItem; project: Project; close: () => void } = $props();
  const original = untrack(() => source);
  let draft = $state(sourceDraft(original));
  let collections = $state([...original.collectionIds]);
</script>

<Dialog title="Source details" {close}>
  <form
    onsubmit={(e) => {
      e.preventDefault();
      if (!$project.writable || !draft.title.trim()) return;
      const { title, authors } = sourceInput(draft, original);
      project.updateSource(
        original,
        { title, authors, year: draft.year.trim() || undefined },
        collections,
      );
      close();
    }}
  >
    <fieldset disabled={!$project.writable}>
      <SourceFields compact bind:draft />
      {#each $project.projection?.project.collections ?? [] as c (c.id)}
        <label><input type="checkbox" bind:group={collections} value={c.id} /> {c.name}</label>
      {/each}
    </fieldset>
    {#if $project.writable}
      <button type="submit" class="primary">Save</button>
    {/if}
  </form>
</Dialog>

<style>
  fieldset {
    display: grid;
    gap: 16px;
    min-width: 0;
    border: 0;
    margin: 0;
    padding: 0;
  }
</style>
