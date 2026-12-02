<script lang="ts">
  import { savedEditorSelection, trackEditorPosition } from '../../lib/editor-position';
  import { projectViewKey, readViewState } from '../../lib/view-state';
  import { completionKeymap } from '@codemirror/autocomplete';
  import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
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
  import { parseZiegelLink, type SourceItem } from '@ziegel/shared';
  import { BookOpen, History, NotebookText } from 'lucide-svelte';
  import 'katex/dist/katex.min.css';
  import { tick, untrack } from 'svelte';
  import { noteMarkdown } from '../../../../shared/note-math-syntax';
  import {
    collabRemoteAnnotation,
    type CollabMirrorHandle,
    createCollabMirror,
  } from '../../lib/collab-codemirror';
  import { imageAsPng, imageInput, relativeDocumentPath } from '../../lib/image-input';
  import { buildAcademicAllowlist } from '../../lib/spellcheck';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { typstBasename, typstImageMimeType } from '../../lib/typst-tree';
  import {
    setWritingContext,
    writingExtensions,
  } from '../../lib/writing-extension';
  import { cachedPdfPageLabels, cachePdfPageLabels, readPdfPageLabels } from '../pdf/pdf-document';
  import { colors } from '../pdf/pdf-model';
  import { documentSave, editorChange } from './document-save';
  import {
    activeHighlightCommentBlockId,
    canInsertNoteImage,
    clampSelectionOutOfProtected,
    noteEphemeralEdit,
    noteExtensions,
    noteFormattingKeymap,
    noteInternalEdit,
    refreshNotes,
    remoteNote,
  } from './note-extensions';
  import {
    createNoteImageLoader,
    mountNoteImages,
  } from './note-images';
  import {
    byline,
    canonicalizeHighlightComments,
    highlightBlocks,
    mergeNote,
    type NotePageLabels,
    pageLinks,
    preserveActiveHighlight,
    renderNote,
    toggleTaskInMarkdown,
  } from './note-markdown';

  interface Props {
    notePath: string;
    sources: SourceItem[];
    linkedSource?: SourceItem | null;
    externalUpdate?: { path: string; content: string; nonce: number } | null;
    jumpTarget?: { path: string; highlightId: string; nonce: number } | null;
    onConsumeJumpTarget?: (nonce: number) => void;
    onJumpToHighlight: (
      sourceId: string,
      page: number | undefined,
      highlightId?: string,
      inCurrentPane?: boolean,
    ) => void;
    onOpenSourceReader: (sourceId: string, inCurrentPane?: boolean) => void;
    onDirtyChange?: (dirty: boolean) => void;
    onOpenHistory?: (path: string) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }

  let {
    notePath,
    sources,
    linkedSource,
    externalUpdate,
    jumpTarget,
    onConsumeJumpTarget,
    onJumpToHighlight,
    onOpenSourceReader,
    onDirtyChange,
    onOpenHistory,
    onNotify,
  }: Props = $props();

  type Mode = 'Edit' | 'Source' | 'Preview' | 'Split';
  const modes: { value: Mode; label: string; title: string }[] = [
    { value: 'Edit', label: 'Edit', title: 'Live preview (hybrid editor)' },
    { value: 'Source', label: 'Source', title: 'Raw Markdown source' },
    { value: 'Preview', label: 'Preview', title: 'Reading view' },
    { value: 'Split', label: 'Split', title: 'Side-by-side edit and preview' },
  ];

  let mode = $state<Mode>('Edit');
  let root = $state<HTMLDivElement>();
  let host = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();

  export function openFind() {
    return ready && mode !== 'Preview' && editor ? openSearchPanel(editor) : false;
  }
  let save = $state.raw<ReturnType<typeof documentSave>>();
  let collabMirror = $state.raw<CollabMirrorHandle>();
  let status = $state<'saved' | 'pending' | 'saving' | 'error'>('saved');
  let ready = $state(false);
  let content = $state('');
  let error = $state('');
  let revision = $state(0);
  let consumedUpdate: number | undefined;
  let lastPersisted = '';

  let backlinks = $derived(workbench.noteLinks.backlinks.get(notePath) ?? []);

  const requestedPageLabels = new Set<string>();
  let linkedSourceIds = $derived.by(() => {
    const ids = new Set<string>();
    for (const match of content.matchAll(pageLinks)) {
      const link = parseZiegelLink(match[1] ?? match[2]);
      if (link) ids.add(link.sourceId);
    }
    return JSON.stringify([...ids]);
  });

  let linkedPdfs = $derived.by(() => {
    const ids = new Set<string>(JSON.parse(linkedSourceIds));
    return sources.filter((source) => ids.has(source.id) && source.attachment?.kind === 'pdf');
  });

  let pageLabels = $derived.by((): NotePageLabels => {
    const labels = new Map<string, readonly string[] | null>();
    if (mode === 'Source') return labels;
    for (const source of linkedPdfs) {
      const sha = source.attachment?.sha256;
      if (!sha) continue;
      const cached = cachedPdfPageLabels(sha);
      if (cached !== undefined) labels.set(sha, cached);
    }
    return labels;
  });

  $effect(() => {
    if (mode === 'Source') return;
    for (const source of linkedPdfs) {
      const sha = source.attachment?.sha256;
      if (!sha || pageLabels.has(sha) || requestedPageLabels.has(sha)) continue;
      requestedPageLabels.add(sha);
      void readPdfPageLabels(source.id).then((labels) => {
        if (labels === undefined) return;
        const current = sources.find((candidate) => candidate.id === source.id);
        if (current?.attachment?.sha256 === sha) cachePdfPageLabels(sha, labels);
      }).catch(() => {});
    }
  });

  const loadImage = createNoteImageLoader((path) =>
    window.ziegel.notes.readImage(path),
  );
  let html = $derived(
    mode === 'Edit' || mode === 'Source'
      ? ''
      : renderNote(
          content,
          sources,
          linkedSource?.id,
          workbench.noteLinks,
          pageLabels,
          notePath,
        ),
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
    '.cm-cursor, .cm-dropCursor': {
      borderLeft: '2px solid var(--primary)',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      {
        background: 'var(--ziegel-selection)',
      },
    '.cm-selectionMatch': {
      background: 'color-mix(in oklab, var(--primary) 12%, transparent)',
      borderRadius: '2px',
    },
    '&.cm-focused .cm-matchingBracket': {
      background: 'var(--accent)',
      borderRadius: '2px',
    },
    '.cm-tooltip': {
      border: '1px solid var(--border)',
      backgroundColor: 'var(--popover)',
      borderRadius: '6px',
      boxShadow: 'var(--ziegel-shadow-popover)',
      color: 'var(--popover-foreground)',
      font: '12px var(--font-sans)',
    },
    '.cm-tooltip-autocomplete': {
      padding: '4px',
      minWidth: '220px',
      maxWidth: '380px',
    },
    '.cm-tooltip-autocomplete > ul': {
      maxHeight: '240px',
      fontFamily: 'var(--font-sans)',
    },
    '.cm-tooltip-autocomplete ul li': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
      padding: '5px 8px',
      borderRadius: '4px',
      fontSize: '13px',
      lineHeight: '1.35',
    },
    '.cm-tooltip-autocomplete ul li[aria-selected]': {
      backgroundColor: 'var(--accent)',
      color: 'var(--foreground)',
    },
    '.cm-completionDetail': {
      marginLeft: 'auto',
      fontSize: '11px',
      fontStyle: 'normal',
      color: 'var(--muted-foreground)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      maxWidth: '200px',
    },
    '.cm-panels': {
      backgroundColor: 'var(--sidebar)',
      color: 'var(--foreground)',
      borderColor: 'var(--border)',
      fontFamily: 'var(--font-sans)',
    },
    '.cm-panels.cm-panels-top': {
      borderBottom: '1px solid var(--border)',
    },
    '.cm-search': {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px',
      padding: '6px 10px',
      fontSize: '12px',
    },
    '.cm-search input.cm-textfield': {
      backgroundColor: 'var(--background)',
      color: 'var(--foreground)',
      border: '1px solid var(--input)',
      borderRadius: '4px',
      padding: '2px 6px',
      fontSize: '12px',
      outline: 'none',
    },
    '.cm-search input.cm-textfield:focus': {
      borderColor: 'var(--ring)',
    },
    '.cm-search button.cm-button': {
      backgroundImage: 'none',
      backgroundColor: 'var(--secondary)',
      color: 'var(--secondary-foreground)',
      border: '1px solid var(--border)',
      borderRadius: '4px',
      padding: '2px 8px',
      fontSize: '12px',
      cursor: 'pointer',
    },
    '.cm-search button.cm-button:hover': {
      backgroundColor: 'var(--accent)',
    },
    '.cm-search button[name="close"]': {
      color: 'var(--muted-foreground)',
      fontSize: '14px',
      cursor: 'pointer',
    },
    '.cm-search label': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      fontSize: '12px',
      color: 'var(--muted-foreground)',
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
    const safePos = clampSelectionOutOfProtected(view.state);
    if (safePos !== null) {
      view.dispatch({
        selection: { anchor: safePos },
        annotations: [
          remoteNote.of(true),
          collabRemoteAnnotation.of(true),
          Transaction.addToHistory.of(false),
        ],
      });
    }
    content = next;
  }

  function openNote(path: string) {
    workbench.followNoteLink(notePath, path);
  }

  function openExternal(url: string) {
    void window.ziegel.shell
      .openExternal(url)
      .catch(() => onNotify?.('Could not open the link.', 'error'));
  }

  function closeOpenMenus(except?: Element | null) {
    if (!root) return;
    for (const details of root.querySelectorAll<HTMLDetailsElement>(
      'details.note-block-actions[open]',
    )) {
      if (except && details.contains(except)) continue;
      details.open = false;
    }
  }

  $effect(() => {
    const path = notePath;
    const node = host;
    const linkedRemoteId = workbench.syncRemoteProjectId;
    void revision;
    if (!node) return;
    let active = true;
    const [projectKey, projectId] = untrack(() => [workbench.projectKey, workbench.snapshot!.project.meta.id]);
    const positionKey = projectViewKey(projectId, 'note', path);
    let position: ReturnType<typeof trackEditorPosition> | undefined;
    const isCurrentNote = () =>
      active && ready && notePath === path && workbench.projectKey === projectKey;
    let mirror: CollabMirrorHandle | undefined;
    let offTextDelta: (() => void) | undefined;
    let offEphemeral: (() => void) | undefined;
    let offSyncStatus: (() => void) | undefined;
    const collabCompartment = new Compartment();
    const initialUpdate = untrack(() => externalUpdate?.nonce);
    consumedUpdate = initialUpdate;
    lastPersisted = '';
    collabMirror = undefined;
    ready = false;
    status = 'saved';
    error = '';
    content = '';

    function accept(next: string) {
      if (!active) return;
      const incoming = next.replace(/\r\n?/g, '\n');
      const activeId = activeHighlightCommentBlockId(view.state);
      const merged = controller.accept(incoming, (base, draft, inc) =>
        preserveActiveHighlight(draft, activeId, mergeNote(base, draft, inc)),
      );
      applyContent(
        view,
        preserveActiveHighlight(view.state.doc.toString(), activeId, merged),
      );
    }

    const controller = documentSave(
      async (draft, previous) => {
        const latest = (await window.ziegel.notes.read(path)).replace(
          /\r\n?/g,
          '\n',
        );
        const next = mergeNote(previous, draft, latest);
        const previousBlocks = new Map(
          highlightBlocks(previous).map((block) => [block.id, block.annotation]),
        );
        const latestBlocks = new Set(
          highlightBlocks(latest).map((block) => block.id),
        );
        const draftBlocks = new Map(
          highlightBlocks(draft).map((block) => [block.id, block.annotation]),
        );
        const changed = highlightBlocks(next).filter(
          (block) =>
            previousBlocks.has(block.id) &&
            latestBlocks.has(block.id) &&
            previousBlocks.get(block.id) !== block.annotation &&
            draftBlocks.has(block.id) &&
            draftBlocks.get(block.id) !== previousBlocks.get(block.id),
        );
        const index = new Map(
          sources.flatMap((source) =>
            source.highlights.map((highlight) => [highlight.id, source.id] as const),
          ),
        );
        const diskNext = canonicalizeHighlightComments(
          next,
          new Set(changed.map((block) => block.id)),
        );
        if (latest !== previous && latest !== lastPersisted) accept(latest);
        if (diskNext !== latest) {
          controller.markWriting(diskNext);
          lastPersisted = diskNext;
          await window.ziegel.notes.write(path, diskNext);
        }
        for (const block of changed) {
          const sourceId = index.get(block.id);
          if (sourceId)
            await window.ziegel.highlights.update(sourceId, block.id, {
              annotation: block.annotation,
            });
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
          history(),
          drawSelection(),
          dropCursor(),
          imageInput({
            acceptsFile: (name) => /\.(?:png|jpe?g)$/i.test(name),
            acceptsMime: (mime) => mime === 'image/png' || mime === 'image/jpeg',
            isActive: isCurrentNote,
            canInsert: (state, pos) =>
              !workbench.loading && canInsertNoteImage(state, pos),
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
              if (!isCurrentNote() || workbench.loading) return;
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
          noteExtensions,
          writingExtensions('markdown'),
          collabCompartment.of([]),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                if (mirror) void mirror.flush();
                else void controller.flush();
                return true;
              },
            },
            {
              key: 'Mod-e',
              preventDefault: true,
              run: () => {
                setMode(mode === 'Preview' ? 'Edit' : 'Preview');
                return true;
              },
            },
            ...completionKeymap,
            ...noteFormattingKeymap,
            ...markdownKeymap,
            ...searchKeymap.filter(({ key }) => key !== 'Mod-f'),
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet || update.docChanged) position?.save();
            if (
              !update.docChanged ||
              update.transactions.some(
                (transaction) =>
                  transaction.annotation(remoteNote) ||
                  transaction.annotation(collabRemoteAnnotation),
              )
            )
              return;
            content = update.state.doc.toString();
            if (
              update.transactions.every((transaction) =>
                transaction.annotation(noteEphemeralEdit),
              )
            )
              return;
            if (mirror) return;
            lastPersisted = '';
            controller.edit(content);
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
    const unregisterNoteEditor = workbench.registerNoteEditor(path, async () => {
      if (mirror) return mirror.flush();
      return controller.flushLatest();
    });
    untrack(() => onDirtyChange?.(false));

    void (async () => {
      const bufferedDeltas: Array<{ docId: string; delta: Uint8Array }> = [];
      const bufferedEphemeral: Array<{ docId: string; payload: Uint8Array }> =
        [];
      if (linkedRemoteId) {
        offTextDelta = window.ziegel.events.onSyncTextDelta?.((event) => {
          if (!active) return;
          if (mirror) {
            if (event.docId === mirror.docId)
              mirror.applyRemoteDelta(event.delta);
          } else {
            bufferedDeltas.push(event);
          }
        });
        offEphemeral = window.ziegel.events.onSyncEphemeral?.((event) => {
          if (!active) return;
          if (mirror) {
            if (event.docId === mirror.docId)
              mirror.applyRemoteEphemeral(event.payload);
          } else {
            bufferedEphemeral.push(event);
          }
        });
      }
      const opened = linkedRemoteId
        ? await window.ziegel.sync?.openMirror?.(path).catch(() => null)
        : null;
      if (!active) {
        if (opened) {
          void window.ziegel.sync?.closeMirror?.(opened.docId).catch(() => {});
        }
        return;
      }
      if (opened) {
        const instance = createCollabMirror({
          docId: opened.docId,
          initialSnapshot: opened.snapshot,
          readOnly: opened.readOnly,
          user: opened.user,
          remoteAnnotation: remoteNote.of(true),
          onLocalDelta: (delta) =>
            window.ziegel.sync.applyMirrorDelta(opened.docId, delta),
          onLocalEphemeral: (payload) => {
            void window.ziegel.sync
              .sendEphemeral(opened.docId, payload)
              .catch(() => {});
          },
          onError: () => {
            if (!active || !workbench.syncRemoteProjectId) return;
            status = 'error';
            onNotify?.('Could not save synced note changes.', 'error');
          },
          onRemoteTextApplied: (nextText) => {
            if (!active) return;
            content = nextText;
            const safePos = clampSelectionOutOfProtected(view.state);
            if (safePos !== null) {
              view.dispatch({
                selection: { anchor: safePos },
                annotations: [
                  remoteNote.of(true),
                  collabRemoteAnnotation.of(true),
                  Transaction.addToHistory.of(false),
                ],
              });
            }
          },
        });
        mirror = instance;
        collabMirror = instance;
        instance.attach(view);
        view.dispatch({
          effects: collabCompartment.reconfigure(instance.extension),
        });
        applyContent(view, instance.getText().replace(/\r\n?/g, '\n'));
        for (const event of bufferedDeltas) {
          if (event.docId === opened.docId)
            instance.applyRemoteDelta(event.delta);
        }
        for (const event of bufferedEphemeral) {
          if (event.docId === opened.docId)
            instance.applyRemoteEphemeral(event.payload);
        }
        offSyncStatus = window.ziegel.events.onSyncStatusUpdated?.((next) => {
          if (!active) return;
          instance.setReadOnly(
            next.role === 'viewer' ||
              next.state === 'fenced-update-required' ||
              next.state === 'paused' ||
              next.state === 'revoked',
          );
        });
      } else {
        offTextDelta?.();
        offTextDelta = undefined;
        offEphemeral?.();
        offEphemeral = undefined;
        const initial = await window.ziegel.notes.read(path);
        if (!active) return;
        accept(initial);
        const update = externalUpdate;
        if (update?.path === path && update.nonce !== initialUpdate) {
          accept(update.content);
          consumedUpdate = update.nonce;
        }
      }
      const saved = readViewState(positionKey);
      const selection = savedEditorSelection(saved, view.state.doc.length);
      if (selection) {
        view.dispatch({ selection });
        const safePos = clampSelectionOutOfProtected(view.state);
        if (safePos !== null) view.dispatch({ selection: { anchor: safePos } });
      }
      position = trackEditorPosition(view, positionKey, saved, () => jumpTarget?.path !== path);
      ready = true;
      void tick().then(() => {
        if (active) view.requestMeasure();
      });
    })().catch(() => {
      if (active) error = 'Could not open the note.';
    });

    return () => {
      active = false;
      offTextDelta?.();
      offEphemeral?.();
      offSyncStatus?.();
      if (mirror) {
        void window.ziegel.sync?.closeMirror?.(mirror.docId).catch(() => {});
      }
      void mirror?.destroy();
      if (collabMirror === mirror) collabMirror = undefined;
      unregisterNoteEditor();
      resizeObserver.disconnect();
      controller.close();
      position?.destroy();
      view.destroy();
    };
  });

  $effect(() => {
    const name =
      workbench.syncAccount?.user?.name || workbench.syncAccount?.user?.email;
    if (name && collabMirror) collabMirror.setUserName(name);
  });

  let academicWords = $derived(buildAcademicAllowlist(sources));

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
    const id = linkedSource?.id;
    const livePreview = mode !== 'Source';
    if (view)
      refreshNotes(view, {
        sources: available,
        notePath,
        loadImage,
        linkedSourceId: id,
        noteLinks: workbench.noteLinks,
        pageLabels,
        noteOptions: workbench.noteLinkOptions,
        openNote,
        livePreview,
        jump: onJumpToHighlight,
        openReader: onOpenSourceReader,
        openExternal,
      });
  });

  $effect(() => {
    const update = externalUpdate;
    const view = editor;
    const controller = save;
    if (
      !ready ||
      !view ||
      !controller ||
      collabMirror ||
      update?.path !== notePath ||
      update.nonce === consumedUpdate
    )
      return;
    consumedUpdate = update.nonce;
    untrack(() => {
      const incoming = update.content.replace(/\r\n?/g, '\n');
      if (lastPersisted && incoming === lastPersisted) return;
      lastPersisted = '';
      const activeId = activeHighlightCommentBlockId(view.state);
      const merged = controller.accept(incoming, (base, draft, inc) =>
        preserveActiveHighlight(draft, activeId, mergeNote(base, draft, inc)),
      );
      applyContent(
        view,
        preserveActiveHighlight(view.state.doc.toString(), activeId, merged),
      );
    });
  });

  $effect(() => {
    const target = jumpTarget;
    if (!ready || target?.path !== notePath) return;
    let active = true;
    void tick().then(() => {
      if (!active || jumpTarget?.nonce !== target.nonce) return;
      onConsumeJumpTarget?.(target.nonce);
      const view = editor;
      if (view && mode !== 'Preview') {
        const block = highlightBlocks(view.state.doc.toString()).find(
          (block) => block.id === target.highlightId,
        );
        if (block) {
          view.dispatch({
            effects: EditorView.scrollIntoView(block.start, { y: 'center' }),
          });
        }
      }
      if (mode === 'Preview' || mode === 'Split') {
        root
          ?.querySelector(
            `.note-prose .hl-block [data-block="${CSS.escape(target.highlightId)}"]`,
          )
          ?.closest('.hl-block')
          ?.scrollIntoView({ block: 'center' });
      }
    });
    return () => {
      active = false;
    };
  });

  function setMode(choice: Mode) {
    mode = choice;
    if (choice !== 'Preview') {
      void tick().then(() => editor?.requestMeasure());
    }
  }

  async function blockAction(id: string, action: string) {
    closeOpenMenus();
    try {
      if (action === 'unlink' && editor && save) {
        const block = highlightBlocks(content).find(
          (candidate) => candidate.id === id,
        );
        if (!block) return;
        const body = content.slice(block.bodyStart, block.bodyEnd).trimEnd();
        editor.dispatch({
          changes: { from: block.start, to: block.end, insert: body },
          annotations: noteInternalEdit.of(true),
          userEvent: 'delete',
        });
        await (collabMirror ? collabMirror.flush() : save.flush());
        return;
      }
      if (action === 'remove' && editor && save) {
        const block = highlightBlocks(content).find(
          (candidate) => candidate.id === id,
        );
        if (!block) return;
        let from = block.start;
        let to = block.end;
        if (content.slice(to, to + 2) === '\n\n') to += 2;
        else if (content.slice(to, to + 1) === '\n') to += 1;
        else if (from >= 2 && content.slice(from - 2, from) === '\n\n') from -= 2;
        else if (from >= 1 && content.slice(from - 1, from) === '\n') from -= 1;
        editor.dispatch({
          changes: { from, to, insert: '' },
          annotations: noteInternalEdit.of(true),
          userEvent: 'delete',
        });
        await (collabMirror ? collabMirror.flush() : save.flush());
        return;
      }
      const source = sources.find((candidate) =>
        candidate.highlights.some((highlight) => highlight.id === id),
      );
      if (!source) return;
      if (action === 'delete') {
        if (collabMirror) await collabMirror.flush();
        else if (save && !(await save.flush())) return;
        await window.ziegel.highlights.delete(source.id, id);
      } else {
        const color = colors.find((candidate) => candidate === action);
        if (color) {
          if (collabMirror) await collabMirror.flush();
          else if (save && !(await save.flush())) return;
          await window.ziegel.highlights.update(source.id, id, { color });
        }
      }
    } catch {
      onNotify?.('Could not update the highlight.', 'error');
    }
  }

  function handleClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    closeOpenMenus(event.target);

    const checkbox = event.target.closest<HTMLInputElement>(
      'input[data-task-index]',
    );
    if (checkbox && editor) {
      const idx = Number(checkbox.dataset.taskIndex);
      if (Number.isInteger(idx) && idx >= 0) {
        const next = toggleTaskInMarkdown(content, idx);
        if (next !== null && next !== content) {
          editor.dispatch({
            changes: editorChange(content, next),
            userEvent: 'input',
          });
        }
      }
      return;
    }

    const target = event.target.closest<HTMLElement>(
      '[data-ziegel], [data-source], [data-external], [data-action], [data-note-path]',
    );
    if (!target) return;
    event.preventDefault();
    const inCurrentPane = event.metaKey || event.ctrlKey;
    if (target.dataset.notePath) {
      openNote(target.dataset.notePath);
    } else if (target.dataset.ziegel) {
      const link = parseZiegelLink(target.dataset.ziegel);
      if (link)
        onJumpToHighlight(
          link.sourceId,
          link.page,
          link.highlightId,
          inCurrentPane,
        );
    } else if (target.dataset.source) {
      onOpenSourceReader(target.dataset.source, inCurrentPane);
    } else if (target.dataset.action && target.dataset.block) {
      void blockAction(target.dataset.block, target.dataset.action);
    } else if (target instanceof HTMLAnchorElement) {
      openExternal(target.href);
    }
  }
