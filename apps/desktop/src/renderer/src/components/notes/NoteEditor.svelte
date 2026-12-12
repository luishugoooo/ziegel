<script lang="ts">
  import { sourceAttachments, attachmentView } from '@ziegel/shared';
  import { savedEditorSelection, trackEditorPosition } from '../../lib/editor-position';
  import { projectViewKey, readViewState } from '../../lib/view-state';
  import { acceptCompletion, completionKeymap } from '@codemirror/autocomplete';
  import { history, historyKeymap } from '@codemirror/commands';
  import { markdownKeymap, pasteURLAsLink } from '@codemirror/lang-markdown';
  import { bracketMatching, indentOnInput } from '@codemirror/language';
  import {
    highlightSelectionMatches,
    openSearchPanel,
    search,
    searchKeymap,
  } from '@codemirror/search';
  import { Compartment, EditorState, Transaction } from '@codemirror/state';
  import {
    drawSelection,
    dropCursor,
    EditorView,
    keymap,
  } from '@codemirror/view';
  import { parseZiegelUrl, scanHighlightEmbeds, type SourceItem } from '@ziegel/shared';
  import { AtSign, Highlighter, History, NotebookText } from 'lucide-svelte';
  import 'katex/dist/katex.min.css';
  import { tick, untrack } from 'svelte';
  import { noteMarkdown } from '../../../../shared/note-math-syntax';
  import { collabRemoteAnnotation } from '../../lib/collab-codemirror';
  import { mountCollabMirror } from '../../lib/codemirror/collab-session';
  import {
    editorDefaultKeymap,
    preventEditorTabEscape,
  } from '../../lib/codemirror/editor-tab';
  import { editorTheme } from '../../lib/codemirror/editor-theme';
  import { imageAsPng, imageInput, relativeDocumentPath } from '../../lib/image-input';
  import { formatShortcut } from '../../lib/platform';
  import { buildAcademicAllowlist } from '../../lib/spellcheck';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { isReadOnly } from '../../lib/stores/sync.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { typstBasename, typstImageMimeType } from '../../lib/typst-tree';
  import {
    setWritingContext,
    writingExtensions,
  } from '../../lib/writing-extension';
  import { documentSave, editorChange, mergeDocumentText } from '../../lib/document-save';
  import CitationMenu from '../citations/CitationMenu.svelte';
  import CiteFromNote from '../citations/CiteFromNote.svelte';
  import type { CitationForm } from '../citations/apa';
  import {
    computePopoverAnchor,
    mapCitationRange,
    syncCitationAria,
  } from '../citations/citation-popover';
  import {
    applyMarkdownCitationChoice,
    type MarkdownCitationContext,
    markdownCitationContext,
  } from '../citations/markdown-citations';
  import { rankSources } from '../typst/typst-language';
  import { emptyBlock, insertHighlight } from './highlight-transfer';
  import { refreshNotes, remoteNote } from './note-context';
  import { canInsertNoteImage, noteLivePreview } from './note-live-preview';
  import { noteFormattingKeymap } from './note-formatting';
  import { createNoteImageLoader } from './note-images';
  import { type NotePageLabels, sourcePageLabel } from './note-markdown';
  import { insertSimpleTable } from './note-table-widget';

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
  const theme = EditorView.theme({
    '&': {
      height: '100%',
      color: 'var(--foreground)',
      background: 'var(--background)',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'var(--ziegel-note-font, Georgia, serif)',
      fontSize: '15px',
      lineHeight: '1.65',
      overflow: 'auto',
      // A left gutter shifts CodeMirror's cursor and selection layers away from the text.
      scrollbarGutter: 'stable',
    },
    '.cm-content': {
      width: '100%',
      maxWidth: '72ch',
      margin: '0 auto',
      padding: '32px clamp(16px, 6%, 40px) 40vh',
      caretColor: 'var(--primary)',
    },
    '.cm-line': {
      paddingInline: '0',
    },
  });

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

    const view = new EditorView({
      parent: node,
      state: EditorState.create({
        extensions: [
          keymap.of([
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
          ]),
          history(),
          drawSelection(),
          dropCursor(),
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
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          noteMarkdown,
          pasteURLAsLink,
          EditorView.lineWrapping,
          theme,
          editorTheme,
          noteLivePreview,
          writingExtensions('markdown'),
          preventEditorTabEscape,
          collabCompartment.of([]),
          keymap.of([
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
            ...completionKeymap,
            { key: 'Tab', run: acceptCompletion },
            ...noteFormattingKeymap,
            ...markdownKeymap,
            ...searchKeymap.filter(({ key }) => key !== 'Mod-f'),
            ...historyKeymap,
            ...editorDefaultKeymap,
          ]),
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
      }),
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
      position = trackEditorPosition(view, positionKey, saved, () => !jumped);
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
        position = trackEditorPosition(view, projectViewKey(projectId, 'note', next), {}, () => false);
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
    if (!editor) return;
    editor.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      userEvent: 'input.complete',
      scrollIntoView: true,
    });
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
    if (!editor || !ready || editor.state.readOnly) return;
    const { from, to } = editor.state.selection.main;
    const previous = editor.state.sliceDoc(Math.max(0, from - 1), from);
    const marker = /[\p{L}\p{N}_.@\\]/u.test(previous) ? ' @' : '@';
    editor.focus();
    editor.dispatch({
      changes: { from, to, insert: marker },
      selection: { anchor: from + marker.length },
      userEvent: 'input.type',
      scrollIntoView: true,
    });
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

  function handleClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>(
      '[data-ziegel], [data-source], [data-external], [data-note-path]',
    );
    if (!target) return;
    event.preventDefault();
    const inCurrentPane = event.metaKey || event.ctrlKey;
    if (target.dataset.notePath) {
      openNote(target.dataset.notePath);
    } else if (target.dataset.ziegel) {
      const link = parseZiegelUrl(target.dataset.ziegel);
      if (link)
        onJumpToHighlight(
          link.sourceId,
          link.page,
          link.highlightId,
          inCurrentPane, link.attachmentSha256,
        );
    } else if (target.dataset.source) {
      const page = target.dataset.page ? Number(target.dataset.page) : undefined;
      if (page !== undefined && Number.isSafeInteger(page) && page > 0) {
        onJumpToHighlight(target.dataset.source, page, undefined, inCurrentPane);
      } else {
        onOpenSourceReader(target.dataset.source, inCurrentPane);
      }
    } else if (target instanceof HTMLAnchorElement) {
      openExternal(target.href);
    }
  }
