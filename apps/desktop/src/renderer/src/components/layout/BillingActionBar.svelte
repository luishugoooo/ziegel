<script lang="ts">
  import { billingPlanSummary } from '../../lib/billing-copy';
  import { syncStore } from '../../lib/stores/sync.svelte';
  import Button from '../ui/Button.svelte';

  let { busy, run }: {
    busy: boolean;
    run: (action: () => Promise<unknown>) => Promise<void>;
  } = $props();

  const api = window.ziegel.sync;
  const billing = $derived(syncStore.account?.billing);
</script>

{#if billing?.enabled}
  <section aria-label="Billing" class="flex flex-wrap items-center justify-between gap-2">
    <span class="text-xs {billing.status === 'past_due' ? 'text-ziegel-warning' : 'text-muted-foreground'}">
      {billingPlanSummary(billing)}
    </span>
    {#if billing.status === 'past_due' || billing.status === 'unpaid'}
      <Button size="sm" variant="default" disabled={busy} onclick={() => void run(() => api.openAccount('account'))}>Manage billing</Button>
    {:else if !billing.entitled}
      <Button size="sm" variant="default" disabled={busy} onclick={() => void run(() => api.openAccount('subscribe'))}>Subscribe to Ziegel Sync</Button>
    {/if}
  </section>
{/if}
