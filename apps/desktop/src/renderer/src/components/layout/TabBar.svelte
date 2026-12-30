<script lang="ts">
  import { secondaryAttachmentName, sourceAttachment } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import {
    BookOpen,
    Globe,
    Columns2,
    Ellipsis,
    Eye,
    FileCode2,
    Image,
    Library,
    NotebookText,
    PenTool,
    Pencil,
    Share2,
    X,
  } from 'lucide-svelte';
  import { formatShortcut } from '@ziegel/editor/core';
  import {
    type OpenTab,
    type Pane,
    workbench,
  } from '../../lib/stores/workbench.svelte';
  import { disambiguateTabPaths } from '../../lib/typst-tree';
  import { TAB_DRAG_MIME } from '../../lib/workspace-layout';
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Tooltip from '../ui/Tooltip.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let {
    pane,
    paneIndex,
    paneCount,
  }: { pane: Pane; paneIndex: number; paneCount: number } = $props();
  let focused = $derived(workbench.layout.focusedPaneId === pane.id);
  let strip: HTMLDivElement;
  let stripWidth = $state(0);
  let tabsWidth = $state(0);
  let scrollLeft = $state(0);
  let dropIndex = $state<number | null>(null);
  let suppressTriggerFocus = false;
  let mask = $derived(
    `linear-gradient(to right, ${scrollLeft > 0 ? 'transparent, black 16px' : 'black'}, black calc(100% - 16px), ${Math.ceil(scrollLeft + stripWidth) < tabsWidth ? 'transparent' : 'black'})`,
  );
  const icons = {
    reader: BookOpen,
    note: NotebookText,
    typst: FileCode2,
    'typst-preview': Eye,
    'typst-asset': Image,
    library: Library,
    graph: Share2,
    'paper-graph': Share2,
    source: Pencil,
  };

  let openFilePaths = $derived(
    workbench.layout.allTabs
      .filter(
        (tab): tab is Extract<OpenTab, { filePath: string }> =>
          'filePath' in tab,
      )
      .map((tab) => tab.filePath),
  );
  let disambiguated = $derived(disambiguateTabPaths(openFilePaths));

  $effect(() => {
    if (!workbench.layout.draggedTab) dropIndex = null;
  });

  function labelParts(tab: OpenTab): { dir: string; text: string } {
    if ('sourceId' in tab) {
      const source = workbench.workspace.sourcesById.get(tab.sourceId);
      if (tab.kind === 'reader') {
        const file = source && sourceAttachment(source, tab.attachmentSha256);
        const name = source && file && secondaryAttachmentName(source, file);
        if (name) return { dir: '', text: name };
      }
      return {
        dir: '',
        text:
          workbench.workspace.sourcesById.get(tab.sourceId)?.title ??
          'Source removed',
      };
    }
    if ('notePath' in tab) {
      return {
        dir: '',
        text:
          workbench.workspace.notesByPath.get(tab.notePath)?.title ??
          tab.notePath.split('/').at(-1) ??
          tab.notePath,
      };
    }
    if ('filePath' in tab) {
      const entry = disambiguated.get(tab.filePath) ?? {
        dir: '',
        name: tab.filePath.split('/').at(-1) ?? tab.filePath,
      };
      return {
        dir: entry.dir,
        text:
          tab.kind === 'typst-preview'
            ? `${entry.name} — Preview`
            : entry.name,
      };
    }
    if (tab.kind === 'graph') return { dir: '', text: 'Citation Graph' };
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
    if (tab.kind === 'paper-graph') return `${label(tab)} — Citation Graph`;
    return label(tab);
  }

  function navigate(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const last = pane.tabs.length - 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : event.key === 'ArrowLeft'
            ? index <= 0
              ? last
              : index - 1
            : index >= last
              ? 0
              : index + 1;
    const id = pane.tabs[next]?.id;
    if (!id) return;
    workbench.layout.activate(pane.id, id);
    document.getElementById(`tab-${id}`)?.focus();
  }

  function isTabDrag(event: DragEvent) {
    return (
      Boolean(workbench.layout.draggedTab) &&
      (event.dataTransfer?.types.includes(TAB_DRAG_MIME) ?? true)
    );
  }

  function isNoopDropIndex(candidate: number) {
    const draggedId = workbench.layout.draggedTab;
    if (!draggedId) return true;
    const sameIndex = pane.tabs.findIndex((tab) => tab.id === draggedId);
    return (
      sameIndex >= 0 && (candidate === sameIndex || candidate === sameIndex + 1)
    );
  }

  let visibleDropIndex = $derived(
    dropIndex !== null && !isNoopDropIndex(dropIndex) ? dropIndex : null,
  );

  function handleTabDragOver(event: DragEvent, index: number) {
    if (!isTabDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dropIndex = event.clientX < rect.left + rect.width / 2 ? index : index + 1;
  }

  function handleStripDragOver(event: DragEvent) {
    if (!isTabDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    dropIndex = pane.tabs.length;
  }

  function handleStripDragLeave(event: DragEvent) {
    const current = event.currentTarget as HTMLElement;
    if (current.contains(event.relatedTarget as Node | null)) return;
    dropIndex = null;
  }

  function handleStripDrop(event: DragEvent) {
    if (!isTabDrag(event)) return;
    event.preventDefault();
    const payload = event.dataTransfer?.getData(TAB_DRAG_MIME);
    const draggedId =
      payload && payload === workbench.layout.draggedTab ? payload : null;
    const targetIndex = dropIndex;
    const noop = targetIndex === null || isNoopDropIndex(targetIndex);
    dropIndex = null;
    workbench.layout.draggedTab = null;
    if (draggedId && targetIndex !== null && !noop) {
      workbench.layout.moveTab(draggedId, pane.id, targetIndex);
    }
  }

  function revealActionFor(tab: OpenTab): (() => void) | null {
    if (tab.kind === 'note') {
      return () => void workbench.workspace.run(() => window.ziegel.notes.reveal(tab.notePath));
    }
    if (tab.kind === 'reader' || tab.kind === 'source') {
      const source = workbench.workspace.sourcesById.get(tab.sourceId);
      if (!source?.attachments.length) return null;
      return () =>
        void workbench.workspace.run(() => window.ziegel.sources.revealAttachment(tab.sourceId, tab.attachmentSha256));
    }
    if ('filePath' in tab) {
      return () =>
        void workbench.workspace.run(() => window.ziegel.typst.reveal(tab.filePath));
    }
    return null;
  }

  $effect(() => {
    void stripWidth;
    if (pane.activeId) {
      const el = document.getElementById(`tab-${pane.activeId}`);
      (el?.parentElement ?? el)?.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
      });
    }
  });
