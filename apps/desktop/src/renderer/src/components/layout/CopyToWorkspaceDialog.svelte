<script lang="ts">
  import type { Collection } from '@ziegel/shared';
  import type {
    CopyCollectionPlacement,
    CopyToWorkspaceResult,
  } from '../../../../shared/ipc';
  import { collectionOptions } from '../../lib/sources';
  import {
    type CopyToWorkspaceRequest,
    modals,
  } from '../../lib/stores/modals.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';

  const NEW_WORKSPACE = '__new__';
  const PLACE_RECREATE = '__recreate__';
  const PLACE_ROOT = '__root__';

  let { request }: { request: CopyToWorkspaceRequest } = $props();

  const originKey = workbench.workspace.workspaceKey;
  let open = $state(true);
  let busy = $state(false);
  let error = $state('');

  const activeWorkspaceId = $derived(
    workbench.workspace.snapshot?.workspace.meta.id,
  );
  const otherWorkspaces = $derived(
    workbench.workspace.recentWorkspaces.filter(
      ({ id }) => id !== activeWorkspaceId,
    ),
  );

  let destinationValue = $state('');
  let newWorkspaceName = $state('');
  let newNameInput = $state<HTMLInputElement | null>(null);

  let destCollections = $state.raw<Collection[]>([]);
  let destNoteCollections = $state.raw<Collection[]>([]);
  let loadingCollections = $state(false);

  const hasCollectionSelection = $derived(
    (request.kind === 'sources' && Boolean(request.collectionIds?.length)) ||
      (request.kind === 'notes' && Boolean(request.noteCollectionIds?.length)),
  );

  let placementValue = $state(PLACE_ROOT);
  let includeHighlights = $state(false);
  let includeCitedSources = $state(true);
  let includeAllSourceHighlights = $state(false);

  let initialized = false;
  $effect(() => {
    if (initialized) return;
    initialized = true;
    destinationValue = otherWorkspaces[0]?.id ?? NEW_WORKSPACE;
    placementValue = hasCollectionSelection ? PLACE_RECREATE : PLACE_ROOT;
    includeHighlights = false;
    includeCitedSources = true;
    includeAllSourceHighlights = false;
  });

  $effect(() => {
    if (originKey !== workbench.workspace.workspaceKey) open = false;
    if (!open && !busy && modals.copyToWorkspace === request) {
      modals.copyToWorkspace = undefined;
    }
  });

  $effect(() => {
    if (destinationValue === NEW_WORKSPACE) {
      queueMicrotask(() => newNameInput?.focus());
    }
  });

  $effect(() => {
    const targetId = destinationValue;
    destCollections = [];
    destNoteCollections = [];
    loadingCollections = false;
    if (
      !targetId ||
      targetId === NEW_WORKSPACE ||
      (request.kind !== 'sources' && request.kind !== 'notes')
    ) {
      if (
        placementValue !== PLACE_RECREATE &&
        placementValue !== PLACE_ROOT
      ) {
        placementValue = hasCollectionSelection ? PLACE_RECREATE : PLACE_ROOT;
      }
      return;
    }

    let live = true;
    loadingCollections = true;
    void window.ziegel.workspaces
      .listCollections(targetId)
      .then((summary) => {
        if (!live) return;
        destCollections = summary.collections;
        destNoteCollections = summary.noteCollections;
        const available =
          request.kind === 'sources'
            ? summary.collections
            : summary.noteCollections;
        if (
          placementValue !== PLACE_RECREATE &&
          placementValue !== PLACE_ROOT &&
          !available.some(({ id }) => id === placementValue)
        ) {
          placementValue = hasCollectionSelection ? PLACE_RECREATE : PLACE_ROOT;
        }
      })
      .catch(() => {
        if (live) {
          destCollections = [];
          destNoteCollections = [];
        }
      })
      .finally(() => {
        if (live) loadingCollections = false;
      });
    return () => {
      live = false;
    };
  });

  const destinationOptions = $derived([
    ...otherWorkspaces.map(({ id, name }) => ({ value: id, label: name })),
    { value: NEW_WORKSPACE, label: 'New workspace…' },
  ]);

  const activeDestCollections = $derived(
    request.kind === 'sources' ? destCollections : destNoteCollections,
  );

  const showPlacementSelect = $derived(
    (request.kind === 'sources' || request.kind === 'notes') &&
      (hasCollectionSelection ||
        (destinationValue !== NEW_WORKSPACE &&
          activeDestCollections.length > 0)),
  );

  const placementOptions = $derived.by(() => {
    const items: Array<{ value: string; label: string }> = [];
    if (hasCollectionSelection) {
      items.push({
        value: PLACE_RECREATE,
        label: 'Recreate collection hierarchy',
      });
    }
    items.push({
      value: PLACE_ROOT,
      label: hasCollectionSelection ? 'Workspace root' : 'Unfiled (root)',
    });
    if (destinationValue !== NEW_WORKSPACE && activeDestCollections.length) {
      for (const option of collectionOptions(activeDestCollections, '')) {
        if (option.value) items.push(option);
      }
    }
    return items;
  });

  const dialogTitle = $derived.by(() => {
    if (request.kind === 'sources') {
      if (request.collectionIds?.length) return 'Copy collection to workspace';
      const count = request.sourceIds?.length ?? 0;
      return count > 1
        ? `Copy ${count} sources to workspace`
        : 'Copy source to workspace';
    }
    if (request.kind === 'notes') {
      if (request.noteCollectionIds?.length)
        return 'Copy note collection to workspace';
      const count = request.notePaths?.length ?? 0;
      return count > 1
        ? `Copy ${count} notes to workspace`
        : 'Copy note to workspace';
    }
    return request.isFolder
      ? 'Copy Typst folder to workspace'
      : 'Copy Typst file to workspace';
  });

  const canSubmit = $derived(
    !busy && !loadingCollections &&
      (destinationValue === NEW_WORKSPACE
        ? Boolean(newWorkspaceName.trim())
        : Boolean(destinationValue)),
  );

  function plural(count: number, singular: string, pluralForm = `${singular}s`) {
    return `${count} ${count === 1 ? singular : pluralForm}`;
  }

  function formatToastSummary(result: CopyToWorkspaceResult): {
    message: string;
    kind: 'success' | 'info';
  } {
    const target = `“${result.destinationWorkspaceName}”`;
    const parts: string[] = [];

    if (request.kind === 'sources') {
      if (result.copiedSources > 0) {
        parts.push(plural(result.copiedSources, 'source'));
      }
      if (result.copiedCollections > 0) {
        parts.push(plural(result.copiedCollections, 'collection'));
      }
      if (result.copiedHighlights > 0) {
        parts.push(plural(result.copiedHighlights, 'highlight'));
      }
      const copiedText = parts.length
        ? `Copied ${parts.join(', ')} to ${target}`
        : '';
      const skippedText =
        result.skippedSources > 0
          ? `${plural(result.skippedSources, 'source')} already present`
          : '';
      if (copiedText && skippedText) {
        return { message: `${copiedText} (${skippedText})`, kind: 'success' };
      }
      if (copiedText) return { message: copiedText, kind: 'success' };
      if (result.skippedSources > 0) {
        return {
          message: `${plural(result.skippedSources, 'source')} already in ${target}`,
          kind: 'info',
        };
      }
      return { message: `Nothing new to copy to ${target}`, kind: 'info' };
    }

    if (request.kind === 'notes') {
      if (result.copiedNotes > 0) {
        parts.push(plural(result.copiedNotes, 'note'));
      }
      if (result.copiedNoteCollections > 0) {
        parts.push(plural(result.copiedNoteCollections, 'collection'));
      }
      if (result.copiedSources > 0) {
        parts.push(plural(result.copiedSources, 'source'));
      }
      const copiedText = parts.length
        ? `Copied ${parts.join(', ')} to ${target}`
        : `Nothing new to copy to ${target}`;
      const suffix =
        result.skippedSources > 0
          ? ` (${plural(result.skippedSources, 'duplicate source')} skipped)`
          : '';
      return {
        message: `${copiedText}${suffix}`,
        kind: parts.length ? 'success' : 'info',
      };
    }

    if (result.copiedTypstFiles > 0) {
      parts.push(plural(result.copiedTypstFiles, 'Typst file'));
    }
    if (result.copiedTypstAssets > 0) {
      parts.push(plural(result.copiedTypstAssets, 'asset'));
    }
    if (result.copiedSources > 0) {
      parts.push(plural(result.copiedSources, 'source'));
    }
    const copiedText = parts.length
      ? `Copied ${parts.join(', ')} to ${target}`
      : `Copied to ${target}`;
    const suffix =
      result.skippedSources > 0
        ? ` (${plural(result.skippedSources, 'duplicate source')} skipped)`
        : '';
    return { message: `${copiedText}${suffix}`, kind: 'success' };
  }

  function buildPlacement(): CopyCollectionPlacement {
    if (placementValue === PLACE_RECREATE) return { mode: 'recreate' };
    if (placementValue === PLACE_ROOT) return { mode: 'root' };
    return { mode: 'target', collectionId: placementValue };
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    busy = true;
    error = '';
    try {
      if (request.kind === 'notes') {
        const tabs = workbench.layout.allTabs.filter(
          (tab) => tab.kind === 'note',
        );
        if ((await workbench.layout.flushTabSaves(tabs))?.includes(false)) {
          throw new Error('Save open notes before copying.');
        }
      } else if (request.kind === 'typst') {
        const tabs = workbench.layout.allTabs.filter(
          (tab) => tab.kind === 'typst',
        );
        if ((await workbench.layout.flushTabSaves(tabs))?.includes(false)) {
          throw new Error('Save open Typst files before copying.');
        }
      }

      if (originKey !== workbench.workspace.workspaceKey) return;
      const destination =
        destinationValue === NEW_WORKSPACE
          ? { kind: 'new' as const, name: newWorkspaceName.trim() }
          : { kind: 'existing' as const, workspaceId: destinationValue };

      const selection =
        request.kind === 'sources'
          ? {
              kind: 'sources' as const,
              ...(request.sourceIds?.length
                ? { sourceIds: request.sourceIds }
                : {}),
              ...(request.collectionIds?.length
                ? { collectionIds: request.collectionIds }
                : {}),
              collectionPlacement: buildPlacement(),
              includeHighlights,
            }
          : request.kind === 'notes'
            ? {
                kind: 'notes' as const,
                ...(request.notePaths?.length
                  ? { notePaths: request.notePaths }
                  : {}),
                ...(request.noteCollectionIds?.length
                  ? { noteCollectionIds: request.noteCollectionIds }
                  : {}),
                collectionPlacement: buildPlacement(),
                includeCitedSources,
                includeAllSourceHighlights,
              }
            : {
                kind: 'typst' as const,
                path: request.path,
                includeCitedSources,
                includeHighlights: includeCitedSources
                  ? includeHighlights
                  : false,
              };

      const result = await window.ziegel.workspaces.copyToWorkspace({
        destination,
        selection,
      });
      if (result.createdWorkspace) {
        void workbench.workspace.refreshRecents();
      }
      const toast = formatToastSummary(result);
      workbench.workspace.notify(toast.message, toast.kind);
      open = false;
      modals.copyToWorkspace = undefined;
    } catch (failure) {
      error = errorMessage(failure);
    } finally {
      busy = false;
    }
  }
