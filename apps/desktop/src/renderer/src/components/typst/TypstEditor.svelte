<script module lang="ts">
  let documentVersion = 0;
  const closingEditors = new Map<string, Promise<void>>();
</script>

<script lang="ts">
  import { formatShortcut } from '../../lib/platform';
  import { EditorState, Transaction } from '@codemirror/state';
  import { EditorView, keymap } from '@codemirror/view';
  import type { NoteSummary, SourceItem, TypstDiagnostic } from '@maple/shared';
  import { basicSetup } from 'codemirror';
  import { AtSign, Check, CircleX, Columns2, LoaderCircle, Quote, TriangleAlert } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import type { TypstDefinitionTarget } from '../../../../shared/ipc';
  import { lspChanges, lspPosition, typstLsp } from './typst-lsp';
  import { documentSave } from '../notes/document-save';
  import QuoteNoteInserter from './QuoteNoteInserter.svelte';
  import { citationContext, inCurrentFile, linePosition, rankSources, referenceAuthors, setTypstContext, typstExtensions } from './typst-language';

  interface Props {
    filePath: string;
    sources: SourceItem[];
    notes: NoteSummary[];
    diagnostics?: TypstDiagnostic[];
    openDiagnosticsNonce?: number;
    jumpToLine?: { line: number; column?: number; nonce: number } | null;
    onOpenPreview: (path: string) => void;
    onAddSource?: () => void;
    onDirtyChange?: (dirty: boolean) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }
  let { filePath, sources, notes, diagnostics = [], openDiagnosticsNonce, jumpToLine, onOpenPreview, onAddSource, onDirtyChange, onNotify }: Props = $props();
  const tool = 'flex h-6 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-xs hover:bg-accent';
  const theme = EditorView.theme({
    '&': { height: '100%', background: 'var(--background)', color: 'var(--foreground)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono, monospace)', fontSize: '13px', fontVariantLigatures: 'none', lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--primary)', paddingBlock: '8px 24vh' },
    '.cm-line': { paddingInline: '6px' },
    '.cm-gutters': { background: 'var(--background)', border: 0, color: 'var(--muted-foreground)' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth: '32px', paddingRight: '12px', fontSize: '11px', fontVariantNumeric: 'tabular-nums' },
    '.cm-activeLineGutter': { background: 'var(--maple-active-line)', color: 'var(--foreground)' },
    '.cm-activeLine': { background: 'var(--maple-active-line)' },
    '.cm-cursor': { borderLeft: '2px solid var(--primary)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { background: 'var(--maple-selection)' },
    '.cm-selectionMatch': { background: 'color-mix(in oklab, var(--primary) 12%, transparent)', borderRadius: '2px' },
    '.cm-searchMatch': { backgroundColor: 'color-mix(in oklab, var(--hl-amber) 35%, transparent)', borderRadius: '2px' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in oklab, var(--primary) 28%, transparent)' },
    '.cm-snippetField': { backgroundColor: 'var(--maple-selection)', borderRadius: '2px' },
    '&.cm-focused .cm-matchingBracket': { background: 'var(--accent)', borderRadius: '2px', outline: '1px solid var(--border)' },
    '.cm-tooltip': { border: '1px solid var(--border)', backgroundColor: 'var(--popover)', borderRadius: '6px', color: 'var(--popover-foreground)', boxShadow: 'var(--maple-shadow-popover)', font: '12px var(--font-sans)' },
    '.cm-tooltip.cm-tooltip-autocomplete': { padding: '4px', minWidth: '220px', maxWidth: '400px' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul': { maxHeight: '240px', fontFamily: 'var(--font-sans)' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 8px', borderRadius: '4px', fontSize: '12.5px', lineHeight: '1.35' },
    '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete ul li[aria-selected]': { background: 'var(--accent)', color: 'var(--accent-foreground)' },
    '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete-disabled ul li[aria-selected]': { background: 'var(--accent)', color: 'var(--muted-foreground)' },
    '.cm-completionMatchedText': { color: 'var(--maple-link)', fontWeight: '600', textDecoration: 'none' },
    '.cm-completionDetail': { marginLeft: 'auto', fontSize: '11px', fontStyle: 'normal', color: 'var(--muted-foreground)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '200px' },
    '.cm-tooltip.cm-completionInfo': { padding: '0', border: '1px solid var(--border)', backgroundColor: 'var(--popover)', color: 'var(--popover-foreground)', borderRadius: '6px', boxShadow: 'var(--maple-shadow-popover)' },
  });

  let root: HTMLDivElement;
  let host = $state<HTMLDivElement>();
  let menu = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  let format = $state.raw<(save: boolean) => Promise<void>>();
  let ready = $state(false);
  let error = $state(false);
  let revision = $state(0);
  let line = $state(1);
  let column = $state(1);
  let panel = $state(false);
  let diagnosticIndex = $state(-1);
  let checking = $derived(!ready || workbench.typstPreviewStatus[filePath]?.status === 'compiling');
  let errors = $derived(diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length);
  let warnings = $derived(diagnostics.length - errors);
  let cite = $state<ReturnType<typeof citationContext>>(null);
  let ranked = $derived(cite ? rankSources(sources, cite.query) : []);
  let selected = $state(0);
  let quote = $state<{ from: number; to: number; sourceId?: string }>();
  let quoteSource = $derived(sources.find((source) => source.id === quote?.sourceId));
  let anchor = $state({ x: 8, y: 28, above: false });

  function openPreview() {
    onOpenPreview(filePath);
  }

  $effect(() => {
    const path = filePath;
    const node = host;
    void revision;
    if (!node) return;
    ready = false;
    error = false;
    cite = null;
    quote = undefined;
    panel = false;
    line = 1;
    column = 1;
    const project = untrack(() => workbench.snapshot);
    const isCurrentProject = () => workbench.snapshot?.project.meta.id === project?.project.meta.id &&
      workbench.snapshot?.path === project?.path;
    const api = window.maple.typst;
    let active = true;
    let opened = false;
    let pending: Promise<boolean> = Promise.resolve(false);
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let formatting: Promise<void> | undefined;
    const controller = documentSave(
      async (content) => {
        if (!isCurrentProject()) throw new Error('The project has closed.');
        await api.write(path, content);
        if (await pending && isCurrentProject()) await api.lspSave(path, content).catch(console.error);
      },
      (status) => { if (active) onDirtyChange?.(status !== 'saved'); },
      () => { if (active) onNotify?.('Could not save the Typst file.', 'error'); },
    );
    async function flushCurrent() {
      let doc = view.state.doc;
      while (await controller.flush()) {
        if (!active || !isCurrentProject()) return false;
        if (doc === view.state.doc) return true;
        doc = view.state.doc;
      }
      return false;
    }

    const unregister = untrack(() => workbench.registerTypstSaver(path, flushCurrent));
    function queue(update: () => Promise<void>) {
      pending = pending.then(async () => {
        if (!isCurrentProject()) return false;
        await update();
        return true;
      }).catch((error) => { console.error(error); return false; });
    }

    function formatBuffer(save: boolean) {
      if (!active || !ready) return Promise.resolve();
      formatting ??= (async () => {
        const { state } = view;
        try {
          if (await pending && active && isCurrentProject() && view.state.doc === state.doc) {
            const edits = await api.lspFormat(path);
            if (active && isCurrentProject() && view.state.doc === state.doc && edits.length) {
              view.dispatch({ changes: lspChanges(state, edits), userEvent: 'input.format' });
            }
          }
        } catch {
          if (active) onNotify?.('Could not format the Typst file.', 'error');
        }
      })().finally(() => { formatting = undefined; });
      return formatting.then(async () => {
        if (save && active) await flushCurrent();
      });
    }

    function onDefinition(result: TypstDefinitionTarget) {
      if (!active || !isCurrentProject()) return;
      if (result.kind === 'typst' && result.path) {
        if (result.path === path) jump(result.line, result.column);
        else workbench.jumpToTypst(result.path, result.line, result.column);
      } else if (result.kind === 'bib') {
        const source = sources.find((entry) => entry.citekey === result.citekey);
        if (source) workbench.openTab({ kind: 'source', sourceId: source.id });
      }
    }
    const view = new EditorView({
      parent: node,
      state: EditorState.create({
        extensions: [
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => { void formatBuffer(true); return true; } },
            { key: 'Shift-Alt-f', preventDefault: true, run: () => { void formatBuffer(false); return true; } },
            { key: 'Mod-Shift-q', preventDefault: true, run: () => { openQuote(); return true; } },
            { key: 'Mod-Shift-v', preventDefault: true, run: () => { openPreview(); return true; } },
            { key: 'F8', run: () => cycle(1), shift: () => cycle(-1) },
            { key: 'ArrowDown', run: () => selectCitation(1) },
            { key: 'ArrowUp', run: () => selectCitation(-1) },
            { key: 'Enter', run: () => insertCitation() },
            { key: 'Tab', run: () => {
              const source = ranked[selected];
              if (!cite || !source) return false;
              openQuote(source);
              return true;
            } },
            { key: 'Escape', run: () => {
              if (cite) { cite = null; return true; }
              if (panel) { panel = false; return true; }
              return false;
            } },
          ]),
          basicSetup,
          EditorView.lineWrapping,
          theme,
          typstExtensions,
          typstLsp({ path, synced: async () => await pending && active && isCurrentProject(), onDefinition }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged && !update.selectionSet) return;
            const { state } = update;
            const { head } = state.selection.main;
            const cursorLine = state.doc.lineAt(head);
            line = cursorLine.number;
            column = Array.from(state.sliceDoc(cursorLine.from, head)).length + 1;
            if (update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'maple.load')) return;
            if (update.docChanged) {
              const content = state.doc.toString();
              controller.edit(content);
              queue(() => api.lspChange(path, content, ++documentVersion));
            }
            clearTimeout(scrollTimer);
            if (workbench.typstSyncScroll && workbench.hasTypstPreview &&
              !update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'maple.jump')) {
              scrollTimer = setTimeout(async () => {
                if (!(await pending) || !active || !isCurrentProject() ||
                  !workbench.typstSyncScroll || view.state.doc !== state.doc ||
                  view.state.selection.main.head !== head) return;
                void api.previewScroll(path, lspPosition(state, head)).catch(console.error);
              }, 60);
            }
            if (quote) return;
            const next = citationContext(state);
            if (next?.query !== cite?.query || next?.from !== cite?.from) selected = 0;
            cite = next;
            if (next) void tick().then(() => placeMenu(next.from));
          }),
        ],
      }),
    });
    editor = view;
    format = formatBuffer;
    untrack(() => onDirtyChange?.(false));
    const session = JSON.stringify([project?.project.meta.id, project?.path, path]);
    const previousClose = closingEditors.get(session);
    void (async () => {
      await previousClose;
      if (!active || !isCurrentProject()) return;
      const contents = await api.read(path);
      if (!active || !isCurrentProject()) return;
      const content = contents.replace(/\r\n?/g, '\n');
      controller.accept(content, (_base, _draft, incoming) => incoming);
      view.dispatch({
        changes: { from: 0, insert: content },
        annotations: [Transaction.addToHistory.of(false), Transaction.userEvent.of('maple.load')],
      });
      queue(async () => {
        if (!active || !isCurrentProject()) return;
        await api.lspOpen(path, content, ++documentVersion);
        opened = true;
      });
      ready = true;
    })().catch(() => { if (active) error = true; });
    return () => {
      active = false;
      clearTimeout(scrollTimer);
      unregister();
      if (isCurrentProject()) {
        const flushed = controller.flush();
        controller.close();
        const closing = flushed.then(async () => {
          await pending;
          if (opened && isCurrentProject()) await api.lspClose(path);
        }).catch(console.error);
        closingEditors.set(session, closing);
        void closing.then(() => {
          if (closingEditors.get(session) === closing) closingEditors.delete(session);
        });
      } else controller.close();
      view.destroy();
    };
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.dispatch({ effects: setTypstContext.of({
      file: filePath, diagnostics, keys: new Set(sources.map((source) => source.citekey)), addSource: onAddSource,
    }) });
  });

  $effect(() => {
    if (openDiagnosticsNonce !== undefined && editor) panel = true;
  });

  $effect(() => {
    const destination = jumpToLine;
    if (!ready || !editor || !destination) return;
    const view = editor;
    void tick().then(() => {
      if (editor === view) jump(destination.line, destination.column, false);
    });
  });

  $effect(() => {
    void diagnostics;
    diagnosticIndex = -1;
  });

  let seenFormat: number | undefined;
  let seenSave: number | undefined;
  $effect(() => {
    const formatNonce = workbench.typstFormatNonce[filePath];
    const saveNonce = workbench.typstSaveNonce[filePath];
    if (!ready || !format) return;
    if (saveNonce !== undefined && saveNonce !== seenSave) {
      seenSave = saveNonce;
      void untrack(() => format?.(true));
    }
    if (formatNonce !== undefined && formatNonce !== seenFormat) {
      seenFormat = formatNonce;
      void untrack(() => format?.(false));
    }
  });

  function placeMenu(pos: number) {
    const view = editor;
    if (!view || !root) return;
    const bounds = root.getBoundingClientRect();
    const caret = view.coordsAtPos(pos);
    if (!caret) {
      anchor = { x: 8, y: 30, above: false };
      return;
    }
    const above = bounds.bottom - caret.bottom < Math.min(290, bounds.height * 0.55) && caret.top - bounds.top > bounds.bottom - caret.bottom;
    const width = Math.min(quote ? 420 : 360, bounds.width - 12);
    anchor = {
      x: Math.max(6, Math.min(caret.left - bounds.left, bounds.width - width - 6)),
      y: above ? bounds.bottom - caret.top + 4 : caret.bottom - bounds.top + 4,
      above,
    };
  }

  function openQuote(source?: SourceItem) {
    if (!editor || !ready) return;
    const selection = editor.state.selection.main;
    quote = source && cite
      ? { from: cite.quoteFrom, to: cite.quoteTo, sourceId: source.id }
      : { from: selection.from, to: selection.to };
    cite = null;
    placeMenu(quote.from);
  }

  function selectCitation(direction: number) {
    if (!cite || !ranked.length) return false;
    selected = (selected + direction + ranked.length) % ranked.length;
    void tick().then(() => menu?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' }));
    return true;
  }

  function insert(from: number, to: number, text: string) {
    if (!editor) return;
    editor.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: 'input.complete', scrollIntoView: true });
    cite = null;
    editor.focus();
  }

  function insertCitation(source = ranked[selected]) {
    if (!source || !cite || !editor) return false;
    const { from, to, label } = cite;
    const suffix = editor.state.sliceDoc(to, Math.min(to + 2, editor.state.doc.length));
    if (label) {
      const hasLabelEnd = suffix.startsWith('>');
      const hasCallEnd = suffix.startsWith('>)') || suffix.startsWith(')');
      insert(from, to + (hasLabelEnd ? 1 : 0), `<${source.citekey}>${hasCallEnd ? '' : ')'}`);
    } else insert(from, to, `@${source.citekey}`);
    return true;
  }

  function startCitation() {
    if (!editor || !ready) return;
    const { from, to } = editor.state.selection.main;
    const previous = editor.state.sliceDoc(Math.max(0, from - 1), from);
    const marker = /[\p{L}\p{N}_@\\]/u.test(previous) ? ' @' : '@';
    editor.focus();
    editor.dispatch({ changes: { from, to, insert: marker }, selection: { anchor: from + marker.length }, userEvent: 'input.type', scrollIntoView: true });
  }

  function closeQuote(focus = true) {
    quote = undefined;
    if (focus) editor?.focus();
  }

  function insertQuote(content: string) {
    if (!quote) return;
    const { from, to } = quote;
    closeQuote(false);
    insert(from, to, content);
  }

  function jump(row: number, col?: number, echo = true) {
    if (!editor) return;
    const position = linePosition(editor.state, row, col);
    editor.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: 'center' }),
      annotations: echo ? undefined : Transaction.userEvent.of('maple.jump'),
    });
    cite = null;
    editor.focus();
  }

  function openDiagnostic(diagnostic: TypstDiagnostic, index: number) {
    if (!diagnostic.line) return;
    diagnosticIndex = index;
    if (inCurrentFile(diagnostic, filePath)) jump(diagnostic.line, diagnostic.column);
    else if (diagnostic.file?.endsWith('.typ')) {
      const file = workbench.snapshot?.typstFiles.find(({ path }) => inCurrentFile(diagnostic, path));
      if (file) workbench.jumpToTypst(file.path, diagnostic.line, diagnostic.column);
    }
  }

  function cycle(direction: number) {
    const entries = diagnostics.flatMap((diagnostic, index) =>
      diagnostic.line ? [{ diagnostic, index }] : [],
    );
    if (!entries.length) return false;
    const current = entries.findIndex(({ index }) => index === diagnosticIndex);
    const next = entries[current < 0 ? (direction < 0 ? entries.length - 1 : 0) : (current + direction + entries.length) % entries.length];
    panel = true;
    openDiagnostic(next.diagnostic, next.index);
    return true;
  }

  function dismissOutside(event: PointerEvent) {
    if (!(event.target instanceof Node) || !root || menu?.contains(event.target)) return;
    if (quote) closeQuote(false);
    if (!host?.contains(event.target)) cite = null;
  }

  function paneKeys(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && panel) panel = false;
    if (event.key === 'F8' && cycle(event.shiftKey ? -1 : 1)) event.preventDefault();
    if (event.shiftKey && event.altKey && event.code === 'KeyF') {
      event.preventDefault();
      void format?.(false);
      return;
    }
    if (!event.ctrlKey && !event.metaKey) return;
    if (event.key.toLowerCase() === 's' && !event.shiftKey) { event.preventDefault(); void format?.(true); }
    else if (event.shiftKey && event.key.toLowerCase() === 'v') { event.preventDefault(); openPreview(); }
    else if (event.shiftKey && event.key.toLowerCase() === 'q') { event.preventDefault(); openQuote(); }
  }
