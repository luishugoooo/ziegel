<script lang="ts">
  import { formatAuthorName } from '@ziegel/shared';
  import type { ConflictAction, AttachmentConflict } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Dialog from '../ui/Dialog.svelte';

  let { conflict, busy = false, onResolve }: {
    conflict: AttachmentConflict | null;
    busy?: boolean;
    onResolve: (action: ConflictAction) => void;
  } = $props();

  let exact = $derived(conflict?.match.reason === 'Identical attachment content');
  let preprint = $derived(conflict?.match.kind === 'preprint-upgrade');
  let title = $derived(exact ? 'Already in workspace' : preprint ? 'Update preprint?' : 'Possible duplicate');
</script>

{#if conflict}
  {const source = $derived(conflict.existingSource)}
  {const byline = $derived([
    source.authors.map(formatAuthorName).join(', '),
    source.year,
    source.venue,
  ].filter(Boolean).join(' · '))}
  <Dialog bind:open={() => Boolean(conflict), (open) => { if (!open && !busy) onResolve('skip'); }} {title} {busy} class="max-w-lg">
    <div class="grid gap-2 wrap-break-word">
      <p class="text-xs text-muted-foreground">{conflict.path.split(/[\\/]/).at(-1)} · {conflict.match.reason}</p>
      <div>
        <p class="font-medium">{source.title}</p>
        {#if byline}<p class="text-xs text-muted-foreground">{byline}</p>{/if}
      </div>
    </div>
    <div class="flex flex-wrap items-center justify-end gap-2">
      <Button variant="ghost" class="mr-auto" disabled={busy} onclick={() => onResolve('skip')}>Skip</Button>
      <Button variant="outline" disabled={busy} onclick={() => onResolve('separate')}>Import separately</Button>
      <Button variant={exact ? 'default' : 'outline'} disabled={busy} onclick={() => onResolve('open')}>Open existing</Button>
      {#if !exact}
        <Button variant={preprint || !source.attachments.length ? 'default' : 'outline'} disabled={busy} onclick={() => onResolve('upgrade')}>
          {preprint ? 'Upgrade preprint' : source.attachments.length ? 'Add attachment' : 'Attach file…'}
        </Button>
      {/if}
    </div>
  </Dialog>
{/if}
