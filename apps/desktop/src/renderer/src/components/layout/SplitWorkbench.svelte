<script lang="ts">
  import { type Snippet, tick } from 'svelte';
  import { formatShortcut } from '../../lib/platform';
  import {
    type Pane,
    type PaneId,
    workbench,
  } from '../../lib/stores/workbench.svelte';
  import {
    computeRoundedPaneWidths,
    minAdjacentPaneWidth,
    resizeAdjacentPanes,
    SPLITTER_WIDTH,
    TAB_DRAG_MIME,
  } from '../../lib/workspace-layout';
  import ZiegelMark from '../ui/ZiegelMark.svelte';
  import { cn } from '../ui/utils';
  import TabBar from './TabBar.svelte';

  let {
    renderReader,
    renderNote,
    renderTypst,
    renderTypstPreview,
    renderTypstAsset,
    renderSource,
    renderLibrary,
    renderGraph,
  }: {
    renderReader: Snippet<[string]>;
    renderNote: Snippet<[string]>;
    renderTypst: Snippet<[string]>;
    renderTypstPreview: Snippet<[string]>;
    renderTypstAsset: Snippet<[string]>;
    renderSource: Snippet<[string]>;
    renderLibrary: Snippet;
    renderGraph: Snippet;
  } = $props();

  let width = $state(0);
  let resizingSplitter = $state<number | null>(null);
  let resizeStartX = 0;
  let resizeStartWeights: number[] = [];
  let dropPreview = $state<{
    paneId: PaneId;
    zone: 'left' | 'center' | 'right';
  } | null>(null);

  $effect(() => {
    workbench.setWorkbenchWidth(width);
  });

  $effect(() => {
    if (!workbench.draggedTab) dropPreview = null;
  });

  $effect(() => {
    const request = workbench.paneFocusRequest;
    if (!request) return;
    void tick().then(() => {
      const pane = workbench.getPane(request.paneId);
      if (!pane) return;
      const target = pane.activeId
        ? document.getElementById(`panel-${pane.activeId}`)
        : document.getElementById(`empty-pane-${pane.id}`);
      if (!target) return;
      if (
        document.activeElement &&
        target.contains(document.activeElement)
      ) {
        return;
      }
      target.focus({ preventScroll: true });
    });
  });

  let panes = $derived(workbench.panes);
  let paneWidths = $derived(
    computeRoundedPaneWidths(
      panes.map((pane) => pane.weight),
      width,
    ),
  );
  let gridColumns = $derived.by(() => {
    const count = panes.length;
    if (count <= 1) return 'minmax(0, 1fr)';
    if (width <= 0) {
      return panes.map((pane) => `minmax(0, ${pane.weight}fr)`).join(' 1px ');
    }
    const cols: string[] = [];
    for (let i = 0; i < count - 1; i++) {
      cols.push(`${paneWidths[i] ?? 0}px`, '1px');
    }
    cols.push('minmax(0, 1fr)');
    return cols.join(' ');
  });

  let mountedTabs = $derived(workbench.mountedTabs);
  let tabPaneMap = $derived.by(() => {
    const map = new Map<string, { pane: Pane; index: number }>();
    for (let index = 0; index < panes.length; index++) {
      const pane = panes[index];
      for (const tab of pane.tabs) {
        map.set(tab.id, { pane, index });
      }
    }
    return map;
  });

  const paneColumn = (index: number) => index * 2 + 1;
  const splitterColumn = (index: number) => index * 2 + 2;

  function startResize(event: PointerEvent, splitterIndex: number) {
    if (event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    resizingSplitter = splitterIndex;
    resizeStartX = event.clientX;
    resizeStartWeights = panes.map((pane) => pane.weight);
  }

  function moveResize(event: PointerEvent) {
    if (resizingSplitter === null) return;
    const nextWeights = resizeAdjacentPanes(
      resizeStartWeights,
      resizingSplitter,
      width,
      event.clientX - resizeStartX,
    );
    workbench.setPaneWeights(nextWeights);
  }

  function isTabDrag(event: DragEvent) {
    return (
      Boolean(workbench.draggedTab) &&
      (event.dataTransfer?.types.includes(TAB_DRAG_MIME) ?? true)
    );
  }

  function computeDropZone(
    event: DragEvent,
    pane: Pane,
  ): 'left' | 'center' | 'right' | null {
    const draggedId = workbench.draggedTab;
    if (!draggedId) return null;
    const origin = workbench.findTabLocation(draggedId);
    if (!origin) return null;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
    const canEdgeSplit =
      pane.tabs.length > 0 && workbench.canEdgeSplitTab(draggedId, pane.id);
    if (canEdgeSplit && ratio < 0.25) return 'left';
    if (canEdgeSplit && ratio > 0.75) return 'right';
    if (origin.pane.id !== pane.id) return 'center';
    return null;
  }

  function handlePaneDragOver(event: DragEvent, pane: Pane) {
    if (!isTabDrag(event)) return;
    const zone = computeDropZone(event, pane);
    if (!zone) {
      if (dropPreview?.paneId === pane.id) dropPreview = null;
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    dropPreview = { paneId: pane.id, zone };
  }

  function handlePaneDragLeave(event: DragEvent, pane: Pane) {
    const current = event.currentTarget as HTMLElement;
    if (current.contains(event.relatedTarget as Node | null)) return;
    if (dropPreview?.paneId === pane.id) dropPreview = null;
  }

  function handlePaneDrop(event: DragEvent, pane: Pane) {
    if (!isTabDrag(event)) return;
    const payload = event.dataTransfer?.getData(TAB_DRAG_MIME);
    const draggedId =
      payload && payload === workbench.draggedTab ? payload : null;
    const zone =
      dropPreview?.paneId === pane.id
        ? dropPreview.zone
        : computeDropZone(event, pane);
    dropPreview = null;
    workbench.draggedTab = null;
    if (!draggedId || !zone) return;
    event.preventDefault();
    if (zone === 'left' || zone === 'right') {
      workbench.moveTabToNewPane(draggedId, pane.id, zone);
    } else {
      workbench.moveTab(draggedId, pane.id);
    }
  }

  function splitterAriaValues(index: number) {
    const available = Math.max(1, width - (panes.length - 1) * SPLITTER_WIDTH);
    const leftW = paneWidths[index] ?? available / panes.length;
    const rightW = paneWidths[index + 1] ?? available / panes.length;
    const combined = Math.max(1, leftW + rightW);
    const minW = minAdjacentPaneWidth(combined);
    return {
      min: Math.round((minW / combined) * 100),
      max: Math.round(((combined - minW) / combined) * 100),
      now: Math.round((leftW / combined) * 100),
    };
  }
</script>

{#snippet emptyPane()}
  <div class="grid h-full place-items-center">
    <div class="grid justify-items-center gap-4 text-xs text-muted-foreground">
      <ZiegelMark size={32} class="text-muted-foreground opacity-10" />
      <div class="grid grid-cols-[auto_auto] gap-x-3 gap-y-1">
        <span>Open</span><kbd class="text-2xs">{formatShortcut('P')}</kbd>
        <span>New note</span><kbd class="text-2xs">{formatShortcut('N')}</kbd>
        <span>Commands</span><kbd class="text-2xs">{formatShortcut('K')}</kbd>
      </div>
    </div>
  </div>
{/snippet}

<div
  bind:clientWidth={width}
  class="relative grid min-h-0 min-w-0 flex-1 grid-rows-[34px_minmax(0,1fr)]"
  style:grid-template-columns={gridColumns}
>
  {#each panes as pane, index (pane.id)}
    <div class="row-start-1 min-w-0" style:grid-column={paneColumn(index)}>
      <TabBar {pane} paneIndex={index} paneCount={panes.length} />
    </div>

    {#if index < panes.length - 1}
      {@const aria = splitterAriaValues(index)}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A focusable ARIA separator is the window splitter control.) -->
      <div
        role="separator"
        tabindex="0"
        aria-label={`Resize panes ${index + 1} and ${index + 2}`}
        aria-orientation="vertical"
        aria-valuemin={aria.min}
        aria-valuemax={aria.max}
        aria-valuenow={aria.now}
        style:grid-column={splitterColumn(index)}
        class="group relative z-10 row-span-2 row-start-1 cursor-col-resize bg-border outline-none before:absolute before:inset-y-0 before:-inset-x-[3px] after:pointer-events-none after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:bg-primary/60 after:opacity-0 after:transition-opacity after:duration-100 motion-reduce:after:transition-none hover:after:opacity-100 hover:after:delay-150 focus-visible:after:opacity-100 data-[resizing=true]:after:opacity-100"
        data-resizing={resizingSplitter === index}
        onpointerdown={(event) => startResize(event, index)}
        onpointermove={moveResize}
        onlostpointercapture={() => {
          resizingSplitter = null;
        }}
        ondblclick={() => workbench.equalizeSplitter(index)}
        onkeydown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
            return;
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            workbench.resizeSplitter(
              index,
              event.key === 'ArrowLeft' ? -16 : 16,
            );
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            workbench.resizeSplitter(
              index,
              event.key === 'Home' ? -width : width,
            );
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            workbench.equalizeSplitter(index);
          }
        }}
      ></div>
    {/if}
  {/each}

  {#each mountedTabs as tab (tab.id)}
    {@const location = tabPaneMap.get(tab.id)}
    {#if location}
      <div
        id={`panel-${tab.id}`}
        role="tabpanel"
        tabindex="0"
        aria-labelledby={`tab-${tab.id}`}
        hidden={location.pane.activeId !== tab.id}
        style:grid-column={paneColumn(location.index)}
        onfocusin={() => workbench.focusPane(location.pane.id)}
        onpointerdown={() => workbench.focusPane(location.pane.id)}
        class={cn(
          'row-start-2 min-h-0 min-w-0 overflow-hidden outline-none',
          resizingSplitter !== null &&
            'pointer-events-none select-none [&_iframe]:pointer-events-none',
        )}
      >
        {#if tab.kind === 'reader'}
          {@const sourceId = tab.sourceId}
          {@render renderReader(sourceId)}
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
        {:else if tab.kind === 'graph'}
          {@render renderGraph()}
        {/if}
      </div>
    {/if}
  {/each}

  {#each panes as pane, index (pane.id)}
    {#if !pane.activeId}
      <div
        id={`empty-pane-${pane.id}`}
        role="presentation"
        tabindex="-1"
        style:grid-column={paneColumn(index)}
        onfocusin={() => workbench.focusPane(pane.id)}
        onpointerdown={() => workbench.focusPane(pane.id)}
        class="row-start-2 outline-none"
      >
        {@render emptyPane()}
      </div>
    {/if}

    {#if workbench.draggedTab}
      {@const previewZone =
        dropPreview?.paneId === pane.id ? dropPreview.zone : null}
      <div
        role="presentation"
        style:grid-column={paneColumn(index)}
        class="relative z-20 row-start-2"
        ondragover={(event) => handlePaneDragOver(event, pane)}
        ondragleave={(event) => handlePaneDragLeave(event, pane)}
        ondrop={(event) => handlePaneDrop(event, pane)}
      >
        {#if previewZone}
          <div
            class={cn(
              'pointer-events-none absolute rounded-md bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40 transition-all duration-120 motion-reduce:transition-none',
              previewZone === 'left' && 'inset-y-1 left-1 w-[calc(50%-0.25rem)]',
              previewZone === 'right' &&
                'inset-y-1 right-1 w-[calc(50%-0.25rem)]',
              previewZone === 'center' && 'inset-1',
            )}
          ></div>
        {/if}
      </div>
    {/if}
  {/each}
</div>
