<script lang="ts">
  import type { TypstAvailability } from '../../../../shared/ipc';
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
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span>Browser Connector</span>
      <span class="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span class="size-1.5 rounded-full" class:bg-maple-success={connectorReady} class:bg-muted-foreground={!connectorReady}></span>
        127.0.0.1:24816 · {connectorReady === null ? 'Checking…' : connectorReady ? 'Listening' : 'Unavailable'}
      </span>
    </div>
  </div>
</Dialog>
