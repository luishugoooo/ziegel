<script lang="ts">
  import { sourceAttachment, sourceOpenUrl } from '@ziegel/shared';
  import { untrack, type ComponentProps } from 'svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import type { ReaderJumpLocation } from '../../lib/stores/workbench.svelte';
  import PdfReader from '../pdf/PdfReader.svelte';
  import Button from '../ui/Button.svelte';
  import DomReader from './DomReader.svelte';

  let {
    instanceId,
    attachmentSha256,
    onShortcut,
    ...props
  }: Omit<ComponentProps<typeof PdfReader>, 'attachment'> & {
    instanceId: string;
    attachmentSha256?: string;
    onShortcut?: (event: KeyboardEvent) => void;
  } = $props();
  let source = $derived(props.source);
  let attachment = $derived(sourceAttachment(source, attachmentSha256));
  let attaching = $state(false);
  let fetching = $derived(workbench.sources.pdfFetchStatus[source.id]?.status === 'fetching');
  let reader = $state<{ openFind: () => boolean; jump: (target: ReaderJumpLocation) => void }>();

  export function openFind() {
    return reader?.openFind() ?? false;
  }

  async function attach() {
    attaching = true;
    try {
      await workbench.workspace.run(() => window.ziegel.sources.attachFile(source.id));
    } finally {
      attaching = false;
    }
  }

  $effect(() => {
    const mounted = reader;
    if (attachment && !mounted) return;
    return untrack(() => workbench.layout.registerTabHandle(instanceId, {
      openFind,
      jump(target) {
        if (target.kind !== 'reader') return;
        if (mounted) mounted.jump(target.location);
        else if (target.location.highlightId)
          workbench.workspace.notify('Original attachment changed; highlight location unavailable', 'info');
      },
    }));
  });
</script>

{#if attachment?.kind === 'pdf'}
  {#key attachment.sha256}
    <PdfReader bind:this={reader} {attachment} {...props} />
  {/key}
{:else if attachment}
  {#key attachment.sha256}
    <DomReader
      bind:this={reader}
      {source}
      {attachment}
      onOpenSourceInspector={props.onOpenSourceInspector}
      {onShortcut}
    />
  {/key}
{:else}
  <div class="grid h-full place-content-center justify-items-center gap-2 p-4 text-center text-sm text-muted-foreground">
    <p>{fetching ? 'Looking for an open-access PDF…' : 'No attachment'}</p>
    <div class="flex flex-wrap justify-center gap-1.5">
      <Button size="sm" title="PDF, EPUB, or HTML" disabled={attaching} onclick={attach}>Attach file…</Button>
      <Button size="sm" variant="outline" disabled={fetching || attaching} onclick={() => void workbench.sources.findPdf(source.id)}>Find PDF</Button>
      {#if sourceOpenUrl(source)}
        <Button size="sm" variant="outline" onclick={() => void workbench.sources.openSourceInBrowser(source.id)}>Open in browser</Button>
      {/if}
      <Button size="sm" variant="outline" onclick={() => props.onOpenSourceInspector(source.id)}>Edit metadata</Button>
    </div>
  </div>
{/if}
