<script lang="ts">
  import { onMount } from 'svelte';
  import type { NoscoBibItem, SourceAttachment, SourceHighlight, SourceItem } from '@ziegel/shared';
  import Reader, { type Jump } from './Reader.svelte';
  import type { WorkspaceReferenceMatch } from '../src/workspace/referenceMatch';
  import { callHostRpc, onHostMessage, sendToHost } from './webview-rpc';

  type InitialPosition = { page: number; at: number; fraction?: number };
  type User = { id: string; name?: string };

  // Keep independent fine-grained signals so `set-source` updates ONLY `source`
  // (and `writable`), never invalidating `workspaceId` or `attachment` props.
  let workspaceId = $state.raw('');
  let source = $state.raw<SourceItem | null>(null);
  let attachment = $state.raw<SourceAttachment | null>(null);
  let indexBlob = $state.raw<string>();
  let writable = $state.raw(false);
  let initialPosition = $state.raw<InitialPosition | undefined>(undefined);
  let user = $state.raw<User | undefined>(undefined);
  let jump = $state.raw<Jump | undefined>(undefined);

  function handleAnnotate(highlight: SourceHighlight) {
    sendToHost({ type: 'annotate', highlight });
  }
  function handlePosition(hash: string, page: number, fraction?: number) {
    sendToHost({ type: 'position', hash, page, fraction });
  }
  function handlePageLabels(hash: string, labels: string[] | null) {
    sendToHost({ type: 'page-labels', hash, labels });
  }
  function handleHighlight(highlight: SourceHighlight, remove?: boolean) {
    sendToHost({ type: 'highlight', highlight, remove: Boolean(remove) });
  }
  function handleOpenSource(sourceId: string) {
    sendToHost({ type: 'open-source', sourceId });
  }
  function handleOpenExternal(url: string) {
    sendToHost({ type: 'open-external', url });
  }
  function handleMatchReferences(
    candidates: NoscoBibItem[],
  ): Promise<(WorkspaceReferenceMatch | null)[]> {
    return callHostRpc<(WorkspaceReferenceMatch | null)[]>(
      'matchReferences',
      undefined,
      candidates,
    );
  }
  function handleFail(error: unknown) {
    sendToHost({
      type: 'fail',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  onMount(() => {
    const off = onHostMessage((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'init') {
        workspaceId = String(msg.workspaceId ?? '');
        source = msg.source as SourceItem;
        indexBlob = typeof msg.indexBlob === 'string' ? msg.indexBlob : undefined;
        attachment = msg.attachment as SourceAttachment;
        writable = Boolean(msg.writable);
        initialPosition = msg.initialPosition as InitialPosition | undefined;
        user = msg.user as User | undefined;
        jump = msg.jump as Jump | undefined;
      } else if (msg.type === 'set-source' && source) {
        source = msg.source as SourceItem;
        indexBlob = typeof msg.indexBlob === 'string' ? msg.indexBlob : undefined;
        if (typeof msg.writable === 'boolean') writable = msg.writable;
      } else if (msg.type === 'jump') {
        jump = msg.jump as Jump | undefined;
      } else if (msg.type === 'pencil-shortcut' && typeof msg.action === 'string') {
        window.dispatchEvent(new CustomEvent('ziegel-pencil', { detail: msg.action }));
      } else if (msg.type === 'highlight-failed' && typeof msg.id === 'string') {
        window.dispatchEvent(
          new CustomEvent('ziegel-highlight-failed', {
            detail: { id: msg.id, remove: Boolean(msg.remove) },
          }),
        );
      }
    });
    sendToHost({ type: 'ready' });
    return off;
  });
</script>

{#if source && attachment}
  {#key source.id + attachment.sha256}
    <Reader
      {workspaceId}
      {source}
      {attachment}
      {indexBlob}
      {writable}
      {initialPosition}
      {user}
      {jump}
      annotate={handleAnnotate}
      onPosition={handlePosition}
      onPageLabels={handlePageLabels}
      onHighlight={handleHighlight}
      onOpenSource={handleOpenSource}
      onOpenExternal={handleOpenExternal}
      onMatchReferences={handleMatchReferences}
      onFail={handleFail}
    />
  {/key}
{:else}
  <p style="padding: 16px; color: var(--muted-foreground);">Opening PDF…</p>
{/if}
