<script lang="ts">
  import type { Command, EditorView } from '@codemirror/view';
  import {
    AtSign, Bold, Code, Columns2, Ellipsis, Heading1, Heading2, Heading3, History,
    Image, Italic, Link, List, ListOrdered, ListTree, Quote, Sigma, Strikethrough,
    Superscript, Table2, Underline,
  } from 'lucide-svelte';
  import { formatShortcut } from '../../lib/platform';
  import Button from '../ui/Button.svelte';
  import DropdownMenu from '../ui/DropdownMenu.svelte';
  import Tooltip from '../ui/Tooltip.svelte';
  import { insertTypstLink, toggleTypstFormat, toggleTypstLines } from './typst-language';
  import { insertTypstBlock } from './typst-snippets';

  interface Props {
    editor?: EditorView;
    onCiteFromNote: () => void;
    onCitation: () => void;
    onHistory?: () => void;
    onPreview: () => void;
  }

  let { editor, onCiteFromNote, onCitation, onHistory, onPreview }: Props = $props();

  interface Tool {
    label: string;
    icon: typeof Bold;
    run: Command;
    shortcut?: string;
    minWidth?: number;
  }

  const groups: Tool[][] = [
    [
      { label: 'Bold', icon: Bold, run: toggleTypstFormat('bold'), shortcut: formatShortcut('B') },
      { label: 'Italic', icon: Italic, run: toggleTypstFormat('italic'), shortcut: formatShortcut('I') },
      { label: 'Underline', icon: Underline, run: toggleTypstFormat('underline'), shortcut: formatShortcut('U'), minWidth: 300 },
      { label: 'Strikethrough', icon: Strikethrough, run: toggleTypstFormat('strike'), shortcut: formatShortcut('Shift', 'X'), minWidth: 460 },
      { label: 'Inline code', icon: Code, run: toggleTypstFormat('code'), shortcut: formatShortcut('E'), minWidth: 460 },
    ],
    [
      { label: 'Heading 1', icon: Heading1, run: toggleTypstLines('='), minWidth: 390 },
      { label: 'Bulleted list', icon: List, run: toggleTypstLines('-'), minWidth: 390 },
      { label: 'Numbered list', icon: ListOrdered, run: toggleTypstLines('+'), minWidth: 390 },
    ],
    [
      { label: 'Insert link', icon: Link, run: insertTypstLink, shortcut: formatShortcut('K'), minWidth: 280 },
      { label: 'Inline math', icon: Sigma, run: toggleTypstFormat('math'), minWidth: 460 },
      { label: 'Insert table', icon: Table2, run: insertTypstBlock('table') },
    ],
  ];
  const more: Tool[] = [
    { label: 'Heading 2', icon: Heading2, run: toggleTypstLines('==') },
    { label: 'Heading 3', icon: Heading3, run: toggleTypstLines('===') },
    { label: 'Footnote', icon: Superscript, run: toggleTypstFormat('footnote') },
    { label: 'Insert figure', icon: Image, run: insertTypstBlock('figure') },
    { label: 'Table of contents', icon: ListTree, run: insertTypstBlock('outline') },
  ];

  let width = $state(0);
  let restoreFocus = false;
  const visible = (tool: Tool) => width >= (tool.minWidth ?? 0);
  const items = $derived([...groups.flat().filter((tool) => !visible(tool)), ...more].map(
    ({ label, icon, shortcut, run }) => ({
      label, icon, shortcut, disabled: !editor,
      action: () => {
        restoreFocus = true;
        if (editor) run(editor);
      },
    }),
  ));

  function apply(run: Command) {
    if (!editor) return;
    run(editor);
    editor.focus();
  }
</script>

{#snippet control(label: string, Icon: typeof Bold, action: () => void, shortcut?: string, text?: string, disabled = !editor)}
  <Tooltip {label} {shortcut}>
    {#snippet trigger(props)}
      <Button
        {...props}
        size={text ? 'sm' : 'icon'}
        class={text ? 'px-1.5 text-xs' : 'text-muted-foreground'}
        aria-label={label}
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
    {@const tools = group.filter(visible)}
    {#if tools.length}
      <div class="flex items-center gap-0.5">
        {#each tools as tool (tool.label)}
          {@render control(tool.label, tool.icon, () => apply(tool.run), tool.shortcut)}
        {/each}
      </div>
    {/if}
  {/each}
  <DropdownMenu
    label="More formatting and inserts"
    title="More formatting and inserts"
    class="text-muted-foreground"
    {items}
    onCloseAutoFocus={(event) => {
      if (!restoreFocus) return;
      restoreFocus = false;
      event.preventDefault();
      editor?.focus();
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
    {@render control('Open preview', Columns2, onPreview, formatShortcut('Shift', 'V'), width >= 520 ? 'Preview' : undefined, false)}
  </div>
</div>
