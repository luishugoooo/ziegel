<script lang="ts">
  import { sourceOpenUrl } from '@ziegel/shared';
  import type { ComponentProps } from 'svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import PdfReader from '../pdf/PdfReader.svelte';
  import Button from '../ui/Button.svelte';
  import DomReader from './DomReader.svelte';

  let {
    onShortcut,
    ...props
  }: ComponentProps<typeof PdfReader> & {
    onShortcut?: (event: KeyboardEvent) => void;
  } = $props();
  let source = $derived(props.source);
  let attachment = $derived(source.attachment);
  let attaching = $state(false);
  let fetching = $derived(workbench.pdfFetchStatus[source.id]?.status === 'fetching');
  let reader = $state<{ openFind: () => boolean }>();

  export function openFind() {
    return reader?.openFind() ?? false;
  }

  async function attach() {
    attaching = true;
    try {
      await workbench.run(() => window.ziegel.sources.attachFile(source.id));
    } finally {
      attaching = false;
    }
  }

  $effect(() => {
    if (attachment || !props.jumpTarget) return;
    if (props.jumpTarget.highlightId) workbench.notify('Original attachment changed; highlight location unavailable', 'info');
    props.onConsumeJumpTarget?.(props.jumpTarget.nonce);
  });
</script>

{#if attachment?.kind === 'pdf'}
  {#key attachment.sha256}
    <PdfReader bind:this={reader} {...props} />
  {/key}
{:else if attachment}
  {#key attachment.sha256}
    <DomReader
      bind:this={reader}
      {source}
      jumpTarget={props.jumpTarget}
      onConsumeJumpTarget={props.onConsumeJumpTarget}
      linkedNoteOpen={props.linkedNoteOpen}
      onOpenLinkedNote={props.onOpenLinkedNote}
      onOpenSourceInspector={props.onOpenSourceInspector}
      {onShortcut}
    />
  {/key}
{:else}
  <div class="grid h-full place-content-center justify-items-center gap-2 p-4 text-center text-sm text-muted-foreground">
    <p>{fetching ? 'Looking for an open-access PDF…' : 'No attachment'}</p>
    <div class="flex flex-wrap justify-center gap-1.5">
      <Button size="sm" title="PDF, EPUB, or HTML" disabled={attaching} onclick={attach}>Attach file…</Button>
      <Button size="sm" variant="outline" disabled={fetching || attaching} onclick={() => void workbench.findPdf(source.id)}>Find PDF</Button>
      {#if sourceOpenUrl(source)}
        <Button size="sm" variant="outline" onclick={() => void workbench.openSourceInBrowser(source.id)}>Open in browser</Button>
      {/if}
      <Button size="sm" variant="outline" onclick={() => props.onOpenSourceInspector(source.id)}>Edit metadata</Button>
    </div>
  </div>
{/if}
