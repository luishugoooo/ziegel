<script lang="ts">
  import { computeLineDiff, type DiffLine } from '@ziegel/sync-core/diff';
  import { untrack } from 'svelte';
  import type {
    FileHistoryPreview,
    FileRevision,
    FileRevisionFrontier,
  } from '../../../../shared/ipc';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Dialog from '../ui/Dialog.svelte';

  interface Props {
    open?: boolean;
    filePath: string;
  }

  let { open = $bindable(false), filePath }: Props = $props();

  type ViewMode = 'diff' | 'vs-current' | 'raw';

  let revisions = $state.raw<FileRevision[]>([]);
  let readOnly = $state(false);
  let selectedId = $state<string | null>(null);
  let viewMode = $state<ViewMode>('diff');
  let loading = $state(false);
  let loadingPreview = $state(false);
  let restoring = $state(false);
  let error = $state('');
  let preview = $state.raw<FileHistoryPreview | null>(null);
  let loadRequest = 0;
  let previewRequest = 0;

  function cloneFrontiers(
    frontiers: readonly FileRevisionFrontier[],
  ): FileRevisionFrontier[] {
    return frontiers.map(({ peer, counter }) => ({ peer, counter }));
  }

  let fileLabel = $derived(
    filePath
      .replace(/^(notes|typst)\//, '')
      .replace(/\.md$/i, ''),
  );
  let selectedIndex = $derived(
    revisions.findIndex((rev) => rev.id === selectedId),
  );
  let selectedRevision = $derived(
    selectedIndex >= 0 ? revisions[selectedIndex] : null,
  );
  let previousRevision = $derived(
    selectedIndex >= 0 && selectedIndex + 1 < revisions.length
      ? revisions[selectedIndex + 1]
      : null,
  );
  let isCurrentSelected = $derived(selectedIndex === 0);
  let isReadOnly = $derived(
    readOnly ||
      !workbench.syncStatus.remoteProjectId ||
      workbench.syncStatus.role === 'viewer' ||
      workbench.syncStatus.state === 'paused' ||
      workbench.syncStatus.state === 'fenced-update-required' ||
      workbench.syncStatus.state === 'revoked',
  );

  let diffLines = $derived.by<DiffLine[]>(() => {
    if (!preview) return [];
    if (viewMode === 'vs-current') {
      return computeLineDiff(preview.currentContent, preview.content);
    }
    return computeLineDiff(preview.previousContent ?? '', preview.content);
  });

  function formatTimestamp(ts: number | null): string {
    if (ts === null) return 'Earlier revision';
    const date = new Date(ts * 1000);
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const isYesterday =
      date.getFullYear() === yesterday.getFullYear() &&
      date.getMonth() === yesterday.getMonth() &&
      date.getDate() === yesterday.getDate();
    const time = date.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
    if (sameDay) return `Today, ${time}`;
    if (isYesterday) return `Yesterday, ${time}`;
    const day = date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    });
    return `${day}, ${time}`;
  }

  async function loadHistory(path: string) {
    const requestId = ++loadRequest;
    loading = true;
    error = '';
    revisions = [];
    selectedId = null;
    preview = null;
    try {
      const result = await window.ziegel.sync.listFileHistory(path);
      if (requestId !== loadRequest) return;
      revisions = result.revisions;
      readOnly = result.readOnly;
      selectedId = result.revisions[0]?.id ?? null;
    } catch (cause) {
      if (requestId !== loadRequest) return;
      error = errorMessage(cause);
    } finally {
      if (requestId === loadRequest) loading = false;
    }
  }

  async function loadPreview(
    path: string,
    rev: FileRevision,
    previousRev: FileRevision | null,
  ) {
    const requestId = ++previewRequest;
    loadingPreview = true;
    error = '';
    try {
      const result = await window.ziegel.sync.previewFileRevision(
        path,
        cloneFrontiers(rev.frontiers),
        previousRev ? cloneFrontiers(previousRev.frontiers) : null,
      );
      if (requestId !== previewRequest) return;
      preview = result;
    } catch (cause) {
      if (requestId !== previewRequest) return;
      preview = null;
      error = errorMessage(cause);
    } finally {
      if (requestId === previewRequest) loadingPreview = false;
    }
  }

  $effect(() => {
    if (!open || !filePath) return;
    const path = filePath;
    untrack(() => {
      viewMode = 'diff';
      void loadHistory(path);
    });
  });

  $effect(() => {
    if (!open || !filePath || !selectedRevision) return;
    const path = filePath;
    const rev = selectedRevision;
    const prev = previousRevision;
    const current = isCurrentSelected;
    untrack(() => {
      if (current && viewMode === 'vs-current') {
        viewMode = 'diff';
      }
      void loadPreview(path, rev, prev);
    });
  });

  async function restoreSelected() {
    if (!selectedRevision || isCurrentSelected || isReadOnly || restoring) return;
    restoring = true;
    error = '';
    try {
      const result = await window.ziegel.sync.restoreFileRevision(
        filePath,
        cloneFrontiers(selectedRevision.frontiers),
      );
      workbench.notify(
        result.restored ? 'Revision restored' : 'File already matches this revision',
        result.restored ? 'success' : 'info',
      );
      open = false;
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      restoring = false;
    }
  }
</script>

<Dialog
  bind:open
  title={`History · ${fileLabel || 'File'}`}
  busy={restoring}
  flush
  class="max-w-3xl"
