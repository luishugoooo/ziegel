<script lang="ts">
  import { Check, ChevronDown, Cloud, PanelLeft, Search } from 'lucide-svelte';
  import { formatShortcut, isMac } from '../../lib/platform';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import DropdownMenu, { type MenuEntry } from '../ui/DropdownMenu.svelte';
  import ZiegelMark from '../ui/ZiegelMark.svelte';
  import Tooltip from '../ui/Tooltip.svelte';

  let {
    newProject,
    openProject,
    openSettings,
    openPalette,
    openSyncShare,
    openSyncJoin,
    connectorReady,
    setupActive = false,
  }: {
    newProject: () => void;
    openProject: () => void;
    openSettings: () => void;
    openPalette: () => void;
    openSyncShare: () => void;
    openSyncJoin: () => void;
    connectorReady: boolean | null;
    setupActive?: boolean;
  } = $props();
  let project = $derived(setupActive ? undefined : workbench.snapshot?.project.meta);
  let syncStatus = $derived(workbench.syncStatus);
  let syncLinked = $derived(Boolean(project && syncStatus.remoteProjectId));
  let syncDotClass = $derived(
    syncStatus.state === 'ready'
      ? 'bg-ziegel-success'
      : syncStatus.state === 'paused' ||
          syncStatus.state === 'backoff' ||
          syncStatus.state === 'offline' ||
          syncStatus.state === 'signed-out'
        ? 'bg-ziegel-warning'
        : syncStatus.state === 'revoked' ||
            syncStatus.state === 'fenced-update-required' ||
            syncStatus.state === 'failed'
          ? 'bg-destructive'
          : 'bg-muted-foreground animate-pulse motion-reduce:animate-none',
  );
  let syncTooltip = $derived.by(() => {
    const label = {
      unlinked: 'Sync unlinked',
      offline: 'Sync offline',
      'signed-out': 'Sign in to sync',
      paused: 'Sync paused',
      connecting: 'Sync connecting…',
      backoff: 'Sync reconnecting…',
      'catching-up': 'Syncing…',
      ready: 'Sync connected',
      revoked: 'Sync access removed',
      'fenced-update-required': 'Sync update required',
      failed: 'Sync failed',
    }[syncStatus.state];
    return syncStatus.role ? `${label} (${syncStatus.role})` : label;
  });
  let items = $derived<MenuEntry[]>(
    setupActive
      ? [
          { label: 'Settings', action: openSettings, shortcut: formatShortcut(',') },
          { label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', action: () => theme.toggle() },
        ]
      : [
          ...workbench.recentProjects.map((entry): MenuEntry => ({
            label: entry.name,
            icon: entry.id === project?.id ? Check : undefined,
            disabled: workbench.loading,
            action: () => { if (entry.id !== project?.id) void workbench.changeProject(() => window.ziegel.projects.openRecent(entry.id)); },
          })),
          ...(workbench.remoteProjects.length
            ? [
                ...(workbench.recentProjects.length ? [{ separator: true } as const] : []),
                ...workbench.remoteProjects.map((entry): MenuEntry => ({
                  label: entry.name,
                  icon: Cloud,
                  disabled: workbench.loading,
                  action: () => { void workbench.openRemoteProject(entry.id); },
                })),
              ]
            : []),
          ...(workbench.recentProjects.length || workbench.remoteProjects.length ? [{ separator: true } as const] : []),
          { label: 'New project…', action: newProject, disabled: workbench.loading },
          { label: 'Open project…', action: openProject, disabled: workbench.loading },
          { label: 'Join synced project…', action: openSyncJoin, disabled: workbench.loading },
          ...(project ? [{ label: 'Share / Sync project…', action: openSyncShare, disabled: workbench.loading }] : []),
          { label: 'Reveal folder', action: () => void workbench.run(() => window.ziegel.shell.revealProject()), disabled: !project },
          ...(project ? [{ label: 'Close project', action: () => void workbench.closeProject(), disabled: workbench.loading }] : []),
          { separator: true },
          { label: 'Settings', action: openSettings, shortcut: formatShortcut(',') },
          { label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', action: () => theme.toggle() },
        ],
  );
</script>

<header class="chrome window-drag flex h-9 shrink-0 items-stretch border-b border-sidebar-border bg-sidebar text-sidebar-foreground">
  <div
    class="flex min-w-0 shrink-0 items-center justify-between gap-0.5 border-r border-sidebar-border pr-1 pl-1"
    class:pl-[76px]={isMac}
    style:width={project && workbench.sidebarOpen ? `${workbench.sidebarWidth}px` : undefined}
  >
    <DropdownMenu label={setupActive ? 'Ziegel menu' : 'Switch project'} title={project?.name ?? 'Ziegel'} {items} onOpenChange={(open) => { if (open && !setupActive) void workbench.refreshRemoteProjects(); }} class="h-6.5 w-auto min-w-0 max-w-64 shrink justify-start gap-1 px-1.5 text-[13px]">
      {#snippet trigger()}
        <ZiegelMark class="shrink-0" />
        <span class="truncate font-medium">{project?.name ?? 'Ziegel'}</span>
        <ChevronDown size={12} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
      {/snippet}
    </DropdownMenu>
    {#if project}
      <Tooltip label={workbench.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'} shortcut={formatShortcut('B')}>
        {#snippet trigger(props)}
          <Button {...props} size="icon" aria-label="Toggle sidebar" aria-pressed={workbench.sidebarOpen} onclick={() => { workbench.sidebarOpen = !workbench.sidebarOpen; }}>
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
        <kbd class="ml-auto text-2xs">{formatShortcut('K')}</kbd>
      </Button>
    {/if}
  </div>
  <div class="flex shrink-0 items-center gap-0.5 px-2">
    {#if syncLinked}
      <Tooltip label={syncTooltip}>
        {#snippet trigger(props)}
          <Button {...props} size="compact" aria-label={syncTooltip} onclick={openSyncShare}>
            <span class="size-1.5 rounded-full {syncDotClass}"></span>
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
    <Tooltip label={connectorReady === null ? 'Checking Browser Connector' : connectorReady ? 'Browser Connector listening on 127.0.0.1:24816' : 'Browser Connector unavailable'}>
      {#snippet trigger(props)}
        <Button {...props} size="compact" aria-label={connectorReady ? 'Browser Connector is listening' : 'Browser Connector unavailable'} onclick={openSettings}>
          <span class="size-1.5 rounded-full" class:bg-ziegel-success={connectorReady} class:bg-muted-foreground={!connectorReady}></span>
        </Button>
      {/snippet}
    </Tooltip>
  </div>
  <div class="window-controls-space shrink-0"></div>
</header>
