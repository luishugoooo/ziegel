<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    attachmentMenuLabel,
    formatAuthorName,
    type SourceHighlight,
    type SourceItem,
  } from '@ziegel/shared';
  import {
    ArrowLeft,
    BookOpen,
    BookPlus,
    ChevronLeft,
    CloudDownload,
    FilePlus2,
    FolderPlus,
    Info,
    NotebookText,
    PanelLeft,
    PenTool,
    Pin,
    PinOff,
    Plus,
  } from 'lucide-svelte';
  import { device } from './bridge';
  import { collectionTree, type Pin as PinKey, type Workspace, pdfFiles } from './workspace';
  import NameDialog from './NameDialog.svelte';
  import Tool from './Tool.svelte';
  import Canvas from './Canvas.svelte';
  import Note from './Note.svelte';
  import type { Jump } from './Reader.svelte';
  import Reader from './Reader.svelte';
  import Annotation from './Annotation.svelte';
  import SourceNote from './SourceNote.svelte';
  import Metadata from './Metadata.svelte';
  const compact = () => window.innerWidth < 900 || window.innerWidth < window.innerHeight;

  let {
    workspace: p,
    exit,
  }: {
    workspace: Workspace;
    exit: () => void;
  } = $props();
  let sourceId = $state.raw('');
  let note = $state.raw('');
  let jump = $state.raw<Jump>();
  let library = $state.raw(true);
  let canvasSupported = $state.raw(false);
  onMount(() => {
    void device.canvasSupported().then((supported) => (canvasSupported = supported)).catch(() => {});
  });
  let notes = $state.raw(false);
  let filter = $state.raw('');
  let collection = $state.raw('');
  let dialog = $state.raw('');
  let annotation = $state.raw<{
    mark: SourceHighlight;
    deleting?: boolean;
  }>();
  const confirmDelete = (mark: SourceHighlight) => (annotation = { mark, deleting: true });
  let split = $state.raw(40);
  let reveal = $state.raw<{ id: string }>();
  let container = $state.raw<HTMLDivElement | null>(null);
  const needsCatalog = $derived(
    Boolean(
      (library && notes) ||
        annotation ||
        (note && !$p.isCanvas(note) && $p.noteText(note)?.includes('[[')),
    ),
  );
  $effect(() => {
    if (needsCatalog) void p.prepareCatalog();
  });
  const data = $derived($p.projection?.workspace);
  let fileHash = $state.raw<string>();
  const source = $derived(data?.sources.find((s) => s.id === sourceId));
  const files = $derived(source ? pdfFiles(source) : []);
  const activeFile = $derived(files.find((file) => file.sha256 === fileHash) ?? files[0]);
  const open = (s: SourceItem, j?: Jump, hash?: string, fromNote = false) => {
    const file = pdfFiles(s).find((file) => !hash || file.sha256 === hash);
    if (!file) {
      $p.fail('This PDF is unavailable.');
      return;
    }
    const changed = s.id !== sourceId;
    sourceId = s.id;
    fileHash = file.sha256;
    jump = j;
    library = false;
    if (compact() || (!fromNote && !j && changed)) note = '';
  };
  const openFromNote = (s: SourceItem, j?: Jump, hash?: string) => open(s, j, hash, true);
  const show = (id: string, highlight?: string) => {
    reveal = highlight ? { id: highlight } : undefined;
    note = id;
    library = false;
  };
  async function leaveWorkspace() {
    if (note && p.isCanvas(note)) {
      note = '';
      await tick();
    }
    try { await p.drainCanvasSessions(); exit(); } catch (error) { p.fail(error); }
  }
  function back() {
    if (annotation) annotation = undefined;
    else if (dialog) dialog = '';
    else if (note) {
      note = '';
      if (!source) library = true;
    } else if (source) {
      sourceId = '';
      jump = undefined;
      library = true;
    } else void leaveWorkspace();
  }
  onMount(() => {
    const key = (e: KeyboardEvent) => {
      if (dialog || annotation || e.defaultPrevented) return;
      if (e.key === 'Escape') back();
      if (e.key === 'n' && (e.ctrlKey || e.metaKey) && source && $p.writable) {
        e.preventDefault();
        dialog = 'from-source';
      }
    };
    window.addEventListener('keydown', key);
    window.addEventListener('ziegel-back', back);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('ziegel-back', back);
    };
  });
  const status = $derived(
    $p.saving
      ? 'Saving…'
      : !$p.session
        ? 'On this device'
        : $p.role === 'viewer'
          ? 'Read only'
          : $p.state.status === 'ready'
            ? $p.storage.pending.size
              ? 'Syncing…'
              : 'Synced'
            : $p.state.status === 'backoff'
              ? 'Offline'
              : $p.state.status,
  );
  const term = $derived(filter.trim().toLowerCase());
  const ids = $derived(data && collection ? collectionTree(data, collection) : null);
  const recent = (s: SourceItem) =>
    Math.max(0, ...pdfFiles(s).map((file) => $p.positions[file.sha256]?.at ?? 0));
  const sources = $derived(
    data?.sources
      .filter(
        (s) =>
          (!ids || s.collectionIds.some((c) => ids.has(c))) &&
          [s.title, s.year, s.citekey, ...s.authors.map(formatAuthorName), ...s.tags]
            .join(' ')
            .toLowerCase()
            .includes(term),
      )
      .sort((a, b) => recent(b) - recent(a) || a.title.localeCompare(b.title)),
  );
  const wide = $derived(!!activeFile || !!note);
