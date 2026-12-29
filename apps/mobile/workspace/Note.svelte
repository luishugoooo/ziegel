<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { Compartment, EditorState, Transaction } from '@codemirror/state';
  import { EditorView } from '@codemirror/view';
  import { type MarkdownCitationContext, markdownCitationContext } from '@ziegel/editor/citations';
  import { renderNoteMath } from '@ziegel/editor/katex';
  import { EditorBridge } from '../src/workspace/editorBridge';
  import { collabRemoteAnnotation } from '@ziegel/editor/loro';
  import {
    createMarkdownEditor,
    createNoteImageLoader,
    getSourceLookups,
    markdownFormattingState,
    type NoteContext,
    refreshNotes,
    revealNoteHighlight,
  } from '@ziegel/editor/markdown';
  import { createNoteLinkIndex, noteTitleKey } from '@ziegel/editor/markdown/syntax';
  import type { Collection, NoteSummary, SourceItem } from '@ziegel/shared';
  import NoteToolbar from './NoteToolbar.svelte';
  import {
    attachTouchKeyboardRecovery,
    type TouchKeyboardController,
  } from './touch-keyboard';
  import { callHostRpc, onHostMessage, readHostBlob, sendToHost } from './webview-rpc';

  interface EditorContextPayload {
    workspaceId: string;
    notePath?: string;
    sources: SourceItem[];
    noteCollections: Collection[];
    noteSummaries: NoteSummary[];
    noteImages: Array<[string, string]>;
    pageLabels: Array<[string, string[] | null]>;
    noteEntries: Array<{ docId: string; path: string }>;
  }

  interface InitPayload {
    docId: string;
    text: string;
    writable: boolean;
    live: boolean;
    context: EditorContextPayload;
  }

  const access = new Compartment();
  const bridge = new EditorBridge(false);
  function permissions(writable: boolean) {
    return [EditorState.readOnly.of(!writable), EditorView.editable.of(writable)];
  }

  let parent = $state.raw<HTMLDivElement | null>(null);
  let editor = $state.raw<EditorView | null>(null);
  let docId = $state.raw('');
  let initialText = $state.raw<string | null>(null);
  let writable = $state.raw(false);
  let live = $state.raw(true);
  let ctxPayload = $state.raw<EditorContextPayload | null>(null);
  let marks = $state.raw<ReturnType<typeof markdownFormattingState>>();
  let cite = $state.raw<MarkdownCitationContext | null>(null);
  let cell = $state.raw<EditorView | null>(null);
  let reveal = $state.raw<{ id: string; nonce: number } | null>(null);
  let touchKeyboard: TouchKeyboardController | null = null;
  const dismiss = () => (cite = null);

  onMount(() => {
    const off = onHostMessage((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'init') {
        const init = msg as unknown as InitPayload;
        docId = init.docId;
        initialText = init.text;
        writable = init.writable;
        live = init.live;
        ctxPayload = init.context;
        cite = null;
      } else if (msg.type === 'ack') {
        bridge.acknowledge(msg.seen);
      } else if (msg.type === 'remote-edits') {
        const view = editor;
        if (!view) return;
        view.dispatch({
          changes: bridge.receive(msg, view.state.doc.length),
          annotations: [collabRemoteAnnotation.of(true), Transaction.addToHistory.of(false)],
          filter: false,
        });
        sendToHost({ type: 'ack', docId, seen: msg.seq });
      } else if (msg.type === 'set-writable' && typeof msg.writable === 'boolean') {
        writable = msg.writable;
      } else if (msg.type === 'set-live' && typeof msg.live === 'boolean') {
        cite = null;
        live = msg.live;
      } else if (msg.type === 'set-context' && msg.context) {
        ctxPayload = msg.context as EditorContextPayload;
      } else if (msg.type === 'reveal-highlight' && typeof msg.id === 'string') {
        reveal = { id: msg.id, nonce: Date.now() };
      } else if (msg.type === 'keyboard-hidden') {
        touchKeyboard?.notifyKeyboardHidden();
      } else if (msg.type === 'keyboard-shown') {
        touchKeyboard?.notifyKeyboardShown();
      }
    });
    sendToHost({ type: 'ready' });
    return off;
  });

  const links = $derived.by(() => {
    const summaries = ctxPayload?.noteSummaries ?? [];
    const noteCollections = ctxPayload?.noteCollections ?? [];
    const collections = new Map(noteCollections.map(({ id, name }) => [id, name]));
    const counts = new Map<string, number>();
    for (const { title } of summaries) {
      const key = noteTitleKey(title);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const collator = new Intl.Collator(undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    const generated = /^notes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/i;
    return {
      noteLinks: createNoteLinkIndex(summaries),
      noteOptions: summaries
        .map((note) => {
          const grouping = note.collectionIds
            .map((cid) => collections.get(cid))
            .filter(Boolean)
            .join(', ');
          const duplicate = (counts.get(noteTitleKey(note.title)) ?? 0) > 1;
          const readablePath = generated.test(note.path) ? '' : note.path;
          const detail =
            duplicate || (!grouping && readablePath)
              ? [grouping, readablePath || note.path].filter(Boolean).join(' · ')
              : grouping;
          return { note, detail };
        })
        .sort(
          (left, right) =>
            collator.compare(left.note.title, right.note.title) ||
            collator.compare(left.note.path, right.note.path),
        ),
    };
  });

  const imageMap = $derived(new Map(ctxPayload?.noteImages ?? []));
  const pageLabelsMap = $derived(new Map(ctxPayload?.pageLabels ?? []));

  const imageWorkspace = $derived(ctxPayload?.workspaceId ?? '');
  const loadImage = $derived.by(() => {
    const abort = new AbortController();
    const workspaceId = imageWorkspace;
    return {
      dispose: () => abort.abort(),
      load: createNoteImageLoader(async (path) => {
        const hash = imageMap.get(path);
        if (!hash || !workspaceId) throw new Error('Image unavailable.');
        return readHostBlob(workspaceId, hash, abort.signal, 'png');
      }),
    };
  });
  $effect(() => {
    return loadImage.dispose;
  });

  const context = $derived.by<NoteContext>(() => {
    const sources = ctxPayload?.sources ?? [];
    const entries = ctxPayload?.noteEntries ?? [];
    const jump: NoteContext['jump'] = (sourceId, page, highlightId, _, hash) => {
      const source = getSourceLookups(sources).byId.get(sourceId);
      if (!source) {
        sendToHost({ type: 'notify', message: 'Source unavailable.' });
        return;
      }
      const h = source.highlights.find((item) => item.id === highlightId);
      const target = h?.anchor.kind === 'pdf' ? h.anchor.page : page;
      sendToHost({
        type: 'jump',
        sourceId,
        page: target,
        highlightId: h?.id,
        hash: h?.attachmentSha256 ?? hash,
      });
    };
    return {
      ...links,
      sources,
      notePath: ctxPayload?.notePath,
      livePreview: live,
      activeCitationFrom: cite?.from,
      loadImage: loadImage.load,
      pageLabels: pageLabelsMap,
      jump,
      openReader: (sourceId) => jump(sourceId, undefined),
      openNote(path) {
        const target = entries.find((item) => item.path === path);
        if (target) sendToHost({ type: 'open-note', docId: target.docId });
      },
      openExternal(url) {
        sendToHost({ type: 'open-external', url });
      },
      onNotify: (message) => sendToHost({ type: 'notify', message }),
      highlights: {
        canEdit: (h) => h.anchor.kind === 'pdf',
        async update(sourceId, highlightId, changes) {
          sendToHost({ type: 'update-highlight', sourceId, highlightId, changes });
        },
        async delete(sourceId, highlightId) {
          sendToHost({ type: 'delete-highlight', sourceId, highlightId });
        },
      },
    };
  });

  $effect(() => {
    const currentDocId = docId;
    if (!currentDocId || initialText === null || !parent) return;
    return untrack(() => {
      if (!parent || initialText === null) return;
      const view = createMarkdownEditor({
        parent,
        doc: initialText,
        selection: { anchor: initialText.length },
        nativeSelection: true,
        keyboardShortcuts: false,
        dragAndDrop: false,
        preview: {
          tables: 'interactive',
          onTableEditor(active) {
            cell = active;
            if (active || editor) marks = markdownFormattingState((active ?? editor!).state);
            cite = null;
          },
          hoverCards: false,
          openLinksOnClick: true,
          highlightTransfer: false,
          renderMath: renderNoteMath,
        },
        extensions: [
          EditorView.contentAttributes.of({ 'aria-label': 'Markdown' }),
          access.of(permissions(writable)),
          EditorState.changeFilter.of(
            (tr) => !tr.docChanged || (writable && !tr.startState.readOnly),
          ),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged && !update.selectionSet) return;
            const remote = update.transactions.some((tr) => tr.annotation(collabRemoteAnnotation));
            if (update.docChanged && !remote) {
              sendToHost({ type: 'edits', docId: currentDocId, ...bridge.send(update.changes) });
            }
            if (cell) return;
            marks = markdownFormattingState(update.state);
            const next = markdownCitationContext(update.state);
            if (remote) cite = cite && next;
            else cite = update.transactions.some((tr) => tr.isUserEvent('input.complete')) ? null : next;
          }),
        ],
      });
      editor = view;
      marks = markdownFormattingState(view.state);
      const noteRoot = view.dom.closest<HTMLElement>('.note');
      const keyboard = noteRoot ? attachTouchKeyboardRecovery(noteRoot, view) : null;
      touchKeyboard = keyboard;
      const viewport = window.visualViewport;
      const resize = () => {
        if (!viewport) return;
        const bottom = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
        noteRoot?.style.setProperty('--keyboard', `${bottom}px`);
        keyboard?.syncViewportInset(bottom);
      };
      const observer = new ResizeObserver(() => {
        view.requestMeasure();
        if (cell?.hasFocus) cell.dispatch({ scrollIntoView: true });
        else if (view.hasFocus) view.dispatch({ scrollIntoView: true });
      });
      observer.observe(parent);
      resize();
      viewport?.addEventListener('resize', resize);
      viewport?.addEventListener('scroll', resize);
      return () => {
        observer.disconnect();
        viewport?.removeEventListener('resize', resize);
        viewport?.removeEventListener('scroll', resize);
        keyboard?.destroy();
        if (touchKeyboard === keyboard) touchKeyboard = null;
        editor = null;
        view.destroy();
      };
    });
  });

  $effect(() => {
    const view = editor;
    if (!view || !docId) return;
    if (view.state.readOnly === writable) {
      view.dispatch({ effects: access.reconfigure(permissions(writable)) });
      cite = null;
    }
    refreshNotes(view, context);
  });

  $effect(() => {
    if (!reveal || !editor) return;
    live = true;
    cite = null;
    const targetId = reveal.id;
    const frame = requestAnimationFrame(() => {
      if (editor) revealNoteHighlight(editor, targetId);
    });
    return () => cancelAnimationFrame(frame);
  });
</script>

<section class="note">
  {#if !docId}
    <p>Waiting for this note to sync…</p>
  {/if}
  <div class="note-editor" bind:this={parent}></div>
  {#if writable && marks && editor}
    <NoteToolbar
      view={cell ?? editor}
      parent={editor}
      {context}
      {marks}
      {cite}
      {dismiss}
      prepareCatalog={() => sendToHost({ type: 'prepare-catalog' })}
      pickNoteImage={() => callHostRpc<{ asset: string; name: string } | null>('pickNoteImage')}
      notify={(message) => sendToHost({ type: 'notify', message })}
    />
  {/if}
</section>
