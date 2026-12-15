<script lang="ts">
  import { modals } from '../../lib/stores/modals.svelte';
  import { errorMessage } from '../../lib/stores/project.svelte';
  import Button from '@ziegel/ui/Button.svelte';
  import Checkbox from '@ziegel/ui/Checkbox.svelte';
  import Dialog from '@ziegel/ui/Dialog.svelte';
  import Input from '@ziegel/ui/Input.svelte';

  let request = $derived(modals.request);
  let name = $state('');
  let sync = $state(true);
  let error = $state('');
  let busy = $state(false);
  let warning = $derived(request?.warning?.());

  $effect(() => {
    name = request?.initial ?? '';
    sync = true;
    error = '';
    busy = false;
  });

  async function submit(custom = false) {
    const target = request;
    if (!target || busy || (target.label && !name.trim())) return;
    busy = true;
    error = '';
    try {
      const action = custom ? target.custom : target.action;
      if (await action?.(name.trim(), sync) && modals.request === target) modals.request = undefined;
    } catch (reason) {
      if (modals.request === target) error = errorMessage(reason);
    } finally {
      if (modals.request === target) busy = false;
    }
  }
</script>

<Dialog bind:open={() => Boolean(request), (open) => { if (!open) modals.request = undefined; }} title={request?.title ?? ''} {busy}>
  {#if request}
    <form class="grid gap-3" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
      {#if request.message}<p class="break-words">{request.message()}</p>{/if}
      {#if request.label}
        <Input aria-label={request.label} placeholder={request.label} bind:value={name} required disabled={busy} />
      {/if}
      {#if request.sync}
        <Checkbox label="Sync project" bind:checked={sync} disabled={busy} />
      {/if}
      {#if warning}<p role="alert" class="text-xs text-destructive">{warning}</p>{/if}
      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
      <div class="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onclick={() => { modals.request = undefined; }}>Cancel</Button>
        {#if request.custom}
          <Button type="button" variant="outline" disabled={busy || !name.trim()} onclick={() => void submit(true)}>Choose custom folder…</Button>
        {/if}
        <Button type="submit" variant={request.destructive ? 'destructive' : 'default'} disabled={busy || Boolean(request.label && !name.trim())}>{request.actionLabel}</Button>
      </div>
    </form>
  {/if}
</Dialog>
