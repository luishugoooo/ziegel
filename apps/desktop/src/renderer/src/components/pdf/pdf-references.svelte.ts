import {
  formatAuthorName,
  indexCitationSources,
  matchBibItemToIndexedSources,
  type NoscoBibItem,
  type SourceItem,
} from '@ziegel/shared';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';

export function paperDetails(paper: Partial<SourceItem>) {
  return [
    paper.authors?.map(formatAuthorName).join(', '),
    paper.year,
    paper.venue,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function createPdfReferences(options: {
  source: () => SourceItem;
  sources: () => SourceItem[];
  addSource: () =>
    | ((bib: NoscoBibItem) => Promise<SourceItem | null>)
    | undefined;
  notify: (message: string) => void;
}) {
  const imported = new SvelteMap<NoscoBibItem, SourceItem>();
  const importing = new SvelteSet<NoscoBibItem>();
  const sourceIndex = $derived(indexCitationSources(options.sources()));
  const sourcesById = $derived(
    new Map(options.sources().map((source) => [source.id, source])),
  );

  return {
    get canAdd() {
      return Boolean(options.addSource());
    },
    isAdding: (bib: NoscoBibItem) => importing.has(bib),
    match(bib: NoscoBibItem) {
      const added = imported.get(bib);
      return added
        ? (sourcesById.get(added.id) ?? added)
        : matchBibItemToIndexedSources(bib, sourceIndex);
    },
    async add(bib: NoscoBibItem) {
      const addSource = options.addSource();
      if (!addSource || importing.has(bib)) return;
      const id = options.source().id;
      importing.add(bib);
      try {
        const added = await addSource(bib);
        if (added && options.source().id === id) imported.set(bib, added);
      } catch {
        options.notify('Could not add the reference.');
      } finally {
        importing.delete(bib);
      }
    },
  };
}

export type PdfReferences = ReturnType<typeof createPdfReferences>;