</script>

<Dialog bind:open title={dialogTitle} {busy}>
  <form class="grid gap-3.5" onsubmit={submit}>
    {#if otherWorkspaces.length}
      <div class="grid min-w-0 gap-1">
        <span class="text-xs text-muted-foreground">Destination</span>
        <Select
          label="Destination workspace"
          bind:value={destinationValue}
          options={destinationOptions}
          disabled={busy}
          onValueChange={() => {
            error = '';
            placementValue = hasCollectionSelection ? PLACE_RECREATE : PLACE_ROOT;
          }}
        />
      </div>
    {/if}

    {#if destinationValue === NEW_WORKSPACE}
      <div class="grid gap-1">
        <label for="copy-new-workspace-name" class="text-xs text-muted-foreground">
          New workspace name
        </label>
        <Input
          id="copy-new-workspace-name"
          bind:ref={newNameInput}
          bind:value={newWorkspaceName}
          maxlength={200}
          required
          disabled={busy}
        />
      </div>
    {/if}

    {#if showPlacementSelect}
      <div class="grid min-w-0 gap-1">
        <span class="text-xs text-muted-foreground">
          {request.kind === 'notes' ? 'Note collection' : 'Collection'}
        </span>
        <Select
          label={request.kind === 'notes' ? 'Note collection' : 'Collection'}
          bind:value={placementValue}
          options={placementOptions}
          disabled={busy || loadingCollections}
        />
      </div>
    {/if}

    <div class="grid gap-2">
      {#if request.kind === 'sources'}
        <Checkbox
          label="Include highlights"
          bind:checked={includeHighlights}
          disabled={busy}
        />
      {:else if request.kind === 'notes'}
        <Checkbox
          label="Include cited sources"
          bind:checked={includeCitedSources}
          disabled={busy}
        />
        <Checkbox
          label="Include all highlights on referenced sources"
          bind:checked={includeAllSourceHighlights}
          disabled={busy}
        />
      {:else}
        <Checkbox
          label="Include cited sources"
          bind:checked={includeCitedSources}
          disabled={busy}
        />
        <Checkbox
          label="Include highlights"
          bind:checked={includeHighlights}
          disabled={busy || !includeCitedSources}
        />
      {/if}
    </div>

    {#if error}
      <p role="alert" class="text-xs text-destructive">{error}</p>
    {/if}

    <div class="flex justify-end gap-2">
      <Button
        variant="outline"
        disabled={busy}
        onclick={() => {
          open = false;
        }}
      >
        Cancel
      </Button>
      <Button type="submit" variant="default" disabled={!canSubmit}>
        {busy ? 'Copying…' : 'Copy'}
      </Button>
    </div>
  </form>
</Dialog>
