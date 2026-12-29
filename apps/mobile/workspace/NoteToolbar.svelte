<script lang="ts">
  import { flushSync } from 'svelte';
  import CitationMenu from '@ziegel/ui/CitationMenu.svelte';
  import NoteOption from '@ziegel/ui/NoteOption.svelte';
  import { inlineFormats } from '@ziegel/ui/formatting';
  import type { EditorView } from '@codemirror/view';
  import {
    applyMarkdownCitationChoice,
    type CitationForm,
    formatMarkdownCitation,
    insertCitationText,
    type MarkdownCitationContext,
    rankFuzzy,
    rankSources,
    referenceAuthors,
  } from '@ziegel/editor/citations';
  import { redo, redoDepth, undo, undoDepth } from '@ziegel/editor/core';
  import {
    canInsertNoteImage,
    formatNoteImage,
    formatNoteImageInsert,
    insertHighlight,
    markdownFormatting,
    type markdownFormattingState,
    matchingNoteOptions,
    type NoteContext,
    noteContext,
    sourcePageLabel,
  } from '@ziegel/editor/markdown';
  import { formatNoteLink } from '@ziegel/editor/markdown/syntax';
  import { canEmbedHighlight, type SourceItem } from '@ziegel/shared';
  import {
    AtSign,
    Highlighter,
    ImagePlus,
    IndentDecrease,
    IndentIncrease,
    NotebookText,
    Redo2,
    Undo2,
    X,
  } from 'lucide-svelte';
  import Tool from './Tool.svelte';
  const formats = Object.entries(inlineFormats).map(
    ([key, { icon, label }]) => [key as keyof typeof inlineFormats, icon, label] as const,
  );
  const indents = [
    ['outdent', IndentDecrease, 'Outdent'],
    ['indent', IndentIncrease, 'Indent'],
  ] as const;
  type Panel = 'Cite' | 'Insert highlight' | 'Link note';
  interface Props {
    view: EditorView;
    parent: EditorView;
    context: NoteContext;
    marks: ReturnType<typeof markdownFormattingState>;
    cite: MarkdownCitationContext | null;
    dismiss: () => void;
    prepareCatalog: () => void;
    pickNoteImage: () => Promise<{ asset: string; name: string } | null>;
    notify: (message: string) => void;
  }
  let {
    view,
    parent,
    context,
    marks,
    cite,
    dismiss,
    prepareCatalog,
    pickNoteImage,
    notify,
  }: Props = $props();
  let panel = $state.raw<Panel>();
  let query = $state.raw('');
  let search = $state.raw<HTMLInputElement | null>(null);
  const active = $derived(cite ? 'Cite' : panel);
  $effect(() => {
    if (!active) return;
    function close() {
      panel = undefined;
      dismiss();
    }
    function back(event: Event) {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      event.stopImmediatePropagation();
      close();
    }
    const dom = view.dom;
    dom.addEventListener('pointerdown', close);
    window.addEventListener('keydown', back, true);
    return () => {
      dom.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', back, true);
    };
  });
  function toggle(next?: Panel) {
    if (next === 'Link note') prepareCatalog();
    if (view !== parent && (next === 'Cite' || next === 'Link note')) {
      const { from, to } = view.state.selection.main;
      const before = view.state.sliceDoc(Math.max(0, from - 1), from);
      const after = view.state.sliceDoc(to, to + 1);
      const prefix = next === 'Cite' && /[\p{L}\p{N}_.@]/u.test(before) ? ' ' : '';
      const trigger = prefix + (next === 'Cite' ? '@' : '[[');
      const suffix = next === 'Cite' && /[\p{L}\p{N}_]/u.test(after) ? ' ' : '';
      view.dispatch({
        changes: { from, to, insert: trigger + suffix },
        selection: { anchor: from + trigger.length },
        userEvent: 'input.type',
      });
      view.focus();
      return;
    }
    const opening = next && next !== active ? next : undefined;
    dismiss();
    flushSync(() => {
      panel = opening;
      query = '';
    });
    if (opening) search?.focus({ preventScroll: true });
  }
  function run(command: (view: EditorView) => boolean) {
    toggle();
    command(view);
    view.focus();
  }
  function insert(text: string, range: { from: number; to: number } = view.state.selection.main) {
    if (insertCitationText(view, range.from, range.to, text)) {
      toggle();
      view.focus();
    }
  }
  function citation(source: SourceItem, form: CitationForm) {
    if (!cite) return insert(formatMarkdownCitation(source.citekey, form));
    const replacement = applyMarkdownCitationChoice(cite, source.citekey, form);
    if (replacement) insert(replacement.insert, replacement);
  }
  async function image() {
    toggle();
    try {
      const pos = view.state.selection.main.head;
      const path = view.state.field(noteContext).notePath;
      if (!path || !canInsertNoteImage(view.state, pos)) {
        notify('Place the cursor in the note to insert an image.');
        return;
      }
      const picked = await pickNoteImage();
      if (!picked || !view.dom.isConnected || view.state.readOnly) return;
      const currentPos = view.state.selection.main.head;
      const currentPath = view.state.field(noteContext).notePath;
      if (!currentPath || !canInsertNoteImage(view.state, currentPos)) {
        notify('Place the cursor in the note to insert an image.');
        return;
      }
      const markdown = formatNoteImage(currentPath, picked.asset, picked.name);
      insert(formatNoteImageInsert(view.state, currentPos, [markdown]), {
        from: currentPos,
        to: currentPos,
      });
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
    }
  }
  const filter = $derived(cite ? cite.query : query);
  const historyState = $derived.by(() => {
    void marks;
    return parent.state;
  });
  const rows = $derived(
    context.sources.flatMap((source) =>
      source.highlights.filter(canEmbedHighlight).map((h) => ({ source, h })),
    ),
  );
