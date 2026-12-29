<script lang="ts">
  import { suggestionLabel, type WritingIssue, type WritingReport } from '@ziegel/editor/writing';
  import { DropdownMenu } from 'bits-ui';
  import { ArrowRight, BookOpen, Check, ChevronDown, ChevronRight, Languages, SpellCheck } from 'lucide-svelte';
  import {
    documentProofreading, isLanguage, languageNames, PROOFREADER_LANGUAGES,
    type DocumentScope,
  } from '../../../../shared/proofreading';
  import { documentId, spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { errorMessage, workbench } from '../../lib/stores/workbench.svelte';
  import { menuItem, menuSurface } from '../ui/utils';
  import DictionaryDialog from './DictionaryDialog.svelte';

  let { scope, declaration, report, size = 'sm', labelClass }: {
    scope: DocumentScope;
    declaration?: string | null;
    report?: WritingReport;
    size?: 'sm' | 'md';
    labelClass?: string;
  } = $props();
  let selected: WritingIssue | undefined;
  let dictionaryOpen = $state(false);
  let prefs = $derived(documentProofreading(spellcheck.state, scope, declaration));
  let automatic = $derived(prefs.unsupportedDeclaration ? undefined : (prefs.automatic ?? spellcheck.detected.get(documentId(scope))));
  let current = $derived(prefs.disabled ? 'off' : prefs.selection === 'auto' ? automatic : prefs.selection);
  let issues = $derived(current === 'off' ? [] : report?.issues ?? []);
  let count = $derived(issues.length === 1 ? '1 issue' : `${issues.length} issues`);
  let label = $derived(current === 'off' ? 'Off' : current?.toUpperCase() ?? 'Auto');
  let source = $derived(prefs.selection !== 'auto' ? 'This document'
    : prefs.declared ? 'Typst language' : prefs.automatic ? 'Default language' : 'Automatic detection');
  let title = $derived(current === 'off'
    ? (prefs.selection === 'auto' && prefs.unsupportedDeclaration
        ? `Proofreading unavailable for Typst language (${prefs.unsupportedDeclaration})`
        : 'Proofreading disabled for this document')
    : ['Proofreading', issues.length ? count : '', isLanguage(current) ? languageNames[current] : '', source]
        .filter(Boolean).join(' · '));

  function close(event: Event) {
    if (dictionaryOpen || selected) event.preventDefault();
    if (selected) report?.open(selected);
    selected = undefined;
  }

  function select(value: string) {
    if (value !== 'off' && value !== 'auto' && !isLanguage(value)) return;
    void spellcheck.update({ kind: 'language', document: scope, value })
      .catch(error => workbench.workspace.notify(errorMessage(error), 'error'));
  }
</script>

{#if spellcheck.enabled}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      aria-label={title} {title}
      class={[
        'window-no-drag inline-flex shrink-0 items-center gap-1 rounded-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-accent',
        size === 'md' ? 'h-6 px-1.5 text-xs' : 'h-5 px-1 text-2xs',
      ]}
    >
      {#if current !== 'off'}
        <SpellCheck size={12} strokeWidth={1.75} />
        {#if issues.length}<span class="mr-0.5 tabular-nums">{issues.length}</span>{/if}
      {/if}
      <span class={current !== 'off' ? labelClass : undefined}>{label}</span><ChevronDown size={11} strokeWidth={1.75} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        align="end" sideOffset={4} collisionPadding={8} loop onCloseAutoFocus={close}
        class="{menuSurface} {issues.length && report ? 'w-80' : 'w-56'} max-w-[calc(100vw-16px)]"
      >
        <div class="flex items-center justify-between px-2 py-1 text-2xs font-medium text-muted-foreground">
          Proofreading
          {#if issues.length}<span class="tabular-nums">{count}</span>{/if}
        </div>
        {#if issues.length && report}
          <div class="max-h-[min(42vh,18rem)] overflow-y-auto overscroll-contain">
            {#each issues as issue}
              {const line = $derived(report.doc.lineAt(issue.from))}
              {const suggestions = $derived(issue.suggestions
                .filter(value => value !== issue.word)
                .map(value => suggestionLabel(issue, value))
                .join(', '))}
              <DropdownMenu.Item
                class={menuItem}
                title={[issue.message, suggestions].filter(Boolean).join('\n')}
                onSelect={() => { selected = issue; }}
              >
                <span class="max-w-[45%] truncate whitespace-pre">{issue.word.trim() ? issue.word : 'Whitespace'}</span>
                {#if suggestions}
                  <ArrowRight size={12} strokeWidth={1.75} class="shrink-0 text-muted-foreground" />
                  <span class="truncate font-medium">{suggestions}</span>
                {:else}
                  <span class="truncate text-xs text-muted-foreground">{issue.message}</span>
                {/if}
                <span class="ml-auto shrink-0 font-mono text-2xs text-muted-foreground">{line.number}:{issue.from - line.from + 1}</span>
              </DropdownMenu.Item>
            {/each}
          </div>
        {/if}
        {#if current === 'off' || report?.status !== 'ready' || !issues.length}
          <div class="px-2 py-1 text-xs text-muted-foreground" role="status">
            {prefs.selection === 'auto' && prefs.unsupportedDeclaration
              ? `Unsupported Typst language (${prefs.unsupportedDeclaration})`
              : current === 'off' ? 'Disabled for this document'
              : report?.status === 'unavailable' ? 'Proofreading unavailable'
              : report?.status !== 'ready' ? 'Checking…' : 'No issues found'}
          </div>
        {/if}
        <DropdownMenu.Separator class="my-1 h-px bg-border" />
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger class={menuItem}>
            <Languages size={14} strokeWidth={1.75} />Language
            <span class="ml-auto text-xs text-muted-foreground">{isLanguage(current) ? languageNames[current] : label}</span>
            <ChevronRight size={12} />
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent class="{menuSurface} w-60">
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
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
        <DropdownMenu.Item class={menuItem} onSelect={() => { dictionaryOpen = true; }}>
          <BookOpen size={14} strokeWidth={1.75} />Manage dictionary…
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
{/if}

{#if dictionaryOpen}
  <DictionaryDialog bind:open={dictionaryOpen} workspaceId={scope.workspaceId} path={scope.path} />
{/if}
