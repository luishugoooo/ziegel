<script lang="ts">
  import {
    Check,
    ChevronDown,
    ChevronRight,
    Folder,
    FolderOpen,
    Library,
    Loader2,
  } from 'lucide-svelte';
  import { onDestroy, untrack } from 'svelte';
  import type {
    BulkImportDuplicatePolicy,
    ImportProgressEvent,
    ZoteroCollectionGranularity,
    ZoteroCollectionNode,
    ZoteroImportMode,
    ZoteroImportRequest,
    ZoteroImportSummary,
    ZoteroInspectedLibrary,
    ZoteroInstallation,
    ZoteroLibraryInspection,
  } from '../../../../shared/ipc';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import SegmentedControl from '../ui/SegmentedControl.svelte';
  import Select from '../ui/Select.svelte';
  import { cn } from '../ui/utils';

  let { open = $bindable(false), defaultMode }: { open?: boolean; defaultMode?: ZoteroImportMode } = $props();

  const granularityOptions = [
    { value: 'top-level', label: 'Top-level' },
    { value: 'every', label: 'Every collection' },
  ] as const;
  const duplicateOptions = [
    { value: 'skip', label: 'Skip' },
    { value: 'merge', label: 'Merge' },
    { value: 'keep-both', label: 'Keep both' },
  ] as const;

  let session = 0;
  let wasOpen = false;
  let detecting = $state(false);
  let installations = $state.raw<ZoteroInstallation[]>([]);
  let inspection = $state.raw<ZoteroLibraryInspection | null>(null);
  let selectedProfileDir = $state('');
  let error = $state('');

  let mode = $state<ZoteroImportMode>('per-library');
  let collectionGranularity = $state<ZoteroCollectionGranularity>('top-level');
  let monoworkspaceName = $state('Zotero Library');
  let duplicatePolicy = $state<BulkImportDuplicatePolicy>('skip');

  let treeExpanded = $state(false);
  let optionsExpanded = $state(false);
  let collectionQuery = $state('');
  let collapsedNodes = $state<Record<string, boolean>>({});
  let enabledLibraries = $state.raw(new Set<number>());
  let selectedCollectionsByLib = $state.raw<Record<number, Set<number>>>({});

  let includeUnfiled = $state(true);
  let includeAttachments = $state(true);
  let includeHighlights = $state(true);
  let includeNotes = $state(true);
  let includeAutomaticTags = $state(false);
  let includeStandaloneAttachments = $state(true);
  let useBetterBibtexCitekeys = $state(true);
  let openResultWorkspace = $state(true);

  let importing = $state(false);
  let cancelling = $state(false);
  let activeJobId = $state<string | null>(null);
  let progress = $state.raw<ImportProgressEvent | null>(null);
  let summary = $state.raw<ZoteroImportSummary | null>(null);
  let stopProgress: (() => void) | undefined;

  const hasActiveWorkspace = $derived(Boolean(workbench.workspace.snapshot));
  const availableModes = $derived<Array<{ value: ZoteroImportMode; label: string }>>([
    { value: 'per-library', label: 'Per library' },
    { value: 'per-collection', label: 'Per collection' },
    { value: 'monoworkspace', label: 'One workspace' },
    ...(hasActiveWorkspace ? [{ value: 'current-workspace' as const, label: 'Current workspace' }] : []),
  ]);
  const profileOptions = $derived(
    installations.map((inst) => ({
      value: inst.dataDir,
      label: inst.profileName ? `${inst.profileName} (${inst.dataDir})` : inst.dataDir,
      triggerLabel: inst.profileName ?? inst.dataDir,
    })),
  );
  const hasUnfiledItems = $derived(Boolean(inspection?.libraries.some((l) => l.unfiledCount > 0)));
  const progressPercent = $derived(
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0,
  );

  $effect(() => {
    if (!hasActiveWorkspace && mode === 'current-workspace') mode = 'per-library';
  });

  function clearProgress() {
    stopProgress?.();
    stopProgress = undefined;
  }
  function cancelInspection(id?: string) {
    if (id) void window.ziegel.import.cancelInspection(id).catch(() => {});
  }

  onDestroy(() => {
    clearProgress();
    if (!importing) cancelInspection(inspection?.sessionId);
  });

  function libHasStandalone(lib: ZoteroInspectedLibrary, allowUnfiledOrCols: boolean): boolean {
    return (
      allowUnfiledOrCols &&
      ((includeAttachments && includeStandaloneAttachments && lib.standaloneAttachmentCount > 0) ||
        (includeNotes && lib.standaloneNoteCount > 0))
    );
  }

  function applyInspection(next: ZoteroLibraryInspection | null) {
    if (inspection?.sessionId !== next?.sessionId) cancelInspection(inspection?.sessionId);
    inspection = next;
    selectedProfileDir = next?.installation.dataDir ?? '';
    collectionQuery = '';
    collapsedNodes = {};
    treeExpanded = false;
    const libs = new Set<number>();
    const colsByLib: Record<number, Set<number>> = {};
    for (const lib of next?.libraries ?? []) {
      libs.add(lib.libraryId);
      colsByLib[lib.libraryId] = new Set(lib.collections.map((c) => c.collectionId));
    }
    enabledLibraries = libs;
    selectedCollectionsByLib = colsByLib;
  }

  async function runInspect(
    action: () => Promise<{ list?: ZoteroInstallation[]; result: ZoteroLibraryInspection | null; emptyError?: string }>,
  ) {
    const current = session;
    detecting = true;
    error = '';
    try {
      const { list, result, emptyError } = await action();
      if (current !== session || !open) {
        cancelInspection(result?.sessionId);
        return;
      }
      if (list) installations = list;
      if (result) {
        if (!installations.some((i) => i.dataDir === result.installation.dataDir)) {
          installations = [...installations, result.installation];
        }
        applyInspection(result);
      } else if (emptyError) {
        applyInspection(null);
        selectedProfileDir = (list?.find((i) => i.isDefault) ?? list?.[0])?.dataDir ?? '';
        error = emptyError;
      } else if (list) {
        applyInspection(null);
      }
    } catch (failure) {
      if (current === session && open) error = errorMessage(failure);
    } finally {
      if (current === session) detecting = false;
    }
  }

  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) {
      wasOpen = true;
      session++;
      clearProgress();
      error = '';
      summary = progress = null;
      importing = cancelling = optionsExpanded = false;
      activeJobId = null;
      collectionGranularity = 'top-level';
      monoworkspaceName = 'Zotero Library';
      duplicatePolicy = 'skip';
      includeUnfiled = includeAttachments = includeHighlights = includeNotes = true;
      includeStandaloneAttachments = useBetterBibtexCitekeys = openResultWorkspace = true;
      includeAutomaticTags = false;
      const initial = untrack(() => defaultMode);
      const hasWorkspace = untrack(() => hasActiveWorkspace);
      mode = initial && (initial !== 'current-workspace' || hasWorkspace) ? initial : 'per-library';
      void runInspect(async () => {
        const res = await window.ziegel.import.detectZotero();
        return {
          list: res.installations,
          result: res.inspection,
          emptyError:
            !res.inspection && res.installations.length > 0
              ? 'Could not inspect the default Zotero profile. Choose another profile or pick a folder.'
              : undefined,
        };
      });
    } else if (!isOpen && wasOpen) {
      wasOpen = false;
      untrack(() => { if (!importing) applyInspection(null); });
      session++;
      clearProgress();
    }
  });

  const pickFolder = () =>
    !importing &&
    !detecting &&
    void runInspect(async () => ({ result: await window.ziegel.import.pickZoteroDir() }));

  const pickAttachmentFolder = () =>
    !importing &&
    !detecting &&
    inspection &&
    void runInspect(async () => ({
      result: await window.ziegel.import.pickZoteroAttachmentDir(inspection!.installation.dataDir),
    }));

  function switchProfile(dataDir: string) {
    if (importing || detecting || !dataDir || inspection?.installation.dataDir === dataDir) return;
    selectedProfileDir = dataDir;
    void runInspect(async () => {
      try {
        return { result: await window.ziegel.import.inspectZoteroDir(dataDir) };
      } catch (failure) {
        applyInspection(null);
        throw failure;
      }
    });
  }

  function buildCollectionRows(collections: ZoteroCollectionNode[], query: string) {
    const q = query.trim().toLowerCase();
    if (q) {
      return collections
        .filter((c) => c.name.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((node) => ({ node, depth: 0, hasChildren: false }));
    }
    const byId = new Set(collections.map((c) => c.collectionId));
    const kids = new Map<number | null, ZoteroCollectionNode[]>();
    for (const col of collections) {
      const p = col.parentCollectionId !== null && byId.has(col.parentCollectionId) ? col.parentCollectionId : null;
      (kids.get(p) ?? kids.set(p, []).get(p)!).push(col);
    }
    for (const list of kids.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const rows: Array<{ node: ZoteroCollectionNode; depth: number; hasChildren: boolean }> = [];
    const visit = (parentId: number | null, depth: number) => {
      for (const node of kids.get(parentId) ?? []) {
        const hasChildren = (kids.get(node.collectionId)?.length ?? 0) > 0;
        rows.push({ node, depth, hasChildren });
        if (hasChildren && !collapsedNodes[`col:${node.collectionId}`]) visit(node.collectionId, depth + 1);
      }
    };
    visit(null, 0);
    return rows;
  }

  function setAllSelected(selected: boolean) {
    if (!inspection) return;
    const libs = new Set<number>();
    const colsByLib: Record<number, Set<number>> = {};
    for (const lib of inspection.libraries) {
      if (selected) libs.add(lib.libraryId);
      colsByLib[lib.libraryId] = selected ? new Set(lib.collections.map((c) => c.collectionId)) : new Set();
    }
    enabledLibraries = libs;
    selectedCollectionsByLib = colsByLib;
    if (selected) includeUnfiled = true;
  }

  function toggleLibrary(lib: ZoteroInspectedLibrary, checked: boolean) {
    const nextLibs = new Set(enabledLibraries);
    checked ? nextLibs.add(lib.libraryId) : nextLibs.delete(lib.libraryId);
    enabledLibraries = nextLibs;
    selectedCollectionsByLib = {
      ...selectedCollectionsByLib,
      [lib.libraryId]: checked ? new Set(lib.collections.map((c) => c.collectionId)) : new Set(),
    };
  }

  function toggleCollection(lib: ZoteroInspectedLibrary, rootId: number, checked: boolean) {
    const ids = new Set<number>([rootId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of lib.collections) {
        if (c.parentCollectionId !== null && ids.has(c.parentCollectionId) && !ids.has(c.collectionId)) {
          ids.add(c.collectionId);
          grew = true;
        }
      }
    }
    const nextSet = new Set(selectedCollectionsByLib[lib.libraryId] ?? []);
    for (const id of ids) checked ? nextSet.add(id) : nextSet.delete(id);
    selectedCollectionsByLib = { ...selectedCollectionsByLib, [lib.libraryId]: nextSet };
    const nextLibs = new Set(enabledLibraries);
    if (nextSet.size > 0) nextLibs.add(lib.libraryId);
    else if ((lib.unfiledCount === 0 || !includeUnfiled) && !libHasStandalone(lib, includeUnfiled)) {
      nextLibs.delete(lib.libraryId);
    }
    enabledLibraries = nextLibs;
  }

  function libraryCheckState(lib: ZoteroInspectedLibrary): 'checked' | 'indeterminate' | 'unchecked' {
    if (!enabledLibraries.has(lib.libraryId)) return 'unchecked';
    if (lib.collections.length === 0) return 'checked';
    const count = selectedCollectionsByLib[lib.libraryId]?.size ?? 0;
    if (count === 0) {
      return (includeUnfiled && lib.unfiledCount > 0) || libHasStandalone(lib, includeUnfiled)
        ? 'indeterminate'
        : 'unchecked';
    }
    return count === lib.collections.length ? 'checked' : 'indeterminate';
  }

  const effectiveSelection = $derived.by(() => {
    const activeLibraryIds: number[] = [];
    const collectionIdsByLibrary: Record<number, number[]> = {};
    let allLibsAndCols = Boolean(inspection);
    for (const lib of inspection?.libraries ?? []) {
      const enabled = enabledLibraries.has(lib.libraryId);
      const selectedCols = selectedCollectionsByLib[lib.libraryId] ?? new Set();
      const hasAnyCols = selectedCols.size > 0;
      const eligible =
        enabled &&
        (hasAnyCols ||
          (includeUnfiled && (lib.unfiledCount > 0 || (lib.collections.length === 0 && lib.totalItems > 0))) ||
          libHasStandalone(lib, includeUnfiled || hasAnyCols));
      if (eligible) {
        activeLibraryIds.push(lib.libraryId);
        collectionIdsByLibrary[lib.libraryId] = [...selectedCols];
      }
      if (!enabled || selectedCols.size !== lib.collections.length) allLibsAndCols = false;
    }
    return { activeLibraryIds, allSelected: allLibsAndCols && includeUnfiled, collectionIdsByLibrary };
  });

  const canImport = $derived(
    Boolean(
      inspection &&
        !detecting &&
        !importing &&
        effectiveSelection.activeLibraryIds.length > 0 &&
        (mode !== 'current-workspace' || hasActiveWorkspace),
    ),
  );

  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  const summaryLine = $derived.by(() => {
    if (!inspection) return '';
    const { libraries, totals } = inspection;
    const totalSources = totals.items + totals.standaloneAttachments;
    return [
      libraries.length === 1 ? libraries[0].name : `${libraries.length} libraries`,
      plural(totalSources, 'source'),
      totals.attachments > 0 ? plural(totals.attachments, 'file') : '',
      totals.collections > 0 ? plural(totals.collections, 'collection') : '',
      totals.standaloneNotes > 0 && totalSources === 0 ? plural(totals.standaloneNotes, 'note') : '',
    ]
      .filter(Boolean)
      .join(' · ');
  });

  const modeDescription = $derived.by(() => {
    const activeSet = new Set(effectiveSelection.activeLibraryIds);
    const activeLibs = (inspection?.libraries ?? []).filter((l) => activeSet.has(l.libraryId));
    const selectedColCount = (libId: number) => effectiveSelection.collectionIdsByLibrary[libId]?.length ?? 0;

    if (mode === 'per-library') {
      if (activeLibs.length === 0) {
        return 'Creates a separate Ziegel workspace for each selected Zotero library, keeping its collection tree inside.';
      }
      if (activeLibs.length === 1) {
        const lib = activeLibs[0];
        return selectedColCount(lib.libraryId) > 0
          ? `Creates a new “${lib.name}” workspace with its selected collections inside.`
          : `Creates a new “${lib.name}” workspace for all selected items.`;
      }
      return `Creates ${plural(activeLibs.length, 'new workspace')} — one for each selected Zotero library, with its collections inside.`;
    }

    if (mode === 'per-collection') {
      const unfiledBatches = includeUnfiled ? activeLibs.filter((l) => l.unfiledCount > 0).length : 0;
      const unfiledSuffix = unfiledBatches > 0 ? ', plus unfiled items' : '';
      if (collectionGranularity === 'top-level') {
        let rootCount = 0;
        for (const lib of activeLibs) {
          const byId = new Map(lib.collections.map((c) => [c.collectionId, c]));
          const roots = new Set<number>();
          for (const id of effectiveSelection.collectionIdsByLibrary[lib.libraryId] ?? []) {
            let cur = byId.get(id);
            const seen = new Set<number>();
            while (cur && cur.parentCollectionId !== null && byId.has(cur.parentCollectionId) && !seen.has(cur.collectionId)) {
              seen.add(cur.collectionId);
              cur = byId.get(cur.parentCollectionId);
            }
            if (cur) roots.add(cur.collectionId);
          }
          rootCount += roots.size;
        }
        if (rootCount > 0) {
          return `Creates a workspace for ${rootCount === 1 ? 'the selected top-level collection' : `each of ${plural(rootCount, 'top-level collection')}`} with subcollections nested inside${unfiledSuffix}.`;
        }
        if (unfiledBatches > 0) {
          return `Creates ${plural(unfiledBatches, 'workspace')} for your unfiled items since no collections are selected.`;
        }
        return 'Creates a separate workspace for each top-level collection, with subcollections nested inside.';
      }
      const colCount = activeLibs.reduce((sum, lib) => sum + selectedColCount(lib.libraryId), 0);
      if (colCount > 0) {
        return `Creates a flat workspace for ${colCount === 1 ? 'the selected collection' : `each of ${plural(colCount, 'selected collection')}`}${unfiledSuffix}.`;
      }
      if (unfiledBatches > 0) {
        return `Creates ${plural(unfiledBatches, 'workspace')} for your unfiled items since no collections are selected.`;
      }
      return 'Creates a separate flat workspace for every selected collection and subcollection.';
    }

    if (mode === 'monoworkspace') {
      const name = monoworkspaceName.trim() || 'Zotero Library';
      if (activeLibs.length > 1) {
        return `Combines all ${activeLibs.length} selected libraries into one “${name}” workspace, grouped under top-level collections.`;
      }
      const hasCols = activeLibs.some((lib) => selectedColCount(lib.libraryId) > 0);
      return hasCols
        ? `Imports everything selected into a single “${name}” workspace, keeping its collection hierarchy.`
        : `Imports everything selected into a single “${name}” workspace.`;
    }

    const activeName = workbench.workspace.snapshot?.workspace.meta.name;
    const target = activeName ? `“${activeName}”` : 'the open workspace';
    const dupClause =
      duplicatePolicy === 'skip'
        ? 'skipping existing duplicates'
        : duplicatePolicy === 'merge'
          ? 'merging metadata and notes into existing duplicates'
          : 'keeping duplicates as separate entries';
    return `Adds selected items and collections into ${target}, ${dupClause}.`;
  });

  async function startImport() {
    if (!inspection || !canImport) return;
    const current = session;
    const jobId = crypto.randomUUID?.() ?? `zotero-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const targetWorkspaceId = mode === 'current-workspace' ? workbench.workspace.snapshot?.workspace.meta.id : undefined;
    const shouldAutoOpen = mode !== 'current-workspace' && openResultWorkspace;

    importing = true;
    cancelling = false;
    activeJobId = jobId;
    error = '';
    summary = null;
    progress = { jobId, stage: 'reading', current: 0, total: 0, message: 'Reading local Zotero database…' };

    clearProgress();
    stopProgress = window.ziegel.events.onImportProgress((event) => {
      if (event.jobId === jobId && current === session) progress = event;
    });

    const request: ZoteroImportRequest = {
      jobId,
      sessionId: inspection.sessionId,
      dataDir: inspection.installation.dataDir,
      mode,
      ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
      ...(mode === 'per-collection' ? { collectionGranularity } : {}),
      ...(mode === 'monoworkspace' ? { monoworkspaceName: monoworkspaceName.trim() || 'Zotero Library' } : {}),
      ...(mode === 'current-workspace' ? { duplicatePolicy } : {}),
      libraryIds: effectiveSelection.activeLibraryIds,
      allCollections: effectiveSelection.allSelected,
      ...(effectiveSelection.allSelected
        ? {}
        : { collectionIdsByLibrary: effectiveSelection.collectionIdsByLibrary, includeSubcollections: false }),
      includeUnfiled,
      includeAttachments,
      includeHighlights: includeAttachments && includeHighlights,
      includeNotes,
      includeAutomaticTags,
      includeStandaloneAttachments,
      useBetterBibtexCitekeys: inspection.hasBetterBibtex && useBetterBibtexCitekeys,
    };

    try {
      const result = await window.ziegel.import.runZotero(request);
      if (result.totals.workspacesCreated > 0) await workbench.workspace.refreshRecents();
      if (current !== session || !open) return;
      if (shouldAutoOpen && !cancelling && result.workspaces[0]) {
        await workbench.workspace.changeWorkspace(() => window.ziegel.workspaces.openRecent(result.workspaces[0].id));
      }
      if (current === session && open) summary = result;
    } catch (failure) {
      if (current === session && open) {
        applyInspection(null);
        error = errorMessage(failure);
      }
      void workbench.workspace.refreshRecents();
    } finally {
      clearProgress();
      if (current === session) {
        importing = cancelling = false;
        activeJobId = null;
      }
    }
  }

  async function cancelImport() {
    if (!activeJobId || cancelling) return;
    cancelling = true;
    try {
      if (!(await window.ziegel.import.cancel(activeJobId))) cancelling = false;
    } catch {
      cancelling = false;
    }
  }

  async function openImportedWorkspace(workspaceId: string) {
    if (await workbench.workspace.changeWorkspace(() => window.ziegel.workspaces.openRecent(workspaceId))) open = false;
  }
</script>

<Dialog bind:open title="Import from Zotero" busy={importing} class="max-w-lg">
  {#if summary}
    <div class="grid gap-3">
      <div class="flex items-center gap-2 text-sm font-medium">
        <Check size={14} strokeWidth={1.75} class="shrink-0 text-ziegel-success" />
        <span>Import complete</span>
      </div>
      <div class="grid gap-1 text-xs text-muted-foreground tabular-nums">
        <p>
          {[
            summary.totals.workspacesCreated > 0 ? plural(summary.totals.workspacesCreated, 'workspace') : '',
            `${plural(summary.totals.importedSources, 'source')} imported`,
            summary.totals.mergedSources > 0 ? `${summary.totals.mergedSources} merged` : '',
            summary.totals.skippedDuplicates > 0 ? `${summary.totals.skippedDuplicates} skipped` : '',
          ].filter(Boolean).join(' · ')}
        </p>
        <p>
          {plural(summary.totals.attachmentsImported, 'file')} · {plural(summary.totals.highlightsImported, 'highlight')} · {plural(summary.totals.notesImported, 'note')}
        </p>
        {#if summary.totals.missingAttachments > 0}
          <p class="text-ziegel-warning">
            {summary.totals.missingAttachments === 1 ? '1 attachment was' : `${summary.totals.missingAttachments} attachments were`} not found locally (cloud-only or moved).
          </p>
        {/if}
        {#if summary.totals.failedAttachments > 0}
          <p class="text-ziegel-warning">{plural(summary.totals.failedAttachments, 'attachment')} could not be copied.</p>
        {/if}
      </div>
      {#if summary.workspaces.length > 0 && summary.mode !== 'current-workspace'}
        <ul aria-label="Imported workspaces" class="max-h-40 overflow-auto rounded-md border">
          {#each summary.workspaces as workspace (workspace.id)}
            <li class="flex h-7 items-center gap-2 border-b px-2 text-sm last:border-b-0">
              <Library size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
              <span class="min-w-0 flex-1 truncate">{workspace.name}</span>
              <span class="shrink-0 text-2xs text-muted-foreground tabular-nums">{workspace.importedSources}</span>
              {#if workspace.id !== workbench.workspace.snapshot?.workspace.meta.id}
                <Button size="sm" onclick={() => void openImportedWorkspace(workspace.id)}>Open</Button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      <div class="flex justify-end">
        <Button variant="default" onclick={() => { open = false; }}>Done</Button>
      </div>
    </div>
  {:else if importing}
    <div class="grid gap-3">
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="flex min-w-0 items-center gap-1.5 truncate font-medium">
          <Loader2 size={14} strokeWidth={1.75} class="shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" />
          <span class="truncate">
            {#if cancelling}
              Cancelling import…
            {:else if progress?.workspaceName}
              {progress.workspaceName}
              {#if progress.workspaceCount && progress.workspaceCount > 1 && progress.workspaceIndex}
                <span class="tabular-nums">({progress.workspaceIndex}/{progress.workspaceCount})</span>
              {/if}
            {:else}
              {progress?.message ?? 'Importing from Zotero…'}
            {/if}
          </span>
        </span>
        {#if progress && progress.total > 0}
          <span class="shrink-0 text-muted-foreground tabular-nums">{progress.current} / {progress.total}</span>
        {/if}
      </div>
      <div
        role="progressbar"
        aria-label="Zotero import progress"
        aria-valuemin={0}
        aria-valuemax={progress && progress.total > 0 ? progress.total : undefined}
        aria-valuenow={progress && progress.total > 0 ? progress.current : undefined}
        class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          class={cn(
            'h-full rounded-full bg-primary transition-[width] duration-150 motion-reduce:transition-none',
            (!progress || progress.total <= 0) && 'w-1/3 animate-pulse motion-reduce:animate-none',
          )}
          style:width={progress && progress.total > 0 ? `${progressPercent}%` : undefined}
        ></div>
      </div>
      {#if progress?.label}<p class="truncate text-xs text-muted-foreground">{progress.label}</p>{/if}
      <div class="flex justify-end">
        <Button variant="outline" disabled={cancelling} onclick={() => void cancelImport()}>
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </Button>
      </div>
    </div>
  {:else if detecting}
    <div role="status" class="flex items-center gap-2 py-4 text-xs text-muted-foreground">
      <Loader2 size={14} strokeWidth={1.75} class="shrink-0 animate-spin motion-reduce:animate-none" />
      <span>Looking for local Zotero library…</span>
    </div>
  {:else if !inspection}
    <div class="grid gap-3">
      <p class="text-xs text-muted-foreground">
        {#if installations.length > 0}
          Detected local Zotero {installations.length === 1 ? 'profile' : 'profiles'}, but could not read the selected database. Choose another profile or pick a folder containing <span class="font-mono">zotero.sqlite</span>.
        {:else}
          No local Zotero folder was found automatically. Choose the folder containing <span class="font-mono">zotero.sqlite</span>.
        {/if}
      </p>
      {#if installations.length > 0}
        <div class="grid gap-1">
          <span class="text-xs text-muted-foreground">Detected profile</span>
          <Select label="Zotero profile" value={selectedProfileDir} options={profileOptions} onValueChange={switchProfile} />
        </div>
      {/if}
      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}
      <div class="flex items-center justify-end gap-2">
        <Button variant="outline" onclick={() => { open = false; }}>Cancel</Button>
        <Button variant="default" onclick={pickFolder}><FolderOpen size={14} strokeWidth={1.75} /> Choose Zotero folder…</Button>
      </div>
    </div>
  {:else}
    <div class="grid gap-3">
      <div class="flex items-center justify-between gap-2">
        <p class="min-w-0 truncate text-xs text-muted-foreground tabular-nums" title={inspection.installation.dataDir}>{summaryLine}</p>
        {#if installations.length > 1}
          <Select label="Zotero profile" value={selectedProfileDir} options={profileOptions} onValueChange={switchProfile} class="h-6 w-40 shrink-0 text-xs" />
        {/if}
      </div>

      <div class="grid gap-1.5">
        <SegmentedControl label="Import mode" bind:value={mode} options={availableModes} />
        <p class="text-xs text-muted-foreground">{modeDescription}</p>
        {#if mode === 'per-collection'}
          <div class="flex items-center gap-2 text-xs">
            <span class="text-muted-foreground">Workspaces for</span>
            <SegmentedControl label="Collection workspace scope" size="xs" bind:value={collectionGranularity} options={granularityOptions} />
          </div>
        {:else if mode === 'monoworkspace'}
          <div class="grid gap-1">
            <label for="zotero-monoworkspace-name" class="text-xs text-muted-foreground">Workspace name</label>
            <Input id="zotero-monoworkspace-name" bind:value={monoworkspaceName} placeholder="Zotero Library" />
          </div>
        {:else if mode === 'current-workspace'}
          <div class="flex items-center gap-2 text-xs">
            <span class="text-muted-foreground">Duplicates</span>
            <SegmentedControl label="Duplicate handling" size="xs" bind:value={duplicatePolicy} options={duplicateOptions} />
          </div>
        {/if}
      </div>

      {#if inspection.libraries.length > 0}
        <div class="grid gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <button type="button" aria-expanded={treeExpanded} onclick={() => { treeExpanded = !treeExpanded; }} class="flex items-center gap-1 rounded-sm text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
              {#if treeExpanded}<ChevronDown size={12} strokeWidth={1.75} class="text-muted-foreground" />{:else}<ChevronRight size={12} strokeWidth={1.75} class="text-muted-foreground" />{/if}
              <span>Libraries & collections</span>
            </button>
            {#if treeExpanded}
              <div class="flex items-center gap-1">
                <Button size="sm" onclick={() => setAllSelected(true)}>All</Button>
                <Button size="sm" onclick={() => setAllSelected(false)}>None</Button>
              </div>
            {/if}
          </div>

          {#if treeExpanded}
            {#if inspection.totals.collections > 8}
              <Input aria-label="Filter collections" placeholder="Filter collections…" bind:value={collectionQuery} class="h-6 text-xs" />
            {/if}
            <div class="max-h-48 overflow-auto rounded-md border py-1">
              {#each inspection.libraries as lib (lib.libraryId)}
                {const libState = $derived(libraryCheckState(lib))}
                {const rows = $derived(buildCollectionRows(lib.collections, collectionQuery))}
                {const libCollapsed = $derived(Boolean(collapsedNodes[`lib:${lib.libraryId}`]))}
                {const filtering = $derived(Boolean(collectionQuery.trim()))}
                <div class="grid">
                  <div class="flex h-6.5 items-center gap-1.5 px-2 text-sm hover:bg-accent/60">
                    {#if lib.collections.length > 0 && !filtering}
                      <button type="button" aria-expanded={!libCollapsed} aria-label={`${libCollapsed ? 'Expand' : 'Collapse'} ${lib.name}`} onclick={() => { collapsedNodes = { ...collapsedNodes, [`lib:${lib.libraryId}`]: !libCollapsed }; }} class="grid size-4 shrink-0 place-items-center rounded-sm text-muted-foreground hover:text-foreground">
                        {#if libCollapsed}<ChevronRight size={12} strokeWidth={1.75} />{:else}<ChevronDown size={12} strokeWidth={1.75} />{/if}
                      </button>
                    {:else}
                      <span class="size-4 shrink-0"></span>
                    {/if}
                    <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                      <input type="checkbox" class="size-3.5 shrink-0 accent-primary" checked={libState === 'checked'} {@attach (node) => { node.indeterminate = libState === 'indeterminate'; }} onchange={(e) => toggleLibrary(lib, e.currentTarget.checked)} />
                      <Library size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                      <span class="truncate font-medium">{lib.name}</span>
                      {#if lib.type === 'group'}<span class="shrink-0 text-2xs text-muted-foreground">Group</span>{/if}
                    </label>
                  </div>
                  {#if !libCollapsed || filtering}
                    {#each rows as row (row.node.collectionId)}
                      {const colCollapsed = $derived(Boolean(collapsedNodes[`col:${row.node.collectionId}`]))}
                      <div class="flex h-6.5 items-center gap-1.5 pr-2 text-sm hover:bg-accent/60" style:padding-left={`${24 + row.depth * 12}px`}>
                        {#if row.hasChildren && !filtering}
                          <button type="button" aria-expanded={!colCollapsed} aria-label={`${colCollapsed ? 'Expand' : 'Collapse'} ${row.node.name}`} onclick={() => { collapsedNodes = { ...collapsedNodes, [`col:${row.node.collectionId}`]: !colCollapsed }; }} class="grid size-4 shrink-0 place-items-center rounded-sm text-muted-foreground hover:text-foreground">
                            {#if colCollapsed}<ChevronRight size={12} strokeWidth={1.75} />{:else}<ChevronDown size={12} strokeWidth={1.75} />{/if}
                          </button>
                        {:else}
                          <span class="size-4 shrink-0"></span>
                        {/if}
                        <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                          <input type="checkbox" class="size-3.5 shrink-0 accent-primary" checked={Boolean(selectedCollectionsByLib[lib.libraryId]?.has(row.node.collectionId))} onchange={(e) => toggleCollection(lib, row.node.collectionId, e.currentTarget.checked)} />
                          <Folder size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                          <span class="truncate">{row.node.name}</span>
                        </label>
                      </div>
                    {/each}
                  {/if}
                </div>
              {/each}
            </div>
            {#if hasUnfiledItems}<div class="text-xs"><Checkbox label="Include unfiled items" bind:checked={includeUnfiled} /></div>{/if}
          {/if}
        </div>
      {/if}

      <div class="grid gap-2 border-t pt-2">
        <button type="button" aria-expanded={optionsExpanded} onclick={() => { optionsExpanded = !optionsExpanded; }} class="flex w-fit items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
          {#if optionsExpanded}<ChevronDown size={12} strokeWidth={1.75} />{:else}<ChevronRight size={12} strokeWidth={1.75} />{/if}
          <span>Options</span>
        </button>
        {#if optionsExpanded}
          <div class="grid gap-2 text-xs">
            <div class="grid grid-cols-2 gap-x-4 gap-y-2">
              <Checkbox label="Attachments (PDF, EPUB, snapshots)" bind:checked={includeAttachments} />
              <Checkbox label="Highlights & ink" bind:checked={includeHighlights} disabled={!includeAttachments} />
              <Checkbox label="Notes" bind:checked={includeNotes} />
              <Checkbox label="Standalone attachments" bind:checked={includeStandaloneAttachments} />
              {#if inspection.hasBetterBibtex}<Checkbox label="Better BibTeX citekeys" bind:checked={useBetterBibtexCitekeys} />{/if}
              <Checkbox label="Automatic tags" bind:checked={includeAutomaticTags} />
              {#if mode !== 'current-workspace'}<Checkbox label="Open imported workspace" bind:checked={openResultWorkspace} />{/if}
            </div>
            <div class="flex flex-wrap items-center gap-2 pt-1">
              <Button size="sm" variant="outline" onclick={pickFolder}>Change Zotero folder…</Button>
              <Button size="sm" variant="outline" onclick={pickAttachmentFolder}>
                {inspection.installation.baseAttachmentPath ? 'Change linked files folder…' : 'Set linked files folder…'}
              </Button>
            </div>
            {#if inspection.installation.baseAttachmentPath}
              <p class="truncate font-mono text-2xs text-muted-foreground" title={inspection.installation.baseAttachmentPath}>
                Linked files: {inspection.installation.baseAttachmentPath}
              </p>
            {/if}
          </div>
        {/if}
      </div>

      {#if error}<p role="alert" class="text-xs text-destructive">{error}</p>{/if}

      <div class="flex items-center justify-end gap-2">
        <Button variant="outline" onclick={() => { open = false; }}>Cancel</Button>
        <Button variant="default" disabled={!canImport} onclick={() => void startImport()}>Import</Button>
      </div>
    </div>
  {/if}
</Dialog>
