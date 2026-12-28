<script lang="ts">
  import { githubUrl, noscoUrl, releasesUrl } from '#lib/links.ts';
</script>

<svelte:head>
  <title>Ziegel — A unified workspace for your research</title>
  <meta
    name="description"
    content="Ziegel combines citation management, linked Markdown notes, and Typst typesetting in one local-first academic workspace."
  />
</svelte:head>

<section>
  <h1 class="text-[1.75rem] leading-[1.2] font-semibold tracking-[-0.02em] text-foreground sm:text-[2rem]">
    A unified workspace for your research.
  </h1>

  <p class="mt-5 font-serif text-[1.0625rem] leading-[1.65] text-foreground/90">
    Ziegel
    <span class="font-sans text-[0.875em] text-muted-foreground">([ˈt͡siːɡl̩])</span>
    brings citation management, note-taking, and Typst typesetting together in one local-first desktop app.
  </p>

  <div class="mt-7 flex flex-wrap items-center gap-4">
    <a
      href={releasesUrl}
      class="inline-flex h-8 items-center rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-opacity duration-100 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      Download
    </a>
    <a
      href={githubUrl}
      class="rounded-sm text-sm font-medium text-muted-foreground transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      View on GitHub ↗
    </a>
  </div>
</section>

<section aria-label="Workspace" class="mt-14 border-t border-border pt-10">
  <dl class="space-y-6">
    <div>
      <dt class="text-sm font-semibold text-foreground">Sources &amp; PDFs</dt>
      <dd class="mt-1 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
        Organize papers in collections, extract bibliographic metadata offline with
        <a
          href={noscoUrl}
          class="text-ziegel-link underline decoration-ziegel-link/40 underline-offset-3 transition-colors duration-100 hover:decoration-ziegel-link"
        >nosco</a>, highlight and annotate PDFs, and capture sources from your browser with Ziegel Connector.
      </dd>
    </div>

    <div>
      <dt class="text-sm font-semibold text-foreground">Markdown notes</dt>
      <dd class="mt-1 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
        Use a highlight in as many notes as you like. Edit its comment once and see the change everywhere, or jump back to the passage in the PDF.
      </dd>
    </div>

    <div>
      <dt class="text-sm font-semibold text-foreground">Typst typesetting</dt>
      <dd class="mt-1 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
        Edit and preview Typst documents side by side with citation autocomplete and direct quotes from your highlights.
      </dd>
    </div>
  </dl>
</section>

<section aria-labelledby="why-heading" class="mt-12 border-t border-border pt-10">
  <h2 id="why-heading" class="text-sm font-semibold text-foreground">Why Ziegel</h2>
  <ul class="mt-5 space-y-3.5 font-serif text-[0.96875rem] leading-[1.65] text-muted-foreground">
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Local-first and Git-friendly.</span>
      Workspaces are self-contained folders of plain-text files — fast on your machine and ready to push anywhere.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">No external setup.</span>
      Getting started takes minutes, with no external toolchain dependencies to install.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">No built-in AI, agent-ready.</span>
      Ziegel will never include integrated generative AI. Plain workspace directories let any external agent work directly with your files.
    </li>
    <li>
      <span class="font-sans text-sm font-medium text-foreground">Free forever, with optional sync.</span>
      No account required.
      <a
        href="/pricing"
        class="text-ziegel-link underline decoration-ziegel-link/40 underline-offset-3 transition-colors duration-100 hover:decoration-ziegel-link"
      >Ziegel Sync</a>
      is an optional service for multi-device synchronization, live collaboration, and editing history.
    </li>
  </ul>
</section>
