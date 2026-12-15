<script lang="ts" module>
  export type ActionDialog = 'tag' | 'untag' | 'add' | 'remove' | 'delete' | 'manage';
</script>

<script lang="ts">
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { collectionOptions } from '../../lib/sources';
  import Dialog from '@ziegel/ui/Dialog.svelte';
  import Button from '@ziegel/ui/Button.svelte';
  import Select from '@ziegel/ui/Select.svelte';
  import TagInput from '@ziegel/ui/TagInput.svelte';
  let { kind, ids, close }: { kind: ActionDialog; ids: string[]; close: () => void } = $props();
  const titles = {
    tag: 'Add tag',
    untag: 'Remove tag',
    add: 'Add to collection',
    remove: 'Remove from collection',
    delete: 'Delete sources',
    manage: 'Manage tags',
  };
  let value = $state('');
  let tag = $state('');
  let busy = $state(false);
  let removing = $state(false);
  const sources = $derived(
    ids.map((id) => workbench.project.sourcesById.get(id)).filter((s) => s !== undefined),
  );
  const tags = $derived(
    kind === 'manage' ? workbench.sources.tags : [...new Set(sources.flatMap((s) => s.tags))].sort(),
  );
  const collections = $derived.by(() => {
    const included = new Set(sources.flatMap((s) => s.collectionIds));
    return collectionOptions(workbench.project.collections, '')
      .slice(1)
      .filter((o) => kind !== 'remove' || included.has(o.value));
  });
  const affected = $derived(workbench.project.sources.filter((s) => s.tags.includes(tag)).length);
  const action = $derived(
    kind === 'manage'
      ? removing
        ? 'Remove tag'
        : tags.includes(value.trim())
          ? 'Merge tags'
          : 'Rename tag'
      : titles[kind],
  );
  async function submit() {
    busy = true;
    const ok = await workbench.sources.bulk(
      kind === 'manage'
        ? { kind: 'renameTag', tag, replacement: removing ? null : value.trim() }
        : kind === 'delete'
          ? { kind: 'delete', ids }
          : {
              kind: kind === 'add' || kind === 'remove' ? 'collection' : 'tag',
              value: value.trim(),
              remove: kind === 'remove' || kind === 'untag',
              ids,
            },
    );
    busy = false;
    if (ok) close();
  }
</script>

<Dialog
  title={kind === 'delete'
    ? ids.length === 1
      ? 'Delete selected source?'
      : 'Delete ' + ids.length + ' selected sources?'
    : titles[kind]}
  bind:open={
    () => true,
    (open) => {
      if (!open) close();
    }
  }
  {busy}
>
  {#if kind === 'delete'}
    <p>
      This will also delete the selected highlights and any files used only by the selected sources. Links in
      notes will remain.
    </p>
  {:else if kind === 'add' || kind === 'remove'}
    <Select label="Choose collection" options={collections} bind:value disabled={!collections.length} />
    {#if !collections.length}<p class="text-muted-foreground">No available collections</p>{/if}
  {:else if kind === 'manage' || kind === 'untag'}
    <Select
      label="Choose tag"
      options={tags.map((t) => ({ value: t, label: t }))}
      bind:value={
        () => (kind === 'manage' ? tag : value),
        (v) => {
          if (kind === 'manage') {
            tag = v;
            value = '';
            removing = false;
          } else value = v;
        }
      }
      disabled={!tags.length}
    />
    {#if !tags.length}<p class="text-muted-foreground">No tags available</p>{/if}
    {#if kind === 'manage' && tag}
      {#if removing}<p>
          Remove “{tag}” from {affected}
          {affected === 1 ? 'source' : 'sources'} across the project?
        </p>
      {:else}<TagInput tags={workbench.sources.tags} bind:value label="New or existing tag" />
        <p class="text-xs text-muted-foreground">
          {affected}
          {affected === 1 ? 'source' : 'sources'} in this project
        </p>{/if}
    {/if}
  {:else}
    <TagInput tags={workbench.sources.tags} bind:value label="Tag" />
  {/if}
  <div class="flex justify-end gap-2">
    {#if kind === 'manage' && tag && !removing}<Button
        class="mr-auto text-destructive"
        onclick={() => (removing = true)}
      >
        Remove everywhere…
      </Button>{/if}
    <Button onclick={close}>Cancel</Button>
    <Button
      variant={kind === 'delete' || removing ? 'destructive' : 'default'}
      disabled={busy || (kind !== 'delete' && !removing && (!value.trim() || value.trim() === tag))}
      onclick={submit}
    >
      {action}
    </Button>
  </div>
</Dialog>
