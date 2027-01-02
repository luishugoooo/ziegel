<script lang="ts">
  import { onMount } from 'svelte';

  import { statusLabel, syncStore } from '../../lib/stores/sync.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import BillingActionBar from './BillingActionBar.svelte';
  import SyncAuthForm from './SyncAuthForm.svelte';
  import SyncStorageIndicator from './SyncStorageIndicator.svelte';


  let { onOpenWorkspace }: { onOpenWorkspace: () => void } = $props();
  const api = window.ziegel.sync;
  const account = $derived(syncStore.account);
  const status = $derived(syncStore.status);
  let busy = $state(false);
  let error = $state('');

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void syncStore.refreshAccount({ force: true });
  });

</script>

<div class="grid gap-4">
  {#if account?.user}
    <div class="flex flex-wrap items-center gap-2">
      <span class="mr-auto truncate text-xs">{account.user.name} · {account.user.email}</span>
      <Button size="sm" disabled={busy} onclick={()=>void run(()=>api.openAccount('account'))}>Manage account</Button>
      <Button size="sm" variant="ghost" disabled={busy} onclick={()=>void run(async()=>{syncStore.account=await api.signOut()})}>Sign out</Button>
    </div>
  {:else if account}
    {#key account.endpointUrl}
      <SyncAuthForm {busy} {run} />
    {/key}
  {/if}

  {#if account?.user && account.billing?.enabled}
    <div class="border-t pt-4"><BillingActionBar {busy} {run} /></div>
  {/if}

  {#if account?.user && account.storage}
    <div class="border-t pt-4">
      <SyncStorageIndicator storage={account.storage} />
    </div>
  {/if}

  {#if account?.user && workbench.workspace.snapshot}
    <section aria-label="Current workspace sync" class="flex items-center justify-between gap-2 border-t pt-4">
      <span class="text-xs text-muted-foreground" role="status">{statusLabel[status.state]}</span>
      <Button size="sm" variant="outline" onclick={() => {
        onOpenWorkspace();
        syncStore.openWorkspaceSettings();
      }}>Share &amp; sync…</Button>
    </section>
  {/if}

  <div class="flex flex-wrap gap-1">
    <Button size="sm" variant="ghost" onclick={()=>void run(()=>api.openAccount('cancel'))}>Cancel your contract</Button>
    <Button size="sm" variant="ghost" onclick={()=>void run(()=>api.openAccount('withdraw'))}>Withdraw from a contract</Button>
  </div>
  {#if error || status.reason}
    <p role="alert" class="wrap-break-word text-xs text-destructive">
      {error || status.reason}
    </p>
  {/if}
</div>
