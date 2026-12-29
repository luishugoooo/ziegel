<script lang="ts">
  import { Cloud, Info, Plug, SlidersHorizontal } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import type {
    AppInfo,
    NoscoAvailability,
    NoscoSettings,
    WorkspacesDirInfo,
    StartupBehavior,
    NoscoInstallProgressEvent,
  } from '../../../../shared/ipc';
  import { needsNoscoInstall as isNoscoInstallNeeded } from '../../../../shared/setup';
  import { languageNames, PROOFREADER_LANGUAGES } from '../../../../shared/proofreading';
  import DictionaryDialog from '../writing/DictionaryDialog.svelte';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import {
    type NoteFont,
    theme,
    type ThemeMode,
  } from '../../lib/stores/theme.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { formatNoscoInstallProgress } from '../../lib/nosco-install-progress';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Select from '../ui/Select.svelte';
  import ZiegelMark from '@ziegel/ui/ZiegelMark.svelte';
  import SyncSettings from './SyncSettings.svelte';

  type SettingsTab = 'general' | 'connector' | 'sync' | 'about';

  const tabs: { id: SettingsTab; label: string; icon: typeof SlidersHorizontal }[] =
    [
      { id: 'general', label: 'General', icon: SlidersHorizontal },
      { id: 'connector', label: 'Connector', icon: Plug },
      { id: 'sync', label: 'Account & Sync', icon: Cloud },
      { id: 'about', label: 'About', icon: Info },
    ];

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let activeTab = $state<SettingsTab>('general');
  let dialogFrameEl = $state<HTMLDivElement | null>(null);
  let connectorReady = $state<boolean | null>(null);
  let checkingConnector = $state(false);
  let appInfo = $state<AppInfo | null>(null);
  let workspacesDir = $state<WorkspacesDirInfo | null>(null);
  let workspacesDirBusy = $state(false);
  let workspacesDirError = $state('');
  let startupBehavior = $state<StartupBehavior>('reopen');
  let startupBusy = $state(false);
  let startupError = $state('');
  let autoUpdateCheckEnabled = $state<boolean | null>(null);
  let autoUpdateBusy = $state(false);
  let autoUpdateError = $state('');

  async function updateStartupBehavior(value?: StartupBehavior) {
    if (startupBusy) return;
    startupBusy = true;
    startupError = '';
    try {
      const api = window.ziegel.workspaces;
      startupBehavior = value
        ? await api.setStartupBehavior(value)
        : await api.getStartupBehavior();
    } catch (error) {
      startupError = errorMessage(error);
    } finally {
      startupBusy = false;
    }
  }

  async function updateAutoUpdateCheck(value?: boolean) {
    if (autoUpdateBusy) return;
    autoUpdateBusy = true;
    autoUpdateError = '';
    try {
      const api = window.ziegel.updates;
      autoUpdateCheckEnabled =
        value !== undefined
          ? await api.setAutoCheckEnabled(value)
          : await api.getAutoCheckEnabled();
    } catch (error) {
      autoUpdateError = errorMessage(error);
    } finally {
      autoUpdateBusy = false;
    }
  }

  function checkConnector() {
    if (checkingConnector) return;
    checkingConnector = true;
    void window.ziegel?.connector
      .status()
      .then(({ ok }) => {
        connectorReady = ok;
      })
      .catch(() => {
        connectorReady = false;
      })
      .finally(() => {
        checkingConnector = false;
      });
  }

  function loadAppInfo() {
    void window.ziegel?.shell
      .getAppInfo?.()
      .then((info) => {
        appInfo = info;
      })
      .catch(() => {});
  }

  async function updateWorkspacesDir(action: 'load' | 'browse' | 'reset') {
    if (workspacesDirBusy) return;
    workspacesDirBusy = true;
    workspacesDirError = '';
    try {
      const api = window.ziegel.workspaces;
      if (action === 'load') {
        workspacesDir = await api.getWorkspacesDir();
      } else {
        const picked = action === 'browse' ? await api.pickWorkspacesDir() : null;
        if (action === 'browse' && !picked) return;
        workspacesDir = await api.setWorkspacesDir(picked);
        await workbench.workspace.refreshRecents();
      }
    } catch (error) {
      workspacesDirError = errorMessage(error);
    } finally {
      workspacesDirBusy = false;
    }
  }

  let availability = $state<NoscoAvailability | null>(null);
  let noscoSettings = $state.raw<NoscoSettings>({ noscoSource: 'managed' });
  let locationsOpen = $state(false);
  let checkingPdf = $state(false);
  let installingNosco = $state(false);
  let noscoProgress = $state<NoscoInstallProgressEvent | null>(null);
  let pdfError = $state('');
  let copyingToken = $state(false);
  let dictionaryOpen = $state(false);
  let spellcheckBusy = $state(false);
  let languageOptions = $derived([
    ...(spellcheck.languages.length > 1
      ? [{ value: 'custom', label: `Automatic (${spellcheck.languages.join(', ')})` }]
      : []),
    { value: 'auto', label: 'Automatic' },
    ...PROOFREADER_LANGUAGES.map(value => ({ value, label: languageNames[value] })),
  ]);
  let needsNoscoInstall = $derived(isNoscoInstallNeeded(availability));
  let activeTabLabel = $derived(
    tabs.find((tab) => tab.id === activeTab)?.label ?? 'Settings',
  );

  function formatPlatform(platform?: string) {
    if (platform === 'darwin') return 'macOS';
    if (platform === 'win32') return 'Windows';
    if (platform === 'linux') return 'Linux';
    return platform ?? '';
  }

  async function updateSpellcheck(action: () => Promise<void>) {
    if (spellcheckBusy) return;
    spellcheckBusy = true;
    try {
      await action();
    } catch (error) {
      workbench.workspace.notify(errorMessage(error), 'error');
    } finally {
      spellcheckBusy = false;
    }
  }

  async function copyConnectorToken() {
    if (copyingToken) return;
    copyingToken = true;
    try {
      const token = await window.ziegel.connector.getToken();
      await navigator.clipboard.writeText(token);
      workbench.workspace.notify('Connector pairing token copied', 'success');
    } catch {
      workbench.workspace.notify('Could not copy pairing token.', 'error');
    } finally {
      copyingToken = false;
    }
  }

  async function updatePdfEngine(
    action: 'check' | 'binary' | 'models' | 'managed' | 'external' | 'reset',
  ) {
    if (checkingPdf || installingNosco) return;
    checkingPdf = true;
    pdfError = '';
    const api = window.ziegel.nosco;
    try {
      if (action === 'check') {
        [noscoSettings, availability] = await Promise.all([
          api.getSettings(),
          api.checkAvailability(),
        ]);
        if (
          !availability.available &&
          (noscoSettings.noscoBinaryPath || noscoSettings.noscoModelsPath)
        ) {
          locationsOpen = true;
        }
      } else {
        let settings: NoscoSettings;
        if (action === 'reset') {
          settings = { noscoSource: 'external' };
        } else if (action === 'managed' || action === 'external') {
          settings = { noscoSource: action };
        } else {
          const path = await (action === 'binary'
            ? api.pickBinary()
            : api.pickModelsDir());
          if (!path) return;
          settings = {
            ...noscoSettings,
            noscoSource: 'external',
            [action === 'binary' ? 'noscoBinaryPath' : 'noscoModelsPath']: path,
          };
        }
        availability = await api.configure(settings);
        noscoSettings = settings;
        if (!availability.available) locationsOpen = true;
      }
    } catch (error) {
      pdfError = errorMessage(error);
      if (!availability?.available) locationsOpen = true;
    } finally {
      checkingPdf = false;
    }
  }

  async function installNosco() {
    if (installingNosco || checkingPdf) return;
    installingNosco = true;
    noscoProgress = null;
    pdfError = '';
    try {
      availability = await window.ziegel.nosco.install();
      noscoSettings = await window.ziegel.nosco.getSettings();
      if (availability.available) locationsOpen = false;
    } catch (error) {
      pdfError = errorMessage(error);
    } finally {
      installingNosco = false;
      noscoProgress = null;
    }
  }

  async function uninstallNosco() {
    if (installingNosco || checkingPdf) return;
    checkingPdf = true;
    pdfError = '';
    try {
      await window.ziegel.nosco.uninstall();
      [noscoSettings, availability] = await Promise.all([
        window.ziegel.nosco.getSettings(),
        window.ziegel.nosco.checkAvailability(),
      ]);
    } catch (error) {
      pdfError = errorMessage(error);
    } finally {
      checkingPdf = false;
    }
  }

  $effect(() => {
    if (!open) return;
    const stopProgress = window.ziegel?.events.onNoscoInstallProgress((event) => {
      noscoProgress = event;
    });
    const stopNosco = window.ziegel?.events.onNoscoAvailabilityUpdated(
      (status) => {
        availability = status;
      },
    );
    untrack(() => {
      void updatePdfEngine('check');
      void updateWorkspacesDir('load');
      void updateStartupBehavior();
      void updateAutoUpdateCheck();
      checkConnector();
      loadAppInfo();
    });
    return () => {
      stopProgress?.();
      stopNosco?.();
    };
  });
