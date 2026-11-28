<script lang="ts" module>
  export interface CollectionDialogRequest {
    kind: 'sources' | 'notes';
    id?: string;
    parentId?: string;
    name?: string;
  }
</script>

<script lang="ts">
  import type { Collection, NoteSummary, SourceItem } from '@ziegel/shared';
  import { ContextMenu, DropdownMenu as SortMenu } from 'bits-ui';
  import { ArrowDownUp, Check, ChevronRight, FileCode2, FileText, Folder, FolderOpen, Image, Plus, Search } from 'lucide-svelte';
  import { tick } from 'svelte';
  import { slide } from 'svelte/transition';
  import {
    clearInternalFileDrag,
    getActiveInternalDrag,
    startNativeFileDrag,
  } from '../../lib/native-drag';
  import {
    notesInCollection,
    unfiledNotes,
    visibleMirroredCollectionIds,
  } from '../../lib/note-collections';
  import {
    extractFilePaths,
    extractAttachmentPaths,
    hasOsFiles,
    hasAttachmentFiles,
  } from '../../lib/pdf-drop';
  import { compareSidebarEntries, isSidebarSort, type SidebarSort, sidebarSortOptions } from '../../lib/sidebar-sort';
  import { collectionPath, matchesSource } from '../../lib/sources';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import {
    buildTypstTree,
    canDropTypstEntry,
    type TypstTreeNode,
    typstMoveDestination,
  } from '../../lib/typst-tree';
  import type { AddMode } from '../sources/AddSourceDialog.svelte';
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Input from '../ui/Input.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';
  import SidebarNoteRow from './SidebarNoteRow.svelte';
  import SidebarSourceRow from './SidebarSourceRow.svelte';

  let {
    addSource,
    importFiles,
    importFromZotero,
    newCollection,
    deleteCollection,
    deleteSource,
    newDocument,
    newTypstFile,
    newTypstFolder,
    newTypstTemplate,
    renameNote,
    deleteNote,
    renameTypstEntry,
    deleteTypstEntry,
  }: {
    addSource: (mode: AddMode, collectionId?: string) => void;
    importFiles: () => void;
    importFromZotero: () => void;
    newCollection: (request: CollectionDialogRequest) => void;
    deleteCollection: (collection: Collection, kind: 'sources' | 'notes') => void;
    deleteSource: (source: SourceItem) => void;
    newDocument: (kind: 'notes' | 'typst', collectionId?: string) => void;
    newTypstFile: (parentFolder?: string) => void;
    newTypstFolder: (parentFolder?: string) => void;
    newTypstTemplate: (parentFolder?: string) => void;
    renameNote: (note: NoteSummary) => void;
    deleteNote: (note: NoteSummary) => void;
    renameTypstEntry: (node: TypstTreeNode) => void;
    deleteTypstEntry: (node: TypstTreeNode) => void;
  } = $props();

  const sections = [{ id: 'sources', label: 'Sources' }, { id: 'notes', label: 'Notes' }, { id: 'typst', label: 'Typst' }] as const;
  type Section = (typeof sections)[number]['id'];
  const sort = $state({
    sources: readSort('sources'),
    notes: readSort('notes'),
    typst: readSort('typst'),
  });
  const sortOptions = Object.keys(sidebarSortOptions) as SidebarSort[];

  function readSort(section: Section): SidebarSort {
    const value = localStorage.getItem(`ziegel.sidebarSort.${section}`);
    return isSidebarSort(value) ? value : 'ascending';
  }

  function setSort(section: Section, value: string) {
    if (!isSidebarSort(value)) return;
    sort[section] = value;
    localStorage.setItem(`ziegel.sidebarSort.${section}`, value);
  }

  const expanded = $state({ sources: true, notes: true, typst: true });
  let collapsed = $state<Record<string, boolean>>({});
  let pdfDropTarget = $state<string | null>(null);
  const pdfDropClass = 'bg-accent/60 ring-1 ring-inset ring-ring/40';
  let draggedOver = $state<string | null>(null);
  let draggedNoteOver = $state<string | null>(null);
  let draggedTypstPath = $state<string | null>(null);
  let typstDropTarget = $state<string | null>(null);
  let filterOpen = $state(false);
  let query = $state('');
  let filterInput = $state<HTMLInputElement | null>(null);
  let container: HTMLElement;
  let resizing = $state(false);
  let startWidth = 0;
  let startX = 0;
  let collections = $derived(workbench.snapshot?.project.collections ?? []);
  let sourceCollections = $derived([...collections].sort((a, b) =>
    compareSidebarEntries(sort.sources, a.name, b.name),
  ));
  let noteCollections = $derived([...(workbench.snapshot?.project.noteCollections ?? [])].sort((a, b) =>
    compareSidebarEntries(sort.notes, a.name, b.name),
  ));
  let sources = $derived([...(workbench.snapshot?.project.sources ?? [])].sort((a, b) =>
    compareSidebarEntries(sort.sources, a.title, b.title, a.updatedAt, b.updatedAt),
  ));
  let notes = $derived([...(workbench.snapshot?.notes ?? [])].sort((a, b) =>
    compareSidebarEntries(sort.notes, a.title, b.title, a.updatedAt, b.updatedAt),
  ));
  let visibleMirrored = $derived(visibleMirroredCollectionIds(collections, notes));
  let mirroredCollections = $derived(collections.filter(({ id }) => visibleMirrored.has(id)).sort((a, b) =>
    compareSidebarEntries(sort.notes, a.name, b.name),
  ));
  let rootNoteCollections = $derived([
    ...mirroredCollections.filter(({ parentId }) => !collections.some(({ id }) => id === parentId))
      .map((collection) => ({ collection, mirrored: true })),
    ...noteCollections.filter(({ parentId }) => !noteCollections.some(({ id }) => id === parentId))
      .map((collection) => ({ collection, mirrored: false })),
  ].sort((a, b) => compareSidebarEntries(sort.notes, a.collection.name, b.collection.name)));
  let looseNotes = $derived(unfiledNotes(notes, collections, noteCollections));
  let typstTree = $derived(
    buildTypstTree(
      workbench.snapshot?.typstFiles ?? [],
      workbench.snapshot?.typstAssets ?? [],
      workbench.snapshot?.typstFolders ?? [],
      sort.typst,
    ),
  );
  let queryResults = $derived(sources.filter((source) => matchesSource(source, query)));
  const sectionControl = 'flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left text-xs font-semibold text-sidebar-foreground/80 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60';
  const actions = 'flex items-center gap-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[data-state=open]]:opacity-100';

  function resize(width: number) {
    workbench.sidebarWidth = Math.round(Math.max(200, Math.min(400, width)));
  }

  async function showFilter() {
    expanded.sources = true;
    filterOpen = true;
    await tick();
    filterInput?.focus();
  }

  function filterShortcut(event: KeyboardEvent) {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && container?.contains(document.activeElement)
      && !(event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]'))) {
      event.preventDefault();
      void showFilter();
    }
  }

  function dragPdf(event: DragEvent, target: string) {
    if (!hasAttachmentFiles(event.dataTransfer)) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    pdfDropTarget = target;
    return true;
  }

  function leavePdf(event: DragEvent, target: string) {
    if (pdfDropTarget === target &&
      !(event.relatedTarget instanceof Node && event.currentTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)))
      pdfDropTarget = null;
  }

  function dropPdf(event: DragEvent, collectionId?: string) {
    pdfDropTarget = null;
    if (!hasAttachmentFiles(event.dataTransfer)) return false;
    event.preventDefault();
    event.stopPropagation();
    void workbench.importFilePaths(extractAttachmentPaths(event.dataTransfer), { collectionId });
    return true;
  }

  function dropSource(event: DragEvent, collectionId: string) {
    event.preventDefault();
    draggedOver = null;
    if (dropPdf(event, collectionId)) return;
    const activeDrag = getActiveInternalDrag();
    const sourceId =
      event.dataTransfer?.getData('application/x-ziegel-source') ||
      (activeDrag?.kind === 'source' ? activeDrag.sourceId : '');
    if (activeDrag) {
      event.stopPropagation();
      clearInternalFileDrag();
    }
    const source = sources.find(({ id }) => id === sourceId);
    if (source && !source.collectionIds.includes(collectionId)) {
      event.stopPropagation();
      void workbench.run(() => window.ziegel.sources.update(source.id, { collectionIds: [...source.collectionIds, collectionId] }));
    }
  }

  function dragSource(event: DragEvent, collectionId: string) {
    if (dragPdf(event, collectionId)) return;
    const isSource =
      event.dataTransfer?.types.includes('application/x-ziegel-source') ||
      getActiveInternalDrag()?.kind === 'source';
    if (!isSource) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    draggedOver = collectionId;
  }

  function dragNote(event: DragEvent, collectionId: string) {
    const isNote =
      event.dataTransfer?.types.includes('application/x-ziegel-note') ||
      getActiveInternalDrag()?.kind === 'note';
    if (!isNote) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    draggedNoteOver = collectionId;
  }

  function dropNote(event: DragEvent, collectionId: string, mirrored: boolean) {
    event.preventDefault();
    draggedNoteOver = null;
    const activeDrag = getActiveInternalDrag();
    const notePath =
      event.dataTransfer?.getData('application/x-ziegel-note') ||
      (activeDrag?.kind === 'note' ? activeDrag.path : '');
    if (activeDrag) {
      event.stopPropagation();
      clearInternalFileDrag();
    }
    const note = notes.find(({ path }) => path === notePath);
    if (!note) return;
    event.stopPropagation();
    if (mirrored && note.sourceId) {
      const source = sources.find(({ id }) => id === note.sourceId);
      if (source && !source.collectionIds.includes(collectionId)) {
        void workbench.run(() => window.ziegel.sources.update(source.id, { collectionIds: [...source.collectionIds, collectionId] }));
      }
      return;
    }
    if (!note.collectionIds.includes(collectionId)) {
      void workbench.run(() => window.ziegel.notes.updateCollections(note.path, [...note.collectionIds, collectionId]));
    }
  }

  function startTypstDrag(event: DragEvent, path: string) {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-ziegel-typst', path);
    }
    draggedTypstPath = path;
    startNativeFileDrag(
      event,
      { kind: 'typst', path },
      {
        onEnd: () => {
          draggedTypstPath = null;
          typstDropTarget = null;
        },
        onError: (error) => workbench.notify(errorMessage(error), 'error'),
      },
    );
  }

  function dragTypst(event: DragEvent, targetFolder: string) {
    if (hasOsFiles(event.dataTransfer)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      typstDropTarget = targetFolder;
      return;
    }
    const activeDrag = getActiveInternalDrag();
    const isTypstDrag =
      event.dataTransfer?.types.includes('application/x-ziegel-typst') ||
      activeDrag?.kind === 'typst';
    const candidatePath =
      draggedTypstPath ?? (activeDrag?.kind === 'typst' ? activeDrag.path : null);
    if (
      isTypstDrag &&
      candidatePath &&
      canDropTypstEntry(candidatePath, targetFolder)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      typstDropTarget = targetFolder;
    }
  }

  function leaveTypst(event: DragEvent, targetFolder: string) {
    if (
      typstDropTarget === targetFolder &&
      !(
        event.relatedTarget instanceof Node &&
        event.currentTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      )
    ) {
      typstDropTarget = null;
    }
  }

  function dropTypst(event: DragEvent, targetFolder: string) {
    typstDropTarget = null;
    if (hasOsFiles(event.dataTransfer)) {
      event.preventDefault();
      event.stopPropagation();
      const paths = extractFilePaths(event.dataTransfer);
      if (paths.length) {
        if (targetFolder !== 'typst') collapsed[`typst:${targetFolder}`] = false;
        void workbench.importTypstPaths(paths, targetFolder);
      }
      return;
    }
    const activeDrag = getActiveInternalDrag();
    const sourcePath =
      event.dataTransfer?.getData('application/x-ziegel-typst') ||
      draggedTypstPath ||
      (activeDrag?.kind === 'typst' ? activeDrag.path : '');
    draggedTypstPath = null;
    if (activeDrag) {
      event.preventDefault();
      event.stopPropagation();
      clearInternalFileDrag();
    }
    if (!sourcePath || !canDropTypstEntry(sourcePath, targetFolder)) return;
    event.preventDefault();
    event.stopPropagation();
    if (targetFolder !== 'typst') collapsed[`typst:${targetFolder}`] = false;
    const destination = typstMoveDestination(sourcePath, targetFolder);
    void workbench.run(() => workbench.moveTypstEntry(sourcePath, destination));
  }

  function openLibrary() { workbench.openTab({ kind: 'library' }); }
  function openGraph() { workbench.openTab({ kind: 'graph' }); }
  const collapseDuration = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;
