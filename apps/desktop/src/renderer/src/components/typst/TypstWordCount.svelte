<script lang="ts">
  import { Tooltip } from 'bits-ui';
  import {
    displayTypstPath,
    type FileWordCount,
    formatWordCountLabel,
    formatWordCountTooltip,
    type WordStats,
  } from '@ziegel/editor/writing';

  interface Props {
    stats: WordStats;
    activeFilePath: string;
    rootFilePath: string;
  }

  let { stats, activeFilePath, rootFilePath }: Props = $props();

  let rootLabel = $derived(
    stats.files.length > 1 || rootFilePath !== activeFilePath
      ? displayTypstPath(rootFilePath)
      : '',
  );

  const numberFormat = new Intl.NumberFormat();
  const fmt = (value: number) => numberFormat.format(value);

  function fileRowTitle(file: FileWordCount): string {
    const parts = [`Body: ${fmt(file.words)}`];
    if (file.citationCount > 0) {
      parts.push(`Citations (${fmt(file.citationCount)}): ~${fmt(file.citationWords)}`);
    }
    if (file.otherWords > 0) {
      parts.push(`Other: ${fmt(file.otherWords)}`);
    }
    return `${displayTypstPath(file.path)} — ${parts.join(' · ')}`;
  }
</script>

<Tooltip.Root delayDuration={200}>
  <Tooltip.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        aria-label={[rootLabel, formatWordCountTooltip(stats)].filter(Boolean).join(' — ')}
        class="inline-flex h-5 cursor-default items-center rounded-sm px-1 text-2xs tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {formatWordCountLabel(stats)}
      </button>
    {/snippet}
  </Tooltip.Trigger>
  <Tooltip.Portal>
    <Tooltip.Content
      side="top"
      align="end"
      sideOffset={6}
      collisionPadding={8}
      class="ziegel-pop-in z-[60] w-56 rounded-md border bg-popover p-2.5 text-xs tabular-nums text-popover-foreground shadow-popover"
    >
      {#if stats.selection}
        <div class="mb-2 border-b border-border/70 pb-2">
          <div class="mb-1 text-2xs font-medium text-muted-foreground">Selection</div>
          <div class="space-y-0.5">
            <div class="flex items-center justify-between gap-3">
              <span class="font-medium text-foreground">Body text</span>
              <span class="font-medium text-foreground">{fmt(stats.selection.words)}</span>
            </div>
            {#if stats.selection.citationCount > 0}
              <div class="flex items-center justify-between gap-3 text-muted-foreground">
                <span>
                  Citations<span class="ml-1 text-2xs opacity-75">({fmt(stats.selection.citationCount)})</span>
                </span>
                <span>~{fmt(stats.selection.citationWords)}</span>
              </div>
            {/if}
            {#if stats.selection.otherWords > 0}
              <div class="flex items-center justify-between gap-3 text-muted-foreground">
                <span title="Headings, captions, footnotes, tables, titles, headers & footers">Other</span>
                <span>{fmt(stats.selection.otherWords)}</span>
              </div>
            {/if}
            {#if stats.selection.totalWords !== stats.selection.words}
              <div class="mt-1 flex items-center justify-between gap-3 border-t border-border/50 pt-1">
                <span class="text-muted-foreground">Total</span>
                <span class="font-medium text-foreground">
                  {stats.selection.citationWords > 0 ? '~' : ''}{fmt(stats.selection.totalWords)}
                </span>
              </div>
            {/if}
          </div>
        </div>
      {/if}

      {#if stats.selection || rootLabel}
        <div class="mb-1 flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
          {#if stats.selection}
            <span class="shrink-0">Document</span>
            {#if rootLabel}
              <span class="min-w-0 truncate font-normal" title={rootLabel}>{rootLabel}</span>
            {/if}
          {:else}
            <span class="min-w-0 truncate" title={rootLabel}>{rootLabel}</span>
          {/if}
        </div>
      {/if}

      <div class="space-y-0.5">
        <div class="flex items-center justify-between gap-3">
          <span class="font-medium text-foreground">Body text</span>
          <span class="font-medium text-foreground">{fmt(stats.words)}</span>
        </div>
        <div class="flex items-center justify-between gap-3 text-muted-foreground">
          <span>
            Citations{#if stats.citationCount > 0}<span class="ml-1 text-2xs opacity-75">({fmt(stats.citationCount)})</span>{/if}
          </span>
          <span>{stats.citationWords > 0 ? `~${fmt(stats.citationWords)}` : '0'}</span>
        </div>
        <div class="flex items-center justify-between gap-3 text-muted-foreground">
          <span title="Headings, captions, footnotes, tables, titles, headers & footers">Other</span>
          <span>{fmt(stats.otherWords)}</span>
        </div>
      </div>

      <div class="mt-1.5 flex items-center justify-between gap-3 border-t border-border/70 pt-1.5">
        <span class="text-muted-foreground">Total</span>
        <span class="font-medium text-foreground">
          {stats.citationWords > 0 ? '~' : ''}{fmt(stats.totalWords)}
        </span>
      </div>

      {#if stats.files.length > 1}
        <div class="mt-2 border-t border-border/70 pt-2">
          <div class="mb-1 flex items-center justify-between text-2xs font-medium text-muted-foreground">
            <span>Files</span>
            <span>{fmt(stats.files.length)}</span>
          </div>
          <div class="max-h-36 space-y-0.5 overflow-y-auto">
            {#each stats.files as file (file.path)}
              <div
                class="flex items-center justify-between gap-3"
                title={fileRowTitle(file)}
              >
                <span class={['min-w-0 truncate', file.path === activeFilePath ? 'font-medium text-foreground' : 'text-muted-foreground']}>
                  {displayTypstPath(file.path)}
                </span>
                <span class={['shrink-0', file.path === activeFilePath ? 'font-medium text-foreground' : 'text-muted-foreground']}>
                  {fmt(file.words)}
                </span>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </Tooltip.Content>
  </Tooltip.Portal>
</Tooltip.Root>