</script>

<Dialog
  bind:open
  title="Settings"
  flush
  class="max-w-2xl"
  onOpenAutoFocus={(event) => {
    event.preventDefault();
    dialogFrameEl?.focus({ preventScroll: true });
  }}
>
  <div
    bind:this={dialogFrameEl}
    tabindex="-1"
    class="grid h-[min(80vh,580px)] min-h-0 grid-cols-[168px_1fr] overflow-hidden rounded-[inherit] outline-none"
  >
    <nav
      aria-label="Settings sections"
      class="chrome flex min-h-0 flex-col gap-0.5 overflow-y-auto border-r border-sidebar-border bg-sidebar p-2"
    >
      <div class="px-2 pt-1 pb-2 text-base font-semibold text-foreground">
        Settings
      </div>
      <div role="tablist" aria-orientation="vertical" class="flex flex-col gap-0.5">
        {#each tabs as tab (tab.id)}
          {const selected = $derived(activeTab === tab.id)}
          {const Icon = $derived(tab.icon)}
          <button
            type="button"
            role="tab"
            id={`settings-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`settings-panel-${tab.id}`}
            class={[
              'flex min-h-7 w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-sm leading-tight outline-none transition-colors duration-100 motion-reduce:transition-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sidebar-ring/60',
              selected
                ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                : 'text-sidebar-foreground hover:bg-sidebar-accent/60',
            ]}
            onclick={() => {
              activeTab = tab.id;
            }}
          >
            <Icon size={14} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
            <span>{tab.label}</span>
          </button>
        {/each}
      </div>
    </nav>

    <div class="flex min-h-0 min-w-0 flex-col bg-popover">
      <header class="chrome flex h-10 shrink-0 items-center border-b px-5 pr-10">
        <h2 class="text-base font-semibold">{activeTabLabel}</h2>
      </header>

      <div
        role="tabpanel"
        id={`settings-panel-${activeTab}`}
        aria-labelledby={`settings-tab-${activeTab}`}
        class="min-h-0 flex-1 overflow-y-auto p-5"
      >
        {#if activeTab === 'general'}
          <div class="grid gap-4">
            <div class="grid gap-3">
              <div class="flex items-center justify-between gap-4">
                <span>Appearance</span>
                <Select
                  label="Appearance"
                  class="w-48"
                  bind:value={
                    () => theme.mode,
                    (value) => {
                      theme.mode = value as ThemeMode;
                    }
                  }
                  options={[
                    { value: 'light', label: 'Light' },
                    { value: 'dark', label: 'Dark' },
                    { value: 'system', label: 'System' },
                  ]}
                />
              </div>
              <Checkbox
                label="Dim PDF and Typst pages in dark mode"
                bind:checked={theme.dimPagesInDark}
              />
              <div class="flex items-center justify-between gap-4">
                <span>Note font</span>
                <Select
                  label="Note font"
                  class="w-48"
                  bind:value={
                    () => theme.noteFont,
                    (value) => {
                      theme.noteFont = value as NoteFont;
                    }
                  }
                  options={[
                    { value: 'serif', label: 'Serif' },
                    { value: 'sans', label: 'Sans' },
                  ]}
                />
              </div>
            </div>

            <section aria-label="Reading" class="border-t pt-4">
              <Checkbox
                label="Auto-mark sources as read"
                bind:checked={workbench.sources.autoMarkAsRead}
              />
            </section>

            <section aria-label="Startup" class="grid gap-2 border-t pt-4">
              <div class="flex items-center justify-between gap-4">
                <span>On launch</span>
                <Select
                  label="On launch"
                  class="w-48"
                  disabled={startupBusy}
                  bind:value={
                    () => startupBehavior,
                    (value) => {
                      if ((value === 'reopen' || value === 'welcome') && value !== startupBehavior) {
                        void updateStartupBehavior(value);
                      }
                    }
                  }
                  options={[
                    { value: 'reopen', label: 'Reopen last workspace' },
                    { value: 'welcome', label: 'Show welcome screen' },
                  ]}
                />
              </div>
              {#if startupError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">{startupError}</p>
              {/if}
              {#if autoUpdateCheckEnabled !== null}
              <Checkbox
                label="Check for updates automatically"
                disabled={autoUpdateBusy}
                bind:checked={
                  () => autoUpdateCheckEnabled === true,
                  (value) => {
                    if (value !== autoUpdateCheckEnabled) {
                      void updateAutoUpdateCheck(value);
                    }
                  }
                }
              />
              {/if}
              {#if autoUpdateError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">{autoUpdateError}</p>
              {/if}
            </section>

            <section aria-label="Proofreading" class="grid gap-2.5 border-t pt-4">
              <Checkbox
                label="Check spelling and grammar"
                disabled={spellcheckBusy}
                bind:checked={
                  () => spellcheck.enabled,
                  (value) => {
                    void updateSpellcheck(() => spellcheck.setEnabled(value));
                  }
                }
              />
              {#if spellcheck.enabled}
                <div class="grid gap-2.5 pl-5.5">
                  <Checkbox
                    label="Style suggestions"
                    disabled={spellcheckBusy}
                    bind:checked={
                      () => spellcheck.styleEnabled,
                      (value) => {
                        void updateSpellcheck(() => spellcheck.setStyleEnabled(value));
                      }
                    }
                  />
                  <div class="flex items-center justify-between gap-4">
                    <span>Default language</span>
                    <Select
                      label="Default language"
                      class="w-48"
                      disabled={spellcheckBusy}
                      value={spellcheck.languages.length > 1 ? 'custom' : spellcheck.languages[0] ?? 'auto'}
                      options={languageOptions}
                      onValueChange={(value) => {
                        if (value !== 'custom') void updateSpellcheck(() =>
                          spellcheck.setLanguages(value === 'auto' ? [] : [value]));
                      }}
                    />
                  </div>
                  {#if spellcheck.languages.length !== 1 || !spellcheck.languages[0].startsWith('en-')}
                    <div class="flex items-center justify-between gap-4">
                      <span>Preferred English</span>
                      <Select
                        label="Preferred English"
                        class="w-48"
                        disabled={spellcheckBusy}
                        value={spellcheck.state.english}
                        options={[{ value: 'en-GB', label: 'British' }, { value: 'en-US', label: 'American' }]}
                        onValueChange={(value) => void updateSpellcheck(() =>
                          spellcheck.update({ kind: 'english', value: value === 'en-GB' ? 'en-GB' : 'en-US' }))}
                      />
                    </div>
                  {/if}
                </div>
              {/if}
              <div class="flex items-center justify-between gap-4">
                <span>Personal dictionary</span>
                <Button size="sm" variant="outline" onclick={() => { dictionaryOpen = true; }}>Manage…</Button>
              </div>
              {#if dictionaryOpen}
                <DictionaryDialog bind:open={dictionaryOpen} workspaceId={workbench.workspace.snapshot?.workspace.meta.id} personal />
              {/if}
            </section>

            <section aria-label="Workspaces folder" class="grid gap-2 border-t pt-4">
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div>
                    Workspaces folder
                  </div>
                  {#if workspacesDir}
                    <div class="wrap-break-word font-mono text-2xs text-muted-foreground">
                      {workspacesDir.current}
                    </div>
                  {/if}
                </div>
                <div class="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={workspacesDirBusy}
                    aria-label="Browse for workspaces folder"
                    onclick={() => void updateWorkspacesDir('browse')}
                  >
                    Browse…
                  </Button>
                  {#if workspacesDir?.custom}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={workspacesDirBusy}
                      aria-label="Reset workspaces folder"
                      onclick={() => void updateWorkspacesDir('reset')}
                    >
                      Reset
                    </Button>
                  {/if}
                </div>
              </div>
              {#if workspacesDirError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">
                  {workspacesDirError}
                </p>
              {/if}
            </section>

            <section aria-label="Indexing and PDF engine" class="grid gap-2.5 border-t pt-4">
              <div class="flex items-center justify-between gap-2">
                <span>PDF engine</span>
                <div class="flex items-center gap-1.5">
                  <span class="text-xs tabular-nums text-muted-foreground" role="status">
                    {installingNosco
                      ? formatNoscoInstallProgress(noscoProgress)
                      : checkingPdf
                        ? 'Checking…'
                        : availability?.available
                          ? availability.modelMode === 'header'
                            ? 'Header only'
                            : 'Ready'
                          : availability?.canInspect ? 'Inspection only' : 'Unavailable'}
                  </span>
                  {#if !installingNosco && needsNoscoInstall}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={checkingPdf}
                      onclick={() => void installNosco()}
                    >
                      Install
                    </Button>
                  {/if}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={checkingPdf || installingNosco}
                    onclick={() => void updatePdfEngine('check')}
                  >
                    Check again
                  </Button>
                </div>
              </div>
              <details bind:open={locationsOpen} class="text-xs text-muted-foreground">
                <summary class="w-fit cursor-pointer rounded-sm">Details</summary>
                <div class="mt-2 grid gap-2 pl-3">
                  {#if availability?.binaryFound || availability?.version}
                    <div class="flex items-center justify-between gap-2">
                      <span>Engine</span>
                      <span class="tabular-nums text-foreground">
                        {['Nosco', availability.version].filter(Boolean).join(' ')}
                      </span>
                    </div>
                  {/if}
                  <div class="flex items-center justify-between gap-2">
                    <span>Source</span>
                    <Select
                      label="PDF engine source"
                      class="h-6 w-32 text-xs text-foreground"
                      value={noscoSettings.noscoSource}
                      disabled={checkingPdf || installingNosco}
                      options={[
                        { value: 'managed', label: 'Automatic' },
                        { value: 'external', label: 'Custom' },
                      ]}
                      onValueChange={(value) =>
                        void updatePdfEngine(value === 'managed' ? 'managed' : 'external')}
                    />
                  </div>
                  {#if noscoSettings.noscoSource === 'external'}
                    {#each [
                      {
                        key: 'binary' as const,
                        label: 'Binary',
                        path: noscoSettings.noscoBinaryPath ?? availability?.binaryPath,
                      },
                      {
                        key: 'models' as const,
                        label: 'Models folder',
                        path: noscoSettings.noscoModelsPath ?? availability?.modelsPath,
                      },
                    ] as location (location.key)}
                      <div class="flex items-center justify-between gap-2">
                        <div class="min-w-0">
                          <div>{location.label}</div>
                          <div class="wrap-break-word font-mono text-2xs">
                            {location.path ?? 'Automatic'}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={checkingPdf || installingNosco}
                          aria-label={`Browse for ${location.label.toLowerCase()}`}
                          onclick={() => void updatePdfEngine(location.key)}
                        >
                          Browse…
                        </Button>
                      </div>
                    {/each}
                    <Button size="sm" variant="outline" class="justify-self-end"
                      disabled={checkingPdf || installingNosco}
                      onclick={() => void updatePdfEngine('reset')}>
                      Reset locations
                    </Button>
                  {:else if availability?.source === 'managed' && availability.binaryFound}
                    <Button size="sm" variant="ghost"
                      class="justify-self-end text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={checkingPdf || installingNosco}
                      aria-label="Remove PDF engine"
                      onclick={() => void uninstallNosco()}>
                      Remove
                    </Button>
                  {/if}
                </div>
              </details>
              {#if pdfError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">
                  {pdfError}
                </p>
              {/if}
            </section>
          </div>
        {:else if activeTab === 'connector'}
          <div class="grid gap-4">
            <div class="flex items-center justify-between gap-2">
              <span>Status</span>
              <div class="flex items-center gap-2">
                <span class="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
                  <span
                    class={[
                      'size-1.5 rounded-full',
                      connectorReady ? 'bg-ziegel-success' : 'bg-muted-foreground',
                    ]}
                  ></span>
                  {connectorReady === null
                    ? 'Checking…'
                    : connectorReady
                      ? 'Listening'
                      : 'Unavailable'}
                </span>
                <Button size="sm" variant="outline" disabled={checkingConnector} onclick={checkConnector}>
                  Check again
                </Button>
              </div>
            </div>
            <div class="flex items-center justify-between gap-2 border-t pt-4">
              <span>Local endpoint</span>
              <span class="font-mono text-xs text-muted-foreground">127.0.0.1:24816</span>
            </div>
            <div class="flex items-center justify-between gap-2 border-t pt-4">
              <span>Pairing token</span>
              <Button
                size="sm"
                variant="outline"
                disabled={copyingToken}
                onclick={() => void copyConnectorToken()}
              >
                Copy pairing token
              </Button>
            </div>
          </div>
        {:else if activeTab === 'sync'}
          <SyncSettings onOpenWorkspace={() => { open = false; }} />
        {:else}
          <div class="grid gap-4">
            <div class="flex items-center gap-2.5">
              <ZiegelMark size={24} />
              <div class="flex items-baseline gap-2">
                <span class="text-base font-semibold tracking-[-0.01em]">Ziegel</span>
                {#if appInfo?.version}
                  <span class="font-mono text-xs text-muted-foreground tabular-nums">
                    v{appInfo.version}
                  </span>
                {/if}
              </div>
            </div>
            <div class="grid gap-2 border-t pt-4 text-xs">
              {#if appInfo?.electron}
                <div class="flex items-center justify-between gap-4">
                  <span class="text-muted-foreground">Runtime</span>
                  <span class="font-mono tabular-nums text-foreground">
                    Electron {appInfo.electron}
                  </span>
                </div>
              {/if}
              {#if appInfo?.platform}
                <div class="flex items-center justify-between gap-4">
                  <span class="text-muted-foreground">Platform</span>
                  <span class="text-foreground">{formatPlatform(appInfo.platform)}</span>
                </div>
              {/if}
            </div>
            <div class="grid gap-1 border-t pt-4 text-xs text-muted-foreground">
              <p>Licensed under MPL 2.0. Brand assets reserved.</p>
              <p>
                citeproc-js implements the Citation Style Language
                <br />
                © Frank Bennett ·
                <a
                  href="https://citationstyles.org/"
                  class="underline underline-offset-2 hover:text-foreground"
                  onclick={(event) => {
                    event.preventDefault();
                    void window.ziegel.shell
                      .openExternal('https://citationstyles.org/')
                      .catch(console.error);
                  }}
                >
                  citationstyles.org
                </a>
              </p>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</Dialog>