</script>

<svelte:window
  onpointerdown={(event) => {
    if (event.target instanceof Element) closeOpenMenus(event.target);
  }}
/>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Delegates events from rendered Markdown buttons and links.) -->
<div
  bind:this={root}
  role="region"
  aria-label="Markdown note editor"
  class="note-editor flex h-full min-h-0 min-w-0 flex-col bg-background"
  class:note-source-mode={mode === 'Source'}
  onclick={handleClick}
  onkeydown={(event) => {
    if (event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (collabMirror) void collabMirror.flush();
      else void save?.flush();
    } else if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'e'
    ) {
      event.preventDefault();
      setMode(mode === 'Preview' ? 'Edit' : 'Preview');
    } else if (event.key === 'Escape') {
      closeOpenMenus();
    }
  }}
>
  <div class="chrome flex h-8 shrink-0 items-center gap-2 border-b px-2 text-xs">
    {#if linkedSource}
      {@const source = linkedSource}
      <button
        type="button"
        class="flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        title={source.title}
        onclick={(event) => onOpenSourceReader(source.id, event.metaKey || event.ctrlKey)}
      >
        <BookOpen class="shrink-0" size={12} strokeWidth={1.75} />
        <span class="truncate"
          >{[byline(source), source.title].filter(Boolean).join(' · ')}</span
        >
      </button>
    {/if}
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
      hidden={!ready || mode === 'Preview'}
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
    {:else if mode === 'Preview' || mode === 'Split'}
      <div
        class="min-h-0 min-w-0 flex-1 overflow-auto"
        class:border-l={mode === 'Split'}
      >
        <article
          use:mountNoteImages={{ html, load: loadImage }}
          class="note-prose mx-auto max-w-[72ch] px-[clamp(16px,6%,40px)] pt-8 pb-[40vh]"
        >
          {@html html}
        </article>
      </div>
    {/if}
  </div>
  {#if ready}
    {#key notePath}
      <details class="shrink-0 border-t font-sans text-xs">
        <summary
          class="cursor-pointer px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Backlinks <span class="ml-1 tabular-nums">{backlinks.length}</span>
        </summary>
        <div class="max-h-[25vh] overflow-y-auto px-2 pb-2">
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
          {:else}
            <p class="px-2 py-1 text-muted-foreground">No backlinks yet</p>
          {/each}
        </div>
      </details>
    {/key}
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
  .note-editor :global(.cm-line.note-heading),
  .note-prose :global(:is(h1, h2, h3, h4, h5, h6)) {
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

  /* Lists & interactive task checkboxes */
  .note-editor :global(.note-bullet) {
    display: inline-block;
    width: 0.75em;
    color: var(--muted-foreground);
    text-align: center;
    user-select: none;
  }
  .note-editor :global(.note-list-mark) {
    color: var(--muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .note-editor :global(.note-task-checkbox),
  .note-prose :global(.note-preview-checkbox) {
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
  .note-editor :global(.note-task-checkbox:hover),
  .note-prose :global(.note-preview-checkbox:hover) {
    border-color: var(--primary);
  }
  .note-editor :global(.note-task-checkbox:checked),
  .note-prose :global(.note-preview-checkbox:checked) {
    background: var(--primary);
    border-color: var(--primary);
  }
  .note-editor :global(.note-task-checkbox:checked::after),
  .note-prose :global(.note-preview-checkbox:checked::after) {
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
    border-left: 2px solid var(--border);
    padding-left: 14px;
    color: var(--muted-foreground);
  }
  .note-editor :global(.cm-line.note-blockquote-nested) {
    border-left-width: 3px;
    padding-left: 20px;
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
    padding: 12px 0;
    margin: 0;
    cursor: text;
  }
  .note-editor :global(.note-table-widget > .note-table-wrap) {
    margin: 0;
  }
  .note-editor :global(.note-table-wrap table) {
    width: 100%;
    border-collapse: collapse;
    font: 14px/1.5 var(--font-sans, sans-serif);
  }
  .note-editor :global(.note-table-wrap th),
  .note-editor :global(.note-table-wrap td) {
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    border-right: 1px solid var(--border);
    text-align: left;
    vertical-align: top;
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

  /* Synced Highlight Blocks in CodeMirror (unified card across cap + lines + footer) */
  /* Use wrapper padding — never vertical margin — on CM6 block widgets so HeightMap hit-testing and cursor motion stay exact. */
  .note-editor :global(.hl-cap-wrap) {
    padding-top: 12px;
    margin: 0;
    cursor: text;
  }
  .note-editor :global(.hl-foot-wrap) {
    padding-bottom: 12px;
    margin: 0;
    cursor: text;
  }
  .note-editor :global(.hl-cap),
  .note-editor :global(.hl-foot),
  .note-editor :global(.cm-line.hl-block) {
    --hl: var(--hl-amber);
    border-left: 3px solid var(--hl);
    background: color-mix(
      in oklab,
      var(--hl) var(--hl-tint-mix, 12%),
      var(--background)
    );
  }
  .note-editor :global(:is(.hl-cap, .hl-foot, .cm-line.hl-block)[data-color='ziegel']) {
    --hl: var(--hl-ziegel);
  }
  .note-editor :global(:is(.hl-cap, .hl-foot, .cm-line.hl-block)[data-color='sage']) {
    --hl: var(--hl-sage);
  }
  .note-editor :global(:is(.hl-cap, .hl-foot, .cm-line.hl-block)[data-color='slate']) {
    --hl: var(--hl-slate);
  }
  .note-editor :global(:is(.hl-cap, .hl-foot, .cm-line.hl-block)[data-orphan]) {
    --hl: var(--muted-foreground);
    border-left-style: dashed;
    background: var(--muted);
  }
  .note-editor :global(.hl-cap) {
    position: relative;
    margin: 0;
    min-height: 10px;
    padding: 4px 12px 0 14px;
    border-radius: 0 6px 0 0;
    cursor: text;
  }
  .note-editor :global(.hl-foot) {
    margin: 0;
    min-height: 10px;
    padding: 2px 12px 8px 14px;
    border-radius: 0 0 6px 0;
    cursor: text;
  }
  .note-editor :global(.hl-add-note) {
    display: inline-block;
    margin-top: 2px;
    padding: 1px 0;
    font: 12px/1.4 var(--font-sans, sans-serif);
    color: var(--muted-foreground);
    opacity: 0.7;
    cursor: pointer;
    transition: opacity 100ms, color 100ms;
  }
  .note-editor :global(.hl-add-note:hover) {
    opacity: 1;
    color: var(--foreground);
  }
  .note-editor :global(.cm-line.hl-block) {
    padding-inline: 14px 32px;
    margin: 0;
  }
  .note-editor :global(.cm-line.hl-block.hl-quote) {
    color: var(--foreground);
  }
  .note-editor :global(.cm-line.hl-block.hl-spacer) {
    font-size: 6px;
    line-height: 1;
    user-select: none;
  }
  .note-editor :global(.cm-line.hl-block.hl-meta) {
    padding-top: 2px;
    padding-bottom: 2px;
    font: 12px/1.35 var(--font-sans, sans-serif);
    color: var(--muted-foreground);
  }
  .note-editor :global(.cm-line.hl-block.hl-meta .page-link) {
    font-size: 12px;
    margin-left: -3px;
  }
  .note-editor :global(.cm-line.hl-block.hl-comment) {
    font: 400 13px/1.55 var(--font-sans, sans-serif);
    color: color-mix(in oklab, var(--foreground) 86%, transparent);
    padding-top: 2px;
  }
  .note-editor :global(.cm-line.hl-block.hl-comment-empty) {
    font-size: 13px;
    line-height: 1.25;
  }
  .note-editor :global(.cm-line.hl-block.hl-marker) {
    color: var(--muted-foreground);
    font: 11px/1.5 var(--font-mono, monospace);
  }
  .note-editor :global(.cm-line.hl-block.hl-source-first) {
    border-radius: 0 6px 0 0;
    padding-top: 6px;
  }
  .note-editor :global(.cm-line.hl-block.hl-source-last) {
    border-radius: 0 0 6px 0;
    padding-bottom: 6px;
  }

  /* Highlight actions menu */
  .note-editor :global(.note-block-actions) {
    position: absolute;
    top: 4px;
    right: 6px;
    font: 12px var(--font-sans, sans-serif);
    z-index: 5;
  }
  .note-editor :global(.note-block-actions summary) {
    list-style: none;
    cursor: pointer;
    padding: 1px 6px;
    border-radius: 4px;
    color: var(--muted-foreground);
    opacity: 0.35;
    transition: opacity 100ms, background-color 100ms;
  }
  .note-editor :global(.note-block-actions summary::-webkit-details-marker) {
    display: none;
  }
  .note-editor :global(.hl-cap:hover .note-block-actions summary),
  .note-editor :global(.hl-block:hover .note-block-actions summary),
  .note-editor :global(.note-block-actions:is(:focus-within, [open]) summary),
  .note-editor :global(.note-block-actions summary:hover) {
    opacity: 1;
    background: var(--accent);
    color: var(--foreground);
  }
  .note-editor :global(.note-block-actions div) {
    position: absolute;
    right: 0;
    top: calc(100% + 2px);
    display: grid;
    gap: 5px;
    width: 136px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: var(--ziegel-shadow-popover);
  }
  .note-editor :global(.note-block-actions button) {
    text-align: left;
    padding: 2px 4px;
    border-radius: 4px;
    font-size: 12px;
  }
  .note-editor :global(.note-block-actions button:hover) {
    background: var(--accent);
  }
  .note-editor :global(.note-block-actions button.note-block-action-destructive) {
    color: var(--destructive);
  }
  .note-editor :global(.note-block-actions span) {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 2px;
  }
  .note-editor :global(.note-block-actions span button) {
    width: 14px;
    height: 14px;
    padding: 0;
    border-radius: 50%;
    box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.14);
  }
  :global(.dark) .note-editor :global(.note-block-actions span button) {
    box-shadow: inset 0 0 0 1px oklch(1 0 0 / 0.16);
  }
  .note-editor :global(.note-block-actions span button[data-active]) {
    outline: 2px solid var(--dot, var(--foreground));
    outline-offset: 2px;
  }

  /* Citations, orphan labels & hover cards */
  .note-editor :global(.note-orphan-label) {
    color: var(--muted-foreground);
    font: 500 12px/1.35 var(--font-sans, sans-serif);
  }
  .note-editor :global(.note-citation) {
    color: var(--ziegel-link);
    font: 500 0.9em var(--font-sans, sans-serif);
    cursor: pointer;
  }
  .note-editor :global(.note-citation-wrap) {
    position: relative;
    display: inline-block;
  }
  .note-editor :global(.note-hover-card),
  .note-prose :global(.note-citation-card) {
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
  .note-prose :global(.note-citation-card) {
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 3;
    visibility: hidden;
    border: 1px solid var(--border);
    box-shadow: var(--ziegel-shadow-popover);
  }
  .note-prose :global(.note-citation-wrap:is(:hover, :focus-within) .note-citation-card) {
    visibility: visible;
    transition: visibility 0s 300ms;
  }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) span) {
    font-size: 12px;
    color: var(--muted-foreground);
  }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) button) {
    justify-self: start;
    border-radius: 4px;
    padding: 2px 6px;
    color: var(--ziegel-link);
    font-weight: 500;
    font-size: 12px;
  }
  .note-editor :global(:is(.note-citation-card, .note-hover-card) button:hover) {
    background: var(--accent);
  }

  /* ───────────── Preview Mode (.note-prose) ───────────── */
  .note-prose {
    font: 15px/1.65 var(--ziegel-note-font, Georgia, serif);
    overflow-wrap: anywhere;
  }
  .note-prose :global(h1) {
    font-size: 22px;
    line-height: 1.27;
    margin-top: 28px;
    margin-bottom: 10px;
  }
  .note-prose :global(h2) {
    font-size: 18px;
    line-height: 1.35;
    margin-top: 24px;
    margin-bottom: 8px;
  }
  .note-prose :global(h3) {
    font-size: 15.5px;
    line-height: 1.4;
    margin-top: 20px;
    margin-bottom: 6px;
  }
  .note-prose :global(h4) {
    font-size: 14.5px;
    margin-top: 16px;
    margin-bottom: 4px;
  }
  .note-prose :global(h5),
  .note-prose :global(h6) {
    font-size: 13.5px;
    margin-top: 14px;
    margin-bottom: 4px;
    color: var(--muted-foreground);
  }
  .note-prose :global(:is(h1, h2, h3):first-child) {
    margin-top: 0;
  }
  .note-prose :global(:is(p, ul, ol, pre, blockquote, .note-table-wrap) + :is(p, ul, ol, pre, blockquote, .note-table-wrap)) {
    margin-top: 0.75em;
  }
  .note-prose :global(ul) {
    list-style: disc;
    padding-left: 1.5em;
  }
  .note-prose :global(ul:has(> li > input[type='checkbox'])) {
    list-style: none;
    padding-left: 0.25em;
  }
  .note-prose :global(ol) {
    list-style: decimal;
    padding-left: 1.5em;
  }
  .note-prose :global(li + li) {
    margin-top: 0.2em;
  }
  .note-prose :global(li::marker) {
    color: var(--muted-foreground);
  }
  .note-prose :global(li:has(> input[type='checkbox']:checked)) {
    color: var(--muted-foreground);
  }
  .note-prose :global(hr) {
    margin: 1.5rem 0;
    border-color: var(--border);
  }
  .note-prose :global(strong) {
    font-weight: 700;
  }
  .note-prose :global(del) {
    color: var(--muted-foreground);
  }
  .note-prose :global(blockquote) {
    border-left: 2px solid var(--border);
    padding-left: 12px;
    color: var(--muted-foreground);
  }
  .note-prose :global(a) {
    color: var(--ziegel-link);
    text-decoration: underline;
    text-underline-offset: 3px;
    text-decoration-color: color-mix(in oklab, var(--ziegel-link) 45%, transparent);
  }
  .note-prose :global(a:hover) {
    text-decoration-color: var(--ziegel-link);
  }
  .note-prose :global(:is(pre, code)) {
    background: var(--muted);
    border-radius: 4px;
    font: 0.85em/1.6 var(--font-mono, monospace);
    font-variant-ligatures: none;
  }
  .note-prose :global(code) {
    padding: 1px 4px;
  }
  .note-prose :global(pre) {
    padding: 12px;
    overflow: auto;
    border-radius: 6px;
  }
  .note-prose :global(pre code) {
    padding: 0;
    font-size: inherit;
    background: transparent;
  }
  .note-prose :global(.hl-block) {
    position: relative;
  }
  .note-prose :global(.hl-block blockquote) {
    border: 0;
    padding: 0;
    color: var(--foreground);
  }
  .note-prose :global(.hl-block blockquote ~ :is(p, ul, ol)) {
    font: 13px/1.55 var(--font-sans, sans-serif);
    color: color-mix(in oklab, var(--foreground) 86%, transparent);
  }
  .note-prose :global(.hl-block p:has(> .page-link, > .note-orphan-label)) {
    margin-top: 4px;
    font: 12px/1.35 var(--font-sans, sans-serif);
    color: var(--muted-foreground);
  }
  .note-prose :global(.hl-block p:has(> .page-link, > .note-orphan-label) + *) {
    margin-top: 8px;
  }
</style>
