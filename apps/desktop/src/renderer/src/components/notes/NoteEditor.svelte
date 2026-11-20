<script lang="ts">
  import { markdown } from '@codemirror/lang-markdown';
  import { EditorState, Transaction } from '@codemirror/state';
  import { EditorView, keymap } from '@codemirror/view';
  import { parseMapleLink, type SourceItem } from '@maple/shared';
  import { basicSetup } from 'codemirror';
  import { BookOpen } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import { colors } from '../pdf/pdf-model';
  import { documentSave, editorChange } from './document-save';
  import { noteExtensions, refreshNotes, remoteNote } from './note-extensions';
  import { byline, highlightBlocks, mergeNote, renderNote } from './note-markdown';

  interface Props {
    notePath: string;
    sources: SourceItem[];
    linkedSource?: SourceItem | null;
    externalUpdate?: { path: string; content: string; nonce: number } | null;
    onJumpToHighlight: (sourceId: string, page: number, highlightId?: string) => void;
    onOpenSourcePdf: (sourceId: string) => void;
    onDirtyChange?: (dirty: boolean) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let { notePath, sources, linkedSource, externalUpdate, onJumpToHighlight, onOpenSourcePdf, onDirtyChange, onNotify }: Props = $props();
  type Mode = 'Edit' | 'Preview' | 'Split';
  const modes: Mode[] = ['Edit', 'Preview', 'Split'];
  let mode = $state<Mode>('Edit');
  let host = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  let save = $state.raw<ReturnType<typeof documentSave>>();
  let status = $state<'saved' | 'pending' | 'saving' | 'error'>('saved');
  let ready = $state(false);
  let content = $state('');
  let error = $state('');
  let revision = $state(0);
  let consumedUpdate: number | undefined;
  let html = $derived(mode === 'Edit' ? '' : renderNote(content, sources, linkedSource?.id));
  const theme = EditorView.theme({
    '&': { height: '100%', color: 'var(--foreground)', background: 'var(--background)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--maple-note-font, Georgia, serif)', fontSize: '15px', lineHeight: '1.65', overflow: 'auto' },
    '.cm-content': { width: '100%', maxWidth: '72ch', margin: '0 auto', padding: '32px clamp(16px, 6%, 40px) 40vh', caretColor: 'var(--primary)' },
    '.cm-line': { paddingInline: '0' },
    '.cm-gutters, .cm-activeLine': { display: 'none' },
    '.cm-cursor': { borderLeft: '2px solid var(--primary)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { background: 'var(--maple-selection)' },
    '.cm-tooltip': { borderColor: 'var(--border)', backgroundColor: 'var(--popover)', borderRadius: '6px', boxShadow: 'var(--maple-shadow-popover)', color: 'var(--popover-foreground)', font: '12px var(--font-sans)' },
    '.cm-tooltip-autocomplete ul li': { padding: '4px 8px' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--foreground)' },
  });

  function applyContent(view: EditorView, next: string) {
    const previous = view.state.doc.toString();
    if (next === previous) return;
    view.dispatch({ changes: editorChange(previous, next), annotations: [remoteNote.of(true), Transaction.addToHistory.of(false)], effects: view.scrollSnapshot() });
    content = next;
  }

  $effect(() => {
    const path = notePath;
    const node = host;
    void revision;
    if (!node) return;
    let active = true;
    const initialUpdate = untrack(() => externalUpdate?.nonce);
    consumedUpdate = initialUpdate;
    ready = false;
    status = 'saved';
    error = '';
    content = '';
    function accept(next: string) {
      if (active) applyContent(view, controller.accept(next.replace(/\r\n?/g, '\n'), mergeNote));
    }
    const controller = documentSave(async (draft, previous) => {
      const latest = (await window.maple.notes.read(path)).replace(/\r\n?/g, '\n');
      const next = mergeNote(previous, draft, latest);
      const previousBlocks = new Map(highlightBlocks(previous).map((block) => [block.id, block.annotation]));
      const latestBlocks = new Set(highlightBlocks(latest).map((block) => block.id));
      const draftBlocks = new Map(highlightBlocks(draft).map((block) => [block.id, block.annotation]));
      const changed = highlightBlocks(next).filter((block) =>
        previousBlocks.has(block.id) && latestBlocks.has(block.id)
        && previousBlocks.get(block.id) !== block.annotation
        && draftBlocks.has(block.id) && draftBlocks.get(block.id) !== previousBlocks.get(block.id),
      );
      const index = new Map(sources.flatMap((source) => source.highlights.map((highlight) => [highlight.id, source.id] as const)));
      // The write event can arrive before the invoke reply. The controller recognizes its own echo.
      if (latest !== previous) accept(latest);
      if (next !== latest) await window.maple.notes.write(path, next);
      for (const block of changed) {
        const sourceId = index.get(block.id);
        if (sourceId) await window.maple.highlights.update(sourceId, block.id, { annotation: block.annotation });
      }
    }, (value) => {
      if (!active) return;
      status = value;
      onDirtyChange?.(value !== 'saved');
    }, () => {
      onNotify?.('Could not save the note.', 'error');
    });

    const view = new EditorView({
      parent: node,
      state: EditorState.create({
        extensions: [
          keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { void controller.flush(); return true; } }]),
          basicSetup,
          markdown(),
          EditorView.lineWrapping,
          theme,
          noteExtensions,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || update.transactions.some((transaction) => transaction.annotation(remoteNote))) return;
            content = update.state.doc.toString();
            controller.edit(content);
          }),
        ],
      }),
    });
    editor = view;
    save = controller;
    untrack(() => onDirtyChange?.(false));
    void window.maple.notes.read(path).then((initial) => {
      if (!active) return;
      accept(initial);
      const update = externalUpdate;
      if (update?.path === path && update.nonce !== initialUpdate) {
        accept(update.content);
        consumedUpdate = update.nonce;
      }
      ready = true;
    }).catch(() => {
      if (active) error = 'Could not open the note.';
    });
    return () => {
      active = false;
      controller.close();
      view.destroy();
    };
  });

  $effect(() => {
    const view = editor;
    const available = sources;
    const id = linkedSource?.id;
    if (view) refreshNotes(view, { sources: available, linkedSourceId: id, jump: onJumpToHighlight, openPdf: onOpenSourcePdf });
  });

  $effect(() => {
    const update = externalUpdate;
    const view = editor;
    const controller = save;
    if (!ready || !view || !controller || update?.path !== notePath || update.nonce === consumedUpdate) return;
    consumedUpdate = update.nonce;
    untrack(() => applyContent(view, controller.accept(update.content.replace(/\r\n?/g, '\n'), mergeNote)));
  });

  function openExternal(url: string) {
    void window.maple.shell.openExternal(url).catch(() => onNotify?.('Could not open the link.', 'error'));
  }

  async function blockAction(id: string, action: string) {
    const source = sources.find((candidate) => candidate.highlights.some((highlight) => highlight.id === id));
    if (!source) return;
    try {
      if (action === 'unlink' && editor && save) {
        const block = highlightBlocks(content).find((candidate) => candidate.id === id);
        if (!block) return;
        const body = content.slice(block.bodyStart, block.bodyEnd).trimEnd();
        const next = content.slice(0, block.start) + body + content.slice(block.end);
        applyContent(editor, next);
        save.edit(next);
        await save.flush();
      } else if (action === 'delete') {
        if (save && !(await save.flush())) return;
        await window.maple.highlights.delete(source.id, id);
      } else {
        const color = colors.find((candidate) => candidate === action);
        if (color) {
          if (save && !(await save.flush())) return;
          await window.maple.highlights.update(source.id, id, { color });
        }
      }
    } catch {
      onNotify?.('Could not update the highlight.', 'error');
    }
  }

  function handleClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>('[data-maple], [data-source], [data-external], [data-action]');
    if (!target) return;
    event.preventDefault();
    if (target.dataset.maple) {
      const link = parseMapleLink(target.dataset.maple);
      if (link) onJumpToHighlight(link.sourceId, link.page, link.highlightId);
    } else if (target.dataset.source) onOpenSourcePdf(target.dataset.source);
    else if (target.dataset.action && target.dataset.block) void blockAction(target.dataset.block, target.dataset.action);
    else if (target instanceof HTMLAnchorElement) openExternal(target.href);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Delegates events from rendered Markdown buttons and links.) -->
