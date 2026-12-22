<script lang="ts">
  import { untrack } from 'svelte';
  import { Compartment, EditorState, Transaction } from '@codemirror/state';
  import { EditorView } from '@codemirror/view';
  import { type MarkdownCitationContext, markdownCitationContext } from '@ziegel/editor/citations';
  import { renderNoteMath } from '@ziegel/editor/katex';
  import { collabRemoteAnnotation, editorChange } from '@ziegel/editor/loro';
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
  import type { SourceHighlight, SourceItem } from '@ziegel/shared';
  import { Eye, FileCode2, X } from 'lucide-svelte';
  import { device, readBlob } from './bridge';
  import type { Project } from './project';
  import Tool from './Tool.svelte';
  import type { Jump } from './Reader.svelte';
  import NoteToolbar from './NoteToolbar.svelte';
  interface Props {
    project: Project;
    reveal?: { id: string };
    id: string;
    open: (s: SourceItem, jump?: Jump, hash?: string) => void;
    show: (id: string) => void;
    confirmDelete: (highlight: SourceHighlight) => void;
    close: () => void;
  }
  const access = new Compartment();
  function permissions(writable: boolean) {
    return [EditorState.readOnly.of(!writable), EditorView.editable.of(writable)];
  }
  function currentHighlight(project: Project, sourceId: string, id: string) {
    const source = project.projection?.project.sources.find((s) => s.id === sourceId);
    const mark = source?.highlights.find((h) => h.id === id);
    if (!source || !mark) throw new Error('Highlight unavailable.');
    return { source, mark };
  }
  let { project, id, open, show, close, reveal, confirmDelete }: Props = $props();
  let parent = $state.raw<HTMLDivElement | null>(null);
  let editor = $state.raw<EditorView | null>(null);
  let live = $state.raw(true);
  let marks = $state.raw<ReturnType<typeof markdownFormattingState>>();
  let cite = $state.raw<MarkdownCitationContext | null>(null);
  let cell = $state.raw<EditorView | null>(null);
  const dismiss = () => (cite = null);
  $effect(() => {
    const key = id;
    void project.openNote(key).catch((error) => project.fail(error));
    return () => project.closeNote(key);
  });
  const note = $derived($project.notes.get(id));
  const projection = $derived($project.projection);
  const entry = $derived($project.noteEntries.find((e) => e.docId === id));
  const writable = $derived($project.writable && !!entry);
  const noteCollections = $derived(projection?.project.noteCollections);
  const summaries = $derived($project.noteSummaries);
  const links = $derived.by(() => {
    const collections = new Map((noteCollections ?? []).map(({ id, name }) => [id, name]));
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
  const images = $derived($project.noteImages);
  const loadImage = $derived.by(() => {
    const abort = new AbortController();
    return {
      dispose: () => abort.abort(),
      load: createNoteImageLoader(async (path) => {
        const hash = images.get(path);
        if (!hash) throw new Error('Image unavailable.');
        return readBlob(project.ref.id, hash, abort.signal, 'png');
      }),
    };
  });
  $effect(() => {
    return loadImage.dispose;
  });
  const context = $derived.by<NoteContext>(() => {
    const sources = projection?.project.sources ?? [];
    const jump: NoteContext['jump'] = (sourceId, page, highlightId, _, hash) => {
      const source = getSourceLookups(sources).byId.get(sourceId);
      if (!source) return project.fail('Source unavailable.');
      const h = source.highlights.find((item) => item.id === highlightId);
      const target = h?.anchor.kind === 'pdf' ? h.anchor.page : page;
      open(source, target ? { page: target, highlight: h?.id } : undefined, h?.attachmentSha256 ?? hash);
    };
    return {
      ...links,
      sources,
      notePath: entry?.path,
      livePreview: live,
      activeCitationFrom: cite?.from,
      loadImage: loadImage.load,
      pageLabels: $project.pageLabels,
      jump,
      openReader: (sourceId) => jump(sourceId, undefined),
      openNote(path) {
        const target = project.noteEntries.find((item) => item.path === path);
        if (target) show(target.docId);
      },
      openExternal(url) {
        void device.openExternal(url).catch((error) => project.fail(error));
      },
      onNotify: (message) => project.fail(message),
      highlights: {
        canEdit: (h) => h.anchor.kind === 'pdf',
        async update(sourceId, id, changes) {
          const { source, mark } = currentHighlight(project, sourceId, id);
          project.highlight(source, {
            ...mark,
            ...changes,
            updatedAt: new Date().toISOString(),
          });
        },
        async delete(sourceId, id) {
          confirmDelete(currentHighlight(project, sourceId, id).mark);
        },
      },
    };
  });
  $effect(() => {
    if (!note || !parent) return;
    return untrack(() => {
      if (!parent || !note) return;
      const view = createMarkdownEditor({
        parent: parent,
        doc: note.text.toString(),
        selection: { anchor: note.text.length },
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
          access.of(permissions(project.writable)),
          EditorState.changeFilter.of(
            (tr) => !tr.docChanged || (project.writable && !tr.startState.readOnly),
          ),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged && !update.selectionSet) return;
            const remote = update.transactions.some((tr) => tr.annotation(collabRemoteAnnotation));
            if (update.docChanged && !remote) {
              try {
                project.editNote(id, update.changes);
              } catch (error) {
                // The rejected edit's citation offsets are invalid in the restored note.
                cite = null;
                project.fail(error);
                return;
              }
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
      const unsubscribe = project.watchNote(id, (value) => {
        const before = view.state.doc.toString();
        if (before === value) return;
        view.dispatch({
          changes: editorChange(before, value),
          annotations: [collabRemoteAnnotation.of(true), Transaction.addToHistory.of(false)],
          // Preserve the exact CRDT text, including changes to a hidden note identity.
          filter: false,
        });
      });
      const viewport = window.visualViewport;
      const resize = () => {
        if (!viewport) return;
        const bottom = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
        view.dom.closest<HTMLElement>('.note')?.style.setProperty('--keyboard', `${bottom}px`);
      };
      // WKWebView can overlay the keyboard while Android resizes the layout.
      // The toolbar and open pickers also reduce the visible editing area.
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
        unsubscribe();
        observer.disconnect();
        viewport?.removeEventListener('resize', resize);
        viewport?.removeEventListener('scroll', resize);
        editor = null;
        view.destroy();
      };
    });
  });
  $effect(() => {
    const view = editor;
    if (!view || !note) return;
    if (view.state.readOnly === writable) {
      view.dispatch({ effects: access.reconfigure(permissions(writable)) });
      cite = null;
    }
    refreshNotes(view, context);
  });
  $effect(() => {
    if (!reveal || !note) return;
    live = true;
    cite = null;
    const frame = requestAnimationFrame(() => {
      if (editor) revealNoteHighlight(editor, reveal!.id);
    });
    return () => cancelAnimationFrame(frame);
  });
</script>

<section class="note">
  <header>
    <strong>Note</strong>
    {#if !writable}
      <small>Read only</small>
    {/if}
    <Tool
      icon={live ? FileCode2 : Eye}
      label={live ? 'Markdown source' : 'Live preview'}
      onclick={() => {
        cite = null;
        live = !live;
      }}
    />
    <Tool icon={X} label="Close note" onclick={close} />
  </header>
  {#if !note}
    <p>Waiting for this note to sync…</p>
  {/if}
  <div class="note-editor" bind:this={parent}></div>
  {#if writable && marks && editor}
    <NoteToolbar view={cell ?? editor} parent={editor} {project} {context} {marks} {cite} {dismiss} />
  {/if}
</section>
