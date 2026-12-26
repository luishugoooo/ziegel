<script lang="ts">
  import { DropdownMenu } from 'bits-ui';
  import { BookOpen, Check, ChevronDown } from 'lucide-svelte';
  import {
    documentProofreading, isLanguage, languageNames, PROOFREADER_LANGUAGES,
    type DocumentScope,
  } from '../../../../shared/proofreading';
  import { documentId, spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { menuItem, menuSurface } from '../ui/utils';
  import DictionaryDialog from './DictionaryDialog.svelte';

  let { scope, declaration }: { scope: DocumentScope; declaration?: string | null } = $props();
  let dictionaryOpen = $state(false);
  let prefs = $derived(documentProofreading(spellcheck.state, scope, declaration));
  let automatic = $derived(prefs.automatic ?? spellcheck.detected.get(documentId(scope)));
  let current = $derived(prefs.selection === 'auto' ? automatic : prefs.selection);
  let label = $derived(current === 'off' ? 'Off' : current?.toUpperCase() ?? 'Auto');
  let source = $derived(prefs.selection !== 'auto' ? 'This document'
    : prefs.declared ? 'Typst language' : prefs.automatic ? 'Default language' : 'Automatic detection');
  let title = $derived(current === 'off' ? 'Proofreading disabled for this document'
    : `Proofreading · ${isLanguage(current) ? languageNames[current] + ' · ' : ''}${source}`);

  function select(value: string) {
    if (value !== 'off' && value !== 'auto' && !isLanguage(value)) return;
    void spellcheck.update({ kind: 'language', document: scope, value })
      .catch(error => workbench.project.notify(errorMessage(error), 'error'));
  }
</script>

{#if spellcheck.enabled}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      aria-label={title} {title}
      class="window-no-drag inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1 text-2xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-accent"
    >
      {label}<ChevronDown size={11} strokeWidth={1.75} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content align="end" sideOffset={4} loop class="{menuSurface} w-60"
        onCloseAutoFocus={(event) => { if (dictionaryOpen) event.preventDefault(); }}>
        <div class="px-2 py-1 text-2xs font-medium text-muted-foreground">Proofreading</div>
        <DropdownMenu.RadioGroup value={prefs.selection} onValueChange={select}>
          <DropdownMenu.RadioItem value="auto" class={menuItem}>
            <span class="w-3.5">{#if prefs.selection === 'auto'}<Check size={14} />{/if}</span>
            {prefs.automatic && !prefs.declared ? 'Default' : 'Automatic'}
            {#if isLanguage(automatic)}
              <span class="ml-auto text-xs text-muted-foreground">{languageNames[automatic]}</span>
            {/if}
          </DropdownMenu.RadioItem>
          <DropdownMenu.Separator class="my-1 h-px bg-border" />
          {#each PROOFREADER_LANGUAGES as code}
            <DropdownMenu.RadioItem value={code} class={menuItem}>
              <span class="w-3.5">{#if prefs.selection === code}<Check size={14} />{/if}</span>
              {languageNames[code]}
            </DropdownMenu.RadioItem>
          {/each}
          <DropdownMenu.Separator class="my-1 h-px bg-border" />
          <DropdownMenu.RadioItem value="off" class={menuItem}>
            <span class="w-3.5">{#if prefs.selection === 'off'}<Check size={14} />{/if}</span>
            Disable for this document
          </DropdownMenu.RadioItem>
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Item class={menuItem} onSelect={() => { dictionaryOpen = true; }}>
          <BookOpen size={14} strokeWidth={1.75} />Manage dictionary…
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
{/if}

{#if dictionaryOpen}
  <DictionaryDialog bind:open={dictionaryOpen} projectId={scope.projectId} path={scope.path} />
{/if}