<div role="region" aria-label="Markdown note editor" class="note-editor flex h-full min-h-0 min-w-0 flex-col bg-background" onclick={handleClick} onkeydown={(event) => {
  if (!event.defaultPrevented && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save?.flush(); }
}}>
  <div class="chrome flex h-8 shrink-0 items-center gap-2 border-b px-2 text-xs">
    {#if linkedSource}
      {@const source = linkedSource}
      <button type="button" class="flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" title={source.title} onclick={() => onOpenSourcePdf(source.id)}>
        <BookOpen class="shrink-0" size={12} />
        <span class="truncate">{[byline(source), source.title].filter(Boolean).join(' · ')}</span>
      </button>
    {/if}
    <div class="ml-auto flex shrink-0 items-center gap-1">
      <span class="pr-1 text-2xs text-muted-foreground" aria-live="polite">{ready ? status === 'saved' ? 'Saved' : status === 'error' ? 'Save failed' : 'Saving…' : ''}</span>
      {#each modes as choice (choice)}
        <button type="button" class="rounded-sm px-1.5 py-0.5 hover:bg-accent" aria-pressed={mode === choice} class:bg-accent={mode === choice} onclick={() => { mode = choice; if (choice !== 'Preview') editor?.requestMeasure(); }}>{choice}</button>
      {/each}
    </div>
  </div>
  <div class="relative flex min-h-0 flex-1">
    <div bind:this={host} class="min-w-0 flex-1" hidden={!ready || mode === 'Preview'}></div>
    {#if !ready}
      <div class="grid flex-1 place-content-center justify-items-center gap-2 p-4 text-xs text-muted-foreground" role="status">
        {error || 'Opening note…'}
        {#if error}<button type="button" class="rounded-sm border px-2 py-1 hover:bg-accent" onclick={() => { revision++; }}>Retry</button>{/if}
      </div>
    {:else if mode !== 'Edit'}
      <div class="min-w-0 flex-1 overflow-auto" class:border-l={mode === 'Split'}>
        <article class="note-prose mx-auto max-w-[72ch] px-[clamp(16px,6%,40px)] pt-8 pb-[40vh]">
          {@html html}
        </article>
      </div>
    {/if}
  </div>
</div>

<style>
  .note-prose { font: 15px/1.65 var(--maple-note-font, Georgia, serif); overflow-wrap: anywhere; }
  .note-prose :global(:is(p, ul, ol, pre, blockquote) + :is(p, ul, ol, pre, blockquote)) { margin-top: .75em; }
  .note-prose :global(ul) { list-style: disc; padding-left: 1.5em; }
  .note-prose :global(ol) { list-style: decimal; padding-left: 1.5em; }
  .note-prose :global(li::marker) { color: var(--muted-foreground); }
  .note-prose :global(hr) { margin: 1.5rem 0; border-color: var(--border); }
  .note-prose :global(input[type=checkbox]) { accent-color: var(--primary); }
  .note-prose :global(blockquote) { border-left: 2px solid var(--border); padding-left: 12px; color: var(--muted-foreground); }
  .note-prose :global(a) { color: var(--maple-link); text-decoration: underline; text-underline-offset: 3px; }
  .note-prose :global(:is(pre, code)) { background: var(--muted); border-radius: 4px; font: .85em/1.6 var(--font-mono, monospace); }
  .note-prose :global(code) { padding: 1px 4px; }
  .note-prose :global(pre) { padding: 12px; overflow: auto; }
  .note-prose :global(pre code) { padding: 0; font-size: inherit; }
  .note-editor :global(:is(.note-heading, .note-prose h1, .note-prose h2, .note-prose h3, .note-prose h4, .note-prose h5, .note-prose h6)) { font-family: var(--font-sans, sans-serif); font-weight: 600; letter-spacing: -.01em; }
  .note-editor :global(:is(.note-h1, .note-prose h1)) { font-size: 22px; line-height: 1.27; margin-top: 32px; margin-bottom: 12px; }
  .note-editor :global(:is(.note-h2, .note-prose h2)) { font-size: 18px; margin-top: 24px; margin-bottom: 8px; }
  .note-editor :global(:is(.note-h3, .note-prose h3)) { font-size: 15px; margin-top: 20px; margin-bottom: 6px; }
  .note-editor :global(:is(.note-heading, .note-prose h1):first-child) { margin-top: 0; }
  .note-editor :global(.hl-block) {
    --hl: var(--hl-amber);
    position: relative;
    padding-inline: 14px 12px;
    border-left: 3px solid var(--hl);
    background: color-mix(in oklab, var(--hl) var(--hl-tint-mix, 12%), var(--background));
  }
  .note-editor :global(.hl-block[data-color="maple"]) { --hl: var(--hl-maple); }
  .note-editor :global(.hl-block[data-color="sage"]) { --hl: var(--hl-sage); }
  .note-editor :global(.hl-block[data-color="slate"]) { --hl: var(--hl-slate); }
  .note-editor :global(.hl-block[data-orphan]) { --hl: var(--muted-foreground); border-left-style: dashed; background: var(--muted); }
  .note-editor :global(.cm-line.hl-block) { padding-inline: 14px 12px; }
  .note-editor :global(.cm-line.hl-marker) { color: var(--muted-foreground); font: 10px/1.6 var(--font-mono, monospace); }
  .note-editor :global(.cm-line.hl-comment) { font: 13px/1.55 var(--font-sans, sans-serif); }
  .note-prose :global(.hl-block) { margin: 12px 0; padding-block: 8px; border-radius: 0 6px 6px 0; }
  .note-prose :global(.hl-block blockquote) { border: 0; padding: 0; color: var(--foreground); }
  .note-prose :global(.hl-block blockquote ~ p) { font: 13px/1.55 var(--font-sans, sans-serif); }
  .note-editor :global(.page-link) {
    color: var(--maple-link);
    padding: 1px 3px;
    border-radius: 4px;
    font: 500 .8125em/1 var(--font-sans, sans-serif);
    font-variant-numeric: tabular-nums;
    text-decoration: underline dotted;
    text-underline-offset: 3px;
  }
  .note-editor :global(.page-link::after) { content: ' ↗'; opacity: .65; }
  .note-editor :global(.page-link:hover) { background: var(--accent); text-decoration-style: solid; }
  .note-editor :global(.note-orphan-label) { color: var(--muted-foreground); font: 11px var(--font-sans, sans-serif); }
  .note-editor :global(.note-citation) { color: var(--maple-link); font: 500 .9em var(--font-sans, sans-serif); }
  .note-editor :global(.note-citation-wrap) { position: relative; display: inline-block; }
  .note-editor :global(.note-hover-card),
  .note-prose :global(.note-citation-card) {
    display: grid;
    gap: 4px;
    width: min(320px, 65vw);
    padding: 12px;
    background: var(--popover);
    color: var(--popover-foreground);
    font: 13px/1.4 var(--font-sans, sans-serif);
  }
  .note-prose :global(.note-citation-card) {
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 3;
    visibility: hidden;
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: var(--maple-shadow-popover);
  }
  .note-prose :global(.note-citation-wrap:is(:hover, :focus-within) .note-citation-card) { visibility: visible; transition: visibility 0s 400ms; }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) span) { font-size: 12px; color: var(--muted-foreground); }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) button) { justify-self: start; border-radius: 4px; padding: 2px 6px; }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) button:hover) { background: var(--accent); }
  .note-editor :global(.note-block-actions) { position: absolute; top: 2px; right: 5px; font: 12px var(--font-sans, sans-serif); z-index: 2; }
  .note-editor :global(.note-block-actions summary) { list-style: none; cursor: pointer; padding: 2px 4px; opacity: 0; }
  .note-editor :global(.hl-block:hover .note-block-actions summary), .note-editor :global(.note-block-actions:is(:focus-within, [open]) summary) { opacity: 1; }
  .note-editor :global(.note-block-widget) { display: inline; }
  .note-editor :global(.note-block-actions div) { position: absolute; right: 0; display: grid; gap: 5px; width: 120px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--popover); box-shadow: var(--maple-shadow-popover); }
  .note-editor :global(.note-block-actions button) { text-align: left; }
  .note-editor :global(.note-block-actions span button) { width: 12px; height: 12px; margin-right: 5px; border-radius: 50%; }
</style>
