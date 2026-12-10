<script module lang="ts">
  import {
    analyzeTypstFile,
    type TypstFileAnalysis,
  } from '../../lib/prose';

  let documentVersion = 0;
  const closingEditors = new Map<string, Promise<void>>();
  const liveTypstAnalysis = new Map<string, TypstFileAnalysis>();
  let liveTypstVersion = $state(0);

</script>

<script lang="ts">
  import { savedEditorSelection, trackEditorPosition } from '../../lib/editor-position';
  import { projectViewKey, readViewState } from '../../lib/view-state';
  import { formatShortcut } from '../../lib/platform';
  import { Compartment, EditorState, Transaction } from '@codemirror/state';
  import {
    crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine,
    highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection,
  } from '@codemirror/view';
  import { acceptCompletion, closeBrackets, closeBracketsKeymap, completionKeymap, hasNextSnippetField } from '@codemirror/autocomplete';
  import { history, historyKeymap, indentLess, indentMore } from '@codemirror/commands';
  import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
  import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
  import type { NoteSummary, SourceItem, TypstDiagnostic } from '@ziegel/shared';
  import { AtSign, Check, CircleX, Columns2, History, LoaderCircle, Quote, TriangleAlert } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { collabRemoteAnnotation } from '../../lib/collab-codemirror';
  import { mountCollabMirror } from '../../lib/codemirror/collab-session';
  import {
    editorDefaultKeymap,
    preventEditorTabEscape,
  } from '../../lib/codemirror/editor-tab';
  import { editorTheme } from '../../lib/codemirror/editor-theme';
  import { imageAsPng, imageInput, relativeDocumentPath } from '../../lib/image-input';
  import {
    computeTypstWordStats,
    countTypstSelectedWords,
    formatWordCountLabel,
    formatWordCountTooltip,
    resolveTypstDocumentGraph,
  } from '../../lib/prose';
  import { buildAcademicAllowlist } from '../../lib/spellcheck';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { isTypstImageAsset, typstParentFolder } from '../../lib/typst-tree';
  import {
    setWritingContext,
    writingExtensions,
  } from '../../lib/writing-extension';
  import type { TypstDefinitionTarget } from '../../../../shared/ipc';
  import { lspChanges, lspPosition, typstLsp } from './typst-lsp';
  import { documentSave, editorChange, mergeDocumentText } from '../../lib/document-save';
  import CiteFromNote from './CiteFromNote.svelte';
  import { escapeTypstString } from './typst-template';
  import { citationContext, inCurrentFile, linePosition, matchRanges, rankSources, referenceAuthors, setTypstContext, typstExtensions, typstFormattingKeymap } from './typst-language';

  interface Props {
    filePath: string;
    sources: SourceItem[];
    notes: NoteSummary[];
    diagnostics?: TypstDiagnostic[];
    instanceId: string;
    onOpenPreview: (path: string) => void;
    onAddSource?: () => void;
    onDirtyChange?: (dirty: boolean) => void;
    onOpenHistory?: (path: string) => void;
    onNotify?: (message: string, kind?: 'info' | 'error' | 'success') => void;
  }
  let { filePath, sources, notes, diagnostics = [], instanceId, onOpenPreview, onAddSource, onDirtyChange, onOpenHistory, onNotify }: Props = $props();
  const tool = 'flex h-6 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-xs hover:bg-accent';
  const theme = EditorView.theme({
    '&': { height: '100%', background: 'var(--background)', color: 'var(--foreground)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono, monospace)', fontSize: '13px', fontVariantLigatures: 'none', lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--primary)', paddingBlock: '8px 24vh' },
    '.cm-line': { paddingInline: '6px' },
    '.cm-gutters': { background: 'var(--background)', border: 0, color: 'var(--muted-foreground)' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth: '32px', paddingRight: '12px', fontSize: '11px', fontVariantNumeric: 'tabular-nums' },
    '.cm-activeLineGutter': { background: 'var(--ziegel-active-line)', color: 'var(--foreground)' },
    '.cm-foldGutter .cm-gutterElement': { paddingInline: '2px', color: 'var(--muted-foreground)', cursor: 'pointer' },
    '.cm-foldGutter .cm-gutterElement:hover': { color: 'var(--foreground)' },
    '.cm-foldPlaceholder': {
      background: 'var(--accent)', border: '1px solid var(--border)', borderRadius: '4px',
      color: 'var(--muted-foreground)', paddingInline: '4px',
    },
    '.cm-activeLine': { background: 'var(--ziegel-active-line)' },
  });

  let root: HTMLDivElement;
  let host = $state<HTMLDivElement>();
  let menu = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();

  export function openFind() {
    return ready && editor ? openSearchPanel(editor) : false;
  }
  let collabSession = $state.raw<ReturnType<typeof mountCollabMirror>>();
  let rebindPath: ((next: string) => void) | undefined;
  let format: ((save: boolean) => Promise<void>) | undefined;
  let ready = $state(false);
  let error = $state(false);
  let revision = $state(0);
  let line = $state(1);
  let column = $state(1);
  let liveDoc = $state('');
  let selectionRange = $state<{ from: number; to: number } | null>(null);
  let panel = $state(false);
  let diagnosticIndex = $state(-1);
  let status = $derived(workbench.typst.previewStatus[filePath]);
  let checking = $derived((!ready && !error) || status?.status === 'compiling');
  let errors = $derived(diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length);
  let warnings = $derived(diagnostics.length - errors);
  let cite = $state<ReturnType<typeof citationContext>>(null);
  let ranked = $derived(cite ? rankSources(sources, cite.query).slice(0, 50) : []);
  let selected = $state(0);
  let citeFromNote = $state<{ from: number; to: number; sourceId?: string }>();
  let noteSource = $derived(
    citeFromNote?.sourceId
      ? (workbench.project.sourcesById.get(citeFromNote.sourceId) ??
        sources.find((source) => source.id === citeFromNote?.sourceId))
      : undefined,
  );
  let anchor = $state({ x: 8, y: 28, above: false });

  $effect(() => {
    let path = untrack(() => filePath);
    const node = host;
    void revision;
    if (!node) return;
    ready = false;
    error = false;
    cite = null;
    citeFromNote = undefined;
    panel = false;
    line = 1;
    column = 1;
    liveDoc = '';
    selectionRange = null;
    const [projectKey, projectId] = untrack(() => [workbench.project.projectKey, workbench.project.snapshot?.project.meta.id]);
    if (!projectId) return;
    const positionKey = projectViewKey(projectId, 'typst', path);
    let position: ReturnType<typeof trackEditorPosition> | undefined;
    const isCurrentProject = () => workbench.project.projectKey === projectKey;
    const api = window.ziegel.typst;
    let active = true;
    let opened = false;
    const collabCompartment = new Compartment();
    let pending: Promise<boolean> = Promise.resolve(false);
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let wordCountTimer: ReturnType<typeof setTimeout> | undefined;
    let formatting: Promise<void> | undefined;
    const updateDocSnapshot = (state: EditorState) => {
      const text = state.doc.toString();
      const sel = state.selection.main;
      liveDoc = text;
      selectionRange = sel.empty ? null : { from: sel.from, to: sel.to };
      liveTypstAnalysis.set(
        `${projectKey}:${path}`,
        analyzeTypstFile(path, text),
      );
      liveTypstVersion += 1;
    };
    const controller = documentSave(
      async (content) => {
        await workbench.layout.fileMutation(instanceId);
        const target = workbench.layout.currentFilePath(instanceId);
        if (!target || !isCurrentProject())
          throw new Error('The project has closed.');
        await api.write(target, content);
        if (await pending && isCurrentProject()) await api.lspSave(target, content).catch(console.error);
      },
      (status) => {
        if (active) onDirtyChange?.(status !== 'saved');
      },
      () => {
        if (active)
          onNotify?.('Could not save the Typst file.', 'error');
      },
    );
    async function flushCurrent() {
      if (collaboration.mirror) {
        const saved = await collaboration.mirror.flush();
        if (!saved) return false;
        if (await pending && isCurrentProject()) {
          await api.lspSave(path, view.state.doc.toString()).catch(console.error);
        }
        return true;
      }
      let doc = view.state.doc;
      while (await controller.flush()) {
        if (!active || !isCurrentProject()) return false;
        if (doc === view.state.doc) return true;
        doc = view.state.doc;
      }
      return false;
    }

    function queue(update: () => Promise<void>) {
      pending = pending.then(async () => {
        if (!isCurrentProject()) return false;
        await update();
        return true;
      }).catch((error) => { console.error(error); return false; });
    }

    function queueDocumentChange(content: string) {
      const target = path;
      queue(() => api.lspChange(target, content, ++documentVersion));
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

    function onDefinition(result: TypstDefinitionTarget, citationClick?: { page?: number }) {
      if (!active || !isCurrentProject()) return;
      if (result.kind === 'typst' && result.path) {
        if (result.path === path) jump(result.line, result.column);
        else workbench.typst.jumpToTypst(result.path, result.line, result.column);
      } else if (result.kind === 'bib') {
        const source = result.citekey
          ? (workbench.project.sourcesByCitekey.get(result.citekey) ??
            sources.find((entry) => entry.citekey === result.citekey))
          : undefined;
        if (!source) return;
        if (citationClick && source.attachment?.path) {
          if (citationClick.page !== undefined) {
            workbench.jumpToLocation(source.id, { page: citationClick.page }, { target: 'focused' });
          } else {
            workbench.sources.openSource(source);
          }
        } else {
          workbench.layout.openTab({ kind: 'source', sourceId: source.id });
        }
      }
    }
    const view = new EditorView({
      parent: node,
      state: EditorState.create({
        extensions: [
          keymap.of([
            { key: 'ArrowDown', run: () => selectCitation(1) },
            { key: 'ArrowUp', run: () => selectCitation(-1) },
            { key: 'Enter', run: () => insertCitation() },
            {
              key: 'Tab',
              preventDefault: true,
              run: () => {
                if (!cite) return false;
                const source = ranked[selected];
                if (source) openCiteFromNote(source);
                return true;
              },
              shift: () => Boolean(cite),
            },
            { key: 'Escape', run: () => {
              if (!cite) return false;
              cite = null;
              return true;
            } },
          ]),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          foldGutter(),
          drawSelection(),
          dropCursor(),
          imageInput({
            acceptsFile: isTypstImageAsset,
            acceptsMime: (mime) => /^image\/(?:png|jpeg|gif|webp|svg\+xml)$/.test(mime),
            isActive: () => active && ready && filePath === path && isCurrentProject(),
            canInsert: () => !workbench.project.loading,
            async importImage(image) {
              if (workbench.project.loading) return;
              let assetPath: string;
              if (image.kind === 'clipboard') {
                const png = await imageAsPng(image.file);
                if (!active || filePath !== path || !isCurrentProject() || workbench.project.loading) return;
                assetPath = await api.importImage(path, png);
              } else if (image.kind === 'file') {
                const [asset] = await api.importPaths(
                  [image.path],
                  typstParentFolder(path),
                );
                if (!asset) throw new Error('The image file could not be copied.');
                assetPath = asset.path;
              } else {
                assetPath = image.path;
                if (!workbench.project.snapshot?.typstAssets.some(
                  (asset) => asset.path === assetPath,
                )) throw new Error('The image is no longer in the project.');
              }
              return `#image("${escapeTypstString(relativeDocumentPath(path, assetPath))}")`;
            },
            onError: (message) => onNotify?.(message, 'error'),
          }),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          rectangularSelection(),
          crosshairCursor(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search(),
          keymap.of([
            ...closeBracketsKeymap,
            { key: 'Tab', run: acceptCompletion },
            {
              key: 'Tab',
              run: indentMore,
              shift: (view) =>
                hasNextSnippetField(view.state) || indentLess(view),
              preventDefault: true,
            },
            ...typstFormattingKeymap,
            ...editorDefaultKeymap,
            ...searchKeymap.filter(({ key }) => key !== 'Mod-f'),
            ...historyKeymap,
            ...foldKeymap,
            ...completionKeymap,
          ]),
          EditorView.lineWrapping,
          theme,
          editorTheme,
          typstExtensions,
          writingExtensions('typst'),
          preventEditorTabEscape,
          collabCompartment.of([]),
          typstLsp({ path, synced: async () => await pending && active && isCurrentProject(), onDefinition }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged && !update.selectionSet) return;
            position?.save();
            const { state } = update;
            const { head } = state.selection.main;
            const cursorLine = state.doc.lineAt(head);
            line = cursorLine.number;
            column = Array.from(state.sliceDoc(cursorLine.from, head)).length + 1;
            if (update.docChanged) {
              clearTimeout(wordCountTimer);
              if (update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.load')) {
                updateDocSnapshot(state);
              } else {
                wordCountTimer = setTimeout(() => {
                  if (active) updateDocSnapshot(view.state);
                }, 120);
              }
            } else if (update.selectionSet) {
              const sel = state.selection.main;
              selectionRange = sel.empty ? null : { from: sel.from, to: sel.to };
            }
            if (update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.load')) return;
            const isCollabRemote = update.transactions.some((transaction) => transaction.annotation(collabRemoteAnnotation));
            if (update.docChanged && !isCollabRemote) {
              const content = state.doc.toString();
              if (!collaboration.mirror) controller.edit(content);
              queueDocumentChange(content);
            }
            clearTimeout(scrollTimer);
            if (workbench.typst.typstSyncScroll && workbench.typst.hasTypstPreview &&
              !update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.jump')) {
              scrollTimer = setTimeout(async () => {
                if (!(await pending) || !active || !isCurrentProject() ||
                  !workbench.typst.typstSyncScroll || view.state.doc !== state.doc ||
                  view.state.selection.main.head !== head) return;
                void api.previewScroll(path, lspPosition(state, head)).catch(console.error);
              }, 60);
            }
            if (citeFromNote) {
              if (update.docChanged) {
                const from = update.changes.mapPos(citeFromNote.from, -1);
                const to = update.changes.mapPos(citeFromNote.to, 1);
                citeFromNote = { ...citeFromNote, from, to };
              }
              return;
            }
            const next = citationContext(state);
            if (next?.query !== cite?.query || next?.from !== cite?.from) selected = 0;
            cite = next;
          }),
        ],
      }),
    });
    editor = view;
    format = formatBuffer;
    untrack(() => onDirtyChange?.(false));
    const collaboration = mountCollabMirror({
      view,
      compartment: collabCompartment,
      flushLocal: controller.flushLatest,
      onText: (content) => { if (active && isCurrentProject()) queueDocumentChange(content); },
      onDirtyChange: (dirty) => { if (active) onDirtyChange?.(dirty); },
      onDetach: (content, saved) => {
        if (saved) controller.accept(content, (_base, _draft, incoming) => incoming);
        else controller.edit(content);
      },
      onError: () => {
        if (!active) return;
        onDirtyChange?.(true);
        onNotify?.('Could not save synced Typst changes.', 'error');
      },
    });
    collabSession = collaboration;
    const session = `${projectKey}\0${path}`;
    const previousClose = closingEditors.get(session);
    let unregister: (() => void) | undefined;
    let jumped = false;
    let jumpObserver: ResizeObserver | undefined;
    rebindPath = (next) => {
      if (next === path) return;
      const previous = path;
      path = next;
      position?.save();
      position?.destroy();
      position = trackEditorPosition(view, projectViewKey(projectId, 'typst', next), {}, () => false);
      liveTypstAnalysis.delete(`${projectKey}:${previous}`);
      updateDocSnapshot(view.state);
      queue(async () => {
        if (opened) await api.lspClose(previous).catch(console.error);
        await api.lspOpen(next, view.state.doc.toString(), ++documentVersion);
        opened = true;
      });
    };
    void (async () => {
      await previousClose;
      if (!active || !isCurrentProject()) return;
      const saved = readViewState(positionKey);
      const contents = await api.read(path);
      if (!active || !isCurrentProject()) return;
      const diskContent = contents.replace(/\r\n?/g, '\n');
      controller.accept(diskContent, (_base, _draft, incoming) => incoming);
      const initialContent = diskContent;
      const selection = savedEditorSelection(saved, initialContent.length);
      view.dispatch({
        changes: { from: 0, insert: initialContent },
        ...(selection ? { selection } : {}),
        annotations: [Transaction.addToHistory.of(false), Transaction.userEvent.of('ziegel.load')],
      });
      const initialPath = path;
      queue(async () => {
        if (!active || !isCurrentProject()) return;
        await api.lspOpen(initialPath, initialContent, ++documentVersion);
        opened = true;
      });
      position = trackEditorPosition(view, positionKey, saved, () => !jumped);
      ready = true;
      unregister = workbench.layout.registerTabHandle(instanceId, {
        flush: async () => {
          await formatting;
          return flushCurrent();
        },
        openFind,
        format: formatBuffer,
        discard: controller.discard,
        diagnostics: () => { panel = true; },
        updateTypst: (next) => {
          if (!active || collaboration.mirror) return;
          const incoming = next.replace(/\r\n?/g, '\n');
          const applied = controller.accept(incoming, mergeDocumentText);
          const current = view.state.doc.toString();
          if (applied !== current) {
            view.dispatch({
              changes: editorChange(current, applied),
              annotations: [
                collabRemoteAnnotation.of(true),
                Transaction.addToHistory.of(false),
              ],
              effects: view.scrollSnapshot(),
            });
            queueDocumentChange(applied);
          }
        },
        jump: (target) => {
          if (target.kind !== 'typst') return;
          jumped = true;
          jumpObserver?.disconnect();
          if (node.clientHeight && node.clientWidth) {
            jump(target.line, target.column, false);
            return;
          }
          jumpObserver = new ResizeObserver(() => {
            if (!node.clientHeight || !node.clientWidth) return;
            jumpObserver?.disconnect();
            jump(target.line, target.column, false);
          });
          jumpObserver.observe(node);
        },
      });
    })().catch(() => { if (active) error = true; });
    return () => {
      active = false;
      const mirrorFlushed = collaboration.close();
      if (collabSession === collaboration) collabSession = undefined;
      clearTimeout(scrollTimer);
      clearTimeout(wordCountTimer);
      const liveKey = `${projectKey}:${path}`;
      liveTypstAnalysis.delete(liveKey);
      liveTypstVersion += 1;
      unregister?.();
      jumpObserver?.disconnect();
      rebindPath = undefined;
      if (isCurrentProject()) {
        const flushed = controller.flush();
        controller.close();
        const closingKey = `${projectKey}\0${path}`;
        const closing = Promise.all([mirrorFlushed, flushed]).then(async () => {
          await pending;
          if (opened && isCurrentProject()) await api.lspClose(path);
        }).catch(console.error);
        closingEditors.set(closingKey, closing);
        void closing.then(() => {
          if (closingEditors.get(closingKey) === closing) closingEditors.delete(closingKey);
        });
      } else controller.discard();
      position?.destroy();
      view.destroy();
    };
  });

  $effect(() => {
    const path = filePath;
    if (ready) untrack(() => rebindPath?.(path));
  });

  $effect(() => {
    const name = workbench.syncAccount?.user?.name || workbench.syncAccount?.user?.email;
    const status = workbench.syncStatus;
    const path = filePath;
    const session = collabSession;
    if (ready && session) untrack(() => session.update(path, status, name));

  });

  let academicWords = $derived(buildAcademicAllowlist(sources));
  let isActiveTab = $derived(
    workbench.layout.activeTab?.kind === 'typst' &&
      workbench.layout.activeTab.filePath === filePath,
  );

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.dispatch({
      effects: setWritingContext.of(
        spellcheck.writingContext('typst', academicWords, (message) =>
          onNotify?.(message, 'error'),
        ),
      ),
    });
  });

  let documentGraph = $derived.by(() => {
    void liveTypstVersion;
    const projectKey = workbench.project.projectKey;
    const snapshotFiles = workbench.project.typstFiles;
    const analyses = new Map<string, TypstFileAnalysis>();

    for (const summary of snapshotFiles) {
      const live = liveTypstAnalysis.get(`${projectKey}:${summary.path}`);
      if (live) {
        analyses.set(summary.path, live);
        continue;
      }
      analyses.set(summary.path, summary);
    }

    const currentAnalysis =
      liveTypstAnalysis.get(`${projectKey}:${filePath}`) ??
      analyzeTypstFile(filePath, liveDoc);
    analyses.set(filePath, currentAnalysis);

    const includesByPath = new Map<string, readonly string[]>();
    for (const [p, entry] of analyses) includesByPath.set(p, entry.includes);
    const { root, files } = resolveTypstDocumentGraph(filePath, includesByPath);
    const fileCounts = files.map((p) => ({
      path: p,
      words: analyses.get(p)?.words ?? 0,
    }));
    const language =
      currentAnalysis.language ??
      (root !== filePath ? analyses.get(root)?.language : undefined);
    return {
      fileWords: currentAnalysis.words,
      files: fileCounts,
      language,
    };
  });

  let wordStats = $derived.by(() => {
    const selectedWords = selectionRange
      ? countTypstSelectedWords(liveDoc, selectionRange)
      : undefined;
    return computeTypstWordStats(
      filePath,
      documentGraph.fileWords,
      documentGraph.files,
      selectedWords,
    );
  });

  $effect(() => {
    const projectKey = workbench.project.projectKey;
    if (!ready || !isActiveTab) return;
    spellcheck.setDocumentLanguage(
      documentGraph.language ?? null,
      projectKey,
    );
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.dispatch({ effects: setTypstContext.of({
      file: filePath, diagnostics, keys: new Set(sources.map((source) => source.citekey)), addSource: onAddSource,
    }) });
  });

  $effect(() => {
    if (!diagnostics.length) panel = false;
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

  $effect(() => {
    void diagnostics;
    diagnosticIndex = -1;
  });

  function placeMenu(pos: number) {
    const view = editor;
    if (!view || !root) return;
    const bounds = root.getBoundingClientRect();
    const caret = view.coordsAtPos(pos);
    const viewport = view.scrollDOM.getBoundingClientRect();
    if (!caret || caret.bottom <= viewport.top || caret.top >= viewport.bottom ||
        caret.right < viewport.left || caret.left > viewport.right) {
      if (citeFromNote) closeCiteFromNote();
      cite = null;
      return;
    }
    const spaceBelow = bounds.bottom - caret.bottom;
    const spaceAbove = caret.top - bounds.top;
    const requiredHeight = citeFromNote && menu ? menu.offsetHeight + 4 : Math.min(290, bounds.height * 0.55);
    const above = spaceBelow < requiredHeight && spaceAbove > spaceBelow;
    const width = Math.min(citeFromNote ? 420 : 360, bounds.width - 12);
    anchor = {
      x: Math.max(6, Math.min(caret.left - bounds.left, bounds.width - width - 6)),
      y: above ? bounds.bottom - caret.top + 4 : caret.bottom - bounds.top + 4,
      above,
    };
  }

  function openCiteFromNote(source?: SourceItem) {
    if (!editor || !ready) return;
    if (citeFromNote) {
      closeCiteFromNote();
      return;
    }
    const selection = editor.state.selection.main;
    citeFromNote = source && cite
      ? { from: cite.quoteFrom, to: cite.quoteTo, sourceId: source.id }
      : { from: selection.from, to: selection.to };
    cite = null;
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
    if (label) {
      const suffix = editor.state.sliceDoc(to, editor.state.doc.lineAt(to).to);
      const hasLabelEnd = suffix.startsWith('>');
      const hasCallEnd = /^>?\s*\)/.test(suffix);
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

  function closeCiteFromNote(focus = true) {
    citeFromNote = undefined;
    if (focus) editor?.focus();
  }

  function insertFromNote(content: string) {
    if (!citeFromNote) return;
    const { from, to } = citeFromNote;
    closeCiteFromNote(false);
    insert(from, to, content);
  }

  function jump(row: number, col?: number, echo = true) {
    if (!editor) return;
    const position = linePosition(editor.state, row, col);
    editor.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: 'center' }),
      annotations: echo ? undefined : Transaction.userEvent.of('ziegel.jump'),
    });
    cite = null;
    editor.focus();
  }

  function openDiagnostic(diagnostic: TypstDiagnostic, index: number) {
    if (!diagnostic.line) return;
    diagnosticIndex = index;
    if (inCurrentFile(diagnostic, filePath)) jump(diagnostic.line, diagnostic.column);
    else if (diagnostic.file?.endsWith('.typ')) {
      const file = workbench.project.snapshot?.typstFiles.find(({ path }) => inCurrentFile(diagnostic, path));
      if (file) workbench.typst.jumpToTypst(file.path, diagnostic.line, diagnostic.column);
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

  function paneKeys(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && panel) {
      event.preventDefault();
      panel = false;
      editor?.focus();
      return;
    }
    if (event.key === 'F8' && cycle(event.shiftKey ? -1 : 1)) {
      event.preventDefault();
      return;
    }
    if (event.shiftKey && event.altKey && event.code === 'KeyF') {
      event.preventDefault();
      void format?.(false);
      return;
    }
    if ((!event.ctrlKey && !event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 's' && !event.shiftKey) { event.preventDefault(); void format?.(true); }
    else if (event.shiftKey && key === 'v') { event.preventDefault(); onOpenPreview(filePath); }
    else if (event.shiftKey && key === 'h') { event.preventDefault(); openCiteFromNote(); }
  }
</script>

{#snippet matched(text: string, query: string)}
  {@const ranges = matchRanges(query, text)}
  {#each ranges as range, index}{text.slice(ranges[index - 1]?.to ?? 0, range.from)}<span class="font-medium text-foreground">{text.slice(range.from, range.to)}</span>{/each}{text.slice(ranges.at(-1)?.to ?? 0)}
{/snippet}

<svelte:window onpointerdown={dismissOutside} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="typst-editor relative flex h-full min-h-0 min-w-0 flex-col bg-background" bind:this={root} onkeydown={paneKeys}>
  <div class="chrome flex h-8 shrink-0 items-center gap-1 border-b px-1.5">
    <button type="button" class={tool} title={`Cite from note (${formatShortcut('Shift', 'H')})`} disabled={!ready} onclick={() => openCiteFromNote()}><Quote size={14} strokeWidth={1.75} /><span>Cite from note</span></button>
    <button type="button" class={tool} title="Insert citation" aria-label="Insert citation" disabled={!ready} onclick={startCitation}><AtSign size={14} strokeWidth={1.75} /><span class="hidden sm:inline">Citation</span></button>
    <div class="ml-auto flex shrink-0 items-center gap-1">
      {#if workbench.syncRemoteProjectId && onOpenHistory}
        <button
          type="button"
          class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          title="File history"
          aria-label="File history"
          disabled={!ready}
          onclick={() => onOpenHistory?.(filePath)}
        >
          <History size={14} strokeWidth={1.75} />
        </button>
      {/if}
      <button type="button" class={tool} title={`Open preview (${formatShortcut('Shift', 'V')})`} onclick={() => onOpenPreview(filePath)}><Columns2 size={14} strokeWidth={1.75} />Preview</button>
    </div>
  </div>

  <div bind:this={host} class="min-h-0 flex-1" hidden={!ready}></div>
  {#if !ready}
    <div class="grid flex-1 place-content-center justify-items-center gap-2 text-xs text-muted-foreground" role="status">
      {error ? 'Could not open the Typst file.' : 'Opening Typst file…'}
      {#if error}<button type="button" class="rounded-sm border px-2 py-1 hover:bg-accent" onclick={() => { revision++; }}>Retry</button>{/if}
    </div>
  {/if}

  {#if panel && diagnostics.length}
    <div class="h-[min(40%,240px)] shrink-0 overflow-auto border-t p-1" aria-label="Diagnostics" transition:slide={{ duration: 200 }}>
      {#each diagnostics as diagnostic, index}
        <button type="button" title={[diagnostic.message, diagnostic.hint].filter(Boolean).join('\n')} aria-current={diagnosticIndex === index ? 'true' : undefined} class="flex h-6 w-full items-center gap-2 rounded-sm px-2 text-left text-xs hover:bg-accent/60" class:bg-accent={diagnosticIndex === index} onclick={() => openDiagnostic(diagnostic, index)}>
          {#if diagnostic.severity === 'error'}<CircleX size={12} strokeWidth={1.75} class="shrink-0 text-destructive" />{:else}<TriangleAlert size={12} strokeWidth={1.75} class="shrink-0 text-ziegel-warning" />{/if}
          <span class="min-w-0 flex-1 truncate">{diagnostic.message}</span>
          {#if diagnostic.line}<span class="max-w-[42%] truncate font-mono text-2xs text-muted-foreground">{diagnostic.file ?? filePath}:{diagnostic.line}:{diagnostic.column ?? 1}</span>{/if}
        </button>
      {/each}
    </div>
  {/if}

  <div class="chrome flex h-6 shrink-0 items-center justify-between border-t px-2 text-2xs tabular-nums text-muted-foreground">
    {#if checking}
      <span class="flex items-center gap-1.5" role="status"><LoaderCircle size={12} strokeWidth={1.75} class="animate-spin motion-reduce:animate-none" />{ready ? 'Compiling…' : 'Opening…'}</span>
    {:else if errors || warnings}
      <button type="button" class="flex h-5 items-center gap-2 rounded-sm px-1 hover:bg-accent" aria-expanded={panel} title="Toggle diagnostics (F8 to jump)" onclick={() => { panel = !panel; }}>
        {#if errors}<span class="flex items-center gap-1" aria-label={`${errors} errors`}><CircleX size={12} strokeWidth={1.75} class="text-destructive" />{errors}</span>{/if}
        {#if warnings}<span class="flex items-center gap-1" aria-label={`${warnings} warnings`}><TriangleAlert size={12} strokeWidth={1.75} class="text-ziegel-warning" />{warnings}</span>{/if}
      </button>
    {:else if status?.status === 'error'}
      <span class="flex min-w-0 items-center gap-1.5" role="status" title={status.message || 'Compilation failed'}><CircleX size={12} strokeWidth={1.75} class="shrink-0 text-destructive" /><span class="truncate">{status.message || 'Compilation failed'}</span></span>
    {:else if ready}
      <span class="flex items-center gap-1.5"><Check size={12} strokeWidth={1.75} class="text-ziegel-success" />{status?.status === 'ready' && typeof status.durationMs === 'number' ? `Compiled · ${status.durationMs} ms` : 'Ready'}</span>
    {/if}
    <div class="flex shrink-0 items-center gap-3">
      {#if ready}
        <span title={formatWordCountTooltip(wordStats)}>{formatWordCountLabel(wordStats)}</span>
      {/if}
      <span>Ln {line}, Col {column}</span>
    </div>
  </div>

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
        <CiteFromNote sources={workbench.project.sources} {notes} source={noteSource} onInsert={insertFromNote} onClose={() => closeCiteFromNote()} />
      {:else}
        <div class="rounded-md border bg-popover p-1 shadow-popover">
          <div class="max-h-[min(252px,35vh)] overflow-auto" aria-label="Citations">
            {#each ranked as source, index (source.id)}
              <button type="button" title={source.title} class="flex h-9 w-full flex-col justify-center rounded-sm px-2 text-left hover:bg-accent" class:bg-accent={selected === index} data-selected={selected === index ? '' : undefined} onmousedown={(event) => event.preventDefault()} onpointerenter={() => { selected = index; }} onclick={() => insertCitation(source)}>
                <span class="w-full truncate text-sm">{@render matched(source.title, cite?.query ?? '')}</span>
                <span class="w-full truncate text-2xs text-muted-foreground"><span class="font-mono text-ziegel-link">@{@render matched(source.citekey, cite?.query ?? '')}</span>{#if referenceAuthors(source)}{' · '}{@render matched(referenceAuthors(source), cite?.query ?? '')}{/if}{#if source.year}{' · '}{@render matched(source.year, cite?.query ?? '')}{/if}</span>
              </button>
            {:else}
              <p class="px-2 py-1 text-xs text-muted-foreground">No matching sources.</p>
              {#if onAddSource}<button type="button" class="{tool} mx-1" onclick={() => { cite = null; onAddSource?.(); }}>Add source…</button>{/if}
            {/each}
          </div>
          <div class="-mx-1 -mb-1 mt-1 flex h-6 items-center border-t px-2 text-2xs text-muted-foreground">↵ cite · ⇥ cite from note · esc</div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .typst-editor :global(.typst-diagnostic-error) { text-decoration: underline wavy var(--destructive); text-underline-offset: 3px; }
  .typst-editor :global(.typst-diagnostic-warning) { text-decoration: underline wavy var(--ziegel-warning); text-underline-offset: 3px; }
  .typst-editor :global(.typst-lsp-tooltip) { max-width: min(420px, 80vw); max-height: 280px; overflow: auto; padding: 6px 8px; font: 12px/1.5 var(--font-sans, sans-serif); white-space: normal; overflow-wrap: anywhere; }
  .typst-editor :global(.typst-lsp-tooltip pre) { margin-block: 3px; padding: 4px 6px; border-radius: 4px; background: var(--accent); white-space: pre-wrap; }
  .typst-editor :global(.typst-lsp-tooltip code), .typst-editor :global(.typst-signature) { font-family: var(--font-mono, monospace); }
  .typst-editor :global(.typst-lsp-tooltip :not(pre) > code) { padding: 0 3px; border-radius: 3px; background: var(--accent); font-size: 0.92em; }
  .typst-editor :global(.typst-lsp-tooltip ul) { list-style: disc; padding-left: 16px; margin-block: 3px; }
  .typst-editor :global(.typst-lsp-tooltip ol) { list-style: decimal; padding-left: 16px; margin-block: 3px; }
  .typst-editor :global(.typst-doc-heading) { font-weight: 600; margin-block: 6px 2px; }
  .typst-editor :global(.typst-doc-heading:first-child) { margin-top: 0; }
  .typst-editor :global(.typst-lsp-tooltip p + p) { margin-top: 4px; }
  .typst-editor :global(.typst-lsp-tooltip hr) { border-color: var(--border); margin-block: 5px; }
  .typst-editor :global(.typst-lsp-tooltip table) { border-collapse: collapse; margin-block: 4px; }
  .typst-editor :global(.typst-lsp-tooltip :is(th, td)) { border: 1px solid var(--border); padding: 2px 4px; text-align: left; }
  .typst-editor :global(.typst-signature-label) { max-height: min(7.5em, 22vh); overflow: auto; white-space: pre-wrap; }
  .typst-editor :global(.typst-signature-doc) { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--border); font-family: var(--font-sans, sans-serif); }
  .typst-editor :global(.typst-signature strong) { background: var(--accent); color: var(--ziegel-link); }
  .typst-editor :global(.typst-reference-tooltip) { display: flex; align-items: center; gap: 8px; font: 12px var(--font-sans, sans-serif); }
  .typst-editor :global(.typst-reference-tooltip button) { padding: 2px 4px; color: var(--ziegel-link); border-radius: 4px; }
  .typst-editor :global(.typst-reference-tooltip button:hover) { background: var(--accent); }
</style>
