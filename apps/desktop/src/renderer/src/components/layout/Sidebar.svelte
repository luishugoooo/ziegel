<script lang="ts">
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import type { Collection, NoteSummary, SourceItem } from '@ziegel/shared';
  import { ContextMenu, DropdownMenu as SortMenu, Tabs } from 'bits-ui';
  import { ArrowDownUp, Check, ChevronRight, FileCode2, FileText, Folder, FolderOpen, FolderSearch, Image, Plus, Search, X } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import {
    clearInternalFileDrag,
    getActiveInternalDrag,
    startNativeFileDrag,
    typstImageDragType,
  } from '../../lib/native-drag';
  import {
    unfiledNotes,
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
    filterTypstTree,
    isTypstImageAsset,
    type TypstTreeNode,
    typstMoveDestination,
  } from '../../lib/typst-tree';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Input from '../ui/Input.svelte';
  import { cn, menuItem, menuSurface } from '../ui/utils';
  import SidebarNoteRow from './SidebarNoteRow.svelte';
  import SidebarSourceRow from './SidebarSourceRow.svelte';

  import {
    deleteCollection, deleteTypstEntry, newCollection, newDocument, newTypstFile,
    newTypstFolder, openAddSource as addSource, openCopyToWorkspace,
    openTypstTemplate as newTypstTemplate, openZoteroImport, renameTypstEntry,
  } from '../../lib/stores/modals.svelte';
  import { preferencesKey, readStorageRecord, readStorageString, savePreferences } from '../../lib/storage';
  const sections = [{ id: 'sources', label: 'Sources' }, { id: 'notes', label: 'Notes' }, { id: 'typst', label: 'Typst' }] as const;
  type Section = (typeof sections)[number]['id'];
  const sort = $state({
    sources: readSort('sources'),
    notes: readSort('notes'),
    typst: readSort('typst'),
  });
  const sortOptions = Object.keys(sidebarSortOptions) as SidebarSort[];

  function readSort(section: Section): SidebarSort {
    const value = readStorageRecord(preferencesKey)[`sidebarSort.${section}`] ?? readStorageString(`ziegel.sidebarSort.${section}`);
    return typeof value === 'string' && isSidebarSort(value) ? value : 'ascending';
  }

  function setSort(section: Section, value: string) {
    if (!isSidebarSort(value)) return;
    sort[section] = value;
    savePreferences({ [`sidebarSort.${section}`]: value });
  }

  const treeKey = untrack(() => workspaceViewKey(workbench.workspace.snapshot?.workspace.meta.id ?? '', 'sidebar-tree'));
  const tree = readViewState(treeKey);
  let activeTab = $state(sections.find(({ id }) => id === tree.activeTab)?.id ?? 'sources');
  const collapsed = $state<Record<string, boolean>>(Object.fromEntries(
    Array.isArray(tree.collapsed)
      ? tree.collapsed.filter((key): key is string => typeof key === 'string').map((key) => [key, true])
      : [],
  ));

  $effect(() => {
    saveViewState(treeKey, {
      activeTab,
      collapsed: Object.keys(collapsed).filter((key) => collapsed[key]),
    });
  });
  let pdfDropTarget = $state<string | null>(null);
  const pdfDropClass = 'bg-accent/60 ring-1 ring-inset ring-ring/40';
  let draggedOver = $state<string | null>(null);
  let draggedNoteOver = $state<string | null>(null);
  let draggedTypstPath = $state<string | null>(null);
  let typstDropTarget = $state<string | null>(null);
  const queries = $state({ sources: '', notes: '', typst: '' });
  let filteredFolders = $state<Record<string, boolean>>({});
  let container: HTMLElement;
  let resizing = $state(false);
  let startWidth = 0;
  let startX = 0;
  let collections = $derived(workbench.workspace.collections);
  let sourceCollections = $derived([...collections].sort((a, b) =>
    compareSidebarEntries(sort.sources, a.name, b.name),
  ));
  let noteCollections = $derived([...workbench.workspace.noteCollections].sort((a, b) =>
    compareSidebarEntries(sort.notes, a.name, b.name),
  ));
  let sources = $derived([...workbench.workspace.sources].sort((a, b) =>
    compareSidebarEntries(sort.sources, a.title, b.title, a.updatedAt, b.updatedAt),
  ));
  let notes = $derived(
    [...workbench.workspace.notes]
      .sort((a, b) =>
        compareSidebarEntries(sort.notes, a.title, b.title, a.updatedAt, b.updatedAt),
      ),
  );
  let sourceCollectionIds = $derived(new Set(collections.map(({ id }) => id)));
  let rootSourceCollections = $derived(
    sourceCollections.filter((collection) => !collection.parentId || !sourceCollectionIds.has(collection.parentId)),
  );
  let childSourceCollections = $derived.by(() => {
    const map = new Map<string, Collection[]>();
    for (const collection of sourceCollections) {
      if (!collection.parentId || collection.parentId === collection.id) continue;
      let list = map.get(collection.parentId);
      if (!list) {
        list = [];
        map.set(collection.parentId, list);
      }
      list.push(collection);
    }
    return map;
  });
  let sourcesByCollection = $derived.by(() => {
    const byCollection = new Map<string, SourceItem[]>();
    const unfiled: SourceItem[] = [];
    const validIds = sourceCollectionIds;
    for (const source of sources) {
      let filed = false;
      for (const id of source.collectionIds) {
        if (!validIds.has(id)) continue;
        filed = true;
        let list = byCollection.get(id);
        if (!list) {
          list = [];
          byCollection.set(id, list);
        }
        list.push(source);
      }
      if (!filed) unfiled.push(source);
    }
    return { byCollection, unfiled };
  });
  let noteCollectionIds = $derived(new Set(noteCollections.map(({ id }) => id)));
  let rootNoteCollections = $derived(
    noteCollections.filter(({ parentId }) => !parentId || !noteCollectionIds.has(parentId)),
  );
  let childNoteCollections = $derived.by(() => {
    const map = new Map<string, Collection[]>();
    for (const collection of noteCollections) {
      if (!collection.parentId || collection.parentId === collection.id) continue;
      let list = map.get(collection.parentId);
      if (!list) {
        list = [];
        map.set(collection.parentId, list);
      }
      list.push(collection);
    }
    return map;
  });
  let notesByCollection = $derived.by(() => {
    const byCollection = new Map<string, NoteSummary[]>();
    for (const note of notes) {
      for (const id of note.collectionIds) {
        let list = byCollection.get(id);
        if (!list) {
          list = [];
          byCollection.set(id, list);
        }
        list.push(note);
      }
    }
    return byCollection;
  });
  let looseNotes = $derived(unfiledNotes(notes, noteCollections));
  let typstTree = $derived(
    buildTypstTree(
      workbench.workspace.typstFiles,
      workbench.workspace.typstAssets,
      workbench.workspace.typstFolders,
      sort.typst,
    ),
  );
  let sourceResults = $derived(sources.filter((source) => matchesSource(source, queries.sources)));
  let noteQuery = $derived(queries.notes.trim().toLowerCase());
  let noteResults = $derived(notes.filter((note) => note.title.toLowerCase().includes(noteQuery)));
  let typstResults = $derived(filterTypstTree(typstTree, queries.typst));

  function resize(width: number) {
    workbench.layout.sidebarWidth = Math.round(Math.max(200, Math.min(400, width)));
  }

  function filterShortcut(event: KeyboardEvent) {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && container?.contains(document.activeElement)
      && !(event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]'))) {
      event.preventDefault();
      container.querySelector<HTMLInputElement>('[role="tabpanel"]:not([hidden]) input')?.focus();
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
    void workbench.sources.importFilePaths(extractAttachmentPaths(event.dataTransfer), { collectionId });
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
    const source = workbench.workspace.sourcesById.get(sourceId);
    if (source && !source.collectionIds.includes(collectionId)) {
      event.stopPropagation();
      void workbench.workspace.run(() => window.ziegel.sources.update(source.id, { collectionIds: [...source.collectionIds, collectionId] }));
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

  function dropNote(event: DragEvent, collectionId: string) {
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
    const note = workbench.workspace.notesByPath.get(notePath);
    if (!note) return;
    event.stopPropagation();
    if (!note.collectionIds.includes(collectionId)) {
      void workbench.workspace.run(() => window.ziegel.notes.updateCollections(note.path, [...note.collectionIds, collectionId]));
    }
  }

  function startTypstDrag(event: DragEvent, path: string) {
    if (event.dataTransfer) {
      const image = isTypstImageAsset(path);
      event.dataTransfer.effectAllowed = image ? 'copyMove' : 'move';
      event.dataTransfer.setData('application/x-ziegel-typst', path);
      if (image) event.dataTransfer.setData(typstImageDragType, path);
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
        onError: (error) => workbench.workspace.notify(errorMessage(error), 'error'),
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
        void workbench.typst.importTypstPaths(paths, targetFolder);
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
    void workbench.workspace.run(() => workbench.typst.moveTypstEntry(sourcePath, destination));
  }

  function sourceSearchTrail(source: SourceItem, allCollections: Collection[]): string | undefined {
    const unique = [...new Set(source.collectionIds.map((id) => collectionPath(allCollections, id)).filter(Boolean))];
    if (!unique.length) return undefined;
    const leaves = unique.filter((path) => !unique.some((other) => other !== path && other.startsWith(`${path} / `)));
    return leaves.join(', ') || undefined;
  }

  function openLibrary() { workbench.layout.openTab({ kind: 'library' }); }
  function openGraph() { workbench.layout.openTab({ kind: 'graph' }); }
</script>

<svelte:window onkeydown={filterShortcut} />

{#snippet collectionTree(collection: Collection, level: number, ancestors: string[], kind: 'sources' | 'notes')}
  {const isSource = $derived(kind === 'sources')}
  {const key = $derived(`${isSource ? 'sources' : 'note'}:${collection.id}`)}
  {const open = $derived(!collapsed[key])}
  {const childCollections = $derived(((isSource ? childSourceCollections : childNoteCollections).get(collection.id) ?? []).filter((child) => !ancestors.includes(child.id)))}
  {const childSources = $derived(isSource ? (sourcesByCollection.byCollection.get(collection.id) ?? []) : [])}
  {const childNotes = $derived(isSource ? [] : (notesByCollection.get(collection.id) ?? []))}
  {const hasChildren = $derived(childCollections.length > 0 || (isSource ? childSources.length > 0 : childNotes.length > 0))}
  {const Icon = $derived(open && hasChildren ? FolderOpen : Folder)}
  <ContextMenu.Root>
    <ContextMenu.Trigger>
      {#snippet child({ props })}
        <button
          {...props}
          type="button"
          title={collection.name}
          aria-expanded={hasChildren ? open : undefined}
          class={cn('ziegel-sidebar-row', (isSource ? draggedOver : draggedNoteOver) === collection.id && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40', isSource && pdfDropTarget === collection.id && pdfDropClass)}
          style:--sidebar-depth={level}
          onclick={() => { if (hasChildren) collapsed[key] = open; }}
          ondragover={(event) => isSource ? dragSource(event, collection.id) : dragNote(event, collection.id)}
          ondragleave={(event) => {
            if (isSource) { draggedOver = null; leavePdf(event, collection.id); }
            else draggedNoteOver = null;
          }}
          ondrop={(event) => isSource ? dropSource(event, collection.id) : dropNote(event, collection.id)}
        >
          {#if hasChildren}
            <ChevronRight size={12} strokeWidth={1.75} class={cn('shrink-0 text-muted-foreground/80 transition-transform duration-200 ease-snappy motion-reduce:transition-none', open && 'rotate-90')} />
          {:else}
            <span class="size-3 shrink-0" aria-hidden="true"></span>
          {/if}
          <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
          <span class="truncate">{collection.name}</span>
        </button>
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class={menuSurface}>
        {#if isSource}
          <ContextMenu.Item class={menuItem} onSelect={() => addSource('identifier', collection.id)}>Add source…</ContextMenu.Item>
        {:else}
          <ContextMenu.Item class={menuItem} onSelect={() => newDocument('notes', collection.id)}>New note…</ContextMenu.Item>
        {/if}
        <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind, parentId: collection.id })}>New subcollection…</ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => newCollection({ kind, id: collection.id, name: collection.name })}>Rename…</ContextMenu.Item>
        <ContextMenu.Item class={menuItem} onSelect={() => openCopyToWorkspace(isSource ? { kind: 'sources', collectionIds: [collection.id], label: collection.name } : { kind: 'notes', noteCollectionIds: [collection.id], label: collection.name })}>Copy to workspace…</ContextMenu.Item>
        <ContextMenu.Separator class="my-1 h-px bg-border" />
        <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteCollection(collection, kind)}>Delete collection…</ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
  {#if open && hasChildren}
    <div class="ziegel-sidebar-branch" style:--sidebar-depth={level}>
      {#each childCollections as child (child.id)}
        {@render collectionTree(child, level + 1, [...ancestors, collection.id], kind)}
      {/each}
      {#if isSource}
        {#each childSources as source (source.id)}
          <SidebarSourceRow {source} level={level + 1} collectionId={collection.id} />
        {/each}
      {:else}
        {#each childNotes as note (note.path)}
          <SidebarNoteRow {note} level={level + 1} collectionId={collection.id} />
        {/each}
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet typstNodeRow(node: TypstTreeNode, level: number)}
  {#if node.kind === 'folder'}
    {const key = $derived(`typst:${node.path}`)}
    {const folderState = $derived(queries.typst.trim() ? filteredFolders : collapsed)}
    {const open = $derived(!folderState[key])}
    {const hasChildren = $derived(node.children.length > 0)}
    {const Icon = $derived(open && hasChildren ? FolderOpen : Folder)}
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            title={node.path}
            aria-expanded={hasChildren ? open : undefined}
            draggable="true"
            class={cn('ziegel-sidebar-row', typstDropTarget === node.path && 'bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40')}
            style:--sidebar-depth={level}
            onclick={() => { if (hasChildren) folderState[key] = open; }}
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            ondragover={(event) => dragTypst(event, node.path)}
            ondragleave={(event) => leaveTypst(event, node.path)}
            ondrop={(event) => dropTypst(event, node.path)}
          >
            {#if hasChildren}
              <ChevronRight size={12} strokeWidth={1.75} class={cn('shrink-0 text-muted-foreground/80 transition-transform duration-200 ease-snappy motion-reduce:transition-none', open && 'rotate-90')} />
            {:else}
              <span class="size-3 shrink-0" aria-hidden="true"></span>
            {/if}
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
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.typst.importTypstDialog(node.path)}>Import files…</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => openCopyToWorkspace({ kind: 'typst', path: node.path, isFolder: true, label: node.name })}>Copy to workspace…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.workspace.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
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
    {const tab = $derived({ kind: 'typst' as const, filePath: node.path })}
    {const selected = $derived(workbench.layout.activeTab?.kind === 'typst' && workbench.layout.activeTab.filePath === node.path)}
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
                workbench.layout.openTab(tab, { target: 'sibling' });
              } else if (event.detail <= 1) {
                workbench.layout.openTab(tab, { preview: true });
              }
            }}
            ondblclick={(event) => {
              if (!event.altKey) workbench.layout.openTab(tab);
            }}
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            title={node.path}
            aria-current={selected ? 'page' : undefined}
          >
            <FileCode2 size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span class="truncate">{node.name}</span>
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class={menuSurface}>
          <ContextMenu.Item class={menuItem} onSelect={() => workbench.layout.openTab(tab)}>Open</ContextMenu.Item>
          {#if workbench.typst.documentRootFor(node.path) !== node.path}
            <ContextMenu.Item class={menuItem} onSelect={() => workbench.typst.openTypstPreview(node.path)}>Open document preview</ContextMenu.Item>
            <ContextMenu.Item class={menuItem} onSelect={() => workbench.typst.openTypstPreview(node.path, { standalone: true })}>Preview this file</ContextMenu.Item>
          {:else}
            <ContextMenu.Item class={menuItem} onSelect={() => workbench.typst.openTypstPreview(node.path)}>Open preview</ContextMenu.Item>
          {/if}
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => openCopyToWorkspace({ kind: 'typst', path: node.path, isFolder: false, label: node.name })}>Copy to workspace…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.workspace.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteTypstEntry(node)}>Delete…</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  {:else}
    {const selected = $derived(node.isImage && workbench.layout.activeTab?.kind === 'typst-asset' && workbench.layout.activeTab.filePath === node.path)}
    {const Icon = $derived(node.isImage ? Image : FileText)}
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
                workbench.typst.openTypstAsset(node.path, { target: 'sibling' });
              } else if (event.detail <= 1) {
                workbench.typst.openTypstAsset(node.path, { preview: true });
              }
            }}
            ondblclick={(event) => {
              if (!event.altKey) workbench.typst.openTypstAsset(node.path);
            }}
            ondragstart={(event) => startTypstDrag(event, node.path)}
            ondragend={() => { draggedTypstPath = null; typstDropTarget = null; }}
            title={node.path}
            aria-current={selected ? 'page' : undefined}
          >
            <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span class="truncate">{node.name}</span>
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class={menuSurface}>
          {#if node.isImage}
            <ContextMenu.Item class={menuItem} onSelect={() => workbench.typst.openTypstAsset(node.path)}>Open preview</ContextMenu.Item>
          {/if}
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.workspace.run(() => window.ziegel.typst.openExternal(node.path))}>Open externally</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => void workbench.workspace.run(() => window.ziegel.typst.reveal(node.path))}>Reveal in folder</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={menuItem} onSelect={() => renameTypstEntry(node)}>Rename…</ContextMenu.Item>
          <ContextMenu.Item class={menuItem} onSelect={() => openCopyToWorkspace({ kind: 'typst', path: node.path, isFolder: false, label: node.name })}>Copy to workspace…</ContextMenu.Item>
          <ContextMenu.Separator class="my-1 h-px bg-border" />
          <ContextMenu.Item class={cn(menuItem, 'text-destructive')} onSelect={() => deleteTypstEntry(node)}>Delete…</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  {/if}
{/snippet}