</script>

<svelte:window onpointerdown={dismissOutside} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="typst-editor relative flex h-full min-h-0 min-w-0 flex-col bg-background" bind:this={root} onkeydown={paneKeys}>
  <div class="chrome flex h-8 shrink-0 items-center gap-1 border-b px-1.5">
    <button type="button" class={tool} title={`Insert quote or note (${formatShortcut('Shift', 'Q')})`} disabled={!ready} onclick={() => openQuote()}><Quote size={14} /><span>Insert quote / note</span></button>
    <button type="button" class={tool} title="Insert citation" aria-label="Insert citation" disabled={!ready} onclick={startCitation}><AtSign size={14} /><span class="hidden sm:inline">Citation</span></button>
    <button type="button" class="{tool} ml-auto" title={`Open preview (${formatShortcut('Shift', 'V')})`} onclick={openPreview}><Columns2 size={14} />Preview</button>
  </div>

  <div bind:this={host} class="min-h-0 flex-1" hidden={!ready}></div>
  {#if !ready}
    <div class="grid flex-1 place-content-center justify-items-center gap-2 text-xs text-muted-foreground" role="status">
      {error ? 'Could not open the Typst file.' : 'Opening Typst file…'}
      {#if error}<button type="button" class="rounded-sm border px-2 py-1 hover:bg-accent" onclick={() => { revision++; }}>Retry</button>{/if}
    </div>
  {/if}

  {#if panel}
    <div class="h-[min(40%,240px)] shrink-0 overflow-auto border-t p-1" aria-label="Diagnostics" transition:slide={{ duration: 200 }}>
      {#each diagnostics as diagnostic, index}
        <button type="button" title={[diagnostic.message, diagnostic.hint].filter(Boolean).join('\n')} aria-current={diagnosticIndex === index ? 'true' : undefined} class="flex h-6 w-full items-center gap-2 rounded-sm px-2 text-left text-xs hover:bg-accent/60" class:bg-accent={diagnosticIndex === index} onclick={() => openDiagnostic(diagnostic, index)}>
          {#if diagnostic.severity === 'error'}<CircleX size={12} class="shrink-0 text-destructive" />{:else}<TriangleAlert size={12} class="shrink-0 text-maple-warning" />{/if}
          <span class="min-w-0 flex-1 truncate">{diagnostic.message}</span>
          {#if diagnostic.line}<span class="max-w-[42%] truncate font-mono text-2xs text-muted-foreground">{diagnostic.file ?? filePath}:{diagnostic.line}:{diagnostic.column ?? 1}</span>{/if}
        </button>
      {:else}
        <p class="px-2 py-1 text-xs text-muted-foreground">No diagnostics.</p>
      {/each}
    </div>
  {/if}

  <div class="chrome flex h-6 shrink-0 items-center justify-between border-t px-2 text-2xs tabular-nums text-muted-foreground">
    {#if checking && !errors && !warnings}
      <span class="flex items-center gap-1.5" role="status"><LoaderCircle size={12} class="animate-spin motion-reduce:animate-none" />Checking…</span>
    {:else if errors || warnings}
      <button type="button" class="flex h-5 items-center gap-2 rounded-sm px-1 hover:bg-accent" aria-expanded={panel} title="Toggle diagnostics (F8 to jump)" onclick={() => { panel = !panel; }}>
        {#if errors}<span class="flex items-center gap-1" aria-label={`${errors} errors`}><CircleX size={12} class="text-destructive" />{errors}</span>{/if}
        {#if warnings}<span class="flex items-center gap-1" aria-label={`${warnings} warnings`}><TriangleAlert size={12} class="text-maple-warning" />{warnings}</span>{/if}
      </button>
    {:else}
      <span class="flex items-center gap-1.5"><Check size={12} class="text-maple-success" />Ready</span>
    {/if}
    <span>Ln {line}, Col {column}</span>
  </div>

  {#if cite || quote}
    <div
      class="absolute z-20"
      style:width={quote ? 'min(420px, calc(100% - 12px))' : 'min(360px, calc(100% - 12px))'}
      style:left="{anchor.x}px"
      style:top={anchor.above ? undefined : `${anchor.y}px`}
      style:bottom={anchor.above ? `${anchor.y}px` : undefined}
      bind:this={menu}
    >
      {#if quote}
        <QuoteNoteInserter {sources} {notes} source={quoteSource} onInsert={insertQuote} onClose={() => closeQuote()} />
      {:else}
        <div class="rounded-md border bg-popover p-1 shadow-popover">
          <div class="max-h-[min(252px,35vh)] overflow-auto" aria-label="Citations">
            {#each ranked as source, index (source.id)}
              <button type="button" title={source.title} class="flex h-9 w-full flex-col justify-center rounded-sm px-2 text-left hover:bg-accent" class:bg-accent={selected === index} data-selected={selected === index ? '' : undefined} onmousedown={(event) => event.preventDefault()} onpointerenter={() => { selected = index; }} onclick={() => insertCitation(source)}>
                <span class="w-full truncate text-sm">{source.title}</span>
                <span class="w-full truncate text-2xs text-muted-foreground"><span class="font-mono text-maple-link">@{source.citekey}</span>{referenceAuthors(source) ? ' · ' + referenceAuthors(source) : ''}{source.year ? ' · ' + source.year : ''}</span>
              </button>
            {:else}
              <p class="px-2 py-1 text-xs text-muted-foreground">No matching sources.</p>
              {#if onAddSource}<button type="button" class="{tool} mx-1" onclick={() => { cite = null; onAddSource?.(); }}>Add source…</button>{/if}
            {/each}
          </div>
          <div class="-mx-1 -mb-1 mt-1 flex h-6 items-center border-t px-2 text-2xs text-muted-foreground">↵ cite · ⇥ quote or note · esc</div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .typst-editor :global(.typst-syn-keyword) { color: var(--syn-keyword); }
  .typst-editor :global(.typst-syn-function) { color: var(--syn-function); }
  .typst-editor :global(.typst-syn-string) { color: var(--syn-string); }
  .typst-editor :global(.typst-syn-number) { color: var(--syn-number); }
  .typst-editor :global(.typst-syn-math) { color: var(--syn-math); }
  .typst-editor :global(.typst-syn-ref) { color: var(--syn-ref); }
  .typst-editor :global(.typst-syn-comment) { color: var(--syn-comment); font-style: italic; }
  .typst-editor :global(.typst-syn-punct) { color: var(--syn-punct); }
  .typst-editor :global(.typst-syn-heading) { font-weight: 600; }
  .typst-editor :global(.typst-syn-strong) { font-weight: 700; }
  .typst-editor :global(.typst-syn-emphasis) { font-style: italic; }
  .typst-editor :global(.typst-diagnostic-error) { text-decoration: underline wavy var(--destructive); text-underline-offset: 3px; }
  .typst-editor :global(.typst-diagnostic-warning) { text-decoration: underline wavy var(--maple-warning); text-underline-offset: 3px; }
  .typst-editor :global(.typst-lsp-tooltip) { max-width: min(420px, 80vw); max-height: 280px; overflow: auto; padding: 6px 8px; font: 12px/1.5 var(--font-sans, sans-serif); overflow-wrap: anywhere; }
  .typst-editor :global(.typst-lsp-tooltip pre) { margin-block: 3px; padding: 4px; background: var(--accent); white-space: pre-wrap; }
  .typst-editor :global(.typst-lsp-tooltip code), .typst-editor :global(.typst-signature) { font-family: var(--font-mono, monospace); }
  .typst-editor :global(.typst-signature strong) { background: var(--accent); color: var(--maple-link); }
  .typst-editor :global(.typst-reference-tooltip) { display: flex; align-items: center; gap: 8px; font: 12px var(--font-sans, sans-serif); }
  .typst-editor :global(.typst-reference-tooltip button) { padding: 2px 4px; color: var(--maple-link); border-radius: 4px; }
  .typst-editor :global(.typst-reference-tooltip button:hover) { background: var(--accent); }
</style>