>
  <div class="flex h-[min(68vh,500px)] min-h-0 flex-col overflow-hidden rounded-[inherit]">
    <header class="chrome flex h-10 shrink-0 items-center border-b px-4 pr-10">
      <h2 class="truncate text-base font-semibold">History · {fileLabel || 'File'}</h2>
    </header>

    <div class="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[208px_1fr]">
      <div
        class="chrome flex min-h-0 flex-col gap-0.5 overflow-y-auto border-b border-sidebar-border bg-sidebar p-1.5 md:border-r md:border-b-0"
        role="listbox"
        aria-label="File revisions"
      >
        {#if loading}
          <p class="px-2 py-2 text-xs text-muted-foreground">Loading history…</p>
        {:else if revisions.length === 0}
          <p class="px-2 py-2 text-xs text-muted-foreground">No revisions yet.</p>
        {:else}
          {#each revisions as rev, index (rev.id)}
            {@const selected = rev.id === selectedId}
            <button
              type="button"
              role="option"
              aria-selected={selected}
              class={[
                'flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left outline-none transition-colors duration-100 motion-reduce:transition-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60',
                selected
                  ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                  : 'hover:bg-sidebar-accent/60',
              ]}
              onclick={() => {
                selectedId = rev.id;
              }}
            >
              <div class="flex items-center justify-between gap-1.5 text-xs tabular-nums">
                <span class="truncate">{formatTimestamp(rev.timestamp)}</span>
                {#if index === 0}
                  <span class="shrink-0 text-2xs font-normal text-muted-foreground">Current</span>
                {:else if rev.isRestore}
                  <span class="shrink-0 text-2xs font-normal text-muted-foreground">Restored</span>
                {/if}
              </div>
              {#if rev.author?.name}
                <span class="truncate text-2xs font-normal text-muted-foreground">
                  {rev.author.name}
                </span>
              {/if}
            </button>
          {/each}
        {/if}
      </div>

      <div class="flex min-h-0 min-w-0 flex-col bg-background">
        <div class="chrome flex h-8 shrink-0 items-center justify-between gap-2 border-b px-2.5">
          <div class="flex items-center gap-0.5 rounded-md bg-muted p-0.5 text-xs">
            <button
              type="button"
              class="rounded-sm px-2 py-0.5 outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              class:bg-background={viewMode === 'diff'}
              class:text-foreground={viewMode === 'diff'}
              class:font-medium={viewMode === 'diff'}
              class:text-muted-foreground={viewMode !== 'diff'}
              aria-pressed={viewMode === 'diff'}
              onclick={() => {
                viewMode = 'diff';
              }}
            >
              Diff
            </button>
            {#if !isCurrentSelected && selectedRevision}
              <button
                type="button"
                class="rounded-sm px-2 py-0.5 outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                class:bg-background={viewMode === 'vs-current'}
                class:text-foreground={viewMode === 'vs-current'}
                class:font-medium={viewMode === 'vs-current'}
                class:text-muted-foreground={viewMode !== 'vs-current'}
                aria-pressed={viewMode === 'vs-current'}
                onclick={() => {
                  viewMode = 'vs-current';
                }}
              >
                Vs current
              </button>
            {/if}
            <button
              type="button"
              class="rounded-sm px-2 py-0.5 outline-none transition-colors duration-100 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              class:bg-background={viewMode === 'raw'}
              class:text-foreground={viewMode === 'raw'}
              class:font-medium={viewMode === 'raw'}
              class:text-muted-foreground={viewMode !== 'raw'}
              aria-pressed={viewMode === 'raw'}
              onclick={() => {
                viewMode = 'raw';
              }}
            >
              Raw
            </button>
          </div>

          <div class="flex items-center gap-2">
            {#if isReadOnly}
              <span class="text-2xs text-muted-foreground">Read-only</span>
            {/if}
            {#if selectedRevision && !isCurrentSelected}
              <Button
                variant="default"
                size="sm"
                disabled={isReadOnly || restoring || loadingPreview || !preview}
                onclick={() => void restoreSelected()}
              >
                {restoring ? 'Restoring…' : 'Restore'}
              </Button>
            {/if}
          </div>
        </div>

        <div class="min-h-0 flex-1 overflow-auto">
          {#if error}
            <p role="alert" class="p-3 text-xs text-destructive">{error}</p>
          {:else if loading || loadingPreview}
            <p class="p-3 text-xs text-muted-foreground">Loading…</p>
          {:else if !preview}
            <p class="p-3 text-xs text-muted-foreground">Select a revision to inspect.</p>
          {:else if viewMode === 'raw'}
            {#if preview.content === ''}
              <p class="p-3 text-xs text-muted-foreground">Empty file.</p>
            {:else}
              <pre class="p-3 font-mono text-xs leading-[1.6] whitespace-pre-wrap break-words text-foreground">{preview.content}</pre>
            {/if}
          {:else if diffLines.length === 0}
            <p class="p-3 text-xs text-muted-foreground">Empty file.</p>
          {:else}
            <div class="py-1 font-mono text-xs leading-[1.6]">
              {#each diffLines as line, idx (idx)}
                <div
                  class="flex px-2.5 whitespace-pre-wrap break-words {line.kind === 'added'
                    ? 'bg-ziegel-success/12 text-foreground'
                    : line.kind === 'removed'
                      ? 'bg-destructive/10 text-foreground'
                      : 'text-muted-foreground'}"
                >
                  <span
                    class="w-4 shrink-0 select-none"
                    class:text-ziegel-success={line.kind === 'added'}
                    class:text-destructive={line.kind === 'removed'}
                    >{line.kind === 'added'
                      ? '+'
                      : line.kind === 'removed'
                        ? '-'
                        : ' '}</span
                  >
                  <span class="min-w-0 flex-1">{line.text || ' '}</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
</Dialog>