{#snippet empty(label: string, action: string, callback: () => void)}
  <p class="px-3 py-1 text-xs text-muted-foreground">
    {label} · <button class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60" onclick={callback}>{action}</button>
  </p>
{/snippet}

<div class="relative min-h-0 shrink-0 border-r border-sidebar-border bg-sidebar" style:width={`${workbench.layout.sidebarWidth}px`}>
  <aside bind:this={container} aria-label="Workspace sidebar" class="chrome h-full text-sidebar-foreground">
    <Tabs.Root bind:value={activeTab} class="flex h-full flex-col">
      <Tabs.List aria-label="Workspace navigation" class="grid h-8.5 shrink-0 grid-cols-3 border-b border-sidebar-border">
        {#each sections as section (section.id)}
          <Tabs.Trigger
            value={section.id}
            class="relative text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60 data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:after:absolute data-[state=active]:after:inset-x-2 data-[state=active]:after:-bottom-px data-[state=active]:after:h-0.5 data-[state=active]:after:bg-ziegel-indicator"
          >
            {section.label}
          </Tabs.Trigger>
        {/each}
      </Tabs.List>
      {#each sections as section (section.id)}
        {const filterLabel = $derived(`Filter ${section.id === 'typst' ? 'Typst' : section.id}`)}
        <Tabs.Content
          value={section.id}
          tabindex={-1}
          class={cn(
            'flex min-h-0 flex-1 flex-col outline-none data-[state=inactive]:hidden',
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
          <div class="flex h-8 shrink-0 items-center gap-1 px-2 text-muted-foreground">
            <div class="relative min-w-0 flex-1">
              <Search size={12} strokeWidth={1.75} class="pointer-events-none absolute top-1/2 left-1.5 z-10 -translate-y-1/2" />
              <Input
                type="search"
                bind:value={queries[section.id]}
                aria-label={filterLabel}
                title={`${filterLabel} (/)`}
                placeholder={filterLabel}
                class={cn('h-6 rounded-sm border-0 bg-sidebar-accent/60 pl-6 text-xs text-foreground', queries[section.id] ? 'pr-6' : 'pr-1.5')}
                oninput={() => { if (section.id === 'typst') filteredFolders = {}; }}
                onkeydown={(event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  event.stopPropagation();
                  queries[section.id] = '';
                  if (section.id === 'typst') filteredFolders = {};
                  container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
                }}
              />
              {#if queries[section.id]}
                <button
                  type="button"
                  aria-label="Clear filter"
                  title="Clear filter"
                  class="window-no-drag absolute top-1/2 right-1 z-10 flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-1 focus-visible:ring-sidebar-ring/60"
                  onclick={() => {
                    queries[section.id] = '';
                    if (section.id === 'typst') filteredFolders = {};
                    container.querySelector<HTMLInputElement>('[role="tabpanel"]:not([hidden]) input')?.focus();
                  }}
                >
                  <X size={11} strokeWidth={1.75} />
                </button>
              {/if}
            </div>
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
            {#if section.id === 'sources'}
              <DropdownMenu label="Source actions" title="Add source" class="size-5" align="end" items={[
                { label: 'Add by identifier…', action: () => addSource('identifier') },
                { label: 'Import files…', action: () => void workbench.sources.importFilesDialog() },
                { label: 'Import BibTeX / RIS / JSON…', action: () => addSource('bibtex') },
                { label: 'Import from Zotero…', action: () => openZoteroImport('current-workspace') },
                { separator: true },
                { label: 'New collection…', action: () => newCollection({ kind: 'sources' }) },
                { separator: true },
                { label: 'Open library table', action: openLibrary },
                ...(workbench.semantic.noscoFullAvailable ? [{ label: 'Open citation graph', action: openGraph }] : []),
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
                { label: 'Import files…', action: () => void workbench.typst.importTypstDialog('typst') },
              ]}>
                {#snippet trigger()}<Plus size={12} strokeWidth={1.75} />{/snippet}
              </DropdownMenu>
            {/if}
          </div>
          <div class="min-h-0 flex-1 overflow-auto pb-2">
            {#if section.id === 'sources'}
              {#if queries.sources.trim()}
                <div class="ziegel-sidebar-flat">
                  {#each sourceResults as source (source.id)}
                    <SidebarSourceRow {source} level={0} trail={sourceSearchTrail(source, collections)} />
                  {:else}
                    <p class="px-3 py-1 text-xs text-muted-foreground">No matching sources</p>
                  {/each}
                </div>
              {:else}
                <div class={cn(!rootSourceCollections.length && 'ziegel-sidebar-flat')}>
                  {#each workbench.sources.smartCollections as saved (saved.id)}
                    <button class="ziegel-sidebar-row ziegel-sidebar-leaf" title={saved.name} onclick={() => { workbench.sources.libraryRequest = { id: saved.id }; openLibrary(); }}>
                      <FolderSearch size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                      <span class="truncate">{saved.name}</span>
                    </button>
                  {/each}
                  {#each rootSourceCollections as collection (collection.id)}
                    {@render collectionTree(collection, 0, [], 'sources')}
                  {/each}
                  {#each sourcesByCollection.unfiled as source (source.id)}
                    <SidebarSourceRow {source} level={0} />
                  {/each}
                  {#if !sources.length && !collections.length}{@render empty('No sources yet', 'Add source', () => addSource('identifier'))}{/if}
                </div>
              {/if}
            {:else if section.id === 'notes'}
              {#if noteQuery}
                <div class="ziegel-sidebar-flat">
                  {#each noteResults as note (note.path)}
                    <SidebarNoteRow {note} level={0} />
                  {:else}
                    <p class="px-3 py-1 text-xs text-muted-foreground">No matching notes</p>
                  {/each}
                </div>
              {:else}
                <div class={cn(!rootNoteCollections.length && 'ziegel-sidebar-flat')}>
                  {#each rootNoteCollections as collection (collection.id)}
                    {@render collectionTree(collection, 0, [], 'notes')}
                  {/each}
                  {#each looseNotes as note (note.path)}
                    <SidebarNoteRow {note} level={0} />
                  {/each}
                  {#if !notes.length && !noteCollections.length}
                    {@render empty('No notes yet', 'New note', () => newDocument('notes'))}
                  {/if}
                </div>
              {/if}
            {:else}
              <div class={cn(!typstResults.some((node) => node.kind === 'folder') && 'ziegel-sidebar-flat')}>
                {#each typstResults as node (node.path)}
                  {@render typstNodeRow(node, 0)}
                {:else}
                  {#if queries.typst.trim()}
                    <p class="px-3 py-1 text-xs text-muted-foreground">No matching Typst files or folders</p>
                  {:else}
                    <p class="px-3 py-1 text-xs text-muted-foreground">
                      No files yet · <button class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60" onclick={() => newTypstFile('typst')}>Blank</button> · <button class="rounded-sm text-ziegel-link outline-none hover:underline focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60" onclick={() => newTypstTemplate('typst')}>Template</button>
                    </p>
                  {/if}
                {/each}
              </div>
            {/if}
          </div>
        </Tabs.Content>
      {/each}
    </Tabs.Root>
  </aside>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A focusable ARIA separator is the sidebar splitter control.) -->
  <div
    role="separator" aria-label="Resize sidebar" aria-orientation="vertical" tabindex="0"
    aria-valuemin={200} aria-valuemax={400} aria-valuenow={workbench.layout.sidebarWidth}
    class="absolute inset-y-0 -right-1 z-20 w-[7px] cursor-col-resize outline-none focus-visible:bg-primary/60"
    onpointerdown={(event) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      startWidth = workbench.layout.sidebarWidth;
      startX = event.clientX;
      resizing = true;
    }}
    onpointermove={(event) => { if (resizing) resize(startWidth + event.clientX - startX); }}
    onlostpointercapture={() => { resizing = false; }}
    onkeydown={(event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        resize(workbench.layout.sidebarWidth + (event.key === 'ArrowLeft' ? -12 : 12));
      }
    }}
  ></div>
</div>
