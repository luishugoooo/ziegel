<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';

  let { children } = $props();

  const sections = [
    {
      title: 'Overview',
      guides: [
        { href: '/docs', title: 'Getting started' },
        { href: '/docs/compare', title: 'How Ziegel compares' },
      ],
    },
    {
      title: 'Library',
      guides: [
        { href: '/docs/sources', title: 'Adding sources' },
        { href: '/docs/connector', title: 'Browser connector' },
        { href: '/docs/zotero', title: 'Import from Zotero' },
        { href: '/docs/search', title: 'Workspace search' },
        { href: '/docs/citation-graph', title: 'Citation graph' },
      ],
    },
    {
      title: 'Reading & writing',
      guides: [
        { href: '/docs/highlights', title: 'Highlights & annotations' },
        { href: '/docs/notes', title: 'Linked notes & split view' },
        { href: '/docs/typst', title: 'Writing in Typst' },
        { href: '/docs/templates', title: 'Typst templates' },
        { href: '/docs/citations', title: 'Citations & quotes' },
      ],
    },
    {
      title: 'Workspaces',
      guides: [
        { href: '/docs/workspace', title: 'Workspaces' },
        { href: '/docs/sync', title: 'Sync & collaboration' },
        { href: '/docs/cli', title: 'Command line' },
      ],
    },
  ];

  const guides = sections.flatMap((section) => section.guides);
  const index = $derived(guides.findIndex((guide) => guide.href === page.route.id));
  const previous = $derived(guides[index - 1]);
  const next = $derived(guides[index + 1]);

  let expanded = $state(false);
  afterNavigate(() => { expanded = false; });
</script>

<svelte:head>
  <title>{guides[index].title} · Ziegel Docs</title>
</svelte:head>

<div class="grid items-start gap-8 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-12 lg:gap-20">
  <nav aria-label="Documentation" class="text-sm md:sticky md:top-8 md:max-h-[calc(100svh-4rem)] md:overflow-y-auto">
    <button
      type="button"
      class="flex w-full items-center justify-between border-b border-border pb-4 font-medium md:hidden"
      aria-expanded={expanded}
      aria-controls="guides"
      onclick={() => { expanded = !expanded; }}
    >
      Documentation
      <svg class={{ 'rotate-180': expanded }} width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m3 6 5 5 5-5" stroke="currentColor" stroke-width="1.5" />
      </svg>
    </button>
    <div id="guides" class={['space-y-5 pt-5 md:block md:pt-0', !expanded && 'hidden']}>
      {#each sections as section}
        <div>
          <div class="mb-1.5 font-semibold">{section.title}</div>
          {#each section.guides as guide}
            <a
              href={guide.href}
              aria-current={page.route.id === guide.href ? 'page' : undefined}
              class="block border-l border-border py-2 pl-3 text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:font-medium aria-[current=page]:text-ziegel-link md:py-1.5"
            >{guide.title}</a>
          {/each}
        </div>
      {/each}
    </div>
  </nav>

  <div class="min-w-0">
    <article class="font-serif text-[1.0625rem] leading-relaxed">
      {@render children()}
    </article>

    <nav aria-label="Adjacent guides" class="mt-12 flex items-baseline justify-between gap-6 border-t border-border pt-5 text-sm text-muted-foreground">
      {#if previous}
        <a href={previous.href} rel="prev" class="hover:text-foreground">← {previous.title}</a>
      {/if}
      {#if next}
        <a href={next.href} rel="next" class="ml-auto text-right hover:text-foreground">{next.title} →</a>
      {/if}
    </nav>
  </div>
</div>

<style>
  article :global(h1),
  article :global(h2),
  article :global(strong) {
    font-family: var(--ziegel-font-sans);
    font-weight: 600;
  }

  article :global(h1) {
    font-size: clamp(1.75rem, 5vw, 2rem);
    letter-spacing: -0.025em;
    line-height: 1.2;
  }

  article :global(h2) {
    margin-top: 2rem;
    font-size: 1.175rem;
    line-height: 1.4;
    letter-spacing: -0.015em;
  }

  article :global(p) {
    margin-top: 0.875rem;
  }

  article :global(strong),
  article :global(code) {
    font-size: 0.875em;
  }

  article :global(code) {
    overflow-wrap: anywhere;
    border-radius: 0.25rem;
    background: var(--muted);
    padding: 0.1em 0.3em;
  }

  article :global(pre) {
    margin-top: 1rem;
    max-width: 42rem;
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--muted);
    padding: 0.875rem 1rem;
    font-family: var(--ziegel-font-mono);
    font-size: 0.8125rem;
    line-height: 1.6;
  }

  article :global(pre code) {
    overflow-wrap: normal;
    border-radius: 0;
    background: transparent;
    padding: 0;
    font-size: inherit;
  }

  article :global(a) {
    color: var(--ziegel-link);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  article :global(img) {
    cursor: zoom-in;
    margin: 1.25rem auto;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
  }

  article :global(img.compact) {
    margin-inline: 0;
    width: 100%;
    max-width: 28rem;
  }

  article :global(p:not(:has(img))) {
    max-width: 42rem;
  }
</style>