</script>

{#snippet pin(key: PinKey)}
  {#if $p.session}{const active = $derived($p.pins.includes(key))}
    <Tool
      icon={active ? PinOff : Pin}
      {active}
      label={active ? 'Unpin' : 'Keep offline'}
      onclick={() => $p.togglePin(key)}
    />
  {/if}
{/snippet}
<main class="workspace">
  {#if $p.writeError || $p.error || $p.pinError || 'reason' in $p.state}
    <button
      type="button"
      class="error"
      onclick={() => {
        if ($p.writeError) $p.retry();
        else if ($p.error) $p.fail('');
        else if ($p.pinError) void $p.fetchPins();
        else $p.fail('');
      }}
    >
      {$p.writeError || $p.error || $p.pinError || ('reason' in $p.state && $p.state.reason)}
    </button>
  {/if}
  {#if library || !wide}
    <aside class={wide ? 'side' : ''}>
      <header>
        <Tool label="Workspaces" icon={ChevronLeft} onclick={leaveWorkspace} />
        <strong>{$p.ref.name}</strong>
        {@render pin('all')}
        {#if wide}
          <Tool label="Hide library" icon={PanelLeft} onclick={() => (library = false)} />
        {/if}
      </header>
      <div class="library">
        <div class="row tabs">
          <button type="button" aria-pressed={!notes} onclick={() => (notes = false)}> Library </button>
          <button type="button" aria-pressed={notes} onclick={() => (notes = true)}> Notes </button>
          {#if $p.writable && data}
            {#if notes}
              {#if canvasSupported}
                <Tool label="New canvas" icon={PenTool} onclick={() => (dialog = 'canvas')} />
              {/if}
            {:else}
              <Tool label="New collection" icon={FolderPlus} onclick={() => (dialog = 'collection')} />
            {/if}
            <Tool
              label={notes ? 'New note' : 'Import PDF'}
              icon={notes ? Plus : FilePlus2}
              onclick={async () => {
                if (notes) {
                  dialog = 'note';
                  return;
                }
                const file = await device.pick();
                if (file) {
                  const id = $p.importPdf(file, collection);
                  sourceId = id;
                  fileHash = file.hash;
                  note = '';
                  jump = undefined;
                  library = false;
                }
              }}
            />
          {/if}
        </div>
        <input
          type="search"
          placeholder={notes ? 'Find a note' : 'Find a source'}
          aria-label="Search library"
          value={filter}
          oninput={(e) => (filter = e.currentTarget.value)}
        />
        {#if !notes && !!data?.collections.length}
          <div class="row">
            <select
              aria-label="Collection"
              value={collection}
              onchange={(e) => (collection = e.currentTarget.value)}
            >
              <option value="">All collections</option>
              {#each data.collections as c (c.id)}
                <option value={c.id}>
                  {c.name}
                </option>
              {/each}
            </select>
            {#if collection}{@render pin(`collection:${collection}`)}
            {/if}
          </div>
        {/if}
        {#if !data}
          <p>Waiting for workspace data…</p>
        {:else}
          {#if notes}
            {#if !$p.allNoteEntries.length}
              <p>No notes yet</p>
            {/if}
            {#each $p.allNoteEntries as e (e.docId)}
              {const isCanvas = $derived(e.kind === 'canvas')}
              {const searchable = $derived(
                isCanvas ? $p.canvasTitle(e) : ($p.noteText(e.docId) ?? e.name),
              )}
              {#if searchable.toLowerCase().includes(term)}
                <button
                  type="button"
                  class="entry"
                  onclick={() => {
                    show(e.docId);
                    if (compact()) sourceId = '';
                  }}
                >
                  {#if isCanvas}
                    <PenTool size={18} />
                  {:else}
                    <NotebookText size={18} />
                  {/if}
                  {$p.entryTitle(e)}
                </button>
              {/if}
            {/each}
          {:else}
            {#if !sources?.length}
              <p>
                {#if data.sources.length}{'No matching sources'}
                {:else}{'Import a PDF to start reading.'}
                {/if}
              </p>
            {/if}
            {#each sources as s (s.id)}
              <div class="row source">
                <button
                  type="button"
                  class="entry"
                  aria-pressed={sourceId === s.id}
                  onclick={() => open(s)}
                >
                  <BookOpen size={18} />
                  <span>
                    {s.title}
                    <small>
                      {[
                        s.authors.map(formatAuthorName).join(', '),
                        s.year,
                        !pdfFiles(s).length ? 'No PDF' : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </span>
                </button>
                {#if pdfFiles(s).length > 0}{@render pin(`source:${s.id}`)}
                {/if}
                <Tool
                  icon={Info}
                  label={`Details for ${s.title}`}
                  onclick={() => (dialog = `source:${s.id}`)}
                />
              </div>
            {/each}
          {/if}
        {/if}
      </div>
      <footer>
        {#if $p.downloading}
          <CloudDownload size={16} /> Downloading PDFs…
        {:else}{status}
        {/if}
      </footer>
    </aside>
  {/if}
  {#if wide}
    <div class={`panes${note ? ' with-note' : ''}`} bind:this={container}>
      {#if source && activeFile}
        <div class="document">
          <header>
            <Tool
              label="Back to library"
              icon={ArrowLeft}
              onclick={() => {
                sourceId = '';
                note = '';
                library = true;
              }}
            />
            <Tool label="Toggle library" icon={PanelLeft} onclick={() => (library = !library)} />
            {#if files.length > 1}
              <select
                aria-label="PDF attachment"
                value={activeFile.sha256}
                onchange={(event) => {
                  fileHash = event.currentTarget.value;
                  jump = undefined;
                }}
              >
                {#each files as file (file.sha256)}
                  <option value={file.sha256}>
                    {attachmentMenuLabel(source, file)}
                  </option>
                {/each}
              </select>
            {:else}
              <strong>{source.title}</strong>
            {/if}
            {#if $p.session && status !== 'Synced'}
              <small>{status}</small>
            {/if}
            {#if $p.writable}
              <Tool
                icon={BookPlus}
                label="Create note from source"
                onclick={() => (dialog = 'from-source')}
              />
            {/if}
          </header>
          {#key source.id + activeFile.sha256}
            <Reader
              {source}
              attachment={activeFile}
              workspace={p}
              {jump}
              annotate={(mark) => (annotation = { mark })}
            />
          {/key}
        </div>
      {/if}
      {#if activeFile && note}
        <button
          type="button"
          aria-label="Resize note"
          class="divider"
          onpointerdown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onpointermove={(e) => {
            const rect = container?.getBoundingClientRect();
            if (e.currentTarget.hasPointerCapture(e.pointerId) && rect)
              split = Math.min(60, Math.max(30, ((rect.right - e.clientX) / rect.width) * 100));
          }}
          onkeydown={(e) => {
            if (e.key === 'ArrowRight') split = Math.max(30, split - 5);
            if (e.key === 'ArrowLeft') split = Math.min(60, split + 5);
          }}
        ></button>
      {/if}
      {#if note}
        <div class="notepane" style:--split={activeFile ? split + '%' : '100%'}>
          {#key note}
            {#if $p.isCanvas(note)}
              <Canvas
                id={note}
                workspace={p}
                {canvasSupported}
                suspended={Boolean(dialog || annotation || library)}
                open={openFromNote}
                close={() => {
                  note = '';
                  if (!source) library = true;
                }}
              />
            {:else}
              <Note
                {reveal}
                id={note}
                workspace={p}
                {confirmDelete}
                open={openFromNote}
                {show}
                close={() => {
                  note = '';
                  if (!source) library = true;
                }}
              />
            {/if}
          {/key}
        </div>
      {/if}
    </div>
  {/if}
  {#if dialog === 'from-source' && source}
    <SourceNote {source} workspace={p} close={() => (dialog = '')} {show} />
  {/if}
  {#if dialog === 'collection'}
    <NameDialog
      title="New collection"
      close={() => (dialog = '')}
      save={(name) => (collection = $p.collection(name))}
    />
  {/if}
  {#if dialog === 'note'}
    <NameDialog
      title="New note"
      close={() => (dialog = '')}
      save={(name) => {
        show($p.createNote(name));
      }}
    />
  {/if}
  {#if dialog === 'canvas'}
    <NameDialog
      title="New canvas"
      close={() => (dialog = '')}
      save={(name) => {
        show($p.createCanvas(name));
      }}
    />
  {/if}
  {#if dialog.startsWith('source:')}
    {#each data?.sources.filter((s) => s.id === dialog.slice(7)) as s (s.id)}
      <Metadata workspace={p} source={s} close={() => (dialog = '')} />
    {/each}
  {/if}
  {#if annotation}
    <Annotation
      {canvasSupported}
      h={annotation.mark}
      confirmDelete={annotation.deleting}
      workspace={p}
      close={() => (annotation = undefined)}
      show={(id) => show(id, annotation!.mark.id)}
    />
  {/if}
</main>
