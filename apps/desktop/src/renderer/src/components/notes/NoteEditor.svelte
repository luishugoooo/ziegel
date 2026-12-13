<script lang="ts">
  import { copyHighlight } from '../../lib/copy-highlight';
  import { formatShortcut, savedEditorSelection, trackEditorPosition } from '@ziegel/editor/core';
  import { projectViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { attachmentView, scanHighlightEmbeds, sourceAttachments, type SourceItem } from '@ziegel/shared';
  import { AtSign, Highlighter, History, NotebookText } from 'lucide-svelte';
  import 'katex/dist/katex.min.css';
  import { tick, untrack } from 'svelte';
  import { openSearchPanel } from '@codemirror/search';
  import { Compartment, Transaction } from '@codemirror/state';
  import { EditorView, keymap } from '@codemirror/view';
  import { renderNoteMath } from '@ziegel/editor/katex';
  import { collabRemoteAnnotation, editorChange } from '@ziegel/editor/loro';
  import { mountCollabMirror } from '../../lib/codemirror/collab-session';
  import { imageAsPng, imageInput, relativeDocumentPath } from '../../lib/image-input';
  import {
    buildAcademicAllowlist,
    setWritingContext,
    writingExtensions,
  } from '@ziegel/editor/writing';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { isReadOnly } from '../../lib/stores/sync.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { typstBasename, typstImageMimeType } from '../../lib/typst-tree';
  import { documentSave, mergeDocumentText } from '../../lib/document-save';
  import CitationMenu from '../citations/CitationMenu.svelte';
  import CiteFromNote from '../citations/CiteFromNote.svelte';
  import {
    applyMarkdownCitationChoice,
    beginCitation,
    type CitationForm,
    computePopoverAnchor,
    insertCitationText,
    mapCitationRange,
    type MarkdownCitationContext,
    markdownCitationContext,
    rankSources,
    syncCitationAria,
  } from '@ziegel/editor/citations';
  import {
    canInsertNoteImage,
    createMarkdownEditor,
    createNoteImageLoader,
    emptyBlock,
    insertHighlight,
    insertSimpleTable,
    type NotePageLabels,
    refreshNotes,
    remoteNote,
    sourcePageLabel,
  } from '@ziegel/editor/markdown';

  interface Props {
    notePath: string;
    sources: SourceItem[];
    citationSources?: SourceItem[];
    instanceId: string;
    onJumpToHighlight: (
      sourceId: string,
      page: number | undefined,
      highlightId?: string,
      inCurrentPane?: boolean, attachmentSha256?:string,
    ) => void;
    onOpenSourceReader: (sourceId: string, inCurrentPane?: boolean) => void;
    onAddSource?: () => void;
    onDirtyChange?: (dirty: boolean) => void;
    onOpenHistory?: (path: string) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let {
    notePath,
    sources,
    citationSources,
    instanceId,
    onJumpToHighlight,
    onOpenSourceReader,
    onAddSource,
    onDirtyChange,
    onOpenHistory,
    onNotify,
  }: Props = $props();

  type Mode = 'Edit' | 'Source';
  const tool = 'flex h-6 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-xs hover:bg-accent';
  const modeShortcut = formatShortcut('Shift', 'E');
  const modes: { value: Mode; label: string; title: string }[] = [
    { value: 'Edit', label: 'Edit', title: `Live preview (${modeShortcut})` },
    { value: 'Source', label: 'Source', title: `Raw Markdown source (${modeShortcut})` },
  ];

  let root: HTMLDivElement;
  let mode = $state<Mode>('Edit');
  let host = $state<HTMLDivElement>();
  let menu = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  let cite = $state<MarkdownCitationContext | null>(null);
  let searchableSources = $derived(citationSources ?? sources);
  let ranked = $derived(
    cite ? rankSources(searchableSources, cite.query).slice(0, 50) : [],
  );
  let selected = $state(0);
  let citeFromNote = $state<{
    from: number;
    to: number;
    sourceId?: string;
    inGroup?: boolean;
  }>();
  let noteSource = $derived(
    citeFromNote?.sourceId
      ? (workbench.project.sourcesById.get(citeFromNote.sourceId) ??
        sources.find((source) => source.id === citeFromNote?.sourceId))
      : undefined,
  );
  let anchor = $state({ x: 8, y: 28, above: false });

  export function openFind() {
    return ready && editor ? openSearchPanel(editor) : false;
  }

  export function insertTable() {
    return ready && editor ? insertSimpleTable(editor) : false;
  }
  let save = $state.raw<ReturnType<typeof documentSave>>();
  let collabSession = $state.raw<ReturnType<typeof mountCollabMirror>>();
  let status = $state<'saved' | 'pending' | 'saving' | 'error'>('saved');
  let ready = $state(false);
  let error = $state('');
  let revision = $state(0);
  let rebindPath: ((path: string) => void) | undefined;

  let annotationBacklinks = $derived(workbench.project.annotationBacklinks.get(notePath) ?? []);
  let backlinks = $derived(workbench.project.noteLinks.backlinks.get(notePath) ?? []);

  let preferEmbed = $derived(citeFromNote && editor && emptyBlock(editor.state, citeFromNote.from, citeFromNote.to));

  function embedFromNote(id: string) {
    if (!editor || !citeFromNote) return;
    const range = citeFromNote;
    closeCiteFromNote(false);
    insertHighlight(editor, id, range);
  }

  function embedBacklink(id: string) {
    if (!editor) return;
    const { doc, selection } = editor.state;
    const head = selection.main.head;
    // A freshly opened note starts at the title. Keep its heading first.
    const pos = head === 0 && doc.line(1).text.startsWith('# ') ? doc.length : head;
    insertHighlight(editor, id, { from: pos, to: pos });
  }

  function samePageLabelList(
    a: readonly string[] | null | undefined,
    b: readonly string[] | null | undefined,
  ) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  const pageLabelCache: { current: NotePageLabels } = { current: new Map() };

  let pageLabels = $derived.by((): NotePageLabels => {
    const labels = new Map<string, readonly string[] | null>();
    for (const source of sources) for (const file of sourceAttachments(source)) {
      if (file.kind !== 'pdf') continue;
      const sha = file.sha256;
      const embedded = workbench.semantic.pageLabels(attachmentView(source,sha));
      if (embedded) labels.set(sha, embedded);
    }
    const previous = pageLabelCache.current;
    if (
      labels.size === previous.size &&
      [...labels].every(([sha, value]) =>
        samePageLabelList(previous.get(sha), value),
      )
    ) {
      return previous;
    }
    pageLabelCache.current = labels;
    return labels;
  });

  const loadImage = createNoteImageLoader((path) =>
    window.ziegel.notes.readImage(path),
  );

  function applyContent(view: EditorView, next: string) {
    const previous = view.state.doc.toString();
    if (next === previous) return;
    view.dispatch({
      changes: editorChange(previous, next),
      annotations: [
        remoteNote.of(true),
        collabRemoteAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
      effects: view.scrollSnapshot(),
    });
  }

  function flushNote() {
    return collabSession?.mirror?.flush() ?? save?.flushLatest() ?? Promise.resolve(true);
  }

  function openNote(path: string) {
    workbench.followNoteLink(notePath, path);
  }

  function openExternal(url: string) {
    void window.ziegel.shell
      .openExternal(url)
      .catch(() => onNotify?.('Could not open the link.', 'error'));
  }

  $effect(() => {
    const path = untrack(() => notePath);
    const node = host;
    void revision;
    if (!node) return;
    let active = true;
    const [projectKey, projectId] = untrack(() => [workbench.project.projectKey, workbench.project.snapshot?.project.meta.id]);
    if (!projectId) return;
    const positionKey = projectViewKey(projectId, 'note', path);
    let position: ReturnType<typeof trackEditorPosition> | undefined;
    const isCurrentNote = () =>
      active && ready && workbench.project.projectKey === projectKey;
    const collabCompartment = new Compartment();
    let lastPersisted = '';
    ready = false;
    status = 'saved';
    error = '';
    cite = null;
    citeFromNote = undefined;

    function accept(next: string) {
      if (!active) return;
      const incoming = next.replace(/\r\n?/g, '\n');
      applyContent(view, controller.accept(incoming, mergeDocumentText));
    }

    const controller = documentSave(
      async (draft, previous) => {
        await workbench.layout.fileMutation(instanceId);
        const path = workbench.layout.currentFilePath(instanceId);
        if (!path || workbench.project.projectKey !== projectKey) throw new Error('The note has closed.');
        const latest = (await window.ziegel.notes.read(path)).replace(
          /\r\n?/g,
          '\n',
        );
        const next = mergeDocumentText(previous, draft, latest);
        if (latest !== previous && latest !== lastPersisted) accept(latest);
        if (next !== latest) {
          controller.markWriting(next);
          lastPersisted = next;
          await window.ziegel.notes.write(path, next);
        }
        return next;
      },
      (value) => {
        if (!active) return;
        status = value;
        onDirtyChange?.(value !== 'saved');
      },
      () => {
        onNotify?.('Could not save the note.', 'error');
      },
    );

    const view = createMarkdownEditor({
      parent: node,
      preview: { renderMath: renderNoteMath },
      shortcuts: keymap.of([
        { key: 'ArrowDown', run: () => selectCitation(1) },
        { key: 'ArrowUp', run: () => selectCitation(-1) },
        {
          key: 'Enter',
          run: () => insertCitation(undefined, 'parenthetical'),
          shift: () => insertCitation(undefined, 'intext'),
        },
        {
          key: 'Tab',
          preventDefault: true,
          run: () => {
            if (!cite) return false;
            const source = ranked[selected];
            if (!source) return false;
            openCiteFromNote(source);
            return true;
          },
          shift: () => Boolean(cite),
        },
        {
          key: 'Escape',
          run: () => {
            if (!cite) return false;
            cite = null;
            return true;
          },
        },
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => {
            if (session.mirror) void session.mirror.flush();
            else void controller.flush();
            return true;
          },
        },
        {
          key: 'Mod-Shift-e',
          preventDefault: true,
          run: () => {
            setMode(mode === 'Edit' ? 'Source' : 'Edit');
            return true;
          },
        },
      ]),
      extensions: [
        imageInput({
          acceptsFile: (name) => /\.(?:png|jpe?g)$/i.test(name),
          acceptsMime: (mime) => mime === 'image/png' || mime === 'image/jpeg',
          isActive: isCurrentNote,
          canInsert: (state, pos) =>
            !workbench.project.loading && canInsertNoteImage(state, pos),
          async importImage(image) {
            const name = image.kind === 'typst'
              ? typstBasename(image.path)
              : image.file.name || 'Clipboard image';
            const mime = typstImageMimeType(name);
            let blob: Blob;
            if (image.kind === 'typst') {
              blob = new Blob(
                  [new Uint8Array(await window.ziegel.typst.readAsset(image.path))],
                  { type: mime },
                );
            } else {
              blob = image.kind === 'clipboard'
                ? image.file
                : image.file.slice(0, image.file.size, mime);
            }
            const png = await imageAsPng(blob);
            if (!isCurrentNote() || workbench.project.loading) return;
            const path = notePath;
            const asset = await window.ziegel.notes.importImage(path, name, png);
            const alt = name
              .replace(/\.[^.]+$/, '')
              .replace(/[\r\n]/g, ' ')
              .replace(/[[\]\\]/g, '\\$&')
              .trim() || 'Image';
            return `![${alt}](${relativeDocumentPath(path, asset)})`;
          },
          formatInsert(state, pos, images) {
            const prefix = state.sliceDoc(Math.max(0, pos - 2), pos);
            const suffix = state.sliceDoc(pos, pos + 1);
            const before = pos === 0 || prefix.endsWith('\n\n')
              ? ''
              : prefix.endsWith('\n') ? '\n' : '\n\n';
            const after = suffix === '\n' ? '\n' : '\n\n';
            return before + images.join('\n\n') + after;
          },
          onError: (message) => onNotify?.(message, 'error'),
        }),
        writingExtensions('markdown'),
        collabCompartment.of([]),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) position?.save();
          const isRemote = update.transactions.some(
            (transaction) =>
              transaction.annotation(remoteNote) ||
              transaction.annotation(collabRemoteAnnotation),
          );
          if (update.docChanged || update.selectionSet) {
            if (citeFromNote) {
              if (update.docChanged) {
                citeFromNote = mapCitationRange(citeFromNote, update.changes);
              }
            } else if (isRemote) {
              if (cite && update.docChanged) {
                const next = markdownCitationContext(update.state);
                if (next?.query !== cite.query || next?.from !== cite.from) {
                  selected = 0;
                }
                cite = next;
              }
            } else if (
              !update.transactions.some((transaction) =>
                transaction.isUserEvent('input.complete'),
              )
            ) {
              const next = markdownCitationContext(update.state);
              if (next?.query !== cite?.query || next?.from !== cite?.from) {
                selected = 0;
              }
              cite = next;
            } else {
              cite = null;
            }
          }
          if (!update.docChanged || isRemote) return;
          if (session.mirror) return;
          lastPersisted = '';
          controller.edit(update.state.doc.toString());
        }),
      ],
    });

    const resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        view.requestMeasure();
      }
    });
    resizeObserver.observe(node);

    editor = view;
    save = controller;
    untrack(() => onDirtyChange?.(false));

    const session = mountCollabMirror({
      view,
      compartment: collabCompartment,
      flushLocal: controller.flushLatest,
      onDirtyChange: (dirty) => {
        if (!active) return;
        onDirtyChange?.(dirty);
        if (!dirty && status === 'error') status = 'saved';
      },
      onDetach: (next, saved) => {
        if (!active) return;
        if (saved) accept(next);
        else controller.edit(next);
      },
      onError: () => {
        if (!active) return;
        status = 'error';
        onDirtyChange?.(true);
        onNotify?.('Could not save synced note changes.', 'error');
      },
      annotations: [remoteNote.of(true)],
    });
    collabSession = session;
    let unregister: (() => void) | undefined;
    let jumped = false;
    void (async () => {
      const initial = await window.ziegel.notes.read(path);
      if (!active) return;
      accept(initial);
      const saved = readViewState(positionKey);
      const selection = savedEditorSelection(saved, view.state.doc.length);
      if (selection) {
        view.dispatch({ selection });

      }
      position = trackEditorPosition(view, (value) => saveViewState(positionKey, value), saved, () => !jumped);
      unregister = workbench.layout.registerTabHandle(instanceId, {
        flush: () => session.mirror?.flush() ?? controller.flushLatest(),
        openFind,
        insertTable,
        discard: controller.discard,
        jump: (target) => {
          if (target.kind !== 'note') return;
          const embed = scanHighlightEmbeds(view.state.doc.toString()).filter(({ id }) => id === target.highlightId)[target.occurrence ?? 0];
          if (!embed) return;
          jumped = true;
          void tick().then(() => {
            if (!active) return;
            view.dispatch({ effects: EditorView.scrollIntoView(embed.start, { y: 'center' }) });
            requestAnimationFrame(() => {
              if (!active || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
              const card = Array.from(view.dom.querySelectorAll<HTMLElement>('.note-highlight-card'))
                .find(node => view.posAtDOM(node) === embed.start);
              card?.animate([{backgroundColor: 'var(--accent)'}, {backgroundColor: getComputedStyle(card).backgroundColor}], {duration: 700, iterations: 2});
            });
          });
        },
        appendMarkdown: (block) => {
          if (view.state.readOnly || isReadOnly(workbench.syncStatus)) {
            onNotify?.('Cannot add to a read-only note.', 'error');
            return;
          }
          jumped = true;
          const doc = view.state.doc;
          const end = doc.length;
          const tail = doc.sliceString(Math.max(0, end - 2));
          const gap = !end || tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n';
          const insert = gap + block + '\n\n';
          view.dispatch({
            changes: { from: end, insert },
            selection: { anchor: end + insert.length },
            scrollIntoView: true,
            userEvent: 'input.paste',
          });
        },
        updateNote: (next) => {
          if (!session.mirror && next !== lastPersisted) accept(next);
        },
      });
      let currentPath = path;
      rebindPath = (next) => {
        if (next === currentPath) return;
        currentPath = next;
        position?.save();
        position?.destroy();
        position = trackEditorPosition(view, (value) => saveViewState(projectViewKey(projectId, 'note', next), value), {}, () => false);
        if (session.mirror) return;
        void window.ziegel.notes.read(next).then((content) => {
          if (currentPath === next && !session.mirror) accept(content);
        }).catch(() => {
          if (active && currentPath === next) onNotify?.('Could not reload the renamed note.', 'error');
        });
      };
      ready = true;
      void tick().then(() => {
        if (active) view.requestMeasure();
      });
    })().catch(() => {
      if (active) error = 'Could not open the note.';
    });

    return () => {
      active = false;
      rebindPath = undefined;
      void session.close();
      if (collabSession === session) collabSession = undefined;
      unregister?.();
      resizeObserver.disconnect();
      controller.close();
      position?.destroy();
      view.destroy();
    };
  });

  $effect(() => {
    const path = notePath;
    if (ready) untrack(() => rebindPath?.(path));
  });

  $effect(() => {
    const name = workbench.syncAccount?.user?.name || workbench.syncAccount?.user?.email;
    const status = workbench.syncStatus;
    const path = notePath;
    const session = collabSession;
    if (ready && session) untrack(() => session.update(path, status, name));

  });

  let academicWords = $derived(
    buildAcademicAllowlist(citationSources ?? sources),
  );

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.dispatch({
      effects: setWritingContext.of(
        spellcheck.writingContext('markdown', academicWords, (message) =>
          onNotify?.(message, 'error'),
        ),
      ),
    });
  });

  $effect(() => {
    const view = editor;
    const available = sources;
    const livePreview = mode !== 'Source';
    const activeCitationFrom = cite?.from;
    if (view)
      refreshNotes(view, {
        sources: available,
        highlights: window.ziegel.highlights,
        copyHighlight,
        notePath,
        loadImage,
        noteLinks: workbench.project.noteLinks,
        pageLabels,
        noteOptions: workbench.project.noteLinkOptions,
        openNote,
        livePreview,
        activeCitationFrom,
        jump: onJumpToHighlight,
        openReader: onOpenSourceReader,
        openExternal,
        onNotify,
        flush: flushNote,
      });
  });

  $effect(() => {
    const view = editor;
    const pos = citeFromNote?.from ?? cite?.from;
    if (!view || pos == null) return;
    const popover = citeFromNote ? menu : undefined;
    let frame = 0;
    const reposition = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => placeMenu(pos));
    };
    const observer = new ResizeObserver(reposition);
    observer.observe(view.scrollDOM);
    observer.observe(root);
    if (popover) observer.observe(popover);
    view.scrollDOM.addEventListener('scroll', reposition, { passive: true });
    reposition();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      view.scrollDOM.removeEventListener('scroll', reposition);
    };
  });

  function placeMenu(pos: number) {
    const view = editor;
    if (!view || !root) return;
    const next = computePopoverAnchor(root, view, pos, {
      maxWidth: citeFromNote ? 420 : 360,
      menu: citeFromNote ? menu : undefined,
    });
    if (!next) {
      if (citeFromNote) closeCiteFromNote();
      cite = null;
      return;
    }
    anchor = next;
  }

  const citationListboxId = $derived(`note-citations-${instanceId}`);

  $effect(() => {
    selected = Math.min(selected, Math.max(0, ranked.length - 1));
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    return syncCitationAria(
      view,
      citationListboxId,
      cite && ranked.length > 0 ? selected : null,
    );
  });

  function openCiteFromNote(source?: SourceItem) {
    if (!editor || !ready || editor.state.readOnly) return;
    if (citeFromNote) {
      closeCiteFromNote();
      return;
    }
    const current = markdownCitationContext(editor.state);
    const selection = editor.state.selection.main;
    citeFromNote = current
      ? {
          from: current.quoteFrom,
          to: current.quoteTo,
          sourceId: source?.id,
          inGroup: current.inGroup,
        }
      : { from: selection.from, to: selection.to, sourceId: source?.id };
    cite = null;
  }

  function closeCiteFromNote(focus = true) {
    citeFromNote = undefined;
    if (focus) editor?.focus();
  }

  function selectCitation(direction: number) {
    if (!cite || !ranked.length) return false;
    selected = (selected + direction + ranked.length) % ranked.length;
    void tick().then(() =>
      menu?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' }),
    );
    return true;
  }

  function insertText(from: number, to: number, text: string) {
    if (!editor || !insertCitationText(editor, from, to, text)) return;
    cite = null;
    editor.focus();
  }

  function insertCitation(
    source = ranked[selected],
    form: CitationForm = 'parenthetical',
  ) {
    if (!source || !cite || !editor) return false;
    const current = markdownCitationContext(editor.state);
    if (!current) {
      cite = null;
      return false;
    }
    const replacement = applyMarkdownCitationChoice(current, source.citekey, form);
    if (!replacement) return true;
    insertText(replacement.from, replacement.to, replacement.insert);
    return true;
  }

  function startCitation() {
    if (editor && ready && beginCitation(editor, 'markdown')) editor.focus();
  }

  function insertFromNote(content: string) {
    if (!citeFromNote) return;
    const { from, to } = citeFromNote;
    closeCiteFromNote(false);
    insertText(from, to, content);
  }

  function dismissOutside(event: PointerEvent) {
    if (
      !(event.target instanceof Node) ||
      !root ||
      menu?.contains(event.target) ||
      (event.target instanceof Element &&
        event.target.closest('[data-select-content]'))
    )
      return;
    if (citeFromNote) closeCiteFromNote(false);
    if (!host?.contains(event.target)) cite = null;
  }

  function setMode(choice: Mode) {
    mode = choice;
    void tick().then(() => editor?.requestMeasure());
  }

