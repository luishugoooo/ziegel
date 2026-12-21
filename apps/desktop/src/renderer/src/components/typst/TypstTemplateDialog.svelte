<script lang="ts">
  import { untrack } from 'svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import { cn } from '../ui/utils';
  import { tokenizeTypst } from '@ziegel/editor/typst';
  import {
    applyTemplatePreset,
    CITATION_STYLE_OPTIONS,
    createDefaultTemplateOptions,
    DATE_MODE_OPTIONS,
    FONT_OPTIONS,
    FONT_SIZE_OPTIONS,
    generateTypstTemplateFiles,
    HEADING_NUMBERING_OPTIONS,
    LANGUAGE_OPTIONS,
    LINE_SPACING_OPTIONS,
    loadSavedTemplateDefaults,
    MARGIN_OPTIONS,
    normalizeTypstFilePath,
    PAGE_NUMBERING_OPTIONS,
    PAPER_SIZE_OPTIONS,
    resolvePageNumbering,
    type SelectOption,
    STARTER_SECTION_OPTIONS,
    saveTemplateDefaults,
    suggestTypstFileName,
    TEMPLATE_PRESETS,
    type TemplatePresetId,
    type TitleLayout,
    type TypstTemplateOptions,
  } from './typst-template';

  let {
    open = $bindable(false),
    initialFolder = '',
  }: { open?: boolean; initialFolder?: string } = $props();

  let fileName = $state('main');
  let options = $state<TypstTemplateOptions>(createDefaultTemplateOptions());
  let busy = $state(false);
  let error = $state('');
  let wasOpen = false;
  let session = 0;

  let resolvedPath = $derived(
    fileName.trim() ? normalizeTypstFilePath(fileName) : 'typst/main.typ',
  );
  let generated = $derived(generateTypstTemplateFiles(resolvedPath, options));
  let previewIndex = $state(0);
  let files = $derived([{ path: resolvedPath, content: generated.content }, ...generated.components]);
  let preview = $derived(files[previewIndex] ?? files[0]);

  $effect(() => {
    if (previewIndex >= files.length) previewIndex = 0;
  });
  let lineCount = $derived(preview.content.trimEnd().split('\n').length);
  let highlightedTokens = $derived(tokenizeTypst(preview.content.trimEnd()));
  let numbering = $derived(resolvePageNumbering(options));
  let firstNumberOptions = $derived([
    { value: 'one', label: 'Start at 1' },
    ...(numbering.start === 'first-page'
      ? []
      : [{ value: 'count-earlier', label: 'Count earlier pages' }]),
    { value: 'custom', label: 'Enter a number' },
  ]);

  let activePreset = $derived.by<TemplatePresetId | null>(() => {
    const match = TEMPLATE_PRESETS.find((preset) =>
      (Object.entries(preset.settings) as [keyof typeof preset.settings, unknown][]).every(
        ([key, value]) => options[key] === value,
      ),
    );
    return match?.id ?? null;
  });

  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) {
      untrack(() => {
        session++;
        previewIndex = 0;
        const existingPaths =
          workbench.project.snapshot?.typstFiles.map(({ path }) => path) ?? [];
        const folderPrefix = initialFolder.replace(/^typst\/?/, '').replace(/\/+$/, '');
        if (folderPrefix) {
          const used = new Set(existingPaths.map((path) => path.toLowerCase()));
          let suggested = `${folderPrefix}/section`;
          if (used.has(`typst/${suggested}.typ`)) {
            for (let index = 2; ; index++) {
              const candidate = `${folderPrefix}/section-${index}`;
              if (!used.has(`typst/${candidate}.typ`)) {
                suggested = candidate;
                break;
              }
            }
          }
          fileName = suggested;
        } else {
          fileName = suggestTypstFileName(existingPaths);
        }
        options = createDefaultTemplateOptions(loadSavedTemplateDefaults());
        busy = false;
        error = '';
      });
    }
    wasOpen = isOpen;
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !fileName.trim() || numbering.invalid) return;
    const current = session;
    const targetPath = resolvedPath;
    const { content, components } = generated;
    busy = true;
    error = '';
    try {
      const file = await window.ziegel.typst.create(targetPath, content, components);
      saveTemplateDefaults(options);
      if (current === session && open) {
        workbench.layout.openTab({ kind: 'typst', filePath: file.path });
        open = false;
      }
    } catch (failure) {
      if (current === session && open) error = errorMessage(failure);
    } finally {
      if (current === session) busy = false;
    }
  }

  const labelClass = 'text-xs text-muted-foreground';
  const sectionTitle = 'text-xs font-semibold text-foreground/85';
  const segmentClass = (active: boolean, px = 'px-2.5') =>
    cn(
      'h-6 rounded-sm text-xs outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40',
      px,
      active
        ? 'bg-background font-medium text-foreground'
        : 'text-muted-foreground hover:text-foreground',
    );

  const metaFields: {
    key: 'author' | 'studentId' | 'course' | 'lecturer' | 'institution' | 'email';
    label: string;
    placeholder: string;
    type?: 'text' | 'email';
  }[] = [
    { key: 'author', label: 'Author / Student', placeholder: 'Full name' },
    { key: 'studentId', label: 'Student ID', placeholder: 'e.g. 123456' },
    { key: 'course', label: 'Course / Code', placeholder: 'e.g. CS-101' },
    { key: 'lecturer', label: 'Lecturer', placeholder: 'e.g. Prof. Smith' },
    { key: 'institution', label: 'Institution', placeholder: 'University / Dept.' },
    { key: 'email', label: 'Email', placeholder: 'name@university.edu', type: 'email' },
  ];

  const titleLayouts: { value: TitleLayout; label: string }[] = [
    { value: 'inline', label: 'First page' },
    { value: 'page', label: 'Title page' },
  ];

  const structureChecks: {
    key: 'abstract' | 'toc' | 'bibliography' | 'runningHeader';
    label: string;
  }[] = [
    { key: 'abstract', label: 'Abstract' },
    { key: 'toc', label: 'Table of contents' },
    { key: 'bibliography', label: 'Bibliography' },
    { key: 'runningHeader', label: 'Running header' },
  ];

  const formatSelects: {
    key:
      | 'language'
      | 'citationStyle'
      | 'headingNumbering'
      | 'paperSize'
      | 'margin'
      | 'font'
      | 'fontSize'
      | 'lineSpacing';
    label: string;
    items: SelectOption[];
  }[] = [
    { key: 'language', label: 'Language', items: LANGUAGE_OPTIONS },
    { key: 'citationStyle', label: 'Citation style', items: CITATION_STYLE_OPTIONS },
    { key: 'headingNumbering', label: 'Heading numbering', items: HEADING_NUMBERING_OPTIONS },
    { key: 'paperSize', label: 'Paper size', items: PAPER_SIZE_OPTIONS },
    { key: 'margin', label: 'Margins', items: MARGIN_OPTIONS },
    { key: 'font', label: 'Font', items: FONT_OPTIONS },
    { key: 'fontSize', label: 'Font size', items: FONT_SIZE_OPTIONS },
    { key: 'lineSpacing', label: 'Line spacing', items: LINE_SPACING_OPTIONS },
  ];
