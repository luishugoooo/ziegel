<script lang="ts">
  import { formatShortcut } from '../../lib/platform';
  import { BookOpen, Columns2, Ellipsis, Eye, FileCode2, Image, Library, NotebookText, Pencil, X } from 'lucide-svelte';
  import { type OpenTab, type Pane, type PaneId, siblingPane, workbench } from '../../lib/stores/workbench.svelte';
  import { disambiguateTabPaths } from '../../lib/typst-tree';
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Tooltip from '../ui/Tooltip.svelte';

  let { paneId, pane }: { paneId: PaneId; pane: Pane } = $props();
  let focused = $derived(workbench.focusedPane === paneId);
  let strip: HTMLDivElement;
  let stripWidth = $state(0);
  let tabsWidth = $state(0);
  let scrollLeft = $state(0);
  let mask = $derived(`linear-gradient(to right, ${scrollLeft > 0 ? 'transparent, black 16px' : 'black'}, black calc(100% - 16px), ${Math.ceil(scrollLeft + stripWidth) < tabsWidth ? 'transparent' : 'black'})`);
  const icons = { pdf: BookOpen, note: NotebookText, typst: FileCode2, 'typst-preview': Eye, 'typst-asset': Image, library: Library, source: Pencil };

  let openFilePaths = $derived(
    [...workbench.left.tabs, ...(workbench.right?.tabs ?? [])]
      .filter((tab): tab is Extract<OpenTab, { filePath: string }> => 'filePath' in tab)
      .map((tab) => tab.filePath),
  );
  let disambiguated = $derived(disambiguateTabPaths(openFilePaths));

  function labelParts(tab: OpenTab): { dir: string; text: string } {
    const snapshot = workbench.snapshot;
    if ('sourceId' in tab) {
      return {
        dir: '',
        text: snapshot?.project.sources.find(({ id }) => id === tab.sourceId)?.title ?? 'Source removed',
      };
    }
    if ('notePath' in tab) {
      return {
        dir: '',
        text: snapshot?.notes.find(({ path }) => path === tab.notePath)?.title ?? tab.notePath.split('/').at(-1) ?? tab.notePath,
      };
    }
    if ('filePath' in tab) {
      const entry = disambiguated.get(tab.filePath) ?? {
        dir: '',
        name: tab.filePath.split('/').at(-1) ?? tab.filePath,
      };
      return {
        dir: entry.dir,
        text: tab.kind === 'typst-preview' ? `${entry.name} — Preview` : entry.name,
      };
    }
    return { dir: '', text: 'Library' };
  }

  function label(tab: OpenTab) {
    const parts = labelParts(tab);
    return parts.dir ? `${parts.dir}/${parts.text}` : parts.text;
  }

  function titleFor(tab: OpenTab) {
    if ('filePath' in tab) {
      const relative = tab.filePath.startsWith('typst/')
        ? tab.filePath.slice('typst/'.length)
        : tab.filePath;
      return tab.kind === 'typst-preview' ? `${relative} — Preview` : relative;
    }
    return label(tab);
  }

  function navigate(event: KeyboardEvent, index: number) {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const last = pane.tabs.length - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : event.key === 'ArrowLeft' ? (index <= 0 ? last : index - 1)
      : (index >= last ? 0 : index + 1);
    const id = pane.tabs[next]?.id;
    if (!id) return;
    workbench.activate(paneId, id);
    document.getElementById(`tab-${id}`)?.focus();
  }

  $effect(() => {
    if (pane.activeId) document.getElementById(`tab-${pane.activeId}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
</script>

<div class="chrome relative flex h-8.5 min-w-0 items-stretch bg-sidebar before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-sidebar-border">
  <div
    bind:this={strip}
    bind:clientWidth={stripWidth}
    onscroll={() => { scrollLeft = strip.scrollLeft; }}
    onwheel={(event) => { if (!event.deltaX) strip.scrollLeft += event.deltaY; }}
    class="relative min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
    style:mask-image={mask}
  >
    <div role="tablist" aria-label={`${paneId} pane tabs`} bind:clientWidth={tabsWidth} class="flex h-full w-max items-stretch">
      {#each pane.tabs as tab, index (tab.id)}
        {@const active = tab.id === pane.activeId}
        {@const Icon = icons[tab.kind]}
        {@const parts = labelParts(tab)}
        <div
          role="presentation"
          draggable="true"
          ondragstart={(event) => {
            if (!event.dataTransfer) return;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-maple-tab', tab.id);
            workbench.draggedTab = tab.id;
          }}
          ondragend={() => { workbench.draggedTab = null; }}
          class={['group relative flex max-w-50 min-w-0 items-center border-r border-sidebar-border text-xs transition-colors duration-100 motion-reduce:transition-none', active ? 'bg-background text-foreground' : 'text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground']}
        >
          {#if active}
            <span class="absolute inset-x-0 top-0 h-0.5" class:bg-maple-indicator={focused} class:bg-maple-indicator-idle={!focused}></span>
          {/if}
          <button
            role="tab"
            id={`tab-${tab.id}`}
            aria-controls={`panel-${tab.id}`}
            aria-selected={active}
            aria-label={tab.dirty ? `${label(tab)} (unsaved changes)` : undefined}
            tabindex={active ? 0 : -1}
            title={titleFor(tab)}
            class="flex h-full min-w-0 items-center gap-1.5 rounded-sm pr-1.5 pl-2.5 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60"
            onclick={() => workbench.activate(paneId, tab.id)}
            ondblclick={() => workbench.activate(paneId, tab.id, true)}
            onkeydown={(event) => navigate(event, index)}
          >
            <Icon size={14} strokeWidth={1.75} class="shrink-0" />
            <span class="truncate" class:italic={tab.preview}>{#if parts.dir}<span class="text-muted-foreground">{parts.dir}/</span>{/if}{parts.text}</span>
          </button>
          <button
            aria-label={`Close ${label(tab)}`}
            class={['group/close mr-2 grid size-4 shrink-0 place-items-center rounded-sm outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60', !active && !tab.dirty && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100']}
            onclick={() => workbench.closeTab(paneId, tab.id)}
          >
            {#if tab.dirty}
              <span class="size-1.5 rounded-full bg-foreground/50 group-hover/close:hidden group-focus-visible/close:hidden"></span>
              <X size={12} strokeWidth={1.75} class="hidden group-hover/close:block group-focus-visible/close:block" />
            {:else}
              <X size={12} strokeWidth={1.75} />
            {/if}
          </button>
        </div>
      {/each}
    </div>
  </div>
  <div class="flex shrink-0 items-center gap-0.5 px-1 text-muted-foreground">
    <Tooltip label="Split right" shortcut={formatShortcut('\\')}>
      {#snippet trigger(props)}
        <Button {...props} size="icon" aria-label="Split right" onclick={() => workbench.splitRight()}><Columns2 size={14} strokeWidth={1.75} /></Button>
      {/snippet}
    </Tooltip>
    <DropdownMenu label="Pane actions" title="Pane actions" align="end" items={[
      { label: 'Close other tabs', disabled: pane.tabs.length < 2, action: () => workbench.closeOthers(paneId) },
      { label: 'Move to other pane', disabled: !pane.activeId, action: () => { if (pane.activeId) workbench.moveTab(pane.activeId, siblingPane(paneId)); } },
      { separator: true },
      { label: 'Close pane', disabled: !workbench.right, action: () => workbench.closePane(paneId) },
    ]}>
      {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
    </DropdownMenu>
  </div>
</div>
