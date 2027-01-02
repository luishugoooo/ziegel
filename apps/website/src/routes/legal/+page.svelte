<script lang="ts">
  import { syncUrl } from '#lib/links.ts';

  const items = [
    {
      title: 'Terms, privacy & provider',
      description: 'Service terms, privacy notice, withdrawal instructions, and operator details (EN / DE).',
      href: `${syncUrl}/documents`,
    },
    {
      title: 'Cancel contract',
      description: 'Submit a cancellation online without signing in (Verträge hier kündigen).',
      href: `${syncUrl}/cancel`,
    },
    {
      title: 'Withdraw from contract',
      description: 'Exercise your statutory right of withdrawal online (Vertrag widerrufen).',
      href: `${syncUrl}/withdraw`,
    },
    {
      title: 'Report unlawful content',
      description: 'Notify us about unlawful content hosted on Ziegel Sync.',
      href: `${syncUrl}/report`,
    },
    {
      title: 'Contact support',
      description: 'support@ziegel.app',
      href: 'mailto:support@ziegel.app',
    },
  ];
</script>

<svelte:head>
  <title>Legal — Ziegel</title>
</svelte:head>

<section>
  <h1 class="text-[1.75rem] leading-[1.2] font-semibold tracking-[-0.02em] text-foreground sm:text-[2rem]">
    Legal
  </h1>
  <p class="mt-5 font-serif text-[1.0625rem] leading-[1.65] text-foreground/90">
    Contract terms, privacy disclosures, and online cancellation or withdrawal forms for Ziegel Sync.
    Everything below is available without signing in.
  </p>
</section>

<nav aria-label="Legal documents and forms" class="mt-10 divide-y divide-border border-y border-border">
  {#each items as item}
    <a
      href={item.href}
      class="group flex items-baseline justify-between gap-4 py-4 transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <div>
        <div class="text-sm font-medium text-foreground group-hover:text-ziegel-link transition-colors duration-100">
          {item.title}
        </div>
        <p class="mt-1 text-xs leading-relaxed text-muted-foreground">
          {item.description}
        </p>
      </div>
      <span class="shrink-0 text-xs text-muted-foreground transition-colors duration-100 group-hover:text-foreground">↗</span>
    </a>
  {/each}
</nav>
