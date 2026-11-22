<script lang="ts">
  import { formatShortcut } from '../../lib/platform';
  import type { Snippet } from 'svelte';
  import { type PaneId, workbench } from '../../lib/stores/workbench.svelte';
  import { cn } from '../ui/utils';
  import MapleMark from '../ui/MapleMark.svelte';
  import TabBar from './TabBar.svelte';

  let { renderPdf, renderNote, renderTypst, renderTypstPreview, renderTypstAsset, renderSource, renderLibrary }:
    {
      renderPdf: Snippet<[string]>;
      renderNote: Snippet<[string]>;
      renderTypst: Snippet<[string]>;
      renderTypstPreview: Snippet<[string]>;
      renderTypstAsset: Snippet<[string]>;
      renderSource: Snippet<[string]>;
      renderLibrary: Snippet;
    } = $props();
  let grid: HTMLDivElement;
  let width = $state(0);
  let resizing = $state(false);
  let dropTarget = $state<PaneId | null>(null);
  let leftWidth = $derived(Math.max(320, Math.min(width - 321, (width - 1) * workbench.splitRatio)));
  let tabs = $derived([
    ...workbench.left.tabs,
    ...(workbench.right?.tabs ?? []),
  ]);
  let rightTabs = $derived(
    new Set(workbench.right?.tabs.map((tab) => tab.id) ?? []),
  );

  function updateSplit(offset: number) {
    const available = width - 1;
    if (available < 640) return;
    workbench.setSplitRatio(Math.max(320, Math.min(available - 320, offset)) / available);
  }

  function resize(event: PointerEvent) {
    if (resizing) updateSplit(event.clientX - grid.getBoundingClientRect().left);
  }

  function receiveTab(event: DragEvent, pane: PaneId) {
    event.preventDefault();
    if (workbench.draggedTab && event.dataTransfer?.getData('application/x-maple-tab') === workbench.draggedTab)
      workbench.moveTab(workbench.draggedTab, pane);
    workbench.draggedTab = null;
    dropTarget = null;
  }

  const column = (pane: PaneId) => pane === 'left' ? 'col-start-1' : 'col-start-3';
</script>

{#snippet emptyPane()}
  <div class="grid h-full place-items-center">
    <div class="grid justify-items-center gap-4 text-xs text-muted-foreground">
      <MapleMark size={32} class="text-muted-foreground opacity-10" />
      <div class="grid grid-cols-[auto_auto] gap-x-3 gap-y-1">
        <span>Open</span><kbd class="text-2xs">{formatShortcut('P')}</kbd>
        <span>New note</span><kbd class="text-2xs">{formatShortcut('N')}</kbd>
        <span>Commands</span><kbd class="text-2xs">{formatShortcut('K')}</kbd>
      </div>
    </div>
  </div>
{/snippet}

<div
  bind:this={grid}
  bind:clientWidth={width}
  class="relative grid min-h-0 min-w-0 flex-1 grid-rows-[34px_minmax(0,1fr)]"
  style:grid-template-columns={workbench.right ? `${leftWidth}px 1px minmax(320px, 1fr)` : 'minmax(0, 1fr)'}
>
  <div class="col-start-1 row-start-1 min-w-0"><TabBar paneId="left" pane={workbench.left} /></div>
  {#if workbench.right}
    <div class="col-start-3 row-start-1 min-w-0"><TabBar paneId="right" pane={workbench.right} /></div>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A focusable ARIA separator is the window splitter control.) -->
    <div
      role="separator"
      tabindex="0"
      aria-label="Resize panes"
      aria-orientation="vertical"
      aria-valuemin={width > 641 ? Math.round(320 / (width - 1) * 100) : 50}
      aria-valuemax={width > 641 ? Math.round((width - 321) / (width - 1) * 100) : 50}
      aria-valuenow={width > 641 ? Math.round(leftWidth / (width - 1) * 100) : 50}
      class="group relative z-10 col-start-2 row-span-2 row-start-1 cursor-col-resize bg-border outline-none before:absolute before:inset-y-0 before:-inset-x-[3px] after:pointer-events-none after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:bg-primary/60 after:opacity-0 after:transition-opacity after:duration-100 motion-reduce:after:transition-none hover:after:opacity-100 hover:after:delay-150 focus-visible:after:opacity-100 data-[resizing=true]:after:opacity-100"
      data-resizing={resizing}
      onpointerdown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        resizing = true;
      }}
      onpointermove={resize}
      onlostpointercapture={() => { resizing = false; }}
      ondblclick={() => { workbench.setSplitRatio(0.5); }}
      onkeydown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          updateSplit(leftWidth + (event.key === 'ArrowLeft' ? -16 : 16));
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          updateSplit(event.key === 'Home' ? 0 : width);
        }
      }}
    ></div>
  {/if}
  {#each tabs as tab (tab.id)}
    {@const pane: PaneId = rightTabs.has(tab.id) ? 'right' : 'left'}
    <div
      id={`panel-${tab.id}`}
      role="tabpanel"
      tabindex="0"
      aria-labelledby={`tab-${tab.id}`}
      hidden={workbench[pane]?.activeId !== tab.id}
      onfocusin={() => { workbench.focusPane(pane); }}
      onpointerdown={() => { workbench.focusPane(pane); }}
      class={cn(column(pane), 'row-start-2 min-h-0 min-w-0 overflow-hidden', resizing && 'pointer-events-none select-none [&_iframe]:pointer-events-none')}
    >
      {#if tab.kind === 'pdf'}
        {@const sourceId = tab.sourceId}
        {@render renderPdf(sourceId)}
      {:else if tab.kind === 'note'}
        {@const notePath = tab.notePath}
        {@render renderNote(notePath)}
      {:else if tab.kind === 'typst'}
        {@const filePath = tab.filePath}
        {@render renderTypst(filePath)}
      {:else if tab.kind === 'typst-preview'}
        {@const filePath = tab.filePath}
        {@render renderTypstPreview(filePath)}
      {:else if tab.kind === 'typst-asset'}
        {@const filePath = tab.filePath}
        {@render renderTypstAsset(filePath)}
      {:else if tab.kind === 'source'}
        {@const sourceId = tab.sourceId}
        {@render renderSource(sourceId)}
      {:else if tab.kind === 'library'}
        {@render renderLibrary()}
      {/if}
    </div>
  {/each}
  {#each (['left', 'right'] as const) as pane (pane)}
    {#if workbench[pane] && !workbench[pane]?.activeId}
      <div role="presentation" onpointerdown={() => { workbench.focusPane(pane); }} class={cn(column(pane), 'row-start-2')}>
        {@render emptyPane()}
      </div>
    {/if}
    {#if workbench.draggedTab}
      <div
        role="presentation"
        class={cn('z-20 m-1 rounded-md transition-colors duration-120 motion-reduce:transition-none', workbench.right ? `${column(pane)} row-span-2 row-start-1` : `absolute inset-y-0 w-[calc(50%-0.5rem)] ${pane === 'left' ? 'left-0' : 'right-0'}`, dropTarget === pane && 'bg-[var(--maple-drop)] ring-1 ring-inset ring-primary/40')}
        ondragover={(event) => {
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          dropTarget = pane;
        }}
        ondragleave={() => { dropTarget = null; }}
        ondrop={(event) => receiveTab(event, pane)}
      ></div>
    {/if}
  {/each}
</div>
