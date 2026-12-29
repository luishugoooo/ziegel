<script lang="ts">
  import { onMount } from 'svelte';
  import type { SourceAttachment, SourceHighlight, SourceItem } from '@ziegel/shared';
  import Reader, { type Jump } from './Reader.svelte';
  import { onHostMessage, sendToHost } from './webview-rpc';

  interface PdfState {
    workspaceId: string;
    source: SourceItem;
    attachment: SourceAttachment;
    writable: boolean;
    initialPosition?: { page: number; at: number; fraction?: number };
    user?: { id: string; name?: string };
  }

  let pdfState = $state.raw<PdfState | null>(null);
  let jump = $state.raw<Jump | undefined>(undefined);

  onMount(() => {
    const off = onHostMessage((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'init') {
        pdfState = {
          workspaceId: String(msg.workspaceId ?? ''),
          source: msg.source as SourceItem,
          attachment: msg.attachment as SourceAttachment,
          writable: Boolean(msg.writable),
          initialPosition: msg.initialPosition as PdfState['initialPosition'],
          user: msg.user as PdfState['user'],
        };
        jump = msg.jump as Jump | undefined;
      } else if (msg.type === 'set-source' && pdfState) {
        pdfState = {
          ...pdfState,
          source: msg.source as SourceItem,
          writable: typeof msg.writable === 'boolean' ? msg.writable : pdfState.writable,
        };
      } else if (msg.type === 'jump') {
        jump = msg.jump as Jump | undefined;
      } else if (msg.type === 'pencil-shortcut' && typeof msg.action === 'string') {
        window.dispatchEvent(new CustomEvent('ziegel-pencil', { detail: msg.action }));
      }
    });
    sendToHost({ type: 'ready' });
    return off;
  });
</script>

{#if pdfState}
  {#key pdfState.source.id + pdfState.attachment.sha256}
    <Reader
      workspaceId={pdfState.workspaceId}
      source={pdfState.source}
      attachment={pdfState.attachment}
      writable={pdfState.writable}
      initialPosition={pdfState.initialPosition}
      user={pdfState.user}
      {jump}
      annotate={(h: SourceHighlight) => sendToHost({ type: 'annotate', highlight: h })}
      onPosition={(hash, page, fraction) => sendToHost({ type: 'position', hash, page, fraction })}
      onPageLabels={(hash, labels) => sendToHost({ type: 'page-labels', hash, labels })}
      onHighlight={(highlight, remove) =>
        sendToHost({ type: 'highlight', highlight, remove: Boolean(remove) })}
      onFail={(error) =>
        sendToHost({
          type: 'fail',
          message: error instanceof Error ? error.message : String(error),
        })}
    />
  {/key}
{:else}
  <p style="padding: 16px; color: var(--muted-foreground);">Opening PDF…</p>
{/if}
