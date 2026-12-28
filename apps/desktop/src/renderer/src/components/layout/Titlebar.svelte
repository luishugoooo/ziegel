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
    newProject,
    openProject,
    importFromZotero,
    openSettings,
    openPalette,
    openSyncShare,
    openSyncJoin,
    setupActive = false,
  }: {
    newProject: () => void;
    openProject: () => void;
    importFromZotero: () => void;
    openSettings: () => void;
    openPalette: () => void;
    openSyncShare: () => void;
    openSyncJoin: () => void;
    setupActive?: boolean;
  } = $props();
  let project = $derived(setupActive ? undefined : workbench.project.snapshot?.project.meta);
  let syncStatus = $derived(syncStore.status);
  let syncLinked = $derived(project && syncStatus.projectId === project.id && syncStatus.remoteProjectId);
  let progress = $derived(workbench.syncProgress);
  let syncing = $derived(syncStatus.state === 'connecting' || syncStatus.state === 'catching-up' || !!progress);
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
          ...workbench.project.recentProjects.map((entry): MenuEntry => ({
            label: entry.name,
            icon: entry.id === project?.id ? Check : undefined,
            disabled: workbench.project.loading,
            action: () => { if (entry.id !== project?.id) void workbench.project.changeProject(() => window.ziegel.projects.openRecent(entry.id)); },
          })),
          ...(workbench.remoteProjects.length
            ? [
                ...(workbench.project.recentProjects.length ? [{ separator: true } as const] : []),
                ...workbench.remoteProjects.map((entry): MenuEntry => {
                  const billingPaused =
                    entry.syncAvailability === 'billing_paused';
                  return {
                    label: billingPaused ? `${entry.name} (paused)` : entry.name,
                    icon: Cloud,
                    disabled: workbench.project.loading || billingPaused,
                    action: () => {
                      void workbench.openRemoteProject(entry.id);
                    },
                  };
                }),
              ]
            : []),
          ...(workbench.project.recentProjects.length || workbench.remoteProjects.length ? [{ separator: true } as const] : []),
          { label: 'New project…', action: newProject, disabled: workbench.project.loading },
          { label: 'Open project…', action: openProject, disabled: workbench.project.loading },
          { label: 'Import from Zotero…', action: importFromZotero, disabled: workbench.project.loading },
          { label: 'Join synced project…', action: openSyncJoin, disabled: workbench.project.loading },
          ...(project ? [{ label: 'Share / Sync project…', action: openSyncShare, disabled: workbench.project.loading }] : []),
          { label: 'Reveal folder', action: () => void workbench.project.run(() => window.ziegel.shell.revealProject()), disabled: !project },
          ...(project ? [{ label: 'Close project', action: () => void workbench.project.closeProject(), disabled: workbench.project.loading }] : []),
          { separator: true },
          { label: 'Settings', action: openSettings, shortcut: formatShortcut(',') },
          { label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', action: () => theme.toggle() },
        ],
  );
</script>

<header class="chrome window-drag flex h-9 shrink-0 items-stretch border-b border-sidebar-border bg-sidebar text-sidebar-foreground">
  <div
    class={[
      'flex min-w-0 shrink-0 items-center justify-between gap-0.5 border-r border-sidebar-border pr-1',
      isMac ? 'pl-[76px]' : 'pl-1',
    ]}
    style:width={project && workbench.layout.sidebarOpen ? `${workbench.layout.sidebarWidth}px` : undefined}
  >
    <DropdownMenu label={setupActive ? 'Ziegel menu' : 'Switch project'} title={project?.name ?? 'Ziegel'} {items} onOpenChange={(open) => { if (open && !setupActive) void workbench.refreshRemoteProjects(); }} class="h-6.5 w-auto min-w-0 max-w-64 shrink justify-start gap-1 px-1.5 text-sm">
      {#snippet trigger()}
        <ZiegelMark class="shrink-0" />
        <span class="truncate font-medium">{project?.name ?? 'Ziegel'}</span>
        <ChevronDown size={12} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
      {/snippet}
    </DropdownMenu>
    {#if project}
      <Tooltip label={workbench.layout.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'} shortcut={formatShortcut('Shift', 'B')}>
        {#snippet trigger(props)}
          <Button {...props} size="icon" aria-label="Toggle sidebar" aria-pressed={workbench.layout.sidebarOpen} onclick={() => { workbench.layout.sidebarOpen = !workbench.layout.sidebarOpen; }}>
            <PanelLeft size={16} strokeWidth={1.75} />
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
  </div>
  <div class="flex min-w-0 flex-1 items-center justify-center px-4">
    {#if !setupActive}
      <Button variant="outline" class="h-6.5 w-full max-w-80 justify-start border-border bg-background/60 px-2 text-xs font-normal text-muted-foreground" onclick={openPalette}>
        <Search size={14} strokeWidth={1.75} class="shrink-0" />
        <span class="truncate">Search or run a command</span>
        <kbd class="ml-auto text-2xs">{formatShortcut('Shift', 'P')}</kbd>
      </Button>
    {/if}
  </div>
  {#if syncLinked}
    <div class="flex shrink-0 items-center px-2">
      <Tooltip label={syncTooltip}>
        {#snippet trigger(props)}
          <Button {...props} size="compact" aria-label={syncTooltip} onclick={openSyncShare}>
            {#if syncing}
              <svg
                aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"
                fill="none" stroke="currentColor" stroke-width="2"
                class={['text-primary', !progress?.completed && 'animate-spin motion-reduce:animate-none']}
              >
                <circle cx="8" cy="8" r="6" class="opacity-20" />
                <circle
                  cx="8" cy="8" r="6" pathLength="100" transform="rotate(-90 8 8)"
                  stroke-dasharray="100"
                  stroke-dashoffset={progress?.completed ? 100 - 100 * progress.completed / progress.total : 75}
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
</header>