</script>

<svelte:window onpointerdown={dismissOutside} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Delegates events from rendered Markdown buttons and links.) -->
<div
  bind:this={root}
  role="region"
  aria-label="Markdown note editor"
  class="note-editor relative flex h-full min-h-0 min-w-0 flex-col bg-background"
  class:note-source-mode={mode === 'Source'}
  onclick={handleClick}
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

<style>
  .note-editor :global(.wiki-link) {
    color: var(--ziegel-link);
    text-decoration: underline;
    text-decoration-color: color-mix(in oklab, var(--ziegel-link) 45%, transparent);
    text-underline-offset: 3px;
  }
  .note-editor :global(button.wiki-link) {
    cursor: pointer;
  }
  .note-editor :global(button.wiki-link:hover) {
    text-decoration-color: var(--ziegel-link);
  }
  .note-editor :global(.wiki-link-missing) {
    color: var(--muted-foreground);
    text-decoration: underline dotted;
    text-underline-offset: 3px;
  }

  /* ───────────── Live Preview & Source (CodeMirror) ───────────── */
  .note-editor :global(.cm-selectionLayer) {
    /* Override CodeMirror's inline stacking order so the highlight fills don't hide selections. */
    z-index: 1 !important;
    pointer-events: none;
  }

  .note-editor.note-source-mode :global(.cm-scroller) {
    font-family: var(--font-mono, monospace);
    font-size: 13.5px;
    line-height: 1.65;
  }

  /* Headings (use padding on .cm-line — never vertical margin — so CM6 hit-testing stays exact) */
  .note-editor :global(.cm-line.note-heading){
    font-family: var(--font-sans, sans-serif);
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--foreground);
  }
  .note-editor :global(.cm-line.note-h1) {
    font-size: 22px;
    line-height: 1.3;
    padding-top: 24px;
    padding-bottom: 8px;
  }
  .note-editor :global(.cm-line.note-h2) {
    font-size: 18px;
    line-height: 1.35;
    padding-top: 20px;
    padding-bottom: 6px;
  }
  .note-editor :global(.cm-line.note-h3) {
    font-size: 15.5px;
    line-height: 1.4;
    padding-top: 16px;
    padding-bottom: 4px;
  }
  .note-editor :global(.cm-line.note-h4) {
    font-size: 14.5px;
    line-height: 1.45;
    padding-top: 12px;
    padding-bottom: 2px;
  }
  .note-editor :global(.cm-line.note-h5),
  .note-editor :global(.cm-line.note-h6) {
    font-size: 13.5px;
    line-height: 1.45;
    padding-top: 10px;
    padding-bottom: 2px;
    color: var(--muted-foreground);
  }
  .note-editor :global(.cm-line.note-heading:first-child) {
    padding-top: 0;
  }
  .note-editor :global(.note-heading-mark) {
    color: color-mix(in oklab, var(--muted-foreground) 55%, transparent);
    font-weight: 400;
  }

  /* Inline syntax & live formatting */
  .note-editor :global(.note-syntax) {
    color: color-mix(in oklab, var(--muted-foreground) 65%, transparent);
    font-weight: 400;
    font-style: normal;
    text-decoration: none;
  }
  .note-editor :global(.note-url) {
    color: var(--muted-foreground);
    font-family: var(--font-mono, monospace);
    font-size: 0.85em;
    font-weight: 400;
    text-decoration: none;
  }
  .note-editor :global(.note-strong) {
    font-weight: 700;
  }
  .note-editor :global(.note-em) {
    font-style: italic;
  }
  .note-editor :global(.note-strike) {
    text-decoration: line-through;
    color: var(--muted-foreground);
  }
  .note-editor :global(.note-highlight) {
    background: color-mix(in oklab, var(--hl-amber) 35%, transparent);
    border-radius: 2px;
  }
  .note-editor :global(.note-arrow) {
    line-height: 1;
  }
  .note-editor :global(.note-list-arrow) {
    display: inline-flex;
    justify-content: center;
    width: 0.85em;
    color: var(--muted-foreground);
    text-indent: 0;
  }
  .note-editor :global(.note-list-arrow-long) {
    width: 1.5em;
  }
  .note-editor :global(.note-inline-code) {
    font-family: var(--font-mono, monospace);
    font-size: 0.85em;
    font-variant-ligatures: none;
    background: var(--muted);
    padding: 1px 4px;
    border-radius: 4px;
  }
  .note-editor :global(.note-inline-code-mark) {
    font-family: var(--font-mono, monospace);
    font-size: 0.85em;
  }
  .note-editor :global(.note-link) {
    color: var(--ziegel-link);
    text-decoration: underline;
    text-underline-offset: 3px;
    text-decoration-color: color-mix(in oklab, var(--ziegel-link) 45%, transparent);
  }
  .note-editor :global(.note-link:hover) {
    text-decoration-color: var(--ziegel-link);
  }

  /* Lists, tabs & interactive task checkboxes */
  .note-editor:not(.note-source-mode) :global(.cm-line) {
    tab-size: 1.75em;
  }
  .note-editor:not(.note-source-mode) :global(.cm-line.note-codeblock-line),
  .note-editor:not(.note-source-mode) :global(.cm-line.note-table-source) {
    tab-size: 4;
  }
  .note-editor :global(.cm-line.note-list-item) {
    padding-inline-start: calc(var(--note-bq-indent, 0px) + var(--note-list-pad, 0em));
    text-indent: var(--note-list-hang, 0em);
  }
  .note-editor :global(.note-bullet) {
    display: inline-block;
    width: 0.85em;
    color: var(--muted-foreground);
    text-align: center;
    text-indent: 0;
    user-select: none;
  }
  .note-editor :global(.note-list-mark) {
    color: var(--muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .note-editor :global(.note-list-mark-bullet) {
    display: inline-block;
    width: 0.85em;
    text-align: center;
    text-indent: 0;
  }
  .note-editor :global(.note-task-checkbox){
    appearance: none;
    -webkit-appearance: none;
    display: inline-grid;
    place-content: center;
    width: 14px;
    height: 14px;
    margin-right: 4px;
    vertical-align: -2px;
    border: 1.25px solid var(--input);
    border-radius: 3px;
    background: var(--background);
    cursor: pointer;
    transition:
      background-color 100ms,
      border-color 100ms;
  }
  .note-editor :global(.note-task-checkbox:hover){
    border-color: var(--primary);
  }
  .note-editor :global(.note-task-checkbox:checked){
    background: var(--primary);
    border-color: var(--primary);
  }
  .note-editor :global(.note-task-checkbox:checked::after){
    content: '';
    width: 8px;
    height: 5px;
    border-left: 1.75px solid var(--primary-foreground);
    border-bottom: 1.75px solid var(--primary-foreground);
    transform: rotate(-45deg) translate(0.5px, -1px);
  }
  .note-editor :global(.note-task-done) {
    color: var(--muted-foreground);
    text-decoration: line-through;
    text-decoration-color: color-mix(in oklab, var(--muted-foreground) 65%, transparent);
  }

  /* Blockquotes */
  .note-editor :global(.cm-line.note-blockquote) {
    --note-bq-indent: 14px;
    border-left: 2px solid var(--border);
    padding-inline-start: calc(var(--note-bq-indent) + var(--note-list-pad, 0em));
    color: var(--muted-foreground);
  }
  .note-editor :global(.cm-line.note-blockquote-nested) {
    --note-bq-indent: 20px;
    border-left-width: 3px;
  }

  /* Horizontal rule */
  .note-editor :global(.cm-line.note-hr-line) {
    padding-top: 8px;
    padding-bottom: 8px;
  }
  .note-editor :global(.note-hr-inline) {
    display: inline-block;
    width: 100%;
    height: 0;
    vertical-align: middle;
    border-top: 1px solid var(--border);
  }

  /* Fenced & indented code blocks */
  .note-editor :global(.cm-line.note-codeblock-line) {
    font-family: var(--font-mono, monospace);
    font-size: 13px;
    line-height: 1.55;
    font-variant-ligatures: none;
    background: var(--muted);
    padding-inline: 14px;
  }
  .note-editor :global(.cm-line.note-codeblock-first) {
    border-radius: 6px 6px 0 0;
    padding-top: 8px;
  }
  .note-editor :global(.cm-line.note-codeblock-last) {
    border-radius: 0 0 6px 6px;
    padding-bottom: 8px;
  }
  .note-editor :global(.cm-line.note-codeblock-first.note-codeblock-last) {
    border-radius: 6px;
  }
  .note-editor :global(.cm-line.note-codeblock-fence-hidden) {
    line-height: 1.1;
    font-size: 11px;
    padding-top: 4px;
    padding-bottom: 2px;
  }
  .note-editor :global(.note-codeblock-fence-label) {
    display: inline-block;
    width: 100%;
    text-align: right;
    font-family: var(--font-sans, sans-serif);
    font-size: 11px;
    color: var(--muted-foreground);
    user-select: none;
  }
  .note-editor :global(.note-codeblock-fence-end) {
    display: inline-block;
    height: 2px;
  }

  /* Images and external image references */
  .note-editor :global(.note-image) {
    display: inline-block;
    max-width: 100%;
    height: auto;
    vertical-align: middle;
  }

  .note-editor :global(.note-image-chip) {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--muted);
    color: var(--muted-foreground);
    font: 12px/1.4 var(--font-sans, sans-serif);
    vertical-align: baseline;
  }

  /* Tables (Live Preview widget + raw source + Preview mode) */
  .note-editor :global(.cm-line.note-table-source) {
    font-family: var(--font-mono, monospace);
    font-size: 13px;
    line-height: 1.55;
    background: color-mix(in oklab, var(--muted) 55%, transparent);
    padding-inline: 8px;
  }
  .note-editor :global(.cm-line.note-table-source-header) {
    font-weight: 600;
  }
  .note-editor :global(.note-math-display) {
    overflow-x: auto;
    white-space: pre-wrap;
  }

  .note-editor :global(.note-math-display > .katex-display) {
    min-width: max-content;
    white-space: nowrap;
  }

  .note-editor :global(.note-math-widget) {
    cursor: text;
  }

  .note-editor :global(.note-table-wrap) {
    margin: 12px 0;
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .note-editor :global(.note-table-widget) {
    padding: 14px 0 18px;
    margin: 0;
    cursor: default;
  }
  .note-editor :global(.note-table-shell) {
    position: relative;
  }
  .note-editor :global(.note-table-shell > .note-table-wrap) {
    margin: 0;
  }
  .note-editor :global(.note-table-wrap table) {
    width: 100%;
    border-collapse: collapse;
    font: 14px/1.5 var(--font-sans, sans-serif);
  }
  .note-editor :global(.note-table-wrap th),
  .note-editor :global(.note-table-wrap td) {
    position: relative;
    min-width: 72px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    border-right: 1px solid var(--border);
    text-align: left;
    vertical-align: top;
    cursor: text;
    transition: background-color 100ms var(--ease-snappy);
  }
  .note-editor :global(.note-table-widget[data-readonly='true'] th),
  .note-editor :global(.note-table-widget[data-readonly='true'] td) {
    cursor: default;
  }
  .note-editor :global(.note-table-wrap th:last-child),
  .note-editor :global(.note-table-wrap td:last-child) {
    border-right: 0;
  }
  .note-editor :global(.note-table-wrap tbody tr:last-child td) {
    border-bottom: 0;
  }
  .note-editor :global(.note-table-wrap th) {
    font-weight: 600;
    font-size: 12.5px;
    background: color-mix(in oklab, var(--muted) 70%, var(--background));
    color: var(--foreground);
  }
  .note-editor :global(.note-table-wrap th.is-menu-target),
  .note-editor :global(.note-table-wrap td.is-menu-target) {
    background: color-mix(in oklab, var(--accent) 65%, var(--background));
  }
  .note-editor :global(.note-table-wrap th.is-editing),
  .note-editor :global(.note-table-wrap td.is-editing) {
    box-shadow: inset 0 0 0 1.5px color-mix(in oklab, var(--primary) 75%, transparent);
    background: color-mix(in oklab, var(--primary) 4%, var(--background));
  }
  .note-editor :global(.note-table-wrap th.is-editing) {
    background: color-mix(in oklab, var(--primary) 6%, var(--muted));
  }
  .note-editor :global(.note-table-cell-view) {
    min-height: 1.5em;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .note-editor :global(.note-table-cell-view[hidden]) {
    display: none;
  }
  .note-editor :global(.note-table-cell-input) {
    display: block;
    width: 100%;
    min-height: 1.5em;
    field-sizing: content;
    resize: none;
    overflow: hidden;
    padding: 0;
    margin: 0;
    border: 0;
    outline: none;
    background: transparent;
    font: inherit;
    color: inherit;
    text-align: inherit;
    line-height: inherit;
    caret-color: var(--primary);
  }
  .note-editor :global(.note-table-handle) {
    position: absolute;
    z-index: 2;
    display: grid;
    place-items: center;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--background);
    color: var(--muted-foreground);
    opacity: 0;
    transition:
      opacity 100ms var(--ease-snappy),
      background-color 100ms var(--ease-snappy),
      color 100ms var(--ease-snappy),
      border-color 100ms var(--ease-snappy);
  }
  .note-editor :global(.note-table-handle[hidden]) {
    display: none;
  }
  .note-editor :global(.note-table-col-handle) {
    top: -9px;
    width: 24px;
    height: 16px;
    transform: translateX(-50%);
  }
  .note-editor :global(.note-table-row-handle) {
    left: -9px;
    width: 16px;
    height: 24px;
    transform: translateY(-50%);
  }
  .note-editor :global(.note-table-shell:hover .note-table-handle),
  .note-editor :global(.note-table-widget.is-active .note-table-handle),
  .note-editor :global(.note-table-handle.is-open),
  .note-editor :global(.note-table-handle:focus-visible) {
    opacity: 1;
  }
  .note-editor :global(.note-table-handle:hover),
  .note-editor :global(.note-table-handle.is-open) {
    background: var(--accent);
    color: var(--foreground);
    border-color: color-mix(in oklab, var(--border) 70%, var(--foreground));
  }
  .note-editor :global(.note-table-edge-add) {
    position: absolute;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: color-mix(in oklab, var(--muted) 75%, transparent);
    color: var(--muted-foreground);
    opacity: 0;
    transition:
      opacity 100ms var(--ease-snappy),
      background-color 100ms var(--ease-snappy),
      color 100ms var(--ease-snappy);
  }
  .note-editor :global(.note-table-edge-add[hidden]) {
    display: none;
  }
  .note-editor :global(.note-table-add-col) {
    top: 0;
    bottom: 0;
    right: -16px;
    width: 12px;
  }
  .note-editor :global(.note-table-add-row) {
    left: 0;
    right: 0;
    bottom: -16px;
    height: 12px;
  }
  .note-editor :global(.note-table-shell:hover .note-table-edge-add),
  .note-editor :global(.note-table-widget.is-active .note-table-edge-add),
  .note-editor :global(.note-table-edge-add:focus-visible) {
    opacity: 0.7;
  }
  .note-editor :global(.note-table-edge-add:hover),
  .note-editor :global(.note-table-edge-add:focus-visible) {
    opacity: 1;
    background: var(--accent);
    color: var(--foreground);
  }
  .note-editor :global(.note-table-wrap td code),
  .note-editor :global(.note-table-wrap th code) {
    background: var(--muted);
    padding: 1px 4px;
    border-radius: 3px;
    font: 0.85em var(--font-mono, monospace);
  }
  .note-editor :global(.note-table-wrap a) {
    color: var(--ziegel-link);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .note-editor :global(.note-citation) {
    display: inline;
    padding: 0;
    border: 0;
    background: transparent;
    font: inherit;
    color: var(--ziegel-link);
    cursor: pointer;
    text-align: inherit;
    text-decoration: none;
  }
  .note-editor :global(.note-citation:hover) {
    text-decoration: underline;
    text-decoration-color: color-mix(in oklab, var(--ziegel-link) 50%, transparent);
    text-underline-offset: 3px;
  }
  .note-editor :global(.note-citation-group) {
    color: var(--ziegel-link);
  }
  .note-editor :global(.note-hover-card){
    display: grid;
    gap: 4px;
    width: min(320px, 65vw);
    padding: 10px 12px;
    background: var(--popover);
    color: var(--popover-foreground);
    font: 13px/1.4 var(--font-sans, sans-serif);
    border-radius: 6px;
  }
  .note-editor :global(.note-link-card-url) {
    font-family: var(--font-mono, monospace);
    font-size: 11px;
    color: var(--muted-foreground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note-editor :global(.note-link-card-actions) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 2px;
  }

</style>
