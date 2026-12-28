<script lang="ts">
  import { attachmentLabel, noscoBibItemToSourceFields, type NoscoBibItem, type SourceItem } from '@ziegel/shared';
  import { ArrowUpRight, LoaderCircle } from 'lucide-svelte';
  import { readerButton as paneButton, readerIcon as icon } from '../reader/ReaderShell.svelte';
  import { paperDetails, type PdfReferences } from './pdf-references.svelte';

  let { bib, references, openSource, onOpenSourceReader, onOpenSourceInspector, onClose }: {
    bib: NoscoBibItem;
    references: PdfReferences;
    openSource: (source: SourceItem) => void;
    onOpenSourceReader?: (id: string) => void;
    onOpenSourceInspector: (id: string) => void;
    onClose: () => void;
  } = $props();
  const paper = $derived(noscoBibItemToSourceFields(bib, bib.raw_citation || bib.label || 'Reference'));
  const matched = $derived(references.match(bib));
</script>

<p class="line-clamp-2 text-sm font-semibold" title={paper.title}>{paper.title}</p>
{#if paperDetails(paper)}<p class="mt-0.5 text-xs text-muted-foreground">{paperDetails(paper)}</p>{/if}
{#if bib.raw_citation && (!bib.title || !paperDetails(paper))}<p class="mt-1 text-xs text-muted-foreground">{bib.raw_citation}</p>{/if}
<div class="mt-1 flex flex-wrap items-center gap-2">
  {#if paper.doi}
    {const doi = $derived(paper.doi)}
    <button type="button" class="text-xs text-ziegel-link hover:underline" title={paper.doi} onclick={() => window.ziegel.shell.openExternal(`https://doi.org/${encodeURI(doi)}`)}>DOI <span aria-hidden="true">↗</span></button>
  {/if}
  {#if paper.arxivId}
    <button type="button" class="text-xs text-ziegel-link hover:underline" onclick={() => window.ziegel.shell.openExternal(`https://arxiv.org/abs/${paper.arxivId}`)}>arXiv <span aria-hidden="true">↗</span></button>
  {/if}
  {#if matched}
    {const primary = $derived(matched.attachments[0])}
    <span class="ml-auto text-2xs text-muted-foreground">In workspace</span>
    <button type="button" class="{paneButton} bg-muted font-medium" onclick={() => openSource(matched)}>{primary && onOpenSourceReader ? `Open ${attachmentLabel(primary.kind)}` : 'Open source'}</button>
    {#if primary?.path && onOpenSourceReader}
      <button type="button" class={icon} title="Inspect" aria-label="Inspect" onclick={() => { onOpenSourceInspector(matched.id); onClose(); }}><ArrowUpRight size={14} /></button>
    {/if}
  {:else if references.canAdd}
    <button type="button" class="{paneButton} ml-auto flex items-center gap-1 bg-muted font-medium" disabled={references.isAdding(bib)} onclick={() => references.add(bib)}>
      {#if references.isAdding(bib)}<LoaderCircle size={12} class="animate-spin" />{/if}
      Add to workspace
    </button>
  {/if}
</div>
