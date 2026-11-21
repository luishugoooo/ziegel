<script lang="ts">
  import { untrack } from 'svelte';
  import type { NoscoAvailability, NoscoSettings, TypstAvailability } from '../../../../shared/ipc';
  import { type NoteFont, theme, type ThemeMode } from '../../lib/stores/theme.svelte';
  import { errorMessage } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  import Dialog from '../ui/Dialog.svelte';
  import Select from '../ui/Select.svelte';

  let { open = $bindable(false), connectorReady, checkConnector }:
    { open?: boolean; connectorReady: boolean | null; checkConnector: () => void } = $props();
  let typst = $state<TypstAvailability | null>(null);
  let checking = $state(false);

  let availability = $state<NoscoAvailability | null>(null);
  let noscoSettings = $state.raw<NoscoSettings>({});
  let locationsOpen = $state(false);
  let checkingPdf = $state(false);
  let pdfError = $state('');

  async function updatePdfEngine(action: 'check' | 'binary' | 'models' | 'reset') {
    if (checkingPdf) return;
    checkingPdf = true;
    pdfError = '';
    const api = window.maple.semantic;
    try {
      if (action === 'check') {
        [noscoSettings, availability] = await Promise.all([api.getSettings(), api.checkAvailability()]);
        locationsOpen = !availability.available;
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

  async function check() {
    checking = true;
    try {
      typst = await window.maple.typst.checkAvailability();
    } catch (error) {
      typst = { available: false, error: errorMessage(error) };
    } finally {
      checking = false;
    }
  }

  $effect(() => {
    if (open) {
      void check();
      untrack(() => void updatePdfEngine('check'));
      checkConnector();
    }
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
  <div class="grid gap-2 border-t pt-3">
    <div class="flex items-center justify-between gap-2">
      <span>Typst CLI</span>
      <div class="flex items-center gap-1.5">
        <span class="text-xs text-muted-foreground" role="status">{checking ? 'Checking…' : typst?.available ? (typst.version ?? 'Available') : 'Unavailable'}</span>
        <Button size="sm" disabled={checking} onclick={() => void check()}>Check again</Button>
      </div>
    </div>
    {#if !checking && typst?.error}<p class="text-xs wrap-break-word text-muted-foreground">{typst.error}</p>{/if}
    <div class="flex items-center justify-between gap-2">
      <span>PDF engine</span>
      <div class="flex items-center gap-1.5">
        <span class="text-xs text-muted-foreground" role="status">
          {checkingPdf ? 'Checking…' : availability?.available
            ? ['Nosco', availability.version].filter(Boolean).join(' ') + (availability.modelMode === 'header' ? ' · Header only' : '')
            : 'Not found · Fallback active'}
        </span>
        <Button size="sm" disabled={checkingPdf} onclick={() => void updatePdfEngine('check')}>Check again</Button>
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
            <Button size="sm" disabled={checkingPdf} aria-label={`Browse for ${location.label.toLowerCase()}`} onclick={() => void updatePdfEngine(location.key)}>Browse…</Button>
          </div>
        {/each}
        <Button size="sm" class="justify-self-end" disabled={checkingPdf} onclick={() => void updatePdfEngine('reset')}>Reset</Button>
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