</script>

<Dialog bind:open title="New Typst template" {busy} class="max-w-4xl">
  <form class="flex min-h-0 flex-col gap-3" onsubmit={submit}>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div
        role="group"
        aria-label="Template presets"
        class="flex w-fit gap-0.5 rounded-md bg-muted p-0.5"
      >
        {#each TEMPLATE_PRESETS as preset (preset.id)}
          <button
            type="button"
            disabled={busy}
            aria-pressed={activePreset === preset.id}
            onclick={() => { options = applyTemplatePreset(options, preset.id); }}
            class={segmentClass(activePreset === preset.id)}
          >
            {preset.label}
          </button>
        {/each}
      </div>
      <label class="flex items-center gap-2">
        <span class={labelClass}>File</span>
        <div class="relative flex items-center">
          <Input
            aria-label="File name"
            placeholder="main"
            bind:value={fileName}
            required
            disabled={busy}
            class={cn('w-44 font-mono text-xs', !/\.typ$/i.test(fileName) && 'pr-9')}
          />
          {#if !/\.typ$/i.test(fileName)}
            <span class="pointer-events-none absolute right-2 font-mono text-2xs text-muted-foreground">.typ</span>
          {/if}
        </div>
      </label>
    </div>

    <div class="grid h-[min(560px,calc(100dvh-13rem))] min-h-0 grid-cols-1 gap-4 md:grid-cols-[minmax(0,25rem)_minmax(0,1fr)]">
      <div class="min-h-0 space-y-4 overflow-y-auto scroll-p-0.5 p-0.5 pr-1">
        <section aria-label="Document information" class="grid gap-2.5">
          <h3 class={sectionTitle}>Document & info</h3>
          <div class="grid gap-2">
            <label class="grid gap-1">
              <span class={labelClass}>Title</span>
              <Input placeholder="Paper title" bind:value={options.title} disabled={busy} />
            </label>
            <label class="grid gap-1">
              <span class={labelClass}>Subtitle</span>
              <Input placeholder="Optional subtitle" bind:value={options.subtitle} disabled={busy} />
            </label>
            <div class="grid grid-cols-2 gap-2">
              {#each metaFields as field (field.key)}
                <label class="grid gap-1">
                  <span class={labelClass}>{field.label}</span>
                  <Input
                    type={field.type ?? 'text'}
                    placeholder={field.placeholder}
                    bind:value={options[field.key]}
                    disabled={busy}
                  />
                </label>
              {/each}
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div class="grid gap-1">
                <span class={labelClass}>Date</span>
                <Select label="Date" bind:value={options.dateMode} options={DATE_MODE_OPTIONS} />
              </div>
              {#if options.dateMode === 'custom'}
                <label class="grid gap-1">
                  <span class={labelClass}>Custom date</span>
                  <Input placeholder="e.g. November 2026" bind:value={options.customDate} disabled={busy} />
                </label>
              {/if}
            </div>
          </div>
        </section>

        <section aria-label="Document structure" class="grid gap-2.5 border-t pt-3">
          <h3 class={sectionTitle}>Structure</h3>
          <div class="flex items-center justify-between gap-2">
            <span class={labelClass}>Title placement</span>
            <div role="group" aria-label="Title placement" class="flex gap-0.5 rounded-md bg-muted p-0.5">
              {#each titleLayouts as layout (layout.value)}
                <button
                  type="button"
                  disabled={busy}
                  aria-pressed={options.titleLayout === layout.value}
                  onclick={() => { options.titleLayout = layout.value; }}
                  class={segmentClass(options.titleLayout === layout.value, 'px-2')}
                >
                  {layout.label}
                </button>
              {/each}
            </div>
          </div>
          <div class="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            {#each structureChecks as check (check.key)}
              <Checkbox label={check.label} bind:checked={options[check.key]} disabled={busy} />
            {/each}
          </div>
          <Checkbox label="Keep title and layout in separate files" bind:checked={options.splitComponents} disabled={busy} />
          <div class="grid gap-1">
            <span class={labelClass}>Starter sections</span>
            <Select label="Starter sections" bind:value={options.starterSections} options={STARTER_SECTION_OPTIONS} />
          </div>
        </section>

        <section aria-label="Page numbers" class="grid gap-2.5 border-t pt-3">
          <h3 class={sectionTitle}>Page numbers</h3>
          <div class="grid grid-cols-2 gap-2">
            <div class="grid gap-1">
              <span class={labelClass}>Placement</span>
              <Select label="Page number placement" bind:value={options.pageNumbering} options={PAGE_NUMBERING_OPTIONS} disabled={busy} />
            </div>
            {#if options.pageNumbering !== 'none'}
              {#if numbering.starts.length > 1}
                <div class="grid gap-1">
                  <span class={labelClass}>Start showing numbers</span>
                  <Select
                    label="Start showing numbers"
                    value={numbering.start}
                    onValueChange={(value) => {
                      const start = numbering.starts.find((item) => item.value === value);
                      if (start) options.pageNumberingStart = start.value;
                    }}
                    options={numbering.starts}
                    disabled={busy}
                  />
                </div>
              {/if}
              <div class="grid gap-1">
                <span class={labelClass}>First number shown</span>
                <Select
                  label="First number shown"
                  value={options.firstPageNumber === 'count-earlier' && numbering.start === 'first-page' ? 'one' : options.firstPageNumber}
                  onValueChange={(value) => {
                    if (value === 'one' || value === 'count-earlier' || value === 'custom') options.firstPageNumber = value;
                  }}
                  options={firstNumberOptions}
                  disabled={busy}
                />
              </div>
              {#if options.firstPageNumber === 'custom'}
                <label class="grid gap-1">
                  <span class={labelClass}>Starting number</span>
                  <Input
                    inputmode="numeric"
                    bind:value={options.customPageNumber}
                    aria-invalid={numbering.invalid}
                    aria-describedby={numbering.invalid ? 'template-page-number-preview' : undefined}
                    disabled={busy}
                  />
                </label>
              {/if}
            {/if}
          </div>
          {#if options.pageNumbering !== 'none'}
            {#if numbering.romanAvailable}
              <Checkbox label="Roman numerals before main text" bind:checked={options.romanFrontMatter} disabled={busy} />
            {/if}
            <p
              id="template-page-number-preview"
              aria-live="polite"
              class={cn('text-xs', numbering.invalid ? 'text-destructive' : 'text-muted-foreground')}
            >
              {numbering.invalid ? 'Enter a positive whole page number.' : numbering.summary}
            </p>
          {/if}
        </section>

        <section aria-label="Formatting and citations" class="grid gap-2.5 border-t pt-3 pb-1">
          <h3 class={sectionTitle}>Formatting & citations</h3>
          <div class="grid grid-cols-2 gap-2">
            {#each formatSelects as field (field.key)}
              <div class="grid gap-1">
                <span class={labelClass}>{field.label}</span>
                <Select label={field.label} bind:value={options[field.key]} options={field.items} />
              </div>
            {/each}
          </div>
          <div class="flex flex-wrap gap-x-4 gap-y-2 pt-0.5 text-xs">
            <Checkbox label="Justify text" bind:checked={options.justify} disabled={busy} />
            <Checkbox label="First-line indent" bind:checked={options.firstLineIndent} disabled={busy} />
          </div>
        </section>
      </div>

      <section
        aria-label="Generated Typst preview"
        class="flex min-h-0 flex-col overflow-hidden rounded-md border bg-background"
      >
        <div class="flex h-7 shrink-0 items-center justify-between border-b bg-sidebar/60 px-2.5 text-xs text-muted-foreground">
          {#if files.length > 1}
            <div
              role="group"
              aria-label="Generated files"
              class="flex h-full min-w-0 flex-1 items-stretch gap-1"
            >
              {#each files as file, index (file.path)}
                <button
                  type="button"
                  title={file.path}
                  aria-pressed={file === preview}
                  class="min-w-0 truncate border-b-2 border-transparent px-1 font-mono hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-primary aria-pressed:font-medium aria-pressed:text-foreground"
                  onclick={() => { previewIndex = index; }}
                >{file.path.split('/').at(-1)}</button>
              {/each}
            </div>
            <span class="mx-2 shrink-0 text-2xs tabular-nums">{files.length} files ·</span>
          {:else}
            <span class="truncate font-mono">{resolvedPath}</span>
          {/if}
          <span class="shrink-0 text-2xs tabular-nums">{lineCount} lines</span>
        </div>
        <pre class="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs leading-[1.6] select-text"><code>{#each highlightedTokens as token, i (i)}{#if token.className}<span class={token.className}>{token.text}</span>{:else}{token.text}{/if}{/each}</code></pre>
      </section>
    </div>

    <div class="flex items-center justify-between gap-2 border-t pt-3">
      <div class="min-w-0 flex-1">
        {#if error}
          <p role="alert" class="truncate text-xs text-destructive">{error}</p>
        {/if}
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Button variant="outline" disabled={busy} onclick={() => { open = false; }}>
          Cancel
        </Button>
        <Button type="submit" variant="default" disabled={busy || !fileName.trim() || numbering.invalid}>
          {busy ? 'Creating…' : 'Create template'}
        </Button>
      </div>
    </div>
  </form>
</Dialog>
