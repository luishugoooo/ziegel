<script lang="ts">
  import { untrack } from 'svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
  import { cn } from '../ui/utils';
  import {
    applyTemplatePreset,
    bibliographyPathForTypstFile,
    CITATION_STYLE_OPTIONS,
    createDefaultTemplateOptions,
    DATE_MODE_OPTIONS,
    FONT_OPTIONS,
    FONT_SIZE_OPTIONS,
    generateTypstTemplate,
    HEADING_NUMBERING_OPTIONS,
    LANGUAGE_OPTIONS,
    LINE_SPACING_OPTIONS,
    loadSavedTemplateDefaults,
    MARGIN_OPTIONS,
    normalizeTypstFilePath,
    PAGE_NUMBERING_OPTIONS,
    PAPER_SIZE_OPTIONS,
    STARTER_SECTION_OPTIONS,
    saveTemplateDefaults,
    suggestTypstFileName,
    TEMPLATE_PRESETS,
    type TemplatePresetId,
    type TitleLayout,
    type TypstTemplateOptions,
  } from './typst-template';

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let fileName = $state('main');
  let options = $state<TypstTemplateOptions>(createDefaultTemplateOptions());
  let busy = $state(false);
  let error = $state('');
  let wasOpen = false;
  let session = 0;

  let resolvedPath = $derived(
    fileName.trim() ? normalizeTypstFilePath(fileName) : 'typst/main.typ',
  );
  let generatedCode = $derived(
    generateTypstTemplate({
      ...options,
      bibliographyPath: bibliographyPathForTypstFile(resolvedPath),
    }),
  );
  let lineCount = $derived(generatedCode.trimEnd().split('\n').length);

  let activePreset = $derived.by<TemplatePresetId | null>(() => {
    for (const preset of TEMPLATE_PRESETS) {
      const entries = Object.entries(preset.settings) as [
        keyof typeof preset.settings,
        unknown,
      ][];
      if (entries.every(([key, value]) => options[key] === value)) {
        return preset.id;
      }
    }
    return null;
  });

  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) {
      untrack(() => {
        session++;
        const existing =
          workbench.snapshot?.typstFiles.map(({ path }) => path) ?? [];
        fileName = suggestTypstFileName(existing);
        options = createDefaultTemplateOptions(loadSavedTemplateDefaults());
        busy = false;
        error = '';
      });
    }
    wasOpen = isOpen;
  });

  function selectPreset(id: TemplatePresetId) {
    options = applyTemplatePreset(options, id);
  }

  function setTitleLayout(layout: TitleLayout) {
    options.titleLayout = layout;
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !fileName.trim()) return;
    const current = session;
    const targetPath = normalizeTypstFilePath(fileName);
    const content = generateTypstTemplate({
      ...options,
      bibliographyPath: bibliographyPathForTypstFile(targetPath),
    });
    busy = true;
    error = '';
    try {
      const file = await window.maple.typst.create(targetPath, content);
      saveTemplateDefaults(options);
      if (current === session && open) {
        workbench.openTab({ kind: 'typst', filePath: file.path });
        open = false;
      }
    } catch (failure) {
      if (current === session && open) error = errorMessage(failure);
    } finally {
      if (current === session) busy = false;
    }
  }

  interface CodeToken {
    text: string;
    color?: string;
    italic?: boolean;
    bold?: boolean;
  }

  function tokenizeTypstLine(line: string): CodeToken[] {
    if (/^\s*\/\//.test(line)) {
      return [{ text: line, color: 'var(--syn-comment)', italic: true }];
    }
    if (/^\s*=+\s/.test(line)) {
      return [{ text: line, bold: true }];
    }
    const tokens: CodeToken[] = [];
    const pattern =
      /(\/\/.*$)|("(?:[^"\\]|\\.)*")|(#(?:set|let|show|import|include|if|else|context)\b|\b(?:context|if|else|none|auto|true|false)\b)|(#?[\w-]+(?=[([]))|(\b\d+(?:\.\d+)?(?:pt|cm|mm|in|em|fr|%)\b)/g;
    let last = 0;
    for (const match of line.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > last) {
        tokens.push({ text: line.slice(last, index) });
      }
      const [full, comment, str, kw, fn, num] = match;
      if (comment) {
        tokens.push({
          text: full,
          color: 'var(--syn-comment)',
          italic: true,
        });
      } else if (str) {
        tokens.push({ text: full, color: 'var(--syn-string)' });
      } else if (kw) {
        tokens.push({ text: full, color: 'var(--syn-keyword)' });
      } else if (fn) {
        tokens.push({ text: full, color: 'var(--syn-function)' });
      } else if (num) {
        tokens.push({ text: full, color: 'var(--syn-number)' });
      } else {
        tokens.push({ text: full });
      }
      last = index + full.length;
    }
    if (last < line.length) {
      tokens.push({ text: line.slice(last) });
    }
    return tokens;
  }

  let highlightedLines = $derived(
    generatedCode.trimEnd().split('\n').map(tokenizeTypstLine),
  );

  const labelClass = 'text-xs text-muted-foreground';
  const sectionTitle = 'text-xs font-semibold text-foreground/85';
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
            onclick={() => selectPreset(preset.id)}
            class={cn(
              'h-6 rounded-sm px-2.5 text-xs outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40',
              activePreset === preset.id
                ? 'bg-background font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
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
              <Input
                placeholder="Paper title"
                bind:value={options.title}
                disabled={busy}
              />
            </label>
            <label class="grid gap-1">
              <span class={labelClass}>Subtitle</span>
              <Input
                placeholder="Optional subtitle"
                bind:value={options.subtitle}
                disabled={busy}
              />
            </label>
            <div class="grid grid-cols-2 gap-2">
              <label class="grid gap-1">
                <span class={labelClass}>Author / Student</span>
                <Input
                  placeholder="Full name"
                  bind:value={options.author}
                  disabled={busy}
                />
              </label>
              <label class="grid gap-1">
                <span class={labelClass}>Student ID</span>
                <Input
                  placeholder="e.g. 123456"
                  bind:value={options.studentId}
                  disabled={busy}
                />
              </label>
              <label class="grid gap-1">
                <span class={labelClass}>Course / Code</span>
                <Input
                  placeholder="e.g. CS-101"
                  bind:value={options.course}
                  disabled={busy}
                />
              </label>
              <label class="grid gap-1">
                <span class={labelClass}>Lecturer</span>
                <Input
                  placeholder="e.g. Prof. Smith"
                  bind:value={options.lecturer}
                  disabled={busy}
                />
              </label>
              <label class="grid gap-1">
                <span class={labelClass}>Institution</span>
                <Input
                  placeholder="University / Dept."
                  bind:value={options.institution}
                  disabled={busy}
                />
              </label>
              <label class="grid gap-1">
                <span class={labelClass}>Email</span>
                <Input
                  type="email"
                  placeholder="name@university.edu"
                  bind:value={options.email}
                  disabled={busy}
                />
              </label>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div class="grid gap-1">
                <span class={labelClass}>Date</span>
                <Select
                  label="Date"
                  bind:value={options.dateMode}
                  options={DATE_MODE_OPTIONS}
                />
              </div>
              {#if options.dateMode === 'custom'}
                <label class="grid gap-1">
                  <span class={labelClass}>Custom date</span>
                  <Input
                    placeholder="e.g. November 2026"
                    bind:value={options.customDate}
                    disabled={busy}
                  />
                </label>
              {/if}
            </div>
          </div>
        </section>

        <section aria-label="Document structure" class="grid gap-2.5 border-t pt-3">
          <h3 class={sectionTitle}>Structure</h3>
          <div class="flex items-center justify-between gap-2">
            <span class={labelClass}>Title placement</span>
            <div
              role="group"
              aria-label="Title placement"
              class="flex gap-0.5 rounded-md bg-muted p-0.5"
            >
              <button
                type="button"
                disabled={busy}
                aria-pressed={options.titleLayout === 'inline'}
                onclick={() => setTitleLayout('inline')}
                class={cn(
                  'h-6 rounded-sm px-2 text-xs outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40',
                  options.titleLayout === 'inline'
                    ? 'bg-background font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                First page
              </button>
              <button
                type="button"
                disabled={busy}
                aria-pressed={options.titleLayout === 'page'}
                onclick={() => setTitleLayout('page')}
                class={cn(
                  'h-6 rounded-sm px-2 text-xs outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40',
                  options.titleLayout === 'page'
                    ? 'bg-background font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                Title page
              </button>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            <Checkbox
              label="Abstract"
              bind:checked={options.abstract}
              disabled={busy}
            />
            <Checkbox
              label="Table of contents"
              bind:checked={options.toc}
              disabled={busy}
            />
            <Checkbox
              label="Bibliography"
              bind:checked={options.bibliography}
              disabled={busy}
            />
            <Checkbox
              label="Running header"
              bind:checked={options.runningHeader}
              disabled={busy}
            />
          </div>
          <div class="grid gap-1">
            <span class={labelClass}>Starter sections</span>
            <Select
              label="Starter sections"
              bind:value={options.starterSections}
              options={STARTER_SECTION_OPTIONS}
            />
          </div>
        </section>

        <section aria-label="Formatting and citations" class="grid gap-2.5 border-t pt-3 pb-1">
          <h3 class={sectionTitle}>Formatting & citations</h3>
          <div class="grid grid-cols-2 gap-2">
            <div class="grid gap-1">
              <span class={labelClass}>Language</span>
              <Select
                label="Language"
                bind:value={options.language}
                options={LANGUAGE_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Citation style</span>
              <Select
                label="Citation style"
                bind:value={options.citationStyle}
                options={CITATION_STYLE_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Page numbering</span>
              <Select
                label="Page numbering"
                bind:value={options.pageNumbering}
                options={PAGE_NUMBERING_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Heading numbering</span>
              <Select
                label="Heading numbering"
                bind:value={options.headingNumbering}
                options={HEADING_NUMBERING_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Paper size</span>
              <Select
                label="Paper size"
                bind:value={options.paperSize}
                options={PAPER_SIZE_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Margins</span>
              <Select
                label="Margins"
                bind:value={options.margin}
                options={MARGIN_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Font</span>
              <Select
                label="Font"
                bind:value={options.font}
                options={FONT_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Font size</span>
              <Select
                label="Font size"
                bind:value={options.fontSize}
                options={FONT_SIZE_OPTIONS}
              />
            </div>
            <div class="grid gap-1">
              <span class={labelClass}>Line spacing</span>
              <Select
                label="Line spacing"
                bind:value={options.lineSpacing}
                options={LINE_SPACING_OPTIONS}
              />
            </div>
          </div>
          <div class="flex flex-wrap gap-x-4 gap-y-2 pt-0.5 text-xs">
            <Checkbox
              label="Justify text"
              bind:checked={options.justify}
              disabled={busy}
            />
            <Checkbox
              label="First-line indent"
              bind:checked={options.firstLineIndent}
              disabled={busy}
            />
          </div>
        </section>
      </div>

      <section
        aria-label="Generated Typst preview"
        class="flex min-h-0 flex-col overflow-hidden rounded-md border bg-background"
      >
        <div class="flex h-7 shrink-0 items-center justify-between border-b bg-sidebar/60 px-2.5 text-xs text-muted-foreground">
          <span class="truncate font-mono">{resolvedPath}</span>
          <span class="shrink-0 text-2xs tabular-nums">{lineCount} lines</span>
        </div>
        <pre class="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs leading-[1.6] select-text"><code>{#each highlightedLines as tokens, i (i)}{#if i > 0}{'\n'}{/if}{#each tokens as token, j (j)}{#if token.color || token.italic || token.bold}<span style:color={token.color} class:italic={token.italic} class:font-semibold={token.bold}>{token.text}</span>{:else}{token.text}{/if}{/each}{/each}</code></pre>
      </section>
    </div>

    <div class="flex items-center justify-between gap-2 border-t pt-3">
      <div class="min-w-0 flex-1">
        {#if error}
          <p role="alert" class="truncate text-xs text-destructive">{error}</p>
        {/if}
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Button
          variant="outline"
          disabled={busy}
          onclick={() => { open = false; }}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant="default"
          disabled={busy || !fileName.trim()}
        >
          {busy ? 'Creating…' : 'Create file'}
        </Button>
      </div>
    </div>
  </form>
</Dialog>
