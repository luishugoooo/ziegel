<script lang="ts">
  import { untrack } from 'svelte';
  import type { SourceItem } from '@ziegel/shared';
  import { sourceDraft, sourceInput } from '@ziegel/ui/source-draft';
  import type { Workspace } from './workspace';
  import Dialog from './Dialog.svelte';
  let { source, workspace, close }: { source: SourceItem; workspace: Workspace; close: () => void } = $props();
  const readOnly = $derived(!$workspace.writable);
  const original = untrack(() => source);
  let draft = $state(sourceDraft(original));
  let collections = $state([...original.collectionIds]);
</script>

<Dialog title="Source details" {close}>
  <form
    onsubmit={(e) => {
      e.preventDefault();
      if (readOnly || !draft.title.trim()) return;
      const { title, authors } = sourceInput(draft, original);
      workspace.updateSource(
        original,
        { title, authors, year: draft.year.trim() || undefined },
        collections,
      );
      close();
    }}
  >
    <fieldset disabled={readOnly}>
      <label>Title<input bind:value={draft.title} required /></label>
      <label>Authors, separated by semicolons<input bind:value={draft.authorText} /></label>
      <label>Year<input bind:value={draft.year} /></label>
      {#each $workspace.projection?.workspace.collections ?? [] as c (c.id)}
        <label><input type="checkbox" bind:group={collections} value={c.id} /> {c.name}</label>
      {/each}
    </fieldset>
    {#if !readOnly}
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
