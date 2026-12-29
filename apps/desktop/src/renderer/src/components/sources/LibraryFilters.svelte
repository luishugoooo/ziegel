<script lang="ts">
  import {
    filterFields,
    filterOperators,
    operatorsFor,
    type FilterField,
    type FilterOperator,
    type LibraryFilter,
    type SmartCollection,
  } from '@ziegel/shared';
  import { untrack } from 'svelte';
  import { Plus, X } from 'lucide-svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { collectionOptions, sourceTypes } from '../../lib/sources';
  import Button from '../ui/Button.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import TagInput from './TagInput.svelte';
  let {
    initial,
    saved,
    apply,
    close,
  }: {
    initial: LibraryFilter;
    saved?: SmartCollection;
    apply: (filter: LibraryFilter, id?: string) => void;
    close: () => void;
  } = $props();
  let draft = $state<LibraryFilter>(untrack(() => $state.snapshot(initial)));
  let name = $state(untrack(() => saved?.name ?? ''));
  let busy = $state(false);
  let deleting = $state(false);
  const fields = Object.entries(filterFields).map(([value, label]) => ({ value, label }));
  const collections = $derived(collectionOptions(workbench.workspace.collections, 'All collections'));
  const complete = $derived(
    draft.rules.every((rule) => ['empty', 'present'].includes(rule.operator) || rule.value.trim()),
  );
  const canSave = $derived(
    complete && name.trim() && (draft.rules.length || draft.query.trim() || draft.collection),
  );
  function choices(field: FilterField) {
    switch (field) {
      case 'type':
        return sourceTypes;
      case 'read':
        return [
          { value: 'read', label: 'Read' },
          { value: 'unread', label: 'Unread' },
        ];
      case 'attachment':
        return [
          { value: 'pdf', label: 'PDF' },
          { value: 'epub', label: 'EPUB' },
          { value: 'snapshot', label: 'Web snapshot' },
        ];
      case 'collection':
        return collections.slice(1);
      default:
        return [];
    }
  }
  async function save() {
    if (!canSave) return;
    const filter = { ...$state.snapshot(draft), id: saved?.id ?? crypto.randomUUID(), name: name.trim() };
    busy = true;
    if (await workbench.sources.bulk({ kind: 'saveFilter', filter })) apply(filter, filter.id);
    busy = false;
  }
  async function remove() {
    if (!saved) return;
    busy = true;
    if (await workbench.sources.bulk({ kind: 'deleteFilter', id: saved.id }))
      apply({ match: 'all', rules: [], collection: '', query: '' });
    busy = false;
  }
</script>

<Dialog
  title={deleting ? 'Delete smart collection?' : 'Library filters'}
  bind:open={
    () => true,
    (open) => {
      if (!open) close();
    }
  }
  class="max-w-xl"
  {busy}
>
  {#if deleting}
    <p>Delete “{saved?.name}”? All sources will stay in the workspace.</p>
    <div class="flex justify-end gap-2">
      <Button onclick={() => (deleting = false)}>Cancel</Button><Button
        variant="destructive"
        disabled={busy}
        onclick={remove}
      >
        Delete smart collection
      </Button>
    </div>
  {:else}
    <div class="grid grid-cols-2 gap-2">
      <Input aria-label="Search terms" placeholder="Search terms" bind:value={draft.query} />
      <Select label="Limit to collection" options={collections} bind:value={draft.collection} />
    </div>
    <div class="grid gap-2 border-y py-3">
      <div class="flex items-center justify-between gap-2">
        {#if draft.rules.length >= 2}
          <Select
            label="Match rules"
            class="w-36"
            options={[
              { value: 'all', label: 'Match all' },
              { value: 'any', label: 'Match any' },
            ]}
            bind:value={() => draft.match, (v) => (draft.match = v as LibraryFilter['match'])}
          />
        {:else}
          <span class="text-xs font-medium text-muted-foreground">Rules</span>
        {/if}
        <Button size="sm" onclick={() => draft.rules.push({ field: 'tag', operator: 'is', value: '' })}>
          <Plus size={14} />Add rule
        </Button>
      </div>
      {#each draft.rules as rule, i}
        <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,1.3fr)_auto] items-center gap-2">
          <Select
            label="Filter field"
            options={fields}
            bind:value={
              () => rule.field,
              (v) => {
                rule.field = v as FilterField;
                rule.operator = operatorsFor(rule.field)[0];
                rule.value = choices(rule.field)[0]?.value ?? '';
              }
            }
          />
          <Select
            label="Condition"
            options={operatorsFor(rule.field).map((value) => ({ value, label: filterOperators[value] }))}
            bind:value={() => rule.operator, (v) => (rule.operator = v as FilterOperator)}
          />
          {#if rule.operator === 'empty' || rule.operator === 'present'}<span></span>
          {:else if rule.field === 'tag'}<TagInput tags={workbench.sources.tags} label="Tag filter" bind:value={rule.value} />
          {:else if ['collection', 'type', 'attachment', 'read'].includes(rule.field)}
            <Select
              label={rule.field === 'collection' ? 'Choose collection' : 'Filter value'}
              options={choices(rule.field)}
              bind:value={rule.value}
            />
          {:else}<Input
              aria-label="Filter value"
              bind:value={rule.value}
              placeholder={filterFields[rule.field]}
            />{/if}
          <Button size="icon" aria-label="Remove rule" onclick={() => draft.rules.splice(i, 1)}>
            <X size={14} />
          </Button>
        </div>
      {/each}
    </div>
    <div class="flex gap-2">
      <Input aria-label="Smart collection name" bind:value={name} placeholder="Smart collection name" />
      <Button variant="outline" onclick={save} disabled={!canSave || busy}>
        {saved ? 'Update smart collection' : 'Save smart collection'}
      </Button>
    </div>
    <div class="flex items-center justify-end gap-2">
      {#if saved}<Button class="mr-auto text-destructive" onclick={() => (deleting = true)}>
          Delete…
        </Button>{/if}
      <Button onclick={close}>Cancel</Button>
      <Button variant="default" disabled={!complete || busy} onclick={() => apply($state.snapshot(draft))}>
        Apply filters
      </Button>
    </div>
  {/if}
</Dialog>
