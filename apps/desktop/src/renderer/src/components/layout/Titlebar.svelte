<script lang="ts">
  import { Check, ChevronDown, Cloud, PanelLeft, Search } from 'lucide-svelte';
  import { formatShortcut, isMac } from '@ziegel/editor/core';
  import { statusLabel, syncStore } from '../../lib/stores/sync.svelte';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import DropdownMenu, { type MenuEntry } from '../ui/DropdownMenu.svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';
  import Tooltip from '../ui/Tooltip.svelte';

  let {
    newWorkspace,
    openWorkspace,
    importFromZotero,
    openSettings,
    openPalette,
    openSyncShare,
    openSyncJoin,
    setupActive = false,
  }: {
    newWorkspace: () => void;
    openWorkspace: () => void;
    importFromZotero: () => void;
    openSettings: () => void;
    openPalette: () => void;
    openSyncShare: () => void;
    openSyncJoin: () => void;
    setupActive?: boolean;
  } = $props();
  let workspace = $derived(setupActive ? undefined : workbench.workspace.snapshot?.workspace.meta);
  let sidebarOpen = $derived(Boolean(workspace && workbench.layout.sidebarOpen));
  let syncStatus = $derived(syncStore.status);
  let syncLinked = $derived(workspace && syncStatus.workspaceId === workspace.id && syncStatus.remoteWorkspaceId);
  let progress = $derived(workbench.syncProgress);
  let syncing = $derived(syncStatus.state === 'connecting' || syncStatus.state === 'catching-up' || !!progress);
  let syncProgressRatio = $derived(
    progress?.total && progress?.completed
      ? Math.min(1, Math.max(0, progress.completed / progress.total))
      : null,
  );
  let syncDotClass = $derived(
    syncStatus.state === 'ready'
      ? 'bg-ziegel-success'
      : syncStatus.state === 'paused' ||
          syncStatus.state === 'billing-paused' ||
          syncStatus.state === 'backoff' ||
          syncStatus.state === 'offline' ||
          syncStatus.state === 'signed-out'
        ? 'bg-ziegel-warning'
        : syncStatus.state === 'revoked' ||
            syncStatus.state === 'fenced-update-required' ||
            syncStatus.state === 'failed'
          ? 'bg-destructive'
          : 'bg-muted-foreground',
  );
  let syncTooltip = $derived.by(() => {
    const label = progress?.total
      ? `Syncing · ${progress.completed} of ${progress.total}`
      : progress
        ? 'Syncing…'
        : syncStatus.state === 'ready'
          ? 'Up to date'
          : statusLabel[syncStatus.state];
    const role = syncStatus.role
      ? syncStatus.role[0].toUpperCase() + syncStatus.role.slice(1)
      : undefined;
    return role ? `${label} (${role})` : label;
  });
  let items = $derived<MenuEntry[]>(
    setupActive
      ? [
          { label: 'Settings', action: openSettings, shortcut: formatShortcut(',') },
          { label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', action: () => theme.toggle() },
        ]
      : [
          ...workbench.workspace.recentWorkspaces.map((entry): MenuEntry => ({
            label: entry.name,
            icon: entry.id === workspace?.id ? Check : undefined,
            disabled: workbench.workspace.loading,
            action: () => { if (entry.id !== workspace?.id) void workbench.workspace.changeWorkspace(() => window.ziegel.workspaces.openRecent(entry.id)); },
          })),
          ...(workbench.remoteWorkspaces.length
            ? [
                ...(workbench.workspace.recentWorkspaces.length ? [{ separator: true } as const] : []),
                ...workbench.remoteWorkspaces.map((entry): MenuEntry => {
                  const billingPaused =
                    entry.syncAvailability === 'billing_paused';
                  return {
                    label: billingPaused ? `${entry.name} (paused)` : entry.name,
                    icon: Cloud,
                    disabled: workbench.workspace.loading || billingPaused,
                    action: () => {
                      void workbench.openRemoteWorkspace(entry.id);
                    },
                  };
                }),
              ]
            : []),
          ...(workbench.workspace.recentWorkspaces.length || workbench.remoteWorkspaces.length ? [{ separator: true } as const] : []),
          { label: 'New workspace…', action: newWorkspace, disabled: workbench.workspace.loading },
          { label: 'Open workspace…', action: openWorkspace, disabled: workbench.workspace.loading },
          { label: 'Import from Zotero…', action: importFromZotero, disabled: workbench.workspace.loading },
          { label: 'Join synced workspace…', action: openSyncJoin, disabled: workbench.workspace.loading },
          ...(workspace ? [{ label: 'Share / Sync workspace…', action: openSyncShare, disabled: workbench.workspace.loading }] : []),
          { label: 'Reveal folder', action: () => void workbench.workspace.run(() => window.ziegel.shell.revealWorkspace()), disabled: !workspace },
          ...(workspace ? [{ label: 'Close workspace', action: () => void workbench.workspace.closeWorkspace(), disabled: workbench.workspace.loading }] : []),
          { separator: true },
          { label: 'Settings', action: openSettings, shortcut: formatShortcut(',') },
          { label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', action: () => theme.toggle() },
        ],
  );
</script>

<header
  class={[
    'chrome window-drag h-9 shrink-0 items-stretch border-b border-sidebar-border bg-sidebar text-sidebar-foreground',
    sidebarOpen
      ? 'flex'
      : 'grid grid-cols-[minmax(0,1fr)_minmax(0,20rem)_minmax(0,1fr)] gap-2',
  ]}
>
  <div
    class={[
      'flex min-w-0 items-center gap-0.5 pr-1',
      sidebarOpen
        ? 'shrink-0 justify-between border-r border-sidebar-border'
        : 'justify-self-start',
      isMac ? 'pl-[76px]' : 'pl-1',
    ]}
    style:width={sidebarOpen ? `${workbench.layout.sidebarWidth}px` : undefined}
  >
    <DropdownMenu label={setupActive ? 'Ziegel menu' : 'Switch workspace'} title={workspace?.name ?? 'Ziegel'} {items} onOpenChange={(open) => { if (open && !setupActive) void workbench.refreshRemoteWorkspaces(); }} class="h-6.5 w-auto min-w-0 max-w-64 shrink justify-start gap-1 px-1.5 text-sm">
      {#snippet trigger()}
        <ZiegelMark size={20} class="shrink-0" />
        <span class="truncate font-medium">{workspace?.name ?? 'Ziegel'}</span>
        <ChevronDown size={12} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
      {/snippet}
    </DropdownMenu>
    {#if workspace}
      <Tooltip side="bottom" label={workbench.layout.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'} shortcut={formatShortcut('Shift', 'B')}>
        {#snippet trigger(props)}
          <Button {...props} size="icon" aria-label="Toggle sidebar" aria-pressed={workbench.layout.sidebarOpen} onclick={() => { workbench.layout.sidebarOpen = !workbench.layout.sidebarOpen; }}>
            <PanelLeft size={16} strokeWidth={1.75} />
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
  </div>
  <div
    class={[
      'flex min-w-0 items-center justify-center',
      sidebarOpen ? 'flex-1 px-4' : 'w-full',
    ]}
  >
    {#if !setupActive}
      <Button variant="outline" class="h-6.5 w-full max-w-80 justify-start border-border/80 bg-background/80 px-2 text-xs font-normal text-muted-foreground dark:border-input/80 dark:bg-background/90" onclick={openPalette}>
        <Search size={14} strokeWidth={1.75} class="shrink-0" />
        <span class="truncate">Search or run a command</span>
        <kbd class="ml-auto shrink-0 whitespace-nowrap text-2xs">{formatShortcut('Shift', 'P')}</kbd>
      </Button>
    {/if}
  </div>
  <div class="flex shrink-0 items-center justify-self-end">
    {#if syncLinked}
      <div class="flex shrink-0 items-center px-2">
        <Tooltip side="bottom" label={syncTooltip}>
          {#snippet trigger(props)}
            <Button {...props} size="compact" aria-label={syncTooltip} onclick={openSyncShare}>
              {#if syncing}
                <svg
                  aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"
                  fill="none" stroke="currentColor" stroke-width="2"
                  class={['text-primary', syncProgressRatio === null && 'animate-spin motion-reduce:animate-none']}
                >
                  <circle cx="8" cy="8" r="6" class="opacity-20" />
                  <circle
                    cx="8" cy="8" r="6" pathLength="100" transform="rotate(-90 8 8)"
                    stroke-dasharray="100"
                    stroke-dashoffset={syncProgressRatio !== null ? 100 - 100 * syncProgressRatio : 75}
                  />
                </svg>
              {:else}
                <span class="size-1.5 rounded-full {syncDotClass}"></span>
              {/if}
            </Button>
          {/snippet}
        </Tooltip>
      </div>
    {/if}
    <div class="window-controls-space shrink-0"></div>
  </div>
</header>