</script>

{#snippet results()}
  {#if active === 'Cite'}
    <CitationMenu
      touch
      mode="markdown"
      query={filter}
      sources={rankSources(context.sources, filter).slice(0, 100)}
      allowInText={!cite?.inGroup}
      onCite={citation}
    />
  {:else if active === 'Link note'}
    {#each matchingNoteOptions(context.noteOptions, filter).slice(0, 100) as { note, detail } (note.path)}
      <NoteOption touch {note} {detail} choose={() => insert(formatNoteLink(note))} />
    {:else}
      <small> No matches </small>
    {/each}
  {:else}
    {#each rankFuzzy(rows, filter, ({ source, h }) => [source.title, source.citekey, referenceAuthors(source), source.year, h.text, h.annotation, h.section], 100) as { source, h } (h.id)}
      <button
        type="button"
        class="entry"
        onclick={() => {
          toggle();
          insertHighlight(view, h.id);
        }}
      >
        <span>
          {h.text || h.annotation}
          <small>
            {sourcePageLabel(undefined, context.pageLabels, source, h)}
          </small>
        </span>
      </button>
    {:else}
      <small>No matches</small>
    {/each}
  {/if}
{/snippet}

{#if active}
  <div class="note-picker">
    <div class="row">
      {#if panel}
        <input
          bind:this={search}
          type="search"
          placeholder={panel}
          aria-label={panel}
          value={query}
          oninput={(event) => (query = event.currentTarget.value)}
        />
      {:else}
        <strong>Cite</strong>
      {/if}
      <Tool icon={X} label="Close suggestions" onclick={() => toggle()} />
    </div>
    <div class="note-results">
      {@render results()}
    </div>
  </div>
{/if}
<div
  class="row bar tools"
  role="toolbar"
  tabindex="-1"
  aria-label="Format note"
  onmousedown={(event) => event.preventDefault()}
>
  <Tool icon={AtSign} label="Cite" active={active === 'Cite'} onclick={() => toggle('Cite')} />
  {#if view === parent}
    <Tool
      icon={Highlighter}
      label="Insert highlight"
      active={active === 'Insert highlight'}
      onclick={() => toggle('Insert highlight')}
    />
  {/if}
  <Tool
    icon={NotebookText}
    label="Link note"
    active={active === 'Link note'}
    onclick={() => toggle('Link note')}
  />
  <span class="sep" aria-hidden="true"></span>
  {#each formats as [key, icon, label] (key)}
    <Tool {icon} {label} active={marks[key]} onclick={() => run(markdownFormatting[key])} />
  {/each}
  {#if view === parent}
    <span class="sep" aria-hidden="true"></span>
    {#each indents as [key, icon, label] (key)}
      <Tool {icon} {label} onclick={() => run(markdownFormatting[key])} />
    {/each}
    <Tool icon={ImagePlus} label="Insert PNG" onclick={image} />
  {/if}
  <span class="sep" aria-hidden="true"></span>
  <Tool
    icon={Undo2}
    label="Undo note edit"
    disabled={!undoDepth(historyState)}
    onclick={() => undo(parent)}
  />
  <Tool
    icon={Redo2}
    label="Redo note edit"
    disabled={!redoDepth(historyState)}
    onclick={() => redo(parent)}
  />
</div>
