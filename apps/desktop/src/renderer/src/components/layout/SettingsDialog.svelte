<script lang="ts">
  import type { HighlightInsertionOrder } from '@ziegel/shared';
  import { Cloud, Highlighter, Info, Plug, SlidersHorizontal, X } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import type {
    AppInfo,
    EmbeddingsAvailability,
    NoscoAvailability,
    NoscoSettings,
    ProjectsDirInfo,
    StartupBehavior,
    ToolchainProgressEvent,
  } from '../../../../shared/ipc';
  import { needsNoscoInstall as isNoscoInstallNeeded } from '../../../../shared/setup';
  import { formatLanguageLabel } from '../../lib/spellcheck';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import {
    type NoteFont,
    theme,
    type ThemeMode,
  } from '../../lib/stores/theme.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { formatToolchainProgress } from '../../lib/toolchain-progress';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Select from '../ui/Select.svelte';
  import ZiegelMark from '../ui/ZiegelMark.svelte';
  import SyncSettings from './SyncSettings.svelte';

  type SettingsTab = 'general' | 'annotations' | 'connector' | 'sync' | 'about';

  const tabs: { id: SettingsTab; label: string; icon: typeof SlidersHorizontal }[] =
    [
      { id: 'general', label: 'General', icon: SlidersHorizontal },
      { id: 'annotations', label: 'Annotation and Notes', icon: Highlighter },
      { id: 'connector', label: 'Connector', icon: Plug },
      { id: 'sync', label: 'Account & Sync', icon: Cloud },
      { id: 'about', label: 'About', icon: Info },
    ];

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let activeTab = $state<SettingsTab>('general');
  let connectorReady = $state<boolean | null>(null);
  let checkingConnector = $state(false);
  let appInfo = $state<AppInfo | null>(null);
  let projectsDir = $state<ProjectsDirInfo | null>(null);
  let projectsDirBusy = $state(false);
  let projectsDirError = $state('');
  let highlightInsertionOrder = $state<HighlightInsertionOrder | null>(null);
  let highlightInsertionBusy = $state(false);
  let highlightInsertionError = $state('');

  async function updateHighlightInsertionOrder(order?: HighlightInsertionOrder) {
    if (highlightInsertionBusy) return;
    highlightInsertionBusy = true;
    highlightInsertionError = '';
    try {
      const api = window.ziegel.annotations;
      if (order) {
        await api.setHighlightInsertionOrder(order);
        highlightInsertionOrder = order;
      } else {
        highlightInsertionOrder = await api.getHighlightInsertionOrder();
      }
    } catch (error) {
      highlightInsertionError = errorMessage(error);
    } finally {
      highlightInsertionBusy = false;
    }
  }

  let startupBehavior = $state<StartupBehavior>('reopen');
  let startupBusy = $state(false);
  let startupError = $state('');

  async function updateStartupBehavior(value?: StartupBehavior) {
    if (startupBusy) return;
    startupBusy = true;
    startupError = '';
    try {
      const api = window.ziegel.projects;
      startupBehavior = value
        ? await api.setStartupBehavior(value)
        : await api.getStartupBehavior();
    } catch (error) {
      startupError = errorMessage(error);
    } finally {
      startupBusy = false;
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

  async function updateProjectsDir(action: 'load' | 'browse' | 'reset') {
    if (projectsDirBusy) return;
    projectsDirBusy = true;
    projectsDirError = '';
    try {
      const api = window.ziegel.projects;
      if (action === 'load') {
        projectsDir = await api.getProjectsDir();
      } else {
        const picked = action === 'browse' ? await api.pickProjectsDir() : null;
        if (action === 'browse' && !picked) return;
        projectsDir = await api.setProjectsDir(picked);
        await workbench.project.refreshRecents();
      }
    } catch (error) {
      projectsDirError = errorMessage(error);
    } finally {
      projectsDirBusy = false;
    }
  }

  let availability = $state<NoscoAvailability | null>(null);
  let noscoSettings = $state.raw<NoscoSettings>({ noscoSource: 'managed' });
  let locationsOpen = $state(false);
  let checkingPdf = $state(false);
  let installingNosco = $state(false);
  let noscoProgress = $state<ToolchainProgressEvent | null>(null);
  let pdfError = $state('');
  let embeddings = $state<EmbeddingsAvailability | null>(null);
  let embeddingsBusy = $state(false);
  let installingEmbeddings = $state(false);
  let embeddingsProgress = $state<ToolchainProgressEvent | null>(null);
  let embeddingsError = $state('');
  let copyingToken = $state(false);
  let languageToAdd = $state('');
  let spellcheckBusy = $state(false);
  let addableLanguageOptions = $derived(
    spellcheck.availableLanguages
      .filter((code) => !spellcheck.languages.includes(code))
      .map((code) => ({
        value: code,
        label: formatLanguageLabel(code),
      })),
  );
  let needsNoscoInstall = $derived(isNoscoInstallNeeded(availability));
  let activeTabLabel = $derived(
    tabs.find((tab) => tab.id === activeTab)?.label ?? 'Settings',
  );

  function formatDownloadSize(bytes?: number) {
    if (!bytes || bytes <= 0) return '~333 MB';
    return `~${Math.round(bytes / 1_000_000)} MB`;
  }

  function formatPlatform(platform?: string) {
    if (platform === 'darwin') return 'macOS';
    if (platform === 'win32') return 'Windows';
    if (platform === 'linux') return 'Linux';
    return platform ?? '';
  }

  let embeddingsStatus = $derived.by(() => {
    if (installingEmbeddings) {
      return formatToolchainProgress(embeddingsProgress, 'Installing…');
    }
    if (!embeddings) return 'Checking…';
    if (!embeddings.installed) {
      if (!embeddings.hardware.supported || !embeddings.hardware.meetsFloor) {
        return `Unavailable · ${embeddings.hardware.reasons[0] ?? 'Unsupported device'}`;
      }
      return formatDownloadSize(embeddings.hardware.downloadBytes);
    }
    if (embeddings.error) return embeddings.error;
    if (!embeddings.enabled) return 'Paused';
    if (embeddings.indexing.state === 'indexing') {
      return `Indexing ${embeddings.indexing.indexedSources}/${embeddings.indexing.totalSources}…`;
    }
    if (embeddings.indexing.state === 'error') {
      return embeddings.indexing.error ?? 'Indexing failed';
    }
    return [
      'Enabled',
      embeddings.backend?.toUpperCase(),
      embeddings.indexing.totalSources > 0
        ? `${embeddings.indexing.indexedSources}/${embeddings.indexing.totalSources} indexed`
        : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
  });

  async function updateEmbeddings(
    action: () => Promise<EmbeddingsAvailability>,
  ) {
    if (embeddingsBusy || installingEmbeddings) return;
    embeddingsBusy = true;
    embeddingsError = '';
    try {
      embeddings = await action();
    } catch (error) {
      embeddingsError = errorMessage(error);
    } finally {
      embeddingsBusy = false;
    }
  }

  function checkEmbeddings() {
    return updateEmbeddings(() => window.ziegel.semantic.checkEmbeddings());
  }

  async function installEmbeddings() {
    if (installingEmbeddings || embeddingsBusy) return;
    installingEmbeddings = true;
    embeddingsProgress = null;
    embeddingsError = '';
    try {
      embeddings = await window.ziegel.toolchains.install('embeddings');
      if (!embeddings.available && embeddings.error) {
        embeddingsError = embeddings.error;
      }
    } catch (error) {
      embeddingsError = errorMessage(error);
    } finally {
      installingEmbeddings = false;
      embeddingsProgress = null;
    }
  }

  function toggleEmbeddings(enabled: boolean) {
    return updateEmbeddings(() =>
      window.ziegel.semantic.setEmbeddingsEnabled(enabled),
    );
  }

  function reindexEmbeddings() {
    return updateEmbeddings(async () => {
      await window.ziegel.semantic.reindexEmbeddings();
      return window.ziegel.semantic.checkEmbeddings();
    });
  }

  function uninstallEmbeddings() {
    return updateEmbeddings(async () => {
      await window.ziegel.toolchains.uninstall('embeddings');
      return window.ziegel.semantic.checkEmbeddings();
    });
  }

  async function updateSpellcheck(action: () => Promise<void>) {
    if (spellcheckBusy) return;
    spellcheckBusy = true;
    try {
      await action();
    } catch (error) {
      workbench.project.notify(errorMessage(error), 'error');
    } finally {
      spellcheckBusy = false;
    }
  }

  function addSpellcheckLanguage(code: string) {
    if (!code || spellcheck.languages.includes(code)) return;
    languageToAdd = '';
    void updateSpellcheck(() =>
      spellcheck.setLanguages([...spellcheck.languages, code]),
    );
  }

  function removeSpellcheckLanguage(code: string) {
    void updateSpellcheck(() =>
      spellcheck.setLanguages(
        spellcheck.languages.filter((entry) => entry !== code),
      ),
    );
  }

  async function copyConnectorToken() {
    if (copyingToken) return;
    copyingToken = true;
    try {
      const token = await window.ziegel.connector.getToken();
      await navigator.clipboard.writeText(token);
      workbench.project.notify('Connector pairing token copied', 'success');
    } catch {
      workbench.project.notify('Could not copy pairing token.', 'error');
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
    const api = window.ziegel.semantic;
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
      availability = await window.ziegel.toolchains.install('nosco');
      noscoSettings = await window.ziegel.semantic.getSettings();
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
      await window.ziegel.toolchains.uninstall('nosco');
      [noscoSettings, availability] = await Promise.all([
        window.ziegel.semantic.getSettings(),
        window.ziegel.semantic.checkAvailability(),
      ]);
    } catch (error) {
      pdfError = errorMessage(error);
    } finally {
      checkingPdf = false;
    }
  }

  $effect(() => {
    if (!open) return;
    const stopProgress = window.ziegel?.toolchains.onProgress((event) => {
      if (event.tool === 'nosco') noscoProgress = event;
      else if (event.tool === 'embeddings') embeddingsProgress = event;
    });
    const stopEmbeddings = window.ziegel?.events.onEmbeddingsStatusUpdated(
      (status) => {
        embeddings = status;
      },
    );
    const stopNosco = window.ziegel?.events.onNoscoAvailabilityUpdated(
      (status) => {
        availability = status;
      },
    );
    untrack(() => {
      void updatePdfEngine('check');
      void checkEmbeddings();
      void updateProjectsDir('load');
      void updateHighlightInsertionOrder();
      void updateStartupBehavior();
      checkConnector();
      loadAppInfo();
    });
    return () => {
      stopProgress?.();
      stopEmbeddings?.();
      stopNosco?.();
    };
  });
</script>

<Dialog bind:open title="Settings" flush class="max-w-2xl">
  <div class="grid h-[min(72vh,460px)] min-h-0 grid-cols-[168px_1fr] overflow-hidden rounded-[inherit]">
    <nav
      aria-label="Settings sections"
      class="chrome flex min-h-0 flex-col gap-0.5 overflow-y-auto border-r border-sidebar-border bg-sidebar p-2"
    >
      <div class="px-2 pt-1 pb-2 text-base font-semibold text-foreground">
        Settings
      </div>
      <div role="tablist" aria-orientation="vertical" class="flex flex-col gap-0.5">
        {#each tabs as tab (tab.id)}
          {@const selected = activeTab === tab.id}
          {@const Icon = tab.icon}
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
                  class="w-32"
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
              <Checkbox
                label="Auto-mark sources as read"
                bind:checked={workbench.sources.autoMarkAsRead}
              />
              <div class="flex items-center justify-between gap-4">
                <span>Note font</span>
                <Select
                  label="Note font"
                  class="w-32"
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
                    { value: 'reopen', label: 'Reopen last project' },
                    { value: 'welcome', label: 'Show welcome screen' },
                  ]}
                />
              </div>
              {#if startupError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">{startupError}</p>
              {/if}
            </section>

            <section aria-label="Spellcheck" class="grid gap-2.5 border-t pt-4">
              <Checkbox
                label="Check spelling"
                disabled={spellcheckBusy}
                bind:checked={
                  () => spellcheck.enabled,
                  (value) => {
                    void updateSpellcheck(() => spellcheck.setEnabled(value));
                  }
                }
              />
              {#if spellcheck.enabled && !spellcheck.usesSystemLanguages}
                <div class="flex items-center justify-between gap-4">
                  <span>Spellcheck languages</span>
                  {#if addableLanguageOptions.length > 0}
                    <Select
                      label="Add language…"
                      class="w-44"
                      disabled={spellcheckBusy}
                      bind:value={languageToAdd}
                      options={addableLanguageOptions}
                      onValueChange={addSpellcheckLanguage}
                    />
                  {:else}
                    <span class="text-xs text-muted-foreground">
                      {spellcheck.activeLanguages.join(', ') || 'Default'}
                    </span>
                  {/if}
                </div>
                {#if spellcheck.languages.length > 0}
                  <div class="flex flex-wrap gap-1.5">
                    {#each spellcheck.languages as code (code)}
                      <span class="inline-flex h-6 items-center gap-1 rounded-sm border bg-muted/60 px-2 text-xs text-foreground">
                        <span>{formatLanguageLabel(code)}</span>
                        <button
                          type="button"
                          class="grid size-4 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                          aria-label={`Remove ${code}`}
                          disabled={spellcheckBusy}
                          onclick={() => removeSpellcheckLanguage(code)}
                        >
                          <X size={11} strokeWidth={1.75} />
                        </button>
                      </span>
                    {/each}
                  </div>
                {/if}
              {/if}
              {#if spellcheck.enabled && spellcheck.words.length > 0}
                <details class="text-xs text-muted-foreground">
                  <summary class="w-fit cursor-pointer rounded-sm">
                    Dictionary
                    <span class="ml-1 text-2xs tabular-nums">
                      ({spellcheck.words.length})
                    </span>
                  </summary>
                  <div class="mt-2 flex flex-wrap gap-1 pl-3">
                    {#each spellcheck.words as word (word)}
                      <span class="inline-flex h-5 items-center gap-1 rounded-sm border bg-muted/50 px-1.5 text-2xs text-foreground">
                        <span>{word}</span>
                        <button
                          type="button"
                          class="grid size-3.5 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                          aria-label={`Remove ${word} from dictionary`}
                          disabled={spellcheckBusy}
                          onclick={() => void updateSpellcheck(() => spellcheck.removeWord(word))}
                        >
                          <X size={10} strokeWidth={1.75} />
                        </button>
                      </span>
                    {/each}
                  </div>
                </details>
              {/if}
            </section>

            <section aria-label="Projects folder" class="grid gap-2 border-t pt-4">
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div>
                    Projects folder
                  </div>
                  {#if projectsDir}
                    <div class="wrap-break-word font-mono text-2xs text-muted-foreground">
                      {projectsDir.current}
                    </div>
                  {/if}
                </div>
                <div class="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={projectsDirBusy}
                    aria-label="Browse for projects folder"
                    onclick={() => void updateProjectsDir('browse')}
                  >
                    Browse…
                  </Button>
                  {#if projectsDir?.custom}
                    <Button
                      size="sm"
                      disabled={projectsDirBusy}
                      aria-label="Reset projects folder"
                      onclick={() => void updateProjectsDir('reset')}
                    >
                      Reset
                    </Button>
                  {/if}
                </div>
              </div>
              {#if projectsDirError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">
                  {projectsDirError}
                </p>
              {/if}
            </section>

            <section aria-label="Indexing and PDF engine" class="grid gap-2.5 border-t pt-4">
              <div class="flex items-center justify-between gap-2">
                <span>PDF engine</span>
                <div class="flex items-center gap-1.5">
                  <span class="text-xs tabular-nums text-muted-foreground" role="status">
                    {installingNosco
                      ? formatToolchainProgress(noscoProgress, 'Installing Nosco…')
                      : checkingPdf
                        ? 'Checking…'
                        : availability?.available
                          ? ['Nosco', availability.version].filter(Boolean).join(' ') +
                            (availability.modelMode === 'header' ? ' · Header only' : '')
                          : availability?.canInspect ? 'Inspection only' : 'Unavailable'}
                  </span>
                  {#if !installingNosco && needsNoscoInstall}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={checkingPdf}
                      onclick={() => void installNosco()}
                    >
                      Install Nosco
                    </Button>
                  {/if}
                  <Button
                    size="sm"
                    disabled={checkingPdf || installingNosco}
                    onclick={() => void updatePdfEngine('check')}
                  >
                    Check again
                  </Button>
                </div>
              </div>
              <details bind:open={locationsOpen} class="text-xs text-muted-foreground">
                <summary class="w-fit cursor-pointer rounded-sm">Locations</summary>
                <div class="mt-2 grid gap-2 pl-3">
                  <label class="flex items-center justify-between gap-2">
                    <span>Source</span>
                    <select class="rounded-md border bg-background px-2 py-1 text-foreground"
                      value={noscoSettings.noscoSource}
                      disabled={checkingPdf || installingNosco}
                      onchange={(event) => void updatePdfEngine(event.currentTarget.value === 'managed' ? 'managed' : 'external')}>
                      <option value="managed">Managed</option>
                      <option value="external">External</option>
                    </select>
                  </label>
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
                          disabled={checkingPdf || installingNosco}
                          aria-label={`Browse for ${location.label.toLowerCase()}`}
                          onclick={() => void updatePdfEngine(location.key)}
                        >
                          Browse…
                        </Button>
                      </div>
                    {/each}
                    <Button size="sm" class="justify-self-end"
                      disabled={checkingPdf || installingNosco}
                      onclick={() => void updatePdfEngine('reset')}>
                      Reset locations
                    </Button>
                  {:else if availability?.source === 'managed' && availability.binaryFound}
                    <Button size="sm" class="justify-self-end"
                      disabled={checkingPdf || installingNosco}
                      aria-label="Remove managed Nosco"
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

              <div class="flex items-center justify-between gap-2 pt-1">
                <span>Semantic search</span>
                <div class="flex items-center gap-1.5">
                  <span class="text-xs tabular-nums text-muted-foreground" role="status">
                    {embeddingsStatus}
                  </span>
                  {#if !installingEmbeddings && embeddings && !embeddings.installed && embeddings.hardware.supported && embeddings.hardware.meetsFloor}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={embeddingsBusy}
                      onclick={() => void installEmbeddings()}
                    >
                      Install
                    </Button>
                  {:else if !installingEmbeddings && embeddings?.installed}
                    <Button
                      size="sm"
                      variant={embeddings.enabled ? 'ghost' : 'outline'}
                      disabled={embeddingsBusy}
                      onclick={() => void toggleEmbeddings(!embeddings?.enabled)}
                    >
                      {embeddings.enabled ? 'Disable' : 'Enable'}
                    </Button>
                  {/if}
                </div>
              </div>
              {#if embeddings?.installed}
                <details class="text-xs text-muted-foreground">
                  <summary class="w-fit cursor-pointer rounded-sm">Details</summary>
                  <div class="mt-2 flex items-center justify-between gap-2 pl-3">
                    <span class="min-w-0 truncate font-mono text-2xs">
                      {[embeddings.modelId, embeddings.runtimeVersion]
                        .filter(Boolean)
                        .join(' · ') || 'EmbeddingGemma 2'}
                    </span>
                    <div class="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        disabled={embeddingsBusy || installingEmbeddings || !embeddings.enabled}
                        onclick={() => void reindexEmbeddings()}
                      >
                        Reindex
                      </Button>
                      <Button
                        size="sm"
                        disabled={embeddingsBusy || installingEmbeddings}
                        aria-label="Remove semantic search"
                        onclick={() => void uninstallEmbeddings()}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                </details>
              {/if}
              {#if embeddingsError}
                <p role="alert" class="wrap-break-word text-xs text-destructive">
                  {embeddingsError}
                </p>
              {/if}
            </section>
          </div>
        {:else if activeTab === 'annotations'}
          <div class="grid gap-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span>New highlight blocks</span>
              <Select
                label="New highlight blocks"
                class="w-40"
                disabled={highlightInsertionBusy || highlightInsertionOrder === null}
                bind:value={
                  () => highlightInsertionOrder ?? '',
                  (value) => {
                    if (value === 'end' || value === 'source')
                      void updateHighlightInsertionOrder(value);
                  }
                }
                options={[
                  { value: 'end', label: 'At the end' },
                  { value: 'source', label: 'In source order' },
                ]}
              />
            </div>
            <p class="text-xs text-muted-foreground">Applies to linked notes in all projects.</p>
            {#if highlightInsertionError}
              <p class="text-xs text-destructive" role="alert">{highlightInsertionError}</p>
            {/if}
          </div>
        {:else if activeTab === 'connector'}
          <div class="grid gap-4">
            <div class="flex items-center justify-between gap-2">
              <span>Status</span>
              <div class="flex items-center gap-2">
                <span class="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
                  <span
                    class="size-1.5 rounded-full"
                    class:bg-ziegel-success={connectorReady}
                    class:bg-muted-foreground={!connectorReady}
                  ></span>
                  {connectorReady === null
                    ? 'Checking…'
                    : connectorReady
                      ? 'Listening'
                      : 'Unavailable'}
                </span>
                <Button size="sm" disabled={checkingConnector} onclick={checkConnector}>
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
          <SyncSettings onOpenProject={() => { open = false; }} />
        {:else}
          <div class="grid gap-4">
            <div class="flex items-center gap-2.5">
              <ZiegelMark size={20} />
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
          </div>
        {/if}
      </div>
    </div>
  </div>
</Dialog>
