<script lang="ts" module>
  import type { SourceAuthor, SourceItem } from '@maple/shared';
  import { authorName } from '../../lib/sources';
  import type { SourceInput } from '../../../../shared/ipc';

  const basic = [
    { key: 'year', label: 'Year' }, { key: 'venue', label: 'Venue' },
    { key: 'doi', label: 'DOI' }, { key: 'url', label: 'URL' },
  ] as const;
  const extended = [
    { key: 'volume', label: 'Volume' }, { key: 'issue', label: 'Issue' },
    { key: 'pages', label: 'Pages' }, { key: 'publisher', label: 'Publisher' },
    { key: 'arxivId', label: 'arXiv' }, { key: 'isbn', label: 'ISBN' },
  ] as const;

  export function sourceDraft(source?: Partial<SourceItem>) {
    return {
      title: source?.title ?? '',
      type: source?.type ?? 'misc',
      authorText: (source?.authors ?? []).map(authorName).join('; '),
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

  function parseAuthors(value: string): SourceAuthor[] {
    return value.split(';').map((name) => name.trim()).filter(Boolean).map((name) => {
      const comma = name.indexOf(',');
      if (comma === -1) {
        const space = name.lastIndexOf(' ');
        return space === -1 ? { last: name } : { last: name.slice(space + 1), first: name.slice(0, space) };
      }
      const last = name.slice(0, comma).trim();
      const first = name.slice(comma + 1).trim();
      return first ? { last, first } : { last };
    });
  }

  function parseTags(value: string): string[] {
    return [...new Set(value.split(',').map((tag) => tag.trim()).filter(Boolean))];
  }

  export function sourceInput(draft: SourceDraft, original?: Partial<SourceItem>): SourceInput {
    const authors = original && draft.authorText === sourceDraft(original).authorText
      ? original.authors ?? [] : parseAuthors(draft.authorText);
    const tags = original && draft.tagsText === sourceDraft(original).tagsText
      ? original.tags ?? [] : parseTags(draft.tagsText);
    const fields = Object.fromEntries([...basic, ...extended, { key: 'abstract' as const }].map(({ key }) => [key, draft[key].trim() || undefined]));
    return { ...fields, title: draft.title.trim(), type: draft.type, authors, tags };
  }
</script>

<script lang="ts">
  import { sourceTypes } from '../../lib/sources';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  let { draft = $bindable(), details = false, showCitekey = false }: { draft: SourceDraft; details?: boolean; showCitekey?: boolean } = $props();

</script>

<div class="grid gap-2">
  <label class="grid gap-1">
    <span class="text-xs text-muted-foreground">Title</span>
    <Input aria-label="Title" bind:value={draft.title} required />
  </label>
  <div class="grid grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)] gap-2">
    <div class="grid gap-1">
      <span class="text-xs text-muted-foreground">Type</span>
      <Select label="Source type" bind:value={() => draft.type, (value) => { draft.type = value as SourceDraft['type']; }} options={sourceTypes} />
    </div>
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Authors</span>
      <Input bind:value={draft.authorText} placeholder="Smith, Ada; Lee, Alex" />
    </label>
  </div>
  <div class="grid grid-cols-2 gap-2">
    {#each (details ? [...basic, ...extended] : basic) as field (field.key)}
      <label class="grid gap-1">
        <span class="text-xs text-muted-foreground">{field.label}</span>
        <Input bind:value={draft[field.key]} />
      </label>
    {/each}
  </div>
  {#if showCitekey}
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Citation key</span>
      <Input bind:value={draft.citekey} class="font-mono" required />
    </label>
  {/if}
  {#if details}
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Tags</span>
      <Input bind:value={draft.tagsText} placeholder="Separate tags with commas" />
    </label>
    <label class="grid gap-1">
      <span class="text-xs text-muted-foreground">Abstract</span>
      <textarea rows={4} bind:value={draft.abstract} class="w-full rounded-md border border-input bg-background px-2 py-1 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"></textarea>
    </label>
  {/if}
</div>