</script>

<svelte:window onkeydown={filterShortcut} />

{#snippet collectionRow(collection: Collection, level: number, ancestors: string[])}
  {@const open = !collapsed[collection.id]}
  {@const Icon = open ? FolderOpen : Folder}
  <ContextMenu.Root>
    <ContextMenu.Trigger>
      {#snippet child({ props })}
        <button
          {...props}
          type="button"
          title={collection.name}
          aria-expanded={open}
          class={cn('ziegel-sidebar-row', draggedOver === collection.id && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40', pdfDropTarget === collection.id && pdfDropClass)}
          style:--sidebar-depth={level}
          onclick={() => { collapsed[collection.id] = open; }}
          ondragover={(event) => dragSource(event, collection.id)}
          ondragleave={(event) => { draggedOver = null; leavePdf(event, collection.id); }}
          ondrop={(event) => dropSource(event, collection.id)}
        >
          <ChevronRight size={12} strokeWidth={1.75} class={cn('shrink-0 transition-transform duration-200 ease-snappy motion-reduce:transition-none', open && 'rotate-90')} />
          <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
          <span class="truncate">{collection.name}</span>
        </button>
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class={menuSurface}>
        <ContextMenu.Item class={menuItem} onSelect={() => addSource('identifier', collection.id)}>Add source…</ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => newDocument('notes', collection.id)}>New note…</ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind: 'sources', parentId: collection.id })}>New subcollection…</ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind: 'sources', id: collection.id, name: collection.name })}>Rename…</ContextMenu.Item>
        <ContextMenu.Separator class="my-1 h-px bg-border" />
        <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteCollection(collection, 'sources')}>Delete collection…</ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
  {#if open}
    <div class="ziegel-sidebar-branch" style:--sidebar-depth={level}>
      {#each sourceCollections.filter((child) => child.parentId === collection.id && !ancestors.includes(child.id) && child.id !== collection.id) as child (child.id)}
        {@render collectionRow(child, level + 1, [...ancestors, collection.id])}
      {/each}
      {#each sources.filter((source) => source.collectionIds.includes(collection.id)) as source (source.id)}
        <SidebarSourceRow {source} {deleteSource} level={level + 1} collectionId={collection.id} />
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet noteCollectionRow(collection: Collection, level: number, ancestors: string[], mirrored: boolean)}
  {@const key = `note:${collection.id}`}
  {@const open = !collapsed[key]}
  {@const Icon = open ? FolderOpen : Folder}
  <ContextMenu.Root>
    <ContextMenu.Trigger>
      {#snippet child({ props })}
        <button
          {...props}
          type="button"
          title={mirrored ? `${collection.name} (mirrored from Sources)` : collection.name}
          aria-expanded={open}
          class={cn('ziegel-sidebar-row', draggedNoteOver === collection.id && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40')}
          style:--sidebar-depth={level}
          onclick={() => { collapsed[key] = open; }}
          ondragover={(event) => dragNote(event, collection.id)}
          ondragleave={() => { draggedNoteOver = null; }}
          ondrop={(event) => dropNote(event, collection.id, mirrored)}
        >
          <ChevronRight size={12} strokeWidth={1.75} class={cn('shrink-0 transition-transform duration-200 ease-snappy motion-reduce:transition-none', open && 'rotate-90')} />
          <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
          <span class="truncate">{collection.name}</span>
        </button>
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class={menuSurface}>
        <ContextMenu.Item class={menuItem} onSelect={() => newDocument('notes', collection.id)}>New note…</ContextMenu.Item>
        {#if !mirrored}
          <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind: 'notes', parentId: collection.id })}>New subcollection…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind: 'notes', id: collection.id, name: collection.name })}>Rename…</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteCollection(collection, 'notes')}>Delete collection…</ContextMenu.Item>
        {/if}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
  {#if open}
    <div class="ziegel-sidebar-branch" style:--sidebar-depth={level}>
      {#if mirrored}
        {#each mirroredCollections.filter((child) => child.parentId === collection.id && !ancestors.includes(child.id) && child.id !== collection.id) as child (child.id)}
          {@render noteCollectionRow(child, level + 1, [...ancestors, collection.id], true)}
        {/each}
      {:else}
        {#each noteCollections.filter((child) => child.parentId === collection.id && !ancestors.includes(child.id) && child.id !== collection.id) as child (child.id)}
          {@render noteCollectionRow(child, level + 1, [...ancestors, collection.id], false)}
        {/each}
      {/if}
      {#each notesInCollection(notes, collection.id) as note (note.path)}
        <SidebarNoteRow {note} level={level + 1} collectionId={collection.id} {mirrored} {renameNote} {deleteNote} />
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet typstNodeRow(node: TypstTreeNode, level: number)}
  {#if node.kind === 'folder'}
    {@const key = `typst:${node.path}`}
    {@const open = !collapsed[key]}
    {@const Icon = open ? FolderOpen : Folder}
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            title={node.path}
            aria-expanded={open}
            draggable="true"
            class={cn('ziegel-sidebar-row', typstDropTarget === node.path && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40')}
            style:--sidebar-depth={level}
            onclick={() => { collapsed[key] = open; }}
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            ondragover={(event) => dragTypst(event, node.path)}
            ondragleave={(event) => leaveTypst(event, node.path)}
            ondrop={(event) => dropTypst(event, node.path)}
          >
            <ChevronRight size={12} strokeWidth={1.75} class={cn('shrink-0 transition-transform duration-200 ease-snappy motion-reduce:transition-none', open && 'rotate-90')} />
            <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span class="truncate">{node.name}</span>
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class={menuSurface}>
          <ContextMenu.Item class={menuItem} onSelect={() => newTypstFile(node.path)}>New file here…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => newTypstTemplate(node.path)}>From template here…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => newTypstFolder(node.path)}>New subfolder…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.importTypstDialog(node.path)}>Import files…</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteTypstEntry(node)}>Delete folder…</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
    {#if open && node.children.length}
      <div class="ziegel-sidebar-branch" style:--sidebar-depth={level}>
        {#each node.children as child (child.path)}
          {@render typstNodeRow(child, level + 1)}
        {/each}
      </div>
    {/if}
  {:else if node.kind === 'typst'}
    {@const tab = { kind: 'typst' as const, filePath: node.path }}
    {@const selected = workbench.activeTab?.kind === 'typst' && workbench.activeTab.filePath === node.path}
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            draggable="true"
            class={cn('ziegel-sidebar-row ziegel-sidebar-leaf', node.isMain && 'font-medium', selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium')}
            style:--sidebar-depth={level}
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
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            title={node.isMain ? 'Main file' : node.path}
          >
            <FileCode2 size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span class="truncate">{node.name}</span>
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class={menuSurface}>
          <ContextMenu.Item class={menuItem} onSelect={() => workbench.openTab(tab)}>Open</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => workbench.openTypstPreview(node.path)}>Open preview</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteTypstEntry(node)}>Delete…</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  {:else}
    {@const selected = node.isImage && workbench.activeTab?.kind === 'typst-asset' && workbench.activeTab.filePath === node.path}
    {@const Icon = node.isImage ? Image : FileText}
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            draggable="true"
            class={cn('ziegel-sidebar-row ziegel-sidebar-leaf', selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium')}
            style:--sidebar-depth={level}
            onclick={(event) => {
              if (event.altKey) {
                workbench.openTypstAsset(node.path, { target: 'sibling' });
              } else if (event.detail <= 1) {
                workbench.openTypstAsset(node.path, { preview: true });
              }
            }}
            ondblclick={(event) => {
              if (!event.altKey) workbench.openTypstAsset(node.path);
            }}
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            title={node.path}
          >
            <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span class="truncate">{node.name}</span>
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class={menuSurface}>
          {#if node.isImage}
            <ContextMenu.Item class={menuItem} onSelect={() => workbench.openTypstAsset(node.path)}>Open preview</ContextMenu.Item>
          {/if}
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.run(() => window.ziegel.typst.openExternal(node.path))}>Open externally</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteTypstEntry(node)}>Delete…</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  {/if}
{/snippet}

{#snippet empty(label: string, action: string, callback: () => void)}
  <p class="px-3 py-1 text-xs text-muted-foreground">
    {label} · <button class="rounded-sm text-ziegel-link hover:underline focus-visible:ring-1" onclick={callback}>{action}</button>
  </p>
{/snippet}

<div class="relative min-h-0 shrink-0 border-r border-sidebar-border bg-sidebar" style:width={`${workbench.sidebarWidth}px`}>
  <aside bind:this={container} aria-label="Project sidebar" class="chrome h-full overflow-auto pb-2 text-sidebar-foreground">
    {#each sections as section (section.id)}
      <section
        aria-label={section.label}
        class={cn(
          section.id === 'sources' && pdfDropTarget === 'sources' && pdfDropClass,
          section.id === 'typst' && typstDropTarget === 'typst' && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40',
        )}
        ondragover={section.id === 'sources'
          ? (event) => dragPdf(event, 'sources')
          : section.id === 'typst'
            ? (event) => dragTypst(event, 'typst')
            : undefined}
        ondragleave={section.id === 'sources'
          ? (event) => leavePdf(event, 'sources')
          : section.id === 'typst'
            ? (event) => leaveTypst(event, 'typst')
            : undefined}
        ondrop={section.id === 'sources'
          ? (event) => dropPdf(event)
          : section.id === 'typst'
            ? (event) => dropTypst(event, 'typst')
            : undefined}
      >
        <div class="group sticky top-0 z-10 flex h-7 items-center gap-1 bg-sidebar px-2">
          <button class={sectionControl} aria-expanded={expanded[section.id]} aria-controls={`sidebar-${section.id}`} onclick={() => { expanded[section.id] = !expanded[section.id]; }}>
            <ChevronRight size={12} strokeWidth={1.75} class={cn('transition-transform duration-200 ease-snappy motion-reduce:transition-none', expanded[section.id] && 'rotate-90')} />
            {section.label}
          </button>
          <div class={actions}>
            {#if section.id === 'sources'}
              <Button size="compact" title="Filter sources (/)" aria-label="Filter sources" onclick={() => void showFilter()}><Search size={12} strokeWidth={1.75} /></Button>
              <DropdownMenu label="Source actions" title="Add source" class="size-5" align="end" items={[
                { label: 'Add by identifier…', action: () => addSource('identifier') },
                { label: 'Import files…', action: importFiles },
                { label: 'Import BibTeX / RIS / JSON…', action: () => addSource('bibtex') },
                { label: 'Import from Zotero…', action: importFromZotero },
                { separator: true },
                { label: 'New collection…', action: () => newCollection({ kind: 'sources' }) },
                { label: 'Open library table', action: openLibrary },
                ...(workbench.noscoFullAvailable ? [{ label: 'Open citation graph', action: openGraph }] : []),
              ]}>
                {#snippet trigger()}<Plus size={12} strokeWidth={1.75} />{/snippet}
              </DropdownMenu>
            {:else if section.id === 'notes'}
              <DropdownMenu label="Note actions" title="Add note" class="size-5" align="end" items={[
                { label: 'New note…', action: () => newDocument('notes') },
                { label: 'New collection…', action: () => newCollection({ kind: 'notes' }) },
              ]}>
                {#snippet trigger()}<Plus size={12} strokeWidth={1.75} />{/snippet}
              </DropdownMenu>
            {:else}
              <DropdownMenu label="Typst actions" title="Typst actions" class="size-5" align="end" items={[
                { label: 'New Typst file…', action: () => newTypstFile('typst') },
                { label: 'From template…', action: () => newTypstTemplate('typst') },
                { label: 'New folder…', action: () => newTypstFolder('typst') },
                { separator: true },
                { label: 'Import files…', action: () => void workbench.importTypstDialog('typst') },
              ]}>
                {#snippet trigger()}<Plus size={12} strokeWidth={1.75} />{/snippet}
              </DropdownMenu>
            {/if}
            <SortMenu.Root>
              <SortMenu.Trigger
                aria-label={`Sort ${section.label}`}
                title={`Sort ${section.label} · ${sidebarSortOptions[sort[section.id]]}`}
                class="window-no-drag flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-accent/60"
              >
                <ArrowDownUp size={12} strokeWidth={1.75} />
              </SortMenu.Trigger>
              <SortMenu.Portal>
                <SortMenu.Content align="end" sideOffset={4} loop class={menuSurface}>
                  <SortMenu.RadioGroup value={sort[section.id]} onValueChange={(value) => setSort(section.id, value)}>
                    {#each sortOptions as option (option)}
                      <SortMenu.RadioItem value={option} class={menuItem}>
                        <span class="size-3.5 shrink-0">
                          {#if sort[section.id] === option}<Check size={14} strokeWidth={1.75} />{/if}
                        </span>
                        {sidebarSortOptions[option]}
                      </SortMenu.RadioItem>
                    {/each}
                  </SortMenu.RadioGroup>
                </SortMenu.Content>
              </SortMenu.Portal>
            </SortMenu.Root>
          </div>
        </div>
        {#if expanded[section.id]}
          <div id={`sidebar-${section.id}`} transition:slide={{ duration: collapseDuration() }}>
            {#if section.id === 'sources'}
              {#if filterOpen}
                <div class="mx-2 mb-1">
                  <Input bind:ref={filterInput} bind:value={query} aria-label="Filter sources" placeholder="Filter sources" class="h-6 rounded-sm border-0 bg-sidebar-accent/60 text-xs" onkeydown={(event) => {
                    if (event.key === 'Escape') {
                      event.stopPropagation();
                      query = '';
                      filterOpen = false;
                      container.querySelector<HTMLButtonElement>('button[aria-label="Filter sources"]')?.focus();
                    }
                  }} />
                </div>
              {/if}
              {#if query.trim()}
                {#each queryResults as source (source.id)}
                  <SidebarSourceRow {source} {deleteSource} level={0} trail={source.collectionIds.map((id) => collectionPath(collections, id)).filter(Boolean).join(', ') || undefined} />
                {:else}
                  <p class="px-3 py-1 text-xs text-muted-foreground">No matching sources</p>
                {/each}
              {:else}
                {#each sourceCollections.filter((collection) => !collections.some(({ id }) => id === collection.parentId)) as collection (collection.id)}
                  {@render collectionRow(collection, 0, [])}
                {/each}
                {#each sources.filter((source) => !source.collectionIds.some((id) => collections.some((collection) => collection.id === id))) as source (source.id)}
                  <SidebarSourceRow {source} {deleteSource} level={0} />
                {/each}
                {#if !sources.length && !collections.length}{@render empty('No sources yet', 'Add source', () => addSource('identifier'))}{/if}
              {/if}
            {:else if section.id === 'notes'}
              {#each rootNoteCollections as { collection, mirrored } (`${mirrored}:${collection.id}`)}
                {@render noteCollectionRow(collection, 0, [], mirrored)}
              {/each}
              {#each looseNotes as note (note.path)}
                <SidebarNoteRow {note} level={0} {renameNote} {deleteNote} />
              {/each}
              {#if !notes.length && !noteCollections.length}
                {@render empty('No notes yet', 'New note', () => newDocument('notes'))}
              {/if}
            {:else}
              {#each typstTree as node (node.path)}
                {@render typstNodeRow(node, 0)}
              {:else}
                <p class="px-3 py-1 text-xs text-muted-foreground">
                  No Typst files yet · <button class="rounded-sm text-ziegel-link hover:underline focus-visible:ring-1" onclick={() => newTypstFile('typst')}>Blank</button> · <button class="rounded-sm text-ziegel-link hover:underline focus-visible:ring-1" onclick={() => newTypstTemplate('typst')}>Template</button>
                </p>
              {/each}
            {/if}
          </div>
        {/if}
      </section>
    {/each}
  </aside>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A focusable ARIA separator is the sidebar splitter control.) -->
  <div
    role="separator" aria-label="Resize sidebar" aria-orientation="vertical" tabindex="0"
    aria-valuemin={200} aria-valuemax={400} aria-valuenow={workbench.sidebarWidth}
    class="absolute inset-y-0 -right-1 z-20 w-[7px] cursor-col-resize outline-none focus-visible:bg-primary/60"
    onpointerdown={(event) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      startWidth = workbench.sidebarWidth;
      startX = event.clientX;
      resizing = true;
    }}
    onpointermove={(event) => { if (resizing) resize(startWidth + event.clientX - startX); }}
    onlostpointercapture={() => { resizing = false; }}
    onkeydown={(event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        resize(workbench.sidebarWidth + (event.key === 'ArrowLeft' ? -12 : 12));
      }
    }}
  ></div>
</div>
