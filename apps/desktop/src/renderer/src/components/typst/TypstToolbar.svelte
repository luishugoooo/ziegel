<script lang="ts">
  import { inlineFormats } from '@ziegel/ui/formatting';
  import type { Command, EditorView } from '@codemirror/view';
  import {
    AtSign, Columns2, Ellipsis, Heading1, Heading2, Heading3, History,
    Image, List, ListOrdered, ListTree, Quote, Sigma,
    Superscript, Table2, Underline,
  } from 'lucide-svelte';
  import { formatShortcut } from '@ziegel/editor/core';
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Tooltip from '../ui/Tooltip.svelte';
  import {
    insertTypstBlock,
    insertTypstLink,
    toggleTypstFormat,
    toggleTypstLines,
  } from '@ziegel/editor/typst';

  interface Props {
    editor?: EditorView;
    previewOpen?: boolean;
    onFormula: () => void;
    onCiteFromNote: () => void;
    onCitation: () => void;
    onHistory?: () => void;
    onPreview: () => void;
  }

  let { editor, previewOpen = false, onFormula, onCiteFromNote, onCitation, onHistory, onPreview }: Props = $props();

  interface Tool {
    label: string;
    icon: typeof inlineFormats.bold.icon;
    run?: Command;
    onClick?: () => void;
    shortcut?: string;
    minWidth?: number;
    triggerAttr?: string;
  }

  const groups: Tool[][] = $derived([
    [
      { ...inlineFormats.bold, run: toggleTypstFormat('bold'), shortcut: formatShortcut('B') },
      { ...inlineFormats.italic, run: toggleTypstFormat('italic'), shortcut: formatShortcut('I') },
      { label: 'Underline', icon: Underline, run: toggleTypstFormat('underline'), shortcut: formatShortcut('U'), minWidth: 300 },
      { ...inlineFormats.strike, run: toggleTypstFormat('strike'), shortcut: formatShortcut('Shift', 'X'), minWidth: 460 },
      { ...inlineFormats.code, run: toggleTypstFormat('code'), shortcut: formatShortcut('E'), minWidth: 460 },
    ],
    [
      { label: 'Heading 1', icon: Heading1, run: toggleTypstLines('='), minWidth: 390 },
      { label: 'Bulleted list', icon: List, run: toggleTypstLines('-'), minWidth: 390 },
      { label: 'Numbered list', icon: ListOrdered, run: toggleTypstLines('+'), minWidth: 390 },
    ],
    [
      { ...inlineFormats.link, run: insertTypstLink, shortcut: formatShortcut('K'), minWidth: 280 },
      { label: 'Formula', icon: Sigma, onClick: onFormula, shortcut: formatShortcut('Shift', 'M'), minWidth: 460, triggerAttr: 'formula' },
      { label: 'Insert table', icon: Table2, run: insertTypstBlock('table') },
    ],
  ]);
  const more: Tool[] = [
    { label: 'Heading 2', icon: Heading2, run: toggleTypstLines('==') },
    { label: 'Heading 3', icon: Heading3, run: toggleTypstLines('===') },
    { label: 'Footnote', icon: Superscript, run: toggleTypstFormat('footnote') },
    { label: 'Insert figure', icon: Image, run: insertTypstBlock('figure') },
    { label: 'Table of contents', icon: ListTree, run: insertTypstBlock('outline') },
  ];

  let width = $state(0);
  let closeFocus: 'default' | 'editor' | 'none' = 'default';
  const visible = (tool: Tool) => width >= (tool.minWidth ?? 0);
  const items = $derived([...groups.flat().filter((tool) => !visible(tool)), ...more].map(
    ({ label, icon, shortcut, run, onClick }) => ({
      label, icon, shortcut, disabled: !editor,
      action: () => {
        if (onClick) {
          closeFocus = 'none';
          onClick();
          return;
        }
        closeFocus = 'editor';
        if (editor && run) run(editor);
      },
    }),
  ));

  function apply(tool: Tool) {
    if (!editor) return;
    if (tool.onClick) {
      tool.onClick();
      return;
    }
    if (!tool.run) return;
    tool.run(editor);
    editor.focus();
  }
</script>

{#snippet control(label: string, Icon: Tool["icon"], action: () => void, shortcut?: string, text?: string, disabled = !editor, triggerAttr?: string, active = false)}
  <Tooltip {label} {shortcut} side="bottom">
    {#snippet trigger(props)}
      <Button
        {...props}
        data-toolbar-trigger={triggerAttr}
        size={text ? 'sm' : 'icon'}
        class={[
          text ? 'px-1.5 text-xs' : undefined,
          active ? 'bg-accent/70 text-foreground' : 'text-muted-foreground hover:text-foreground',
        ].filter(Boolean).join(' ')}
        aria-label={label}
        aria-pressed={active ? true : undefined}
        {disabled}
        onclick={action}
      >
        <Icon size={14} strokeWidth={1.75} />
        {#if text}{text}{/if}
      </Button>
    {/snippet}
  </Tooltip>
{/snippet}

<div bind:clientWidth={width} role="group" aria-label="Typst toolbar"
  class="chrome flex h-8 shrink-0 items-center gap-2 border-b px-1.5">
  {#each groups as group}
    {const tools = $derived(group.filter(visible))}
    {#if tools.length}
      <div class="flex items-center gap-0.5">
        {#each tools as tool (tool.label)}
          {@render control(tool.label, tool.icon, () => apply(tool), tool.shortcut, undefined, !editor, tool.triggerAttr)}
        {/each}
      </div>
    {/if}
  {/each}
  <DropdownMenu
    label="More formatting and inserts"
    title="More formatting and inserts"
    class="text-muted-foreground hover:text-foreground"
    {items}
    onCloseAutoFocus={(event) => {
      const mode = closeFocus;
      closeFocus = 'default';
      if (mode === 'default') return;
      event.preventDefault();
      if (mode === 'editor') editor?.focus();
    }}
  >
    {#snippet trigger()}<Ellipsis size={14} strokeWidth={1.75} />{/snippet}
  </DropdownMenu>
  <div class="flex items-center gap-0.5">
    {@render control('Cite from note', Quote, onCiteFromNote, formatShortcut('Shift', 'H'), width >= 620 ? 'Cite from note' : undefined)}
    {@render control('Insert citation', AtSign, onCitation, undefined, width >= 690 ? 'Citation' : undefined)}
  </div>
  <div class="ml-auto flex items-center gap-0.5">
    {#if onHistory}
      {@render control('File history', History, onHistory)}
    {/if}
    {@render control('Open preview', Columns2, onPreview, formatShortcut('Shift', 'V'), width >= 520 ? 'Preview' : undefined, false, undefined, previewOpen)}
  </div>
</div>
