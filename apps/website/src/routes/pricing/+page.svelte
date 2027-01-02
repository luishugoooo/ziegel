<script lang="ts">
  import { syncUrl } from '#lib/links.ts';
  type Currency = 'eur' | 'gbp' | 'usd';

  let currency = $state<Currency>('eur');

  const symbol = $derived(currency === 'eur' ? '€' : currency === 'gbp' ? '£' : '$');
  const taxNote = $derived(
    currency === 'eur'
      ? 'EU · incl. VAT'
      : currency === 'gbp'
        ? 'UK · incl. UK VAT'
        : 'US · plus applicable taxes',
  );

  function scrollToStudentOffer(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    const target = document.getElementById('student-offer');
    if (!target) return;
    event.preventDefault();
    const prefersReducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'start',
    });
  }
</script>

<svelte:head>
  <title>Pricing — Ziegel</title>
  <meta
    name="description"
    content="Ziegel is free forever. Ziegel Sync is available monthly or as a prepaid yearly plan, with a discounted yearly plan for eligible students."
  />
</svelte:head>

<section>
  <div class="flex items-center justify-between gap-4">
    <h1 class="text-[1.75rem] leading-[1.2] font-semibold tracking-[-0.02em] text-foreground sm:text-[2rem]">
      Pricing
    </h1>

    <div
      role="group"
      aria-label="Currency"
      class="inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5 text-xs"
    >
      <button
        type="button"
        aria-pressed={currency === 'eur'}
        onclick={() => (currency = 'eur')}
        class="h-6 rounded-sm px-2.5 transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 {currency ===
        'eur'
          ? 'bg-background font-medium text-foreground'
          : 'text-muted-foreground hover:text-foreground'}"
      >
        € EUR
      </button>
      <button
        type="button"
        aria-pressed={currency === 'gbp'}
        onclick={() => (currency = 'gbp')}
        class="h-6 rounded-sm px-2.5 transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 {currency ===
        'gbp'
          ? 'bg-background font-medium text-foreground'
          : 'text-muted-foreground hover:text-foreground'}"
      >
        £ GBP
      </button>
      <button
        type="button"
        aria-pressed={currency === 'usd'}
        onclick={() => (currency = 'usd')}
        class="h-6 rounded-sm px-2.5 transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 {currency ===
        'usd'
          ? 'bg-background font-medium text-foreground'
          : 'text-muted-foreground hover:text-foreground'}"
      >
        $ USD
      </button>
    </div>
  </div>

  <p class="mt-5 font-serif text-[1.0625rem] leading-[1.65] text-foreground/90">
    Ziegel is free forever and works entirely offline with no account required.
    Ziegel Sync is an optional paid service for multi-device sync, live collaboration, and editing history.
  </p>
</section>

