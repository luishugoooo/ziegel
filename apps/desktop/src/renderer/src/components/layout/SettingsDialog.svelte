<script lang="ts">
  import { untrack } from 'svelte';
  import type {
    NoscoAvailability,
    NoscoSettings,
    ProjectsDirInfo,
    ToolchainProgressEvent,
    TypstAvailability,
  } from '../../../../shared/ipc';
  import { type NoteFont, theme, type ThemeMode } from '../../lib/stores/theme.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { formatToolchainProgress } from '../../lib/toolchain-progress';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Select from '../ui/Select.svelte';

  let { open = $bindable(false), connectorReady, checkConnector }:
    { open?: boolean; connectorReady: boolean | null; checkConnector: () => void } = $props();
  let typst = $state<TypstAvailability | null>(null);
  let checking = $state(false);
  let installingTypst = $state(false);
  let typstProgress = $state<ToolchainProgressEvent | null>(null);
  let typstError = $state('');

  let projectsDir = $state<ProjectsDirInfo | null>(null);
  let projectsDirBusy = $state(false);
  let projectsDirError = $state('');

  async function updateProjectsDir(action: 'load' | 'browse' | 'reset') {
    if (projectsDirBusy) return;
    projectsDirBusy = true;
    projectsDirError = '';
    try {
      const api = window.maple.projects;
      if (action === 'load') {
        projectsDir = await api.getProjectsDir();
      } else {
        const picked = action === 'browse' ? await api.pickProjectsDir() : null;
        if (action === 'browse' && !picked) return;
        projectsDir = await api.setProjectsDir(picked);
        await workbench.refreshRecents();
      }
    } catch (error) {
      projectsDirError = errorMessage(error);
    } finally {
      projectsDirBusy = false;
    }
  }

  let availability = $state<NoscoAvailability | null>(null);
  let noscoSettings = $state.raw<NoscoSettings>({});
  let locationsOpen = $state(false);
  let checkingPdf = $state(false);
  let installingNosco = $state(false);
  let noscoProgress = $state<ToolchainProgressEvent | null>(null);
  let pdfError = $state('');
  let needsNoscoInstall = $derived(
    availability !== null && (!availability.available || availability.modelMode !== 'full'),
  );

  async function updatePdfEngine(action: 'check' | 'binary' | 'models' | 'reset') {
    if (checkingPdf || installingNosco) return;
    checkingPdf = true;
    pdfError = '';
    const api = window.maple.semantic;
    try {
      if (action === 'check') {
        [noscoSettings, availability] = await Promise.all([api.getSettings(), api.checkAvailability()]);
        if (
          !availability.available &&
          (noscoSettings.noscoBinaryPath || noscoSettings.noscoModelsPath)
        ) {
          locationsOpen = true;
        }
      } else {
        let settings: NoscoSettings;
        if (action === 'reset') {
          settings = { noscoBinaryPath: undefined, noscoModelsPath: undefined };
        } else {
          const path = await (action === 'binary' ? api.pickBinary() : api.pickModelsDir());
          if (!path) return;
          settings = { ...noscoSettings, [action === 'binary' ? 'noscoBinaryPath' : 'noscoModelsPath']: path };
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
      availability = await window.maple.toolchains.install('nosco');
      noscoSettings = await window.maple.semantic.getSettings();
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
      await window.maple.toolchains.uninstall('nosco');
      [noscoSettings, availability] = await Promise.all([
        window.maple.semantic.getSettings(),
        window.maple.semantic.checkAvailability(),
      ]);
    } catch (error) {
      pdfError = errorMessage(error);
    } finally {
      checkingPdf = false;
    }
  }

  async function check() {
    if (checking || installingTypst) return;
    checking = true;
    typstError = '';
    try {
      typst = await window.maple.typst.checkAvailability();
    } catch (error) {
      typst = { available: false, error: errorMessage(error) };
    } finally {
      checking = false;
    }
  }

  async function installTypst() {
    if (installingTypst || checking) return;
    installingTypst = true;
    typstProgress = null;
    typstError = '';
    try {
      typst = await window.maple.toolchains.install('typst');
    } catch (error) {
      typstError = errorMessage(error);
    } finally {
      installingTypst = false;
      typstProgress = null;
    }
  }

  async function uninstallTypst() {
    if (installingTypst || checking) return;
    checking = true;
    typstError = '';
    try {
      await window.maple.toolchains.uninstall('typst');
      typst = await window.maple.typst.checkAvailability();
    } catch (error) {
      typstError = errorMessage(error);
    } finally {
      checking = false;
    }
  }

  $effect(() => {
    if (!open) return;
    const stopProgress = window.maple?.toolchains.onProgress((event) => {
      if (event.tool === 'typst') typstProgress = event;
      else if (event.tool === 'nosco') noscoProgress = event;
    });
    untrack(() => {
      void check();
      void updatePdfEngine('check');
      void updateProjectsDir('load');
      checkConnector();
    });
    return () => stopProgress?.();
  });
</script>

<Dialog bind:open title="Settings">
  <div class="grid gap-3">
    <div class="flex items-center justify-between gap-4">
      <span>Appearance</span>
      <Select label="Appearance" class="w-32" bind:value={() => theme.mode, (value) => { theme.mode = value as ThemeMode; }} options={[
        { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }, { value: 'system', label: 'System' },
      ]} />
    </div>
    <Checkbox label="Dim PDF and Typst pages in dark mode" bind:checked={theme.dimPagesInDark} />
    <div class="flex items-center justify-between gap-4">
      <span>Note font</span>
      <Select label="Note font" class="w-32" bind:value={() => theme.noteFont, (value) => { theme.noteFont = value as NoteFont; }} options={[
        { value: 'serif', label: 'Serif' }, { value: 'sans', label: 'Sans' },
      ]} />
    </div>
  </div>
  <section aria-label="Projects folder" class="grid gap-2 border-t pt-3">
    <div class="flex items-center justify-between gap-2">
      <div class="min-w-0">
        <div>Projects folder {#if projectsDir && !projectsDir.custom}<span class="text-2xs text-muted-foreground">Default</span>{/if}</div>
        {#if projectsDir}<div class="wrap-break-word font-mono text-2xs text-muted-foreground">{projectsDir.current}</div>{/if}
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <Button size="sm" disabled={projectsDirBusy} aria-label="Browse for projects folder" onclick={() => void updateProjectsDir('browse')}>Browse…</Button>
        {#if projectsDir?.custom}
          <Button size="sm" disabled={projectsDirBusy} aria-label="Reset projects folder" onclick={() => void updateProjectsDir('reset')}>Reset</Button>
        {/if}
      </div>
    </div>
    {#if projectsDirError}<p role="alert" class="wrap-break-word text-xs text-destructive">{projectsDirError}</p>{/if}
  </section>
  <div class="grid gap-2 border-t pt-3">
    <div class="flex items-center justify-between gap-2">
      <span>Typst CLI</span>
      <div class="flex items-center gap-1.5">
        <span class="text-xs tabular-nums text-muted-foreground" role="status">
          {installingTypst
            ? formatToolchainProgress(typstProgress, 'Installing Typst…')
            : checking
              ? 'Checking…'
              : typst?.available
                ? (typst.version ?? 'Available')
                : 'Unavailable'}
        </span>
        {#if !installingTypst && typst && !typst.available}
          <Button size="sm" variant="outline" disabled={checking} onclick={() => void installTypst()}>Install Typst</Button>
        {:else if !installingTypst && typst?.available && typst.managed}
          <Button size="sm" disabled={checking} onclick={() => void uninstallTypst()}>Remove</Button>
        {/if}
        <Button size="sm" disabled={checking || installingTypst} onclick={() => void check()}>Check again</Button>
      </div>
    </div>
    {#if typstError}
      <p role="alert" class="wrap-break-word text-xs text-destructive">{typstError}</p>
    {:else if !checking && !installingTypst && typst?.error}
      <p class="text-xs wrap-break-word text-muted-foreground">{typst.error}</p>
    {/if}
    <div class="flex items-center justify-between gap-2">
      <span>PDF engine</span>
      <div class="flex items-center gap-1.5">
        <span class="text-xs tabular-nums text-muted-foreground" role="status">
          {installingNosco
            ? formatToolchainProgress(noscoProgress, 'Installing Nosco…')
            : checkingPdf
              ? 'Checking…'
              : availability?.available
                ? ['Nosco', availability.version].filter(Boolean).join(' ') + (availability.modelMode === 'header' ? ' · Header only' : '')
                : 'Not found · Fallback active'}
        </span>
        {#if !installingNosco && needsNoscoInstall}
          <Button size="sm" variant="outline" disabled={checkingPdf} onclick={() => void installNosco()}>Install Nosco</Button>
        {/if}
        <Button size="sm" disabled={checkingPdf || installingNosco} onclick={() => void updatePdfEngine('check')}>Check again</Button>
      </div>
    </div>
    <details bind:open={locationsOpen} class="text-xs text-muted-foreground">
      <summary class="w-fit cursor-pointer rounded-sm">Locations</summary>
      <div class="mt-2 grid gap-2 pl-3">
        {#each [
          { key: 'binary' as const, label: 'Binary', path: noscoSettings.noscoBinaryPath ?? availability?.binaryPath },
          { key: 'models' as const, label: 'Models folder', path: noscoSettings.noscoModelsPath ?? availability?.modelsPath },
        ] as location (location.key)}
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div>{location.label}</div>
              <div class="wrap-break-word font-mono text-2xs">{location.path ?? 'Automatic'}</div>
            </div>
            <Button size="sm" disabled={checkingPdf || installingNosco} aria-label={`Browse for ${location.label.toLowerCase()}`} onclick={() => void updatePdfEngine(location.key)}>Browse…</Button>
          </div>
        {/each}
        <div class="flex items-center justify-end gap-1.5">
          {#if availability?.managed}
            <Button size="sm" disabled={checkingPdf || installingNosco} aria-label="Remove managed Nosco" onclick={() => void uninstallNosco()}>Remove</Button>
          {/if}
          <Button size="sm" disabled={checkingPdf || installingNosco} onclick={() => void updatePdfEngine('reset')}>Reset</Button>
        </div>
      </div>
    </details>
    {#if pdfError}<p role="alert" class="wrap-break-word text-xs text-destructive">{pdfError}</p>{/if}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span>Browser Connector</span>
      <span class="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span class="size-1.5 rounded-full" class:bg-maple-success={connectorReady} class:bg-muted-foreground={!connectorReady}></span>
        127.0.0.1:24816 · {connectorReady === null ? 'Checking…' : connectorReady ? 'Listening' : 'Unavailable'}
      </span>
    </div>
  </div>
</Dialog>
