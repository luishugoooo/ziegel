<script lang="ts" module>
  import { parseSourceAuthor, type SourceItem } from '@ziegel/shared';
  import { formatAuthorName } from '@ziegel/shared';
  import { sourceTypeLabels } from '@ziegel/shared';
  const sourceTypes = Object.entries(sourceTypeLabels).map(([value, label]) => ({ value, label }));

  const basic = [
    { key: 'year', label: 'Year' },
    { key: 'venue', label: 'Venue' },
    { key: 'doi', label: 'DOI' },
    { key: 'url', label: 'URL' },
  ] as const;
  const extended = [
    { key: 'date', label: 'Publication date' },
    { key: 'accessed', label: 'Access date' },
    { key: 'edition', label: 'Edition' },
    { key: 'place', label: 'Place' },
    { key: 'series', label: 'Series' },
    { key: 'language', label: 'Language' },
    { key: 'issn', label: 'ISSN' },
    { key: 'number', label: 'Number' },
    { key: 'version', label: 'Version' },
    { key: 'volume', label: 'Volume' },
    { key: 'issue', label: 'Issue' },
    { key: 'pages', label: 'Pages' },
    { key: 'publisher', label: 'Publisher' },
    { key: 'arxivId', label: 'arXiv' },
    { key: 'isbn', label: 'ISBN' },
  ] as const;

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

  export function sourceDraft(source?: Partial<SourceItem>) {
    return {
      title: source?.title ?? '',
      type: source?.type ?? 'misc',
      editors: (source?.editors ?? []).map(formatAuthorName).join('; '),
      translators: (source?.translators ?? []).map(formatAuthorName).join('; '),
      date: source?.date ?? '',
      accessed: source?.accessed ?? '',
      edition: source?.edition ?? '',
      place: source?.place ?? '',
      series: source?.series ?? '',
      language: source?.language ?? '',
      issn: source?.issn ?? '',
      number: source?.number ?? '',
      version: source?.version ?? '',
      authorText: (source?.authors ?? []).map(formatAuthorName).join('; '),
      year: source?.year ?? '',
      venue: source?.venue ?? '',
      doi: source?.doi ?? '',
      url: source?.url ?? '',
      volume: source?.volume ?? '',
      issue: source?.issue ?? '',
      pages: source?.pages ?? '',
      publisher: source?.publisher ?? '',
      arxivId: source?.arxivId ?? '',
      isbn: source?.isbn ?? '',
      abstract: source?.abstract ?? '',
      tagsText: (source?.tags ?? []).join(', '),
      citekey: source?.citekey ?? '',
    };
  }

  export type SourceDraft = ReturnType<typeof sourceDraft>;

  function parseTags(value: string): string[] {
    return [
      ...new Set(
        value
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ];
  }

  export function sourceInput(draft: SourceDraft, original?: Partial<SourceItem>) {
    const authors =
      original && draft.authorText === sourceDraft(original).authorText
        ? (original.authors ?? [])
        : draft.authorText
            .split(';')
            .map(parseSourceAuthor)
            .filter((author) => author !== undefined);
    const tags =
      original && draft.tagsText === sourceDraft(original).tagsText
        ? (original.tags ?? [])
        : parseTags(draft.tagsText);
    const fields = Object.fromEntries(
      [...basic, ...extended, { key: 'abstract' as const }].map(({ key }) => [
        key,
        draft[key].trim() || undefined,
      ]),
    );
    function people(key: 'editors' | 'translators') {
      if (original && draft[key] === sourceDraft(original)[key]) return original[key];
      const values = draft[key]
        .split(';')
        .map(parseSourceAuthor)
        .filter((a) => a !== undefined);
      return values.length ? values : undefined;
    }
    const year = draft.year.trim() || draft.date.match(/^\d{4}/)?.[0];
    return {
      ...fields,
      year,
      title: draft.title.trim(),
      type: draft.type,
      authors,
      editors: people('editors'),
      translators: people('translators'),
      tags,
    };
  }
</script>

<script lang="ts">
  import { ChevronRight } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import TagInput from './TagInput.svelte';
  import Input from './Input.svelte';
  import Select from './Select.svelte';
  let {
    draft = $bindable(),
    compact = false,
    tags = [],
    details = false,
    showCitekey = false,
  }: { compact?: boolean; tags?: readonly string[]; draft: SourceDraft; details?: boolean; showCitekey?: boolean } = $props();
  let more = $state(false);
  const populated = untrack(
    () => new Set(Object.keys(draft).filter((key) => draft[key as keyof SourceDraft])),
  );
  const keys = $derived(fieldsByType[draft.type] ?? []);
  let contributors = $derived(
    more ||
      keys.includes('editors') ||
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

<div class="grid grid-cols-1 gap-2 [&_label]:min-w-0">
  <label class="grid gap-1">
    <span class="text-xs text-muted-foreground">Title</span>
    <Input aria-label="Title" bind:value={draft.title} required />
  </label>
  {#if compact}
    <label>Authors, separated by semicolons<Input bind:value={draft.authorText} /></label>
    <label>Year<Input bind:value={draft.year} /></label>
  {:else}
  <div class="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-2">
    <div class="grid gap-1">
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
            (value) => {
              draft[field.key] = value;
              if (field.key === 'date' && /^\d{4}/.test(value)) draft.year = value.slice(0, 4);
              if (field.key === 'year' && /^\d{4}$/.test(value) && draft.date)
                draft.date = draft.date.replace(/^\d{4}/, value);
            }
          }
          placeholder={field.key === 'date' || field.key === 'accessed' ? 'YYYY-MM-DD' : undefined}
        />
      </label>
    {/each}
  </div>
  {#if details}
    <button
      type="button"
      class="flex w-fit items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground"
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
  {#if details}
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Tags</span>
      <TagInput {tags} bind:value={draft.tagsText} multiple />
    </label>
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Abstract</span>
      <textarea
        rows={4}
        bind:value={draft.abstract}
        class="w-full rounded-md border border-input bg-background px-2 py-1 ziegel-field-focus"></textarea>
    </label>
  {/if}
  {/if}
</div>
