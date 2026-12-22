import type { AccountBilling } from '@ziegel-app/sync-protocol';

function formatShortDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

export function billingGraceRemainingText(
  graceEndsAt: string | undefined,
  now = Date.now(),
): string | undefined {
  if (!graceEndsAt) return undefined;
  const endMs = Date.parse(graceEndsAt);
  if (!Number.isFinite(endMs)) return undefined;
  const remainingMs = endMs - now;
  const dateLabel = formatShortDate(graceEndsAt);
  if (remainingMs <= 0) return 'Grace period ended';
  const days = Math.max(1, Math.ceil(remainingMs / 86_400_000));
  const dayText = days === 1 ? '1 day left' : `${days} days left`;
  return dateLabel ? `${dayText} (until ${dateLabel})` : dayText;
}

export function billingPlanSummary(billing: AccountBilling): string {
  const interval =
    billing.interval === 'yearly'
      ? 'Yearly'
      : billing.interval === 'monthly'
        ? 'Monthly'
        : undefined;
  const periodDate = formatShortDate(billing.currentPeriodEnd);

  switch (billing.status) {
    case 'active':
    case 'trialing': {
      const plan = interval ? `${interval} plan` : 'Active plan';
      if (billing.interval === 'yearly' && billing.cancelAtPeriodEnd)
        return periodDate
          ? `${plan} · Ends ${periodDate}`
          : `${plan} · Does not renew`;
      if (!periodDate || billing.cancelAtPeriodEnd === undefined) return plan;
      return billing.cancelAtPeriodEnd
        ? `${plan} · Ends ${periodDate}`
        : `${plan} · Renews ${periodDate}`;
    }
    case 'comped':
      return periodDate
        ? `Complimentary access · Until ${periodDate}`
        : 'Complimentary access';
    case 'past_due': {
      if (!billing.entitled) return 'Payment overdue · Sync paused';
      const grace = billingGraceRemainingText(billing.graceEndsAt);
      return grace ? `Payment issue · ${grace}` : 'Payment issue';
    }
    case 'unpaid':
      return 'Payment failed · Sync paused';
    case 'canceled':
      return billing.interval === 'yearly'
        ? 'Yearly plan ended'
        : 'Subscription ended';
    default:
      return 'No active plan';
  }
}
