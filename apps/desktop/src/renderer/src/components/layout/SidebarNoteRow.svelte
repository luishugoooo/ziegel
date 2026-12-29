<script lang="ts">
  import type { NoteSummary } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { ChevronRight, NotebookText, PenTool } from 'lucide-svelte';
  import { startNativeFileDrag } from '../../lib/native-drag';
  import { renameNote, deleteNote, openCopyToWorkspace } from '../../lib/stores/modals.svelte';
  import { collectionPath } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let {
    note,
    level,
    collectionId,
  }: {
    note: NoteSummary;
    level: number;
    collectionId?: string;
  } = $props();

  let isCanvas = $derived(
    note.kind === 'canvas' || note.path.toLowerCase().endsWith('.zcanvas'),
  );
  let tab = $derived({ kind: 'note' as const, notePath: note.path });
  let selected = $derived(
    workbench.layout.activeTab?.kind === 'note' &&
      workbench.layout.activeTab.notePath === note.path,
  );
  let menuOpen = $state(false);
  let noteCollections = $derived(workbench.workspace.noteCollections);
  let availableNoteCollections = $derived.by(() => {
    if (!menuOpen) return [];
    const memberships = new Set(note.collectionIds);
    return noteCollections
      .filter(({ id }) => !memberships.has(id))
      .map(({ id }) => ({ id, label: collectionPath(noteCollections, id) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  });

  function exportCanvasSvg() {
    const workspaceId = workbench.workspace.snapshot?.workspace.meta.id;
    const path = note.path;
    if (!workspaceId) return;
    void workbench.workspace.run(async () => {
      const saved = await window.ziegel.notes.exportCanvasSvg(workspaceId, path);
      if (saved) workbench.workspace.notify('Exported canvas as SVG', 'success');
    });
  }

  function exportMarkdown() {
    const workspaceId = workbench.workspace.snapshot?.workspace.meta.id;
    const path = note.path;
    if (!workspaceId) return;
    void workbench.workspace.run(async () => {
      const tabs = workbench.layout.allTabs.filter(tab => tab.kind === 'note' && tab.notePath === path);
      if ((await workbench.layout.flushTabSaves(tabs))?.includes(false))
        throw new Error('Save the note before exporting it.');
      await window.ziegel.notes.exportMarkdown(workspaceId, path);
    });
  }

  function addToCollection(targetId: string) {
    if (note.collectionIds.includes(targetId)) return;
    void workbench.workspace.run(() =>
      window.ziegel.notes.updateCollections(note.path, [
        ...note.collectionIds,
        targetId,
      ]),
    );
  }

  function removeFromCollection() {
    if (!collectionId) return;
    const target = collectionId;
    void workbench.workspace.run(() =>
      window.ziegel.notes.updateCollections(
        note.path,
        note.collectionIds.filter((id) => id !== target),
      ),
    );
  }
</script>

<ContextMenu.Root bind:open={menuOpen}>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        title={note.title}
        class={cn(
          'ziegel-sidebar-row ziegel-sidebar-leaf',
          selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium',
        )}
        style:--sidebar-depth={level}
        aria-current={selected ? 'page' : undefined}
        draggable="true"
        onclick={(event) => {
          if (event.altKey) {
            workbench.layout.openTab(tab, { target: 'sibling' });
          } else if (event.detail <= 1) {
            workbench.layout.openTab(tab, { preview: true });
          }
        }}
        ondblclick={(event) => {
          if (!event.altKey) workbench.layout.openTab(tab);
        }}
        ondragstart={(event) => {
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'copy';
            event.dataTransfer.setData('application/x-ziegel-note', note.path);
          }
          startNativeFileDrag(event, { kind: 'note', path: note.path }, {
            onError: (error) => workbench.workspace.notify(errorMessage(error), 'error'),
          });
        }}
      >
        {#if isCanvas}
          <PenTool
            size={14}
            strokeWidth={1.75}
            class="shrink-0 text-muted-foreground"
          />
        {:else}
          <NotebookText
            size={14}
            strokeWidth={1.75}
            class="shrink-0 text-muted-foreground"
          />
        {/if}
        <span class="min-w-0 flex-1 truncate">{note.title}</span>
      </button>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      {#if menuOpen}
        <ContextMenu.Item
          class={menuItem}
          onSelect={() => workbench.layout.openTab(tab)}
        >
          Open
        </ContextMenu.Item>
        {#if availableNoteCollections.length}
          <ContextMenu.Sub>
            <ContextMenu.SubTrigger class={menuItem}>
              <span class="flex-1">Add to collection</span>
              <ChevronRight
                size={12}
                strokeWidth={1.75}
                class="text-muted-foreground"
              />
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent class={menuSurface}>
                {#each availableNoteCollections as entry (entry.id)}
                  <ContextMenu.Item
                    class={menuItem}
                    onSelect={() => addToCollection(entry.id)}
                  >
                    <span class="truncate">{entry.label}</span>
                  </ContextMenu.Item>
                {/each}
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>
        {/if}
        {#if collectionId}
          <ContextMenu.Item class={menuItem} onSelect={removeFromCollection}>
            Remove from collection
          </ContextMenu.Item>
        {/if}
        {#if isCanvas}
          <ContextMenu.Item class={menuItem} onSelect={exportCanvasSvg}>
            Export as SVG…
          </ContextMenu.Item>
        {:else}
          <ContextMenu.Item class={menuItem} onSelect={exportMarkdown}>
            Export as Markdown…
          </ContextMenu.Item>
        {/if}
          <ContextMenu.Item
            class={menuItem}
            onSelect={() =>
              openCopyToWorkspace({
                kind: 'notes',
                notePaths: [note.path],
                label: note.title,
              })}
          >
            Copy to workspace…
          </ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => renameNote(note)}>
          Rename…
        </ContextMenu.Item>
        <ContextMenu.Item
          class={menuItem}
          onSelect={() =>
            void workbench.workspace.run(() => window.ziegel.notes.reveal(note.path))}
        >
          Reveal in folder
        </ContextMenu.Item>
        <ContextMenu.Separator class="my-1 h-px bg-border" />
        <ContextMenu.Item
          class={cn(menuItem, 'text-destructive')}
          onSelect={() => deleteNote(note)}
        >
          {isCanvas ? 'Delete canvas…' : 'Delete note…'}
        </ContextMenu.Item>
      {/if}
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