<section aria-label="Ziegel Sync plans" class="mt-10 space-y-3">
  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
    <div
      class="flex flex-col justify-between rounded-md border border-primary/35 bg-muted/45 p-5"
    >
      <div>
        <div class="flex items-baseline justify-between gap-2">
          <h2 class="text-sm font-semibold text-foreground">Yearly</h2>
          <span class="text-xs text-muted-foreground tabular-nums">{symbol}3 / month</span>
        </div>

        <p class="mt-3 flex items-baseline gap-1.5">
          <span class="text-2xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">{symbol}36</span>
          <span class="text-sm text-muted-foreground">/ year</span>
        </p>

        <p class="mt-3 font-serif text-[0.9375rem] leading-[1.6] text-muted-foreground">
          Prepaid for 12 months. Does not automatically renew.
        </p>
      </div>

      <p class="mt-4 text-xs text-muted-foreground sm:flex sm:min-h-7 sm:items-center">{taxNote}</p>
    </div>

    <div
      class="flex flex-col justify-between rounded-md border border-primary/35 bg-muted/45 p-5"
    >
      <div>
        <div class="flex items-baseline justify-between gap-2">
          <h2 class="text-sm font-semibold text-foreground">Student</h2>
          <span class="text-xs text-muted-foreground tabular-nums">{symbol}2 / month</span>
        </div>

        <p class="mt-3 flex items-baseline gap-1.5">
          <span class="text-2xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">{symbol}24</span>
          <span class="text-sm text-muted-foreground">/ year</span>
        </p>

        <p class="mt-3 font-serif text-[0.9375rem] leading-[1.6] text-muted-foreground">
          For eligible students. Prepaid for 12 months, does not automatically renew.
        </p>
      </div>

      <div class="mt-4 flex items-center justify-between gap-2">
        <p class="text-xs text-muted-foreground">{taxNote}</p>
        <a
          href="#student-offer"
          onclick={scrollToStudentOffer}
          class="inline-flex h-7 items-center rounded-md border border-primary/35 bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-100 hover:border-primary/60 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Claim offer
        </a>
      </div>
    </div>
  </div>

  <div class="flex flex-col justify-between gap-3 rounded-md border border-border p-5 sm:flex-row sm:items-baseline">
    <div>
      <h2 class="text-sm font-semibold text-foreground">Monthly</h2>
      <p class="mt-1 font-serif text-[0.9375rem] leading-[1.6] text-muted-foreground">
        Charged monthly in advance until canceled. Cancel anytime to stop the next renewal. Access continues through your paid month.
      </p>
    </div>

    <div class="shrink-0 sm:text-right">
      <p class="flex items-baseline gap-1.5 sm:justify-end">
        <span class="text-xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">{symbol}4</span>
        <span class="text-sm text-muted-foreground">/ month</span>
      </p>
      <p class="mt-0.5 text-xs text-muted-foreground">{taxNote}</p>
    </div>
  </div>

  <div class="flex flex-wrap items-center justify-between gap-4 pt-2">
    <p class="text-xs leading-relaxed text-muted-foreground">
      {#if currency === 'eur' || currency === 'gbp'}
        Prices include VAT. Yearly plans are prepaid and never auto-renew.
      {:else}
        Prices exclude applicable taxes. Yearly plans are prepaid and never auto-renew.
      {/if}
    </p>
    <a
      href={syncUrl + '/subscribe'}
      class="inline-flex h-8 items-center rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-opacity duration-100 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      Subscribe to Ziegel Sync
    </a>
  </div>
</section>

<section aria-labelledby="included-heading" class="mt-12 border-t border-border pt-10">
  <h2 id="included-heading" class="text-sm font-semibold text-foreground">Included with Ziegel Sync</h2>

  <dl class="mt-5 grid grid-cols-1 gap-4 border-b border-border pb-6 sm:grid-cols-3">
    <div class="flex flex-col-reverse">
      <dt class="mt-0.5 text-xs text-muted-foreground">Cloud storage</dt>
      <dd class="text-lg font-semibold tracking-[-0.02em] text-foreground tabular-nums">25 GB</dd>
    </div>
    <div class="flex flex-col-reverse">
      <dt class="mt-0.5 text-xs text-muted-foreground">Collaborators per workspace</dt>
      <dd class="text-lg font-semibold tracking-[-0.02em] text-foreground tabular-nums">50</dd>
    </div>
    <div class="flex flex-col-reverse">
      <dt class="mt-0.5 text-xs text-muted-foreground">Workspaces</dt>
      <dd class="text-lg font-semibold tracking-[-0.02em] text-foreground">Unlimited</dd>
    </div>
  </dl>
  <p class="mt-4 text-xs leading-relaxed text-muted-foreground">
    25 GB file storage (up to 10 GiB per workspace and 256 MiB per file) plus 2 GiB for documents and history (512 MiB per workspace).
    Guest uploads count toward the owner’s quota. Sync pauses when a plan ends and does not provide end-to-end encryption — keep local backups.
  </p>

  <ul class="mt-6 space-y-3.5 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Multi-device sync.</span>
      Keep your workspaces up to date automatically across all of your devices.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Live collaboration.</span>
      Invite others to work on your workspaces. Guest collaborators do not need an active plan.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Editing history.</span>
      Return to earlier versions of your documents or review what collaborators changed while you were away.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Support for Ziegel.</span>
      Subscriptions help fund the ongoing development and maintenance of Ziegel.
    </li>
  </ul>
</section>

<section
  id="student-offer"
  aria-labelledby="student-offer-heading"
  class="mt-12 scroll-mt-8 border-t border-border pt-10"
>
  <h2 id="student-offer-heading" class="text-sm font-semibold text-foreground">Claiming the student offer</h2>

  <ol class="mt-5 space-y-3.5 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
    <li class="flex items-baseline gap-3">
      <span class="shrink-0 font-sans text-sm font-medium text-foreground tabular-nums">1.</span>
      <span>
        Sign up for a Ziegel account with your university email, or change your existing account to use that address.
      </span>
    </li>
    <li class="flex items-baseline gap-3">
      <span class="shrink-0 font-sans text-sm font-medium text-foreground tabular-nums">2.</span>
      <span>
        Email proof of enrollment from that address to
        <a
          href="mailto:support@ziegel.app"
          class="text-ziegel-link underline decoration-ziegel-link/40 underline-offset-3 transition-colors duration-100 hover:decoration-ziegel-link"
        >support@ziegel.app</a>. Show only your name, institution, enrollment status and current enrollment dates. Hide student numbers, address, photo, date of birth, codes and unrelated details.
      </span>
    </li>
    <li class="flex items-baseline gap-3">
      <span class="shrink-0 font-sans text-sm font-medium text-foreground tabular-nums">3.</span>
      <span>Apply your code to the yearly pass at checkout and verify the discounted total before paying.</span>
    </li>
  </ol>
</section>
