<script lang="ts">
  import { billingPlanSummary } from '../../lib/billing-copy';
  import { syncStore } from '../../lib/stores/sync.svelte';
  import Button from '@ziegel/ui/Button.svelte';

  let { busy, run }: {
    busy: boolean;
    run: (action: () => Promise<unknown>) => Promise<void>;
  } = $props();

  const api = window.ziegel.sync;
  const billing = $derived(syncStore.account?.billing);
  const paymentFix = $derived(billing?.hasCustomer &&
    (billing.status === 'past_due' || billing.status === 'unpaid'));
</script>

{#if billing?.enabled}
  <section aria-label="Billing" class="flex flex-wrap items-center justify-between gap-2">
    <span class="text-xs {billing.status === 'past_due' ? 'text-ziegel-warning' : 'text-muted-foreground'}">
      {billingPlanSummary(billing)}
    </span>
    <div class="flex flex-wrap items-center gap-1.5">
      {#if paymentFix}
        <Button size="sm" variant="default" disabled={busy} onclick={() => void run(api.billingPortal)}>Update payment method</Button>
      {:else}
        {#if !billing.entitled}
          <Button size="sm" variant="default" title="Recurring monthly subscription. Cancel anytime." disabled={busy} onclick={() => void run(() => api.billingCheckout('monthly'))}>Monthly</Button>
          <Button size="sm" variant="outline" title="Prepaid for 12 months. Does not automatically renew." disabled={busy} onclick={() => void run(() => api.billingCheckout('yearly'))}>Yearly prepaid</Button>
        {/if}
        {#if billing.hasCustomer}
          <Button size="sm" variant={billing.entitled ? 'outline' : 'ghost'} disabled={busy} onclick={() => void run(api.billingPortal)}>Manage billing</Button>
        {/if}
      {/if}
    </div>
  </section>
{/if}
