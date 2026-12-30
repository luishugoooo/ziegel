<script module lang="ts">
  import type { NoscoFigure, NoscoTable } from '@ziegel/shared';

  export type Visual = { kind: 'Figure'; item: NoscoFigure } | { kind: 'Table'; item: NoscoTable };

  export function visualLabel({ kind, item }: Visual) {
    return item.label ? (/^\D/u.test(item.label) ? item.label : `${kind} ${item.label}`) : item.header || kind;
  }

</script>

<script lang="ts">
  import { modals } from '../../lib/stores/modals.svelte';
  import { formatTableAsMarkdown, formatTableAsTypst, type NoscoBBox, type NoscoBibItem, type NoscoFootnote, type SemanticPdfIndex, type SourceAttachment, type SourceItem } from '@ziegel/shared';
  import { ArrowUpRight, Copy, NotebookText } from 'lucide-svelte';
  import type { PDFPageProxy } from 'pdfjs-dist';
  import type { ReaderMode } from '../reader/ReaderShell.svelte';
  import { clampOverlay, type ReaderAnchor } from '../reader/highlights.svelte';
  import PdfCitationCard from './PdfCitationCard.svelte';
  import type { PdfReferences } from './pdf-references.svelte';
  import { type CalloutTarget, renderBBoxCropToPng, resolveBibItems, resolveFigureOrTable, resolveFootnote } from '@ziegel/shared/semantic-overlay';

  const action = 'flex items-center gap-1 rounded-sm px-1.5 py-1 text-xs hover:bg-accent disabled:opacity-40';
  const tableAction = 'flex items-center gap-1 rounded-sm bg-muted px-2 py-1 text-2xs font-medium hover:bg-accent';
  type Crop = Awaited<ReturnType<typeof renderBBoxCropToPng>>;
  type Peek = { anchor: ReaderAnchor } & ({ bibs: NoscoBibItem[] } | { visual: Visual } | { footnote: NoscoFootnote });
  let { source, attachment, index, mode, width, height, loadPage, references, openSource, onOpenSourceReader,
    onOpenSourceInspector, onNotify, onJump, labelForPage, onShow }: {
    source: SourceItem;
    attachment: SourceAttachment;
    index?: SemanticPdfIndex | null;
    mode: ReaderMode;
    width: number;
    height: number;
    loadPage: (page: number) => Promise<PDFPageProxy | undefined>;
    references: PdfReferences;
    openSource: (source: SourceItem) => void;
    onOpenSourceReader?: (id: string) => void;
    onOpenSourceInspector: (id: string) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
    onJump: (bbox: NoscoBBox) => void;
    labelForPage: (page: number) => string;
    onShow: () => void;
  } = $props();

  let peek = $state.raw<Peek>();
  let peekElement = $state<HTMLDivElement>();
  let peekWidth = $state(0);
  let peekHeight = $state(0);
  let peekTimer: ReturnType<typeof setTimeout> | undefined;
  let peekBusy = $state(false);

  const crop = $derived.by(() => {
    if (!peek || !('visual' in peek)) return;
    const { item, kind } = peek.visual;
    const bbox = item.bboxes?.[0];
    if (!bbox) return;
    const renderMode = mode;
    const key = `${index?.sha256}:${kind}:${item.id ?? item.label}:${bbox.page}:${bbox.x}:${bbox.y}:${bbox.width}:${bbox.height}`;
    return loadPage(bbox.page).then((page) => {
      if (!page) throw new Error('Page unavailable');
      return renderBBoxCropToPng(page, bbox, renderMode, 2, key);
    });
  });

  $effect(() => () => clearTimeout(peekTimer));

  function cancelClose() {
    clearTimeout(peekTimer);
  }

  export function close() {
    cancelClose();
    peek = undefined;
  }

  export function isOpen() {
    return Boolean(peek);
  }

  export function scheduleClose() {
    cancelClose();
    peekTimer = setTimeout(close, 180);
  }

  function show(next: Peek) {
    cancelClose();
    onShow();
    peek = next;
  }

  export function showVisual(visual: Visual, anchor: ReaderAnchor) {
    show({ visual, anchor });
  }

  export function showCallout(target: CalloutTarget, anchor: ReaderAnchor) {
    const doc = index?.document;
    if (!doc) return;
    const bibs = resolveBibItems(target.callout, doc);
    if (bibs.length) {
      show({ bibs, anchor });
      return;
    }
    const visual = resolveFigureOrTable(target.callout, doc);
    if (visual) {
      showVisual(visual, anchor);
      return;
    }
    const footnote = resolveFootnote(target.callout, doc);
    if (footnote) show({ footnote, anchor });
  }

  function closeOutside(event: PointerEvent) {
    if (event.target instanceof Node && !peekElement?.contains(event.target)) close();
  }

  async function writeClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      close();
    } catch {
      onNotify?.('Could not copy to the clipboard.', 'error');
    }
  }

  async function captureVisual(visual: Visual, image: Crop, clip: boolean) {
    const bbox = visual.item.bboxes?.[0];
    if (!bbox || peekBusy) return;
    peekBusy = true;
    try {
      const png = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
      if (clip) {
        modals.noteDestination = {kind:'figure', sourceId:source.id, attachmentSha256:attachment.sha256, png, page:bbox.page, label:visualLabel(visual), caption:visual.item.caption ?? undefined};
        close();
        return;
      }
      const blob = new Blob([png], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      onNotify?.('Copied image', 'success');
    } catch {
      onNotify?.('Could not copy the image.', 'error');
    } finally {
      peekBusy = false;
    }
  }

</script>

<svelte:window onpointerdown={closeOutside} />

{#if peek}
  <div
    role="group"
    aria-label={'bibs' in peek ? 'Citation' : 'footnote' in peek ? `Note ${peek.footnote.label ?? ''}`.trim() : visualLabel(peek.visual)}
    class="absolute z-40 w-80 overflow-auto rounded-lg border bg-popover p-2.5 shadow-popover"
    bind:this={peekElement}
    bind:offsetWidth={peekWidth}
    bind:offsetHeight={peekHeight}
    style:max-width="{Math.max(0, width - 16)}px"
    style:max-height="{Math.max(0, height - 16)}px"
    style:left="{clampOverlay(peek.anchor.left, width, peekWidth)}px"
    style:top="{clampOverlay(
      peek.anchor.bottom + 6 + peekHeight <= height - 8 ? peek.anchor.bottom + 6 : peek.anchor.top - peekHeight - 6,
      height, peekHeight
    )}px"
    onpointerenter={cancelClose}
    onpointerleave={scheduleClose}
  >
    {#if 'bibs' in peek}
      {#if peek.bibs.length === 1}
        <PdfCitationCard bib={peek.bibs[0]} {references} {openSource} {onOpenSourceReader} {onOpenSourceInspector} onClose={close} />
      {:else}
        <div class="divide-y">
          {#each peek.bibs as bib}
            <div class="py-2 first:pt-0 last:pb-0"><PdfCitationCard {bib} {references} {openSource} {onOpenSourceReader} {onOpenSourceInspector} onClose={close} /></div>
          {/each}
        </div>
      {/if}
    {:else if 'footnote' in peek}
      {#if peek.footnote.label}<p class="text-xs font-medium text-muted-foreground">Note {peek.footnote.label}</p>{/if}
      {#if peek.footnote.text}<p class="mt-0.5 text-xs">{peek.footnote.text}</p>{/if}
    {:else}
      {const visual = $derived(peek.visual)}
      <p class="text-sm font-semibold">{visualLabel(visual)}</p>
      {#if visual.item.caption}<p class="mt-1 text-xs text-muted-foreground">{visual.item.caption}</p>{/if}
      {#if crop}
        {#await crop}
          <p class="py-2 text-xs text-muted-foreground" role="status">Loading preview…</p>
        {:then image}
          <img class="mt-2 max-h-60 max-w-full rounded-sm border border-border/40 object-contain" src={image.dataUrl} alt={visualLabel(visual)} />
          {@render visualActions(visual, image)}
        {:catch}
          <p class="py-2 text-xs text-muted-foreground">Preview unavailable.</p>
          {@render visualActions(visual)}
        {/await}
      {:else}
        {@render visualActions(visual)}
      {/if}
    {/if}
  </div>
{/if}

{#snippet visualActions(visual: Visual, image?: Crop)}
  {const bbox = $derived(visual.item.bboxes?.[0])}
  {const table = $derived(visual.kind === 'Table' && visual.item.rows?.length ? visual.item : undefined)}
  {#if bbox || image || table}
    <div class="mt-2 grid gap-1 border-t pt-1.5">
      {#if bbox || image}
        <div class="-mx-1.5 flex flex-wrap items-center gap-1">
          {#if bbox}
            <button type="button" class={action} title="Jump to p. {labelForPage(bbox.page)}"
              aria-label="Jump to p. {labelForPage(bbox.page)}" onclick={() => onJump(bbox)}>
              <ArrowUpRight size={12} strokeWidth={1.75} />p. {labelForPage(bbox.page)}
            </button>
          {/if}
          {#if image}
            <button type="button" class={action} disabled={peekBusy} onclick={() => captureVisual(visual, image, false)}>
              <Copy size={12} strokeWidth={1.75} />Copy image
            </button>
            <button type="button" class={action} disabled={peekBusy} onclick={() => captureVisual(visual, image, true)}>
              <NotebookText size={12} strokeWidth={1.75} />Add to note…
            </button>
          {/if}
        </div>
      {/if}
      {#if table}
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" class={tableAction} onclick={() => writeClipboard(formatTableAsMarkdown(table))}>
            <Copy size={11} strokeWidth={1.75} />Copy Markdown
          </button>
          <button type="button" class={tableAction} onclick={() => writeClipboard(formatTableAsTypst(table))}>
            <Copy size={11} strokeWidth={1.75} />Copy Typst
          </button>
        </div>
      {/if}
    </div>
  {/if}
{/snippet}
