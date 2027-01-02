<script lang="ts">
  import { page } from '$app/state';
  import { githubUrl, noscoUrl, releasesUrl, syncUrl } from '#lib/links.ts';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';
  import '../app.css';

  let { children } = $props();

  const isDocs = $derived(page.route.id?.startsWith('/docs'));
  const isPricing = $derived(page.url.pathname === '/pricing' || page.url.pathname === '/pricing/');
</script>

<div class="mx-auto flex min-h-svh flex-col px-5 sm:px-6 {isDocs ? 'max-w-6xl py-7 sm:py-10' : 'max-w-2xl py-10 sm:py-16'}">
  <header class="flex flex-wrap items-center justify-between gap-4">
    <a
      href="/"
      class="inline-flex items-center gap-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <ZiegelMark size={20} />
      <span class="text-base font-semibold tracking-[-0.01em] text-foreground">Ziegel</span>
    </a>

    <nav aria-label="Primary" class="flex flex-wrap items-center gap-3 text-sm sm:gap-5 text-muted-foreground">
      <a
        href="/docs"
        aria-current={isDocs ? 'location' : undefined}
        class="rounded-sm hover:text-foreground {isDocs ? 'font-medium text-foreground' : ''}"
      >Docs</a>
      <a
        href="/pricing"
        aria-current={isPricing ? 'page' : undefined}
        class="rounded-sm transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 {isPricing
          ? 'font-medium text-foreground'
          : ''}"
      >
        Pricing
      </a>
      <a
        href={releasesUrl}
        class="rounded-sm transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        Releases
      </a>
      <a
        href={githubUrl}
        class="rounded-sm transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        GitHub
      </a>
      <a
        href={syncUrl + '/account'}
        class="rounded-sm transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        Sign in
      </a>
    </nav>
  </header>

  <main class="flex-1 {isDocs ? 'mt-8 border-t border-border pt-6 sm:mt-10 md:pt-10' : 'mt-16 sm:mt-24'}">
    {@render children()}
  </main>

  <footer class="mt-16 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-6 text-xs text-muted-foreground">
    <span class="inline-flex items-center gap-1.5">
      <ZiegelMark size={14} class="text-muted-foreground/70" />
      <span>Ziegel</span>
    </span>

    <div class="flex flex-wrap items-center gap-4">
      <a href="/docs" class="transition-colors duration-100 hover:text-foreground">Docs</a>
      <a href="/pricing" class="transition-colors duration-100 hover:text-foreground">Pricing</a>
      <a href={releasesUrl} class="transition-colors duration-100 hover:text-foreground">Releases</a>
      <a href={githubUrl} class="transition-colors duration-100 hover:text-foreground">GitHub</a>
      <a href={noscoUrl} class="transition-colors duration-100 hover:text-foreground">nosco</a>
      <a href="/legal" class="transition-colors duration-100 hover:text-foreground">Legal</a>
      <a href={syncUrl + '/cancel'} class="transition-colors duration-100 hover:text-foreground">Cancel contract</a>
      <a href={syncUrl + '/withdraw'} class="transition-colors duration-100 hover:text-foreground">Withdraw</a>
    </div>
  </footer>
</div>