</script>

<div
  role="presentation"
  onfocusin={() => workbench.layout.focusPane(pane.id)}
  onpointerdown={() => workbench.layout.focusPane(pane.id)}
  class={cn(
    'chrome relative flex h-8.5 min-w-0 items-stretch bg-sidebar after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-sidebar-border',
    focused &&
      pane.tabs.length === 0 &&
      paneCount > 1 &&
      'before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-ziegel-indicator',
  )}
>
  <div
    role="presentation"
    bind:this={strip}
    bind:clientWidth={stripWidth}
    onscroll={() => {
      scrollLeft = strip.scrollLeft;
    }}
    onwheel={(event) => {
      if (!event.deltaX) strip.scrollLeft += event.deltaY;
    }}
    ondragover={handleStripDragOver}
    ondragleave={handleStripDragLeave}
    ondrop={handleStripDrop}
    class={cn(
      'relative min-w-0 flex-1 overflow-x-auto scroll-px-4 [scrollbar-width:none]',
      pane.tabs.length === 0 &&
        visibleDropIndex === 0 &&
        'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40',
    )}
    style:mask-image={mask}
  >
    <div
      role="tablist"
      aria-label={`Pane ${paneIndex + 1} tabs`}
      bind:clientWidth={tabsWidth}
      class="flex h-full min-w-full w-max items-stretch"
    >
      {#each pane.tabs as tab, index (tab.id)}
        {const active = $derived(tab.id === pane.activeId)}
        {const tabSource = $derived(tab.kind === 'reader' ? workbench.workspace.sourcesById.get(tab.sourceId) : undefined)}
        {const Icon = $derived(
          tab.kind === 'reader' && tabSource && sourceAttachment(tabSource, tab.attachmentSha256)?.kind === 'snapshot'
            ? Globe
            : tab.kind === 'note' && tab.notePath.toLowerCase().endsWith('.zcanvas')
              ? PenTool
              : icons[tab.kind],
        )}
        {const parts = $derived(labelParts(tab))}
        {const revealAction = $derived(revealActionFor(tab))}
        <ContextMenu.Root>
          <ContextMenu.Trigger>
            {#snippet child({ props })}
              <div
                {...props}
                role="presentation"
                draggable="true"
                onmousedown={(event) => {
                  if (event.button === 1) event.preventDefault();
                }}
                onauxclick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    workbench.layout.closeTab(pane.id, tab.id);
                  }
                }}
                ondragstart={(event) => {
                  if (!event.dataTransfer) return;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData(TAB_DRAG_MIME, tab.id);
                  workbench.layout.draggedTab = tab.id;
                }}
                ondragover={(event) => handleTabDragOver(event, index)}
                ondragend={() => {
                  workbench.layout.draggedTab = null;
                  dropIndex = null;
                }}
                style:max-width={stripWidth > 0
                  ? `${Math.min(200, stripWidth)}px`
                  : undefined}
                class={[
                  'group relative flex max-w-50 min-w-0 items-center border-r border-sidebar-border text-xs transition-colors duration-100 motion-reduce:transition-none',
                  active
                    ? 'bg-background text-foreground'
                    : 'text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground',
                  workbench.layout.draggedTab === tab.id && 'opacity-50',
                ]}
              >
                {#if active}
                  <span
                    class={[
                      'absolute inset-x-0 top-0 h-0.5',
                      focused ? 'bg-ziegel-indicator' : 'bg-ziegel-indicator-idle',
                    ]}
                  ></span>
                {/if}
                {#if visibleDropIndex === index}
                  <span
                    class="pointer-events-none absolute inset-y-1 left-0 z-10 w-0.5 rounded-full bg-primary"
                  ></span>
                {:else if index === pane.tabs.length - 1 && visibleDropIndex === pane.tabs.length}
                  <span
                    class="pointer-events-none absolute inset-y-1 right-0 z-10 w-0.5 rounded-full bg-primary"
                  ></span>
                {/if}
                <button
                  role="tab"
                  id={`tab-${tab.id}`}
                  aria-controls={`panel-${tab.id}`}
                  aria-selected={active}
                  aria-label={tab.dirty
                    ? `${label(tab)} (unsaved changes)`
                    : undefined}
                  tabindex={active ? 0 : -1}
                  title={titleFor(tab)}
                  class="flex h-full min-w-0 items-center gap-1.5 rounded-sm pr-1.5 pl-2.5 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60"
                  onclick={() => workbench.layout.activate(pane.id, tab.id)}
                  ondblclick={() => workbench.layout.activate(pane.id, tab.id, true)}
                  onkeydown={(event) => navigate(event, index)}
                >
                  <Icon size={14} strokeWidth={1.75} class="shrink-0" />
                  <span class={['truncate', tab.preview && 'italic']}
                    >{#if parts.dir}<span class="text-muted-foreground"
                        >{parts.dir}/</span
                      >{/if}{parts.text}</span
                  >
                </button>
                <button
                  aria-label={`Close ${label(tab)}`}
                  class={[
                    'group/close mr-2 grid size-4 shrink-0 place-items-center rounded-sm outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60',
                    !active &&
                      !tab.dirty &&
                      'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                  ]}
                  onclick={() => workbench.layout.closeTab(pane.id, tab.id)}
                >
                  {#if tab.dirty}
                    <span
                      class="size-1.5 rounded-full bg-foreground/50 group-hover/close:hidden group-focus-visible/close:hidden"
                    ></span>
                    <X
                      size={12}
                      strokeWidth={1.75}
                      class="hidden group-hover/close:block group-focus-visible/close:block"
                    />
                  {:else}
                    <X size={12} strokeWidth={1.75} />
                  {/if}
                </button>
              </div>
            {/snippet}
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content class={menuSurface}>
              <ContextMenu.Item
                class={menuItem}
                onSelect={() => workbench.layout.closeTab(pane.id, tab.id)}
              >
                <span>Close</span>
                {#if active && focused}
                  <kbd class="ml-auto pl-3 text-2xs text-muted-foreground"
                    >{formatShortcut('W')}</kbd
                  >
                {/if}
              </ContextMenu.Item>
              <ContextMenu.Item
                class={menuItem}
                disabled={pane.tabs.length < 2}
                onSelect={() => workbench.layout.closeOthers(pane.id, tab.id)}
              >
                Close other tabs
              </ContextMenu.Item>
              <ContextMenu.Item
                class={menuItem}
                disabled={index >= pane.tabs.length - 1}
                onSelect={() => workbench.layout.closeTabsToRight(pane.id, tab.id)}
              >
                Close tabs to the right
              </ContextMenu.Item>
              <ContextMenu.Item
                class={menuItem}
                onSelect={() => workbench.layout.closeAllTabs(pane.id)}
              >
                Close all tabs
              </ContextMenu.Item>
              <ContextMenu.Separator class="my-1 h-px bg-border" />
              {#if tab.preview}
                <ContextMenu.Item
                  class={menuItem}
                  onSelect={() => workbench.layout.pinTab(pane.id, tab.id)}
                >
                  Keep open
                </ContextMenu.Item>
              {/if}
              {#if paneIndex > 0}
                <ContextMenu.Item
                  class={menuItem}
                  onSelect={() =>
                    workbench.layout.moveTab(
                      tab.id,
                      workbench.layout.panes[paneIndex - 1].id,
                    )}
                >
                  Move to pane left
                </ContextMenu.Item>
              {/if}
              {#if paneIndex < paneCount - 1}
                <ContextMenu.Item
                  class={menuItem}
                  onSelect={() =>
                    workbench.layout.moveTab(
                      tab.id,
                      workbench.layout.panes[paneIndex + 1].id,
                    )}
                >
                  Move to pane right
                </ContextMenu.Item>
              {/if}
              <ContextMenu.Item
                class={menuItem}
                disabled={!workbench.layout.canSplit || pane.tabs.length <= 1}
                onSelect={() =>
                  workbench.layout.moveTabToNewPane(tab.id, pane.id, 'right')}
              >
                Move to new pane right
              </ContextMenu.Item>
              {#if revealAction}
                <ContextMenu.Separator class="my-1 h-px bg-border" />
                <ContextMenu.Item class={menuItem} onSelect={revealAction}>
                  Reveal in folder
                </ContextMenu.Item>
              {/if}
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      {/each}
    </div>
  </div>
  <div class="flex shrink-0 items-center gap-0.5 px-1 text-muted-foreground">
    <Tooltip
      side="bottom"
      label={workbench.layout.canSplit
        ? 'Split right'
        : 'Window too narrow for another pane'}
      shortcut={workbench.layout.canSplit ? formatShortcut('\\') : undefined}
    >
      {#snippet trigger(props)}
        <span
          class="inline-flex"
          {...(!workbench.layout.canSplit ? props : {})}
        >
          <Button
            {...(workbench.layout.canSplit ? props : {})}
            size="icon"
            aria-label="Split right"
            disabled={!workbench.layout.canSplit}
            onclick={() => workbench.layout.splitRight(pane.id)}
          >
            <Columns2 size={14} strokeWidth={1.75} />
          </Button>
        </span>
      {/snippet}
    </Tooltip>
    <DropdownMenu
      label="Pane actions"
      title="Pane actions"
      align="end"
      onCloseAutoFocus={(event) => {
        if (!suppressTriggerFocus) return;
        suppressTriggerFocus = false;
        event.preventDefault();
      }}
      items={[
        {
          label: 'Split right',
          shortcut: formatShortcut('\\'),
          disabled: !workbench.layout.canSplit,
          action: () => {
            suppressTriggerFocus = true;
            workbench.layout.splitRight(pane.id);
          },
        },
        ...(paneIndex > 0
          ? [
              {
                label: 'Move active tab left',
                disabled: !pane.activeId,
                action: () => {
                  if (pane.activeId) {
                    suppressTriggerFocus = true;
                    workbench.layout.moveTab(
                      pane.activeId,
                      workbench.layout.panes[paneIndex - 1].id,
                    );
                  }
                },
              },
            ]
          : []),
        ...(paneIndex < paneCount - 1
          ? [
              {
                label: 'Move active tab right',
                disabled: !pane.activeId,
                action: () => {
                  if (pane.activeId) {
                    suppressTriggerFocus = true;
                    workbench.layout.moveTab(
                      pane.activeId,
                      workbench.layout.panes[paneIndex + 1].id,
                    );
                  }
                },
              },
            ]
          : []),
        {
          label: 'Move active tab to new pane',
          disabled:
            !pane.activeId || !workbench.layout.canSplit || pane.tabs.length <= 1,
          action: () => {
            if (pane.activeId) {
              suppressTriggerFocus = true;
              workbench.layout.moveTabToNewPane(pane.activeId, pane.id, 'right');
            }
          },
        },
        { separator: true },
        {
          label: 'Close other tabs',
          disabled: pane.tabs.length < 2,
          action: () => workbench.layout.closeOthers(pane.id),
        },
        {
          label: 'Close all tabs',
          disabled: pane.tabs.length === 0,
          action: () => workbench.layout.closeAllTabs(pane.id),
        },
        { separator: true },
        ...(paneCount > 1
          ? [
              {
                label: 'Equalize pane widths',
                action: () => workbench.layout.equalizePanes(),
              },
            ]
          : []),
        {
          label: 'Close pane',
          disabled: paneCount <= 1,
          action: () => workbench.layout.closePane(pane.id),
        },
      ]}
    >
      {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
    </DropdownMenu>
  </div>
</div>
