<script lang="ts">
  import { attachmentLabel } from '@ziegel/shared';
  import type { NoteSummary, SourceItem } from '@ziegel/shared';
  import { ContextMenu } from 'bits-ui';
  import { NotebookText } from 'lucide-svelte';
  import { startNativeFileDrag } from '../../lib/native-drag';
  import { authorYear } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import SourceIcon from '../sources/SourceIcon.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';

  let { source, level, collectionId, trail, deleteSource, renameNote, deleteNote }: {
    source: SourceItem;
    level: number;
    collectionId?: string;
    trail?: string;
    deleteSource: (source: SourceItem) => void;
    renameNote: (note: NoteSummary) => void;
    deleteNote: (note: NoteSummary) => void;
  } = $props();

  let noteActive = $derived(
    Boolean(
      source.notePath &&
        workbench.activeTab?.kind === 'note' &&
        workbench.activeTab.notePath === source.notePath,
    ),
  );
  let sourceActive = $derived(
    Boolean(
      workbench.activeTab &&
        'sourceId' in workbench.activeTab &&
        workbench.activeTab.sourceId === source.id,
    ),
  );
  let selected = $derived(sourceActive || noteActive);
  let existingLinkedNote = $derived(
    source.notePath
      ? workbench.snapshot?.notes.find((note) => note.path === source.notePath)
      : undefined,
  );
  let linkedNote = $derived.by((): NoteSummary | undefined => {
    const path = source.notePath;
    if (!path) return undefined;
    return (
      existingLinkedNote ?? {
        path,
        name: path.split('/').at(-1)?.replace(/\.md$/i, '') ?? source.title,
        title: source.title,
        sourceId: source.id,
        collectionIds: [],
        updatedAt: source.updatedAt,
      }
    );
  });
  let isRead = $derived(workbench.isSourceRead(source));
  const actions = $derived([
    { label: source.attachment ? `Open ${attachmentLabel(source.attachment.kind)}` : 'Open attachment', disabled: !source.attachment?.path, action: () => workbench.openTab({ kind: 'reader', sourceId: source.id }) },
    { label: 'Edit metadata', action: () => workbench.openTab({ kind: 'source', sourceId: source.id }) },
    { label: 'Open linked note', action: () => void workbench.openLinkedNote(source.id) },
    ...(existingLinkedNote
      ? [{ label: 'Rename linked note…', action: () => renameNote(existingLinkedNote) }]
      : []),
    ...(workbench.canMarkSourceRead
      ? [{ label: isRead ? 'Mark as unread' : 'Mark as read', action: () => void workbench.setSourceRead(source.id, !isRead) }]
      : []),
    { label: 'Reveal in folder', disabled: !source.attachment?.path, action: () => void workbench.run(() => window.ziegel.sources.revealAttachment(source.id)) },
    ...(collectionId ? [{
      label: 'Remove from collection',
      action: () => void workbench.run(() => window.ziegel.sources.update(source.id, {
        collectionIds: source.collectionIds.filter((id) => id !== collectionId),
      })),
    }] : []),
  ]);

  function openLinkedNote(event: MouseEvent) {
    event.stopPropagation();
    const active = workbench.activeTab;
    const activeIsThisSource =
      active &&
      (active.kind === 'reader' || active.kind === 'source') &&
      active.sourceId === source.id;
    const target = event.altKey || activeIsThisSource ? 'sibling' : undefined;
    void workbench.openLinkedNote(source.id, undefined, target);
  }
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <div
        {...props}
        class={cn(
          'ziegel-sidebar-row ziegel-sidebar-leaf relative gap-1',
          selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium',
        )}
        style:--sidebar-depth={level}
        draggable="true"
        ondragstart={(event) => {
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'copy';
            event.dataTransfer.setData('application/x-ziegel-source', source.id);
          }
          if (source.attachment?.path) {
            startNativeFileDrag(event, { kind: 'source', sourceId: source.id }, {
              onError: (error) => workbench.notify(errorMessage(error), 'error'),
            });
          }
        }}
      >
        <button
          type="button"
          title={isRead ? `${source.title} (Read)` : source.title}
          class="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-1 focus-visible:before:ring-inset focus-visible:before:ring-sidebar-ring/60"
          onclick={(event) => {
            if (event.altKey) {
              workbench.openSource(source, { target: 'sibling' });
            } else if (event.detail <= 1) {
              workbench.openSource(source, { preview: true });
            }
          }}
          ondblclick={(event) => {
            if (!event.altKey) workbench.openSource(source);
          }}
        >
          <SourceIcon {source} size={14} strokeWidth={1.75} />
          <span class="min-w-0 flex-1 truncate">{source.title}</span>
          {#if workbench.sidebarWidth >= 232}
            <span class="max-w-[44%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums">{trail ?? authorYear(source)}</span>
          {/if}
        </button>
        {#if source.notePath}
          <button
            type="button"
            draggable="false"
            title="Open linked note"
            aria-label={`Open linked note for ${source.title}`}
            class={cn(
              'relative z-10 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors duration-100 hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60',
              selected && !noteActive && 'hover:bg-foreground/10 hover:text-sidebar-accent-foreground',
              noteActive && 'bg-foreground/10 text-sidebar-accent-foreground',
            )}
            onclick={openLinkedNote}
          >
            <NotebookText size={12} strokeWidth={1.75} />
          </button>
        {/if}
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal>
    <ContextMenu.Content class={menuSurface}>
      {#each actions as item (item.label)}
        <ContextMenu.Item class={menuItem} disabled={item.disabled} onSelect={item.action}>{item.label}</ContextMenu.Item>
      {/each}
      <ContextMenu.Separator class="my-1 h-px bg-border" />
      {#if linkedNote}
        <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteNote(linkedNote)}>Delete linked note…</ContextMenu.Item>
      {/if}
      <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteSource(source)}>Delete source…</ContextMenu.Item>
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
