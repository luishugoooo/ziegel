<script lang="ts">
  import type { NoteSummary } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { ChevronRight, Link2, NotebookText } from 'lucide-svelte';
  import { startNativeFileDrag } from '../../lib/native-drag';
  import { noteMembershipIds } from '../../lib/note-collections';
  import { collectionPath } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let {
    note,
    level,
    collectionId,
    mirrored = false,
    renameNote,
    deleteNote,
  }: {
    note: NoteSummary;
    level: number;
    collectionId?: string;
    mirrored?: boolean;
    renameNote: (note: NoteSummary) => void;
    deleteNote: (note: NoteSummary) => void;
  } = $props();

  let tab = $derived({ kind: 'note' as const, notePath: note.path });
  let selected = $derived(
    workbench.activeTab?.kind === 'note' &&
      workbench.activeTab.notePath === note.path,
  );
  let linkedSource = $derived(
    note.sourceId
      ? workbench.snapshot?.project.sources.find(
          ({ id }) => id === note.sourceId,
        )
      : undefined,
  );
  let citationCollections = $derived(
    workbench.snapshot?.project.collections ?? [],
  );
  let noteCollections = $derived(
    workbench.snapshot?.project.noteCollections ?? [],
  );
  let memberships = $derived(new Set(noteMembershipIds(note)));
  let availableNoteCollections = $derived(
    noteCollections
      .filter(({ id }) => !memberships.has(id))
      .map(({ id }) => ({ id, label: collectionPath(noteCollections, id) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  );
  let availableCitationCollections = $derived(
    citationCollections
      .filter(({ id }) => !memberships.has(id))
      .map(({ id }) => ({ id, label: collectionPath(citationCollections, id) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  );
  let isMirroredRemoval = $derived(
    Boolean(
      collectionId &&
        mirrored &&
        linkedSource &&
        note.mirroredCollectionIds.includes(collectionId),
    ),
  );

  function addToCollection(targetId: string, isCitationCollection: boolean) {
    if (isCitationCollection && linkedSource) {
      if (linkedSource.collectionIds.includes(targetId)) return;
      void workbench.run(() =>
        window.ziegel.sources.update(linkedSource.id, {
          collectionIds: [...linkedSource.collectionIds, targetId],
        }),
      );
      return;
    }
    if (note.collectionIds.includes(targetId)) return;
    void workbench.run(() =>
      window.ziegel.notes.updateCollections(note.path, [
        ...note.collectionIds,
        targetId,
      ]),
    );
  }

  function removeFromCollection() {
    if (!collectionId) return;
    const target = collectionId;
    if (isMirroredRemoval && linkedSource) {
      void workbench.run(async () => {
        await window.ziegel.sources.update(linkedSource.id, {
          collectionIds: linkedSource.collectionIds.filter(
            (id) => id !== target,
          ),
        });
        if (note.collectionIds.includes(target)) {
          await window.ziegel.notes.updateCollections(
            note.path,
            note.collectionIds.filter((id) => id !== target),
          );
        }
      });
      return;
    }
    void workbench.run(() =>
      window.ziegel.notes.updateCollections(
        note.path,
        note.collectionIds.filter((id) => id !== target),
      ),
    );
  }
</script>

<ContextMenu.Root>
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
        draggable="true"
        onclick={(event) => {
          if (event.altKey) {
            workbench.openTab(tab, { target: 'sibling' });
          } else if (event.detail <= 1) {
            workbench.openTab(tab, { preview: true });
          }
        }}
        ondblclick={(event) => {
          if (!event.altKey) workbench.openTab(tab);
        }}
        ondragstart={(event) => {
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'copy';
            event.dataTransfer.setData('application/x-ziegel-note', note.path);
          }
          startNativeFileDrag(event, { kind: 'note', path: note.path }, {
            onError: (error) => workbench.notify(errorMessage(error), 'error'),
          });
        }}
      >
        <NotebookText
          size={14}
          strokeWidth={1.75}
          class="shrink-0 text-muted-foreground"
        />
        <span class="min-w-0 flex-1 truncate">{note.title}</span>
        {#if note.sourceId}
          <span title="Linked to a source">
            <Link2 size={12} strokeWidth={1.75} class="text-muted-foreground" />
            <span class="sr-only">Linked to a source</span>
          </span>
        {/if}
      </button>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      <ContextMenu.Item
        class={menuItem}
        onSelect={() => workbench.openTab(tab)}
      >
        Open
      </ContextMenu.Item>
      {#if linkedSource}
        <ContextMenu.Item
          class={menuItem}
          onSelect={() => workbench.openSource(linkedSource)}
        >
          Open linked source
        </ContextMenu.Item>
      {/if}
      {#if availableNoteCollections.length || availableCitationCollections.length}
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
                  onSelect={() => addToCollection(entry.id, false)}
                >
                  <span class="truncate">{entry.label}</span>
                </ContextMenu.Item>
              {/each}
              {#if availableNoteCollections.length && availableCitationCollections.length}
                <ContextMenu.Separator class="my-1 h-px bg-border" />
              {/if}
              {#each availableCitationCollections as entry (entry.id)}
                <ContextMenu.Item
                  class={menuItem}
                  onSelect={() => addToCollection(entry.id, true)}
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
          {isMirroredRemoval
            ? 'Remove source from collection'
            : 'Remove from collection'}
        </ContextMenu.Item>
      {/if}
      <ContextMenu.Item class={menuItem} onSelect={() => renameNote(note)}>
        Rename…
      </ContextMenu.Item>
      <ContextMenu.Item
        class={menuItem}
        onSelect={() =>
          void workbench.run(() => window.ziegel.notes.reveal(note.path))}
      >
        Reveal in folder
      </ContextMenu.Item>
      <ContextMenu.Separator class="my-1 h-px bg-border" />
      <ContextMenu.Item
        class={cn(menuItem, 'text-destructive')}
        onSelect={() => deleteNote(note)}
      >
        Delete note…
      </ContextMenu.Item>
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
