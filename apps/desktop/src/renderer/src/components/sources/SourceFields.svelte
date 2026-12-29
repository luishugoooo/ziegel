<script lang="ts" module>
  import { type SourceItem, sourceTypeLabels } from '@ziegel/shared';
  import { basicFields as basic, extendedFields as extended, setSourceField, type SourceDraft } from '@ziegel/ui/source-draft';
  const sourceTypes = Object.entries(sourceTypeLabels).map(([value, label]) => ({ value, label }));

  const periodical = ['volume', 'issue', 'pages', 'issn'] as const;
  const book = ['edition', 'place', 'series', 'isbn', 'editors', 'translators'] as const;
  const fieldsByType: Record<
    SourceItem['type'],
    readonly ((typeof extended)[number]['key'] | 'editors' | 'translators')[]
  > = {
    article: periodical,
    magazine: periodical,
    newspaper: ['pages', 'issn', 'accessed'],
    book,
    incollection: [...book, 'pages'],
    inproceedings: ['editors', 'pages', 'place', 'isbn'],
    phdthesis: ['place', 'language'],
    mastersthesis: ['place', 'language'],
    techreport: ['number', 'series', 'place'],
    preprint: ['arxivId', 'version'],
    webpage: ['accessed', 'language'],
    dataset: ['version', 'accessed'],
    software: ['version', 'accessed'],
    standard: ['number', 'edition', 'place'],
    patent: ['number', 'place'],
    misc: ['language', 'accessed'],
  };
</script>

<script lang="ts">
  import { ChevronRight } from 'lucide-svelte';
  import { type Snippet, untrack } from 'svelte';
  import TagInput from './TagInput.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  let {
    draft = $bindable(),
    tags = [],
    details = false,
    showCitekey = false,
    collectionField,
  }: {
    tags?: readonly string[];
    draft: SourceDraft;
    details?: boolean;
    showCitekey?: boolean;
    collectionField?: Snippet;
  } = $props();
  let more = $state(false);
  const populated = untrack(
    () => new Set(Object.keys(draft).filter((key) => draft[key as keyof SourceDraft])),
  );
  const keys = $derived(fieldsByType[draft.type] ?? []);
  let contributors = $derived(
    more ||
      populated.has('editors') ||
      populated.has('translators') ||
      draft.editors ||
      draft.translators,
  );
  const fields = $derived(
    details
      ? [
          ...basic,
          ...extended.filter(
            ({ key }) =>
              more ||
              key === 'date' ||
              key === 'publisher' ||
              keys.includes(key) ||
              populated.has(key) ||
              draft[key],
          ),
        ]
      : basic,
  );
  const numberLabels: Partial<Record<SourceItem['type'], string>> = {
    standard: 'Standard number',
    patent: 'Patent number',
    techreport: 'Report number',
  };
  const venues: Partial<Record<SourceItem['type'], string>> = {
    article: 'Journal',
    magazine: 'Magazine',
    newspaper: 'Newspaper',
    incollection: 'Book title',
    inproceedings: 'Proceedings',
    webpage: 'Website',
    dataset: 'Repository',
    mastersthesis: 'University',
    phdthesis: 'University',
  };
</script>

<div class={['grid grid-cols-1 gap-2 [&_label]:min-w-0', collectionField && 'sm:grid-cols-[3fr_2fr] sm:gap-5']}>
  <div class="grid min-w-0 content-start gap-2">
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Title</span>
      <Input aria-label="Title" bind:value={draft.title} required />
    </label>
    <div class="grid grid-cols-2 gap-2">
      <div class="grid min-w-0 gap-1">
        <span class="text-xs text-muted-foreground">Type</span>
        <Select
          label="Source type"
          bind:value={
            () => draft.type,
            (value) => {
              draft.type = value as SourceDraft['type'];
            }
          }
          options={sourceTypes}
        />
      </div>
      <label class="grid gap-1">
        <span class="text-xs text-muted-foreground">Authors</span>
        <Input bind:value={draft.authorText} placeholder="Smith, Ada; Lee, Alex" />
      </label>
    </div>
    <div class="grid grid-cols-2 gap-2">
      {#if details && contributors}
        <label class="grid gap-1">
          <span class="text-xs text-muted-foreground">Editors</span><Input
            bind:value={draft.editors}
            placeholder="Smith, Ada; Lee, Alex"
          />
        </label>
        <label class="grid gap-1">
          <span class="text-xs text-muted-foreground">Translators</span><Input
            bind:value={draft.translators}
            placeholder="Smith, Ada; Lee, Alex"
          />
        </label>
      {/if}
      {#each fields as field (field.key)}
        <label class="grid gap-1">
          <span class="text-xs text-muted-foreground">
            {field.key === 'number'
              ? (numberLabels[draft.type] ?? field.label)
              : field.key === 'venue'
                ? (venues[draft.type] ?? field.label)
                : field.label}
          </span>
          <Input
            bind:value={
              () => draft[field.key],
              (value) => setSourceField(draft, field.key, value)
            }
            placeholder={field.key === 'date' || field.key === 'accessed' ? 'YYYY-MM-DD' : undefined}
          />
        </label>
      {/each}
    </div>
    {#if details}
      <button
        type="button"
        class="flex w-fit items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        aria-expanded={more}
        onclick={() => (more = !more)}
      >
        <ChevronRight class={more ? 'rotate-90' : ''} size={12} />{more ? 'Fewer fields' : 'More fields'}
      </button>
    {/if}
    {#if showCitekey}
      <label class="grid gap-1">
        <span class="text-xs text-muted-foreground">Citation key</span>
        <Input bind:value={draft.citekey} class="font-mono" required />
      </label>
    {/if}
  </div>
  {#if details}
    <div class={['grid min-w-0 content-start gap-2', collectionField && 'sm:sticky sm:top-0 sm:self-start']}>
      {@render collectionField?.()}
      <label class="grid gap-1">
        <span class="text-xs text-muted-foreground">Tags</span>
        <TagInput {tags} bind:value={draft.tagsText} multiple />
      </label>
      <label class="grid gap-1">
        <span class="text-xs text-muted-foreground">Abstract</span>
        <textarea
          rows={4}
          bind:value={draft.abstract}
          class={['w-full rounded-md border border-input bg-background px-2 py-1 text-sm ziegel-field-focus', collectionField && 'sm:h-49']}></textarea>
      </label>
    </div>
  {/if}
</div>