</script>

<svelte:window onpointerdown={dismissOutside} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Handles editor keyboard shortcuts.) -->
<div
  bind:this={root}
  role="region"
  aria-label="Markdown note editor"
  class="note-editor relative flex h-full min-h-0 min-w-0 flex-col bg-background"
  onkeydown={(event) => {
    if (event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (collabSession?.mirror) void collabSession.mirror.flush();
      else void save?.flush();
    } else if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'e'
    ) {
      event.preventDefault();
      setMode(mode === 'Edit' ? 'Source' : 'Edit');
    } else if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'h'
    ) {
      event.preventDefault();
      openCiteFromNote();
    }
  }}
>
  <div class="chrome flex h-8 shrink-0 items-center gap-1 border-b px-1.5 text-xs">
    <button
      type="button"
      class={tool}
      title={`Insert highlight (${formatShortcut('Shift', 'H')})`}
      aria-label="Insert highlight"
      disabled={!ready}
      onclick={() => openCiteFromNote()}
    >
      <Highlighter size={14} strokeWidth={1.75} />
      <span>Insert highlight</span>
    </button>
    <button
      type="button"
      class={tool}
      title="Insert citation"
      aria-label="Insert citation"
      disabled={!ready}
      onclick={startCitation}
    >
      <AtSign size={14} strokeWidth={1.75} />
      <span class="hidden sm:inline">Citation</span>
    </button>
    <div class="ml-auto flex shrink-0 items-center gap-1">
      <span
        class="pr-1.5 text-2xs {status === 'error' ? 'text-destructive' : 'text-muted-foreground'}"
        aria-live="polite"
        >{ready
          ? status === 'error'
            ? 'Save failed'
            : status === 'saving' || status === 'pending'
              ? 'Saving…'
              : ''
          : ''}</span
      >
      {#if workbench.syncRemoteProjectId && onOpenHistory}
        <button
          type="button"
          class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          title="File history"
          aria-label="File history"
          disabled={!ready}
          onclick={() => onOpenHistory?.(notePath)}
        >
          <History size={14} strokeWidth={1.75} />
        </button>
      {/if}
      <div class="flex items-center gap-0.5 rounded-md bg-muted p-0.5">
        {#each modes as choice (choice.value)}
          <button
            type="button"
            class="rounded-sm px-1.5 py-0.5 text-xs transition-colors duration-100 hover:text-foreground"
            class:bg-background={mode === choice.value}
            class:text-foreground={mode === choice.value}
            class:font-medium={mode === choice.value}
            class:text-muted-foreground={mode !== choice.value}
            title={choice.title}
            aria-pressed={mode === choice.value}
            onclick={() => setMode(choice.value)}>{choice.label}</button
          >
        {/each}
      </div>
    </div>
  </div>

  <div class="relative flex min-h-0 flex-1">
    <div
      bind:this={host}
      class="min-h-0 min-w-0 flex-1"
      hidden={!ready}
    ></div>
    {#if !ready}
      <div
        class="grid flex-1 place-content-center justify-items-center gap-2 p-4 text-xs text-muted-foreground"
        role="status"
      >
        {error || 'Opening note…'}
        {#if error}<button
            type="button"
            class="rounded-sm border px-2 py-1 hover:bg-accent"
            onclick={() => {
              revision++;
            }}>Retry</button
          >{/if}
      </div>
    {/if}
  </div>
  {#if ready && (backlinks.length || annotationBacklinks.length)}
    {#key notePath}
      <details class="shrink-0 border-t font-sans text-xs">
        <summary
          class="cursor-pointer px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Backlinks <span class="ml-1 tabular-nums">{backlinks.length + annotationBacklinks.length}</span>
        </summary>
        <div class="max-h-[25vh] overflow-y-auto px-2 pb-2">
          {#each annotationBacklinks as { source, highlight, excerpt } (highlight.id)}
            {@const label = sourcePageLabel(undefined, pageLabels, source, highlight)}
            <div class="flex items-center gap-1 rounded-sm hover:bg-accent">
              <button type="button" class="flex min-w-0 flex-1 gap-2 px-2 py-1.5 text-left"
                title={source.title}
                onclick={() => onJumpToHighlight(source.id, highlight.anchor.kind === 'pdf' ? highlight.anchor.page : undefined, highlight.id)}>
                <span class="w-0.5 shrink-0" style:background={`var(--hl-${highlight.color})`}></span>
                <span class="grid min-w-0 gap-0.5">
                  <span class="truncate text-ziegel-link">{label}</span>
                  {#if highlight.text}<span class="line-clamp-2">{highlight.text}</span>{/if}
                  <span class="truncate text-muted-foreground">{excerpt}</span>
                </span>
              </button>
              {#if editor && !editor.state.readOnly}
                <button type="button" class={tool} title="Embed highlight at cursor"
                  onclick={() => embedBacklink(highlight.id)}>Embed</button>
              {/if}
            </div>
          {/each}
          {#each backlinks as { note, excerpt } (note.path)}
            <button
              type="button"
              class="flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent"
              title={note.path}
              onclick={() => openNote(note.path)}
            >
              <NotebookText
                size={13}
                strokeWidth={1.75}
                class="mt-0.5 shrink-0 text-muted-foreground"
              />
              <span class="grid min-w-0 gap-0.5">
                <span class="truncate text-ziegel-link">{note.title}</span>
                <span class="truncate text-muted-foreground">{excerpt}</span>
              </span>
            </button>
          {/each}
        </div>
      </details>
    {/key}
  {/if}

  {#if cite || citeFromNote}
    <div
      class="absolute z-20"
      style:width={citeFromNote ? 'min(420px, calc(100% - 12px))' : 'min(360px, calc(100% - 12px))'}
      style:left="{anchor.x}px"
      style:top={anchor.above ? undefined : `${anchor.y}px`}
      style:bottom={anchor.above ? `${anchor.y}px` : undefined}
      bind:this={menu}
    >
      {#if citeFromNote}
        <CiteFromNote
          mode="markdown"
          livePreview={mode !== 'Source'}
          inGroup={citeFromNote.inGroup}
          {sources}
          source={noteSource}
          {preferEmbed}
          onEmbed={embedFromNote}
          onInsert={insertFromNote}
          onClose={() => closeCiteFromNote()}
        />
      {:else if cite}
        <CitationMenu
          query={cite.query}
          sources={ranked}
          {selected}
          listboxId={citationListboxId}
          mode="markdown"
          allowInText={!cite.inGroup}
          onSelect={(index) => { selected = index; }}
          onCite={(source, form) => { insertCitation(source, form); }}
          onCiteFromNote={(source) => openCiteFromNote(source)}
          onAddSource={onAddSource ? () => { cite = null; onAddSource(); } : undefined}
        />
      {/if}
    </div>
  {/if}
</div>
