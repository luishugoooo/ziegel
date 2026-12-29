<script module lang="ts">
  import { analyzeTypstFile, type TypstFileAnalysis } from '@ziegel/editor/writing';

  import { dismissEmptyCitationOnTab, LiveTypstAnalyses, typstSelection } from './typst-editor-state';

  let documentVersion = 0;
  const closingEditors = new Map<string, Promise<void>>();
  const liveTypstAnalysis = new LiveTypstAnalyses();
  let liveTypstVersion = $state(0);

</script>

<script lang="ts">
  import { savedEditorSelection, trackEditorPosition } from '@ziegel/editor/core';
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import { Compartment, EditorState, Transaction } from '@codemirror/state';
  import { EditorView, keymap } from '@codemirror/view';
  import { openSearchPanel } from '@codemirror/search';
  import type { NoteSummary, SourceItem, TypstDiagnostic } from '@ziegel/shared';
  import { Check, CircleX, LoaderCircle, TriangleAlert } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { collabRemoteAnnotation, editorChange } from '@ziegel/editor/loro';
  import { mountCollabMirror } from '../../lib/codemirror/collab-session';
  import { imageAsPng, imageInput, relativeDocumentPath } from '../../lib/image-input';
  import {
    buildAcademicAllowlist,
    collectTypstFiles,
    computeTypstWordStats,
    countTypstSelectionWords,
    displayTypstPath,
    resolveTypstDocumentLanguage,
    setWritingContext,
    summarizeTypstFileWords,
    writingExtensions,
    type WritingReport,
  } from '@ziegel/editor/writing';
  import ProofreadingMenu from '../writing/ProofreadingMenu.svelte';
  import { spellcheck } from '../../lib/stores/spellcheck.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { isTypstImageAsset, typstParentFolder } from '../../lib/typst-tree';
  import type { TypstDefinitionTarget } from '../../../../shared/ipc';
  import { lspChanges, lspPosition, typstLsp } from './typst-lsp';
  import { documentSave, mergeDocumentText } from '../../lib/document-save';
  import 'katex/dist/katex.min.css';
  import CitationMenu from '@ziegel/ui/CitationMenu.svelte';
  import type { FormulaApplyResult } from '@ziegel/ui/formula';
  import FormulaEditor from '@ziegel/ui/FormulaEditor.svelte';
  import {
    beginCitation,
    type CitationForm,
    computePopoverAnchor,
    insertCitationText,
    mapCitationRange,
    rankSources,
    resolveLocatorPage,
    syncCitationAria,
  } from '@ziegel/editor/citations';
  import CiteFromNote from '../citations/CiteFromNote.svelte';
  import TypstToolbar from './TypstToolbar.svelte';
  import TypstWordCount from './TypstWordCount.svelte';
  import { convertPastedLatexToTypst, renderTypstFormula } from './typst-formula';
  import {
    applyTypstCitationChoice,
    citationContext,
    createTypstEditor,
    escapeTypstString,
    findTypstMathAt,
    formatTypstMath,
    inCurrentFile,
    linePosition,
    setTypstContext,
  } from '@ziegel/editor/typst';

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

  let root: HTMLDivElement;
  let host = $state<HTMLDivElement>();
  let menu = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  let writingReport = $state.raw<WritingReport>();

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
  let selectionRange = $state.raw<ReturnType<typeof typstSelection>>(null);
  let panel = $state(false);
  let diagnosticIndex = $state(-1);
  let errors = $derived(diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length);
  let warnings = $derived(diagnostics.length - errors);
  let previewOpen = $derived(workbench.typst.openPreviewsFor(filePath).length > 0);
  let cite = $state<ReturnType<typeof citationContext>>(null);
  let ranked = $derived(cite ? rankSources(sources, cite.query).slice(0, 50) : []);
  let selected = $state(0);
  let citeFromNote = $state<{
    from: number;
    to: number;
    sourceId?: string;
    codeMode?: boolean;
  }>();
  let formula = $state<{
    from: number;
    to: number;
    initialValue: string;
    initialDisplay: boolean;
    editing: boolean;
  }>();
  let noteSource = $derived(
    citeFromNote?.sourceId
      ? (workbench.workspace.sourcesById.get(citeFromNote.sourceId) ??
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
    formula = undefined;
    panel = false;
    line = 1;
    column = 1;
    liveDoc = '';
    selectionRange = null;
    const [workspaceKey, workspaceId] = untrack(() => [workbench.workspace.workspaceKey, workbench.workspace.snapshot?.workspace.meta.id]);
    if (!workspaceId) return;
    const positionKey = workspaceViewKey(workspaceId, 'typst', path);
    let position: ReturnType<typeof trackEditorPosition> | undefined;
    const isCurrentWorkspace = () => workbench.workspace.workspaceKey === workspaceKey;
    const api = window.ziegel.typst;
    let active = true;
    let opened = false;
    const collabCompartment = new Compartment();
    let pending: Promise<boolean> = Promise.resolve(false);
    let lspChangeTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingLspChange: { target: string; doc: EditorState['doc'] | string } | undefined;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let wordCountTimer: ReturnType<typeof setTimeout> | undefined;
    let formatting: Promise<void> | undefined;

    function queue(update: () => Promise<void>) {
      pending = pending.then(async () => {
        if (!isCurrentWorkspace()) return false;
        await update();
        return true;
      }).catch((error) => { console.error(error); return false; });
    }

    function flushDocumentChange() {
      if (lspChangeTimer !== undefined) {
        clearTimeout(lspChangeTimer);
        lspChangeTimer = undefined;
      }
      const next = pendingLspChange;
      if (!next) return;
      pendingLspChange = undefined;
      const content = typeof next.doc === 'string' ? next.doc : next.doc.toString();
      queue(() => api.lspChange(next.target, content, ++documentVersion));
    }

    function queueDocumentChange(doc: EditorState['doc'] | string, immediate = false) {
      pendingLspChange = { target: path, doc };
      if (immediate) {
        flushDocumentChange();
        return;
      }
      if (lspChangeTimer !== undefined) clearTimeout(lspChangeTimer);
      lspChangeTimer = setTimeout(flushDocumentChange, 60);
    }

    function awaitSynced() {
      flushDocumentChange();
      return pending;
    }

    const updateDocSnapshot = (state: EditorState) => {
      const text = state.doc.toString();
      const analysis = analyzeTypstFile(path, text);
      liveDoc = text;
      liveTypstAnalysis.set(`${workspaceKey}:${path}`, instanceId, analysis);
      workbench.typst.setLiveDependencies(path, instanceId, [
        ...new Set([...analysis.includes, ...analysis.imports]),
      ]);
      liveTypstVersion += 1;
    };
    const controller = documentSave(
      async (content) => {
        await workbench.layout.fileMutation(instanceId);
        const target = workbench.layout.currentFilePath(instanceId);
        if (!target || !isCurrentWorkspace())
          throw new Error('The workspace has closed.');
        await api.write(target, content);
        if (await awaitSynced() && isCurrentWorkspace()) await api.lspSave(target, content).catch(console.error);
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
        if (await awaitSynced() && isCurrentWorkspace()) {
          await api.lspSave(path, view.state.doc.toString()).catch(console.error);
        }
        return true;
      }
      let doc = view.state.doc;
      while (await controller.flush()) {
        if (!active || !isCurrentWorkspace()) return false;
        if (doc === view.state.doc) return true;
        doc = view.state.doc;
      }
      return false;
    }

    function formatBuffer(save: boolean) {
      if (!active || !ready) return Promise.resolve();
      formatting ??= (async () => {
        const { state } = view;
        try {
          if (await awaitSynced() && active && isCurrentWorkspace() && view.state.doc === state.doc) {
            const edits = await api.lspFormat(path);
            if (active && isCurrentWorkspace() && view.state.doc === state.doc && edits.length) {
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

    function citationSource(key: string) {
      return workbench.workspace.sourcesByCitekey.get(key) ?? sources.find((entry) => entry.citekey === key);
    }

    async function openCitation(key: string, locator: string) {
      const source = citationSource(key);
      if (!source) return false;
      const primary = source.attachments[0];
      if (!locator || primary?.kind !== 'pdf' || !primary.path) {
        workbench.sources.openSource(source);
        return true;
      }
      if (!primary.pageLabels) {
        try {
          await workbench.semantic.ensureSemanticIndex(source.id);
        } catch {
          // A physical page locator still works without indexed page labels.
        }
      }
      if (!active || !isCurrentWorkspace() || citationSource(key)?.attachments[0]?.sha256 !== primary.sha256) return false;
      const page = resolveLocatorPage(locator, workbench.semantic.pageLabels(source));
      if (page === undefined) workbench.sources.openSource(source);
      else workbench.jumpToLocation(source.id, { page }, { target: 'focused' });
      return true;
    }

    function onDefinition(result: TypstDefinitionTarget, clicked: boolean) {
      if (!active || !isCurrentWorkspace()) return;
      if (result.kind === 'typst' && result.path) {
        if (result.path === path) jump(result.line, result.column);
        else workbench.typst.jumpToTypst(result.path, result.line, result.column);
      } else if (result.kind === 'bib') {
        const source = result.citekey ? citationSource(result.citekey) : undefined;
        if (!source) return;
        if (clicked && source.attachments.length) {
          workbench.sources.openSource(source);
        } else {
          workbench.layout.openTab({ kind: 'source', sourceId: source.id });
        }
      }
    }
    const view = createTypstEditor({
      parent: node,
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
          run: () => {
            if (!cite) return false;
            const source = ranked[selected];
            if (!source) return false;
            openCiteFromNote(source);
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
      extensions: [
        imageInput({
          acceptsFile: isTypstImageAsset,
          acceptsMime: (mime) => /^image\/(?:png|jpeg|gif|webp|svg\+xml)$/.test(mime),
          isActive: () => active && ready && filePath === path && isCurrentWorkspace(),
          canInsert: () => !workbench.workspace.loading,
          async importImage(image) {
            if (workbench.workspace.loading) return;
            let assetPath: string;
            if (image.kind === 'clipboard') {
              const png = await imageAsPng(image.file);
              if (!active || filePath !== path || !isCurrentWorkspace() || workbench.workspace.loading) return;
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
              if (!workbench.workspace.snapshot?.typstAssets.some(
                (asset) => asset.path === assetPath,
              )) throw new Error('The image is no longer in the workspace.');
            }
            return `#image("${escapeTypstString(relativeDocumentPath(path, assetPath))}")`;
          },
          onError: (message) => onNotify?.(message, 'error'),
        }),
        writingExtensions('typst', (report) => { writingReport = report; }),
        collabCompartment.of([]),
        typstLsp({ path: () => path, synced: async () => await awaitSynced() && active && isCurrentWorkspace(), openCitation, onDefinition }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged && !update.selectionSet) return;
          position?.save();
          const { state } = update;
          const { head } = state.selection.main;
          const cursorLine = state.doc.lineAt(head);
          line = cursorLine.number;
          column = Array.from(state.sliceDoc(cursorLine.from, head)).length + 1;
          selectionRange = typstSelection(state);
          if (update.docChanged) {
            clearTimeout(wordCountTimer);
            if (update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.load')) {
              updateDocSnapshot(state);
            } else {
              wordCountTimer = setTimeout(() => {
                if (active) updateDocSnapshot(view.state);
              }, 300);
            }
          }
          if (update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.load')) return;
          const isCollabRemote = update.transactions.some((transaction) => transaction.annotation(collabRemoteAnnotation));
          if (update.docChanged && !isCollabRemote) {
            if (!collaboration.mirror) controller.edit(state.doc);
            queueDocumentChange(state.doc);
          }
          clearTimeout(scrollTimer);
          if (workbench.typst.typstSyncScroll && workbench.typst.hasTypstPreview &&
            !update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent) === 'ziegel.jump')) {
            scrollTimer = setTimeout(async () => {
              if (!(await awaitSynced()) || !active || !isCurrentWorkspace() ||
                !workbench.typst.typstSyncScroll || view.state.doc !== state.doc ||
                view.state.selection.main.head !== head) return;
              const targets = workbench.typst.openPreviewsFor(path);
              if (!targets.length) return;
              void api.previewScroll(path, lspPosition(state, head), targets).catch(console.error);
            }, 60);
          }
          if (formula) {
            if (update.docChanged) {
              formula = mapCitationRange(formula, update.changes);
            }
            return;
          }
          if (citeFromNote) {
            if (update.docChanged) {
              citeFromNote = mapCitationRange(citeFromNote, update.changes);
            }
            return;
          }
          if (
            update.transactions.some((transaction) =>
              transaction.isUserEvent('input.complete'),
            )
          ) {
            cite = null;
            return;
          }
          const next = citationContext(state);
          if (next?.query !== cite?.query || next?.from !== cite?.from) selected = 0;
          cite = next;
        }),
      ],
    });
    const onTab = (event: KeyboardEvent) => {
      if (dismissEmptyCitationOnTab(event, !!cite && !ranked.length)) cite = null;
    };
    view.dom.addEventListener('keydown', onTab, true);
    editor = view;
    format = formatBuffer;
    untrack(() => onDirtyChange?.(false));
    const collaboration = mountCollabMirror({
      view,
      compartment: collabCompartment,
      flushLocal: controller.flushLatest,
      onText: (content) => { if (active && isCurrentWorkspace()) queueDocumentChange(content); },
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
    const session = `${workspaceKey}\0${path}`;
    const previousClose = closingEditors.get(session);
    let unregister: (() => void) | undefined;
    let jumped = false;
    let jumpObserver: ResizeObserver | undefined;
    rebindPath = (next) => {
      if (next === path) return;
      flushDocumentChange();
      const previous = path;
      path = next;
      position?.save();
      position?.destroy();
      position = trackEditorPosition(view, (value) => saveViewState(workspaceViewKey(workspaceId, 'typst', next), value), {}, () => false);
      liveTypstAnalysis.delete(`${workspaceKey}:${previous}`, instanceId);
      workbench.typst.clearLiveDependencies(previous, instanceId);
      updateDocSnapshot(view.state);
      queue(async () => {
        if (opened) await api.lspClose(previous).catch(console.error);
        await api.lspOpen(next, view.state.doc.toString(), ++documentVersion);
        opened = true;
      });
    };
    void (async () => {
      await previousClose;
      if (!active || !isCurrentWorkspace()) return;
      const saved = readViewState(positionKey);
      const contents = await api.read(path);
      if (!active || !isCurrentWorkspace()) return;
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
        if (!active || !isCurrentWorkspace()) return;
        await api.lspOpen(initialPath, initialContent, ++documentVersion);
        opened = true;
      });
      position = trackEditorPosition(view, (value) => saveViewState(positionKey, value), saved, () => !jumped);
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
      flushDocumentChange();
      const liveKey = `${workspaceKey}:${path}`;
      view.dom.removeEventListener('keydown', onTab, true);
      liveTypstAnalysis.delete(liveKey, instanceId);
      workbench.typst.clearLiveDependencies(path, instanceId);
      liveTypstVersion += 1;
      unregister?.();
      jumpObserver?.disconnect();
      rebindPath = undefined;
      if (isCurrentWorkspace()) {
        const flushed = controller.flush();
        controller.close();
        const closingKey = `${workspaceKey}\0${path}`;
        const closing = Promise.all([mirrorFlushed, flushed]).then(async () => {
          await pending;
          if (opened && isCurrentWorkspace()) await api.lspClose(path);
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

  let academicWords = $derived(
    sources === workbench.workspace.citationSources
      ? workbench.workspace.academicWords
      : buildAcademicAllowlist(sources),
  );

  let sourcesByCitekey = $derived(
    new Map(sources.map((source) => [source.citekey, source])),
  );

  let documentGraph = $derived.by(() => {
    void liveTypstVersion;
    const workspaceKey = workbench.workspace.workspaceKey;
    const snapshotFiles = workbench.workspace.typstFiles;
    const analyses = new Map<string, TypstFileAnalysis>();

    for (const summary of snapshotFiles) {
      const live = liveTypstAnalysis.get(`${workspaceKey}:${summary.path}`);
      if (live) {
        analyses.set(summary.path, live);
        continue;
      }
      analyses.set(summary.path, summary);
    }

    const currentAnalysis =
      liveTypstAnalysis.get(`${workspaceKey}:${filePath}`, instanceId) ??
      analyzeTypstFile(filePath, liveDoc);
    analyses.set(filePath, currentAnalysis);

    const includesByPath = new Map<string, readonly string[]>();
    for (const [p, entry] of analyses) includesByPath.set(p, entry.includes);
    // Imports establish ownership, but only included prose contributes words.
    const root = workbench.typst.documentRootFor(filePath);
    const files = collectTypstFiles(root, includesByPath);
    const documentLabels = new Set<string>();
    for (const p of files) {
      for (const label of analyses.get(p)?.labels ?? []) {
        documentLabels.add(label);
      }
    }
    const emptyAnalysis: Pick<
      TypstFileAnalysis,
      'words' | 'otherWords' | 'citations'
    > = {
      words: 0,
      otherWords: 0,
      citations: [],
    };
    const fileCounts = files.map((p) =>
      summarizeTypstFileWords(
        p,
        analyses.get(p) ?? emptyAnalysis,
        sourcesByCitekey,
        documentLabels,
      ),
    );
    const fileBreakdown = summarizeTypstFileWords(
      filePath,
      currentAnalysis,
      sourcesByCitekey,
      documentLabels,
    );
    const language = resolveTypstDocumentLanguage(filePath, root, analyses);
    return {
      root,
      fileBreakdown,
      files: fileCounts,
      labels: documentLabels,
      language,
    };
  });

  let status = $derived(
    workbench.typst.previewStatus[documentGraph.root] ?? workbench.typst.previewStatus[filePath],
  );
  let checking = $derived((!ready && !error) || status?.status === 'compiling');

  let selectionDoc = $derived(selectionRange?.doc);
  let selectionText = $derived(selectionDoc?.toString());
  let wordStats = $derived.by(() => {
    const selection = selectionRange && selectionText !== undefined
      ? countTypstSelectionWords(
          selectionText,
          selectionRange,
          sourcesByCitekey,
          documentGraph.labels,
        )
      : undefined;
    return computeTypstWordStats(
      filePath,
      documentGraph.fileBreakdown,
      documentGraph.files,
      selection,
    );
  });

  let documentLanguage = $derived(documentGraph.language ?? null);
  let proofScope = $derived({
    workspaceId: workbench.workspace.workspaceId,
    path: filePath,
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.dispatch({
      effects: setWritingContext.of(
        spellcheck.writingContext(
          'typst',
          proofScope,
          academicWords,
          (message) => onNotify?.(message, 'error'),
          documentLanguage,
        ),
      ),
    });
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
    const pos = formula?.from ?? citeFromNote?.from ?? cite?.from;
    if (!view || pos == null) return;
    const popover = formula || citeFromNote ? menu : undefined;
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
    const next = computePopoverAnchor(root, view, pos, {
      maxWidth: formula || citeFromNote ? 420 : 360,
      menu: formula || citeFromNote ? menu : undefined,
      fallbackHeight: formula ? 320 : undefined,
    });
    if (!next) {
      if (formula) closeFormula();
      if (citeFromNote) closeCiteFromNote();
      cite = null;
      return;
    }
    anchor = next;
  }

  const citationListboxId = $derived(`typst-citations-${instanceId}`);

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
    if (!editor || !ready) return;
    if (citeFromNote) {
      closeCiteFromNote();
      return;
    }
    formula = undefined;
    const current = citationContext(editor.state);
    const selection = editor.state.selection.main;
    citeFromNote = current
      ? {
          from: current.quoteFrom,
          to: current.quoteTo,
          sourceId: source?.id,
          codeMode: current.codeMode,
        }
      : { from: selection.from, to: selection.to, sourceId: source?.id };
    cite = null;
  }

  function openFormula() {
    if (!editor || !ready) return;
    if (formula) {
      closeFormula();
      return;
    }
    const { state } = editor;
    const selection = state.selection.main;
    const existing = findTypstMathAt(state.doc, selection.from, selection.to);
    const anchorPos = existing ? existing.from : selection.from;
    if (!editor.coordsAtPos(anchorPos)) {
      editor.dispatch({
        effects: EditorView.scrollIntoView(anchorPos, { y: 'nearest' }),
      });
    }
    cite = null;
    citeFromNote = undefined;
    formula = existing
      ? {
          from: existing.from,
          to: existing.to,
          initialValue: existing.body,
          initialDisplay: existing.display,
          editing: true,
        }
      : {
          from: selection.from,
          to: selection.to,
          initialValue: state.sliceDoc(selection.from, selection.to).trim(),
          initialDisplay: false,
          editing: false,
        };
  }

  function closeFormula(focus = true) {
    formula = undefined;
    if (focus) editor?.focus();
  }

  function applyFormula({ source, display }: FormulaApplyResult) {
    if (!formula || !editor) return;
    const formatted = formatTypstMath(source, display);
    const { from, to } = formula;
    closeFormula(false);
    if (!formatted) {
      editor.focus();
      return;
    }
    insert(from, to, formatted);
  }

  function selectCitation(direction: number) {
    if (!cite || !ranked.length) return false;
    selected = (selected + direction + ranked.length) % ranked.length;
    void tick().then(() => menu?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' }));
    return true;
  }

  function insert(from: number, to: number, text: string) {
    if (!editor || !insertCitationText(editor, from, to, text)) return;
    cite = null;
    editor.focus();
  }

  function insertCitation(
    source = ranked[selected],
    form: CitationForm = 'parenthetical',
  ) {
    if (!source || !cite || !editor) return false;
    const current = citationContext(editor.state);
    if (!current) {
      cite = null;
      return false;
    }
    const replacement = applyTypstCitationChoice(
      editor.state,
      current,
      source.citekey,
      form,
    );
    insert(replacement.from, replacement.to, replacement.insert);
    return true;
  }

  function startCitation() {
    if (editor && ready && beginCitation(editor, 'typst')) editor.focus();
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
      const file = workbench.workspace.snapshot?.typstFiles.find(({ path }) => inCurrentFile(diagnostic, path));
      if (file) workbench.typst.jumpToTypst(file.path, diagnostic.line, diagnostic.column);
    }
  }

  function splitDiagnosticLocation(rawPath: string, row: number, col?: number) {
    const clean = displayTypstPath(rawPath);
    const slash = clean.lastIndexOf('/');
    const dir = slash >= 0 ? clean.slice(0, slash + 1) : '';
    const file = slash >= 0 ? clean.slice(slash + 1) : clean;
    const loc = `${file}:${row}:${col ?? 1}`;
    return { dir, file: loc, full: `${clean}:${row}:${col ?? 1}` };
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
        (event.target.closest('[data-select-content]') ||
          event.target.closest('[data-toolbar-trigger="formula"]')))
    )
      return;
    if (formula) closeFormula(false);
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
    else if (event.shiftKey && key === 'm') { event.preventDefault(); openFormula(); }
  }
</script>

<svelte:window onpointerdown={dismissOutside} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="typst-editor relative flex h-full min-h-0 min-w-0 flex-col bg-background" bind:this={root} onkeydown={paneKeys}>
  <TypstToolbar
    editor={ready ? editor : undefined}
    {previewOpen}
    onFormula={openFormula}
    onCiteFromNote={() => openCiteFromNote()}
    onCitation={startCitation}
    onHistory={workbench.syncRemoteWorkspaceId && onOpenHistory ? () => onOpenHistory?.(filePath) : undefined}
    onPreview={() => {
      onOpenPreview(filePath);
      editor?.focus();
    }}
  />

  <div bind:this={host} class="min-h-0 flex-1" hidden={!ready}></div>
  {#if !ready}
    <div class="grid flex-1 place-content-center justify-items-center gap-2 text-xs text-muted-foreground" role="status">
      {error ? 'Could not open the Typst file.' : 'Opening Typst file…'}
      {#if error}<button type="button" class="rounded-sm border px-2 py-1 hover:bg-accent" onclick={() => { revision++; }}>Retry</button>{/if}
    </div>
  {/if}

  {#if panel && diagnostics.length}
    <div class="max-h-[min(40%,240px)] shrink-0 overflow-auto border-t p-1" aria-label="Diagnostics" transition:slide={{ duration: 200 }}>
      {#each diagnostics as diagnostic, index}
        <button type="button" title={[diagnostic.message, diagnostic.hint].filter(Boolean).join('\n')} aria-current={diagnosticIndex === index ? 'true' : undefined} class={['flex h-6 w-full items-center gap-2 rounded-sm px-2 text-left text-xs hover:bg-accent/60', diagnosticIndex === index && 'bg-accent']} onclick={() => openDiagnostic(diagnostic, index)}>
          {#if diagnostic.severity === 'error'}<CircleX size={12} strokeWidth={1.75} class="shrink-0 text-destructive" />{:else}<TriangleAlert size={12} strokeWidth={1.75} class="shrink-0 text-ziegel-warning" />{/if}
          <span class="min-w-0 flex-1 truncate">{diagnostic.message}</span>
          {#if diagnostic.line}
            {const loc = $derived(splitDiagnosticLocation(diagnostic.file ?? filePath, diagnostic.line, diagnostic.column))}
            <span class="flex max-w-[46%] min-w-0 shrink-0 items-baseline justify-end font-mono text-2xs tabular-nums text-muted-foreground" title={loc.full}>
              {#if loc.dir}<span class="min-w-0 truncate">{loc.dir}</span>{/if}<span class="shrink-0">{loc.file}</span>
            </span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}

  <div class="chrome @container flex h-6 shrink-0 items-center justify-between gap-2 overflow-hidden border-t px-2 text-2xs tabular-nums text-muted-foreground">
    {#if checking}
      <span class="flex min-w-0 items-center gap-1.5" role="status" title={ready ? 'Compiling…' : 'Opening…'}><LoaderCircle size={12} strokeWidth={1.75} class="shrink-0 animate-spin motion-reduce:animate-none" /><span class="hidden truncate @[320px]:inline">{ready ? 'Compiling…' : 'Opening…'}</span></span>
    {:else if errors || warnings}
      <button type="button" class="flex h-5 shrink-0 items-center gap-2 rounded-sm px-1 hover:bg-accent" aria-expanded={panel} title="Toggle diagnostics (F8 to jump)" onclick={() => { panel = !panel; }}>
        {#if errors}<span class="flex items-center gap-1" aria-label={`${errors} errors`}><CircleX size={12} strokeWidth={1.75} class="text-destructive" />{errors}</span>{/if}
        {#if warnings}<span class="flex items-center gap-1" aria-label={`${warnings} warnings`}><TriangleAlert size={12} strokeWidth={1.75} class="text-ziegel-warning" />{warnings}</span>{/if}
      </button>
    {:else if status?.status === 'error'}
      <span class="flex min-w-0 items-center gap-1.5" role="status" title={status.message || 'Compilation failed'}><CircleX size={12} strokeWidth={1.75} class="shrink-0 text-destructive" /><span class="truncate">{status.message || 'Compilation failed'}</span></span>
    {:else if ready}
      <span class="flex min-w-0 items-center gap-1.5" title={status?.status === 'ready' && typeof status.durationMs === 'number' ? `Compiled · ${status.durationMs} ms` : 'Ready'}><Check size={12} strokeWidth={1.75} class="shrink-0 text-ziegel-success" /><span class="hidden truncate @[320px]:inline">{status?.status === 'ready' && typeof status.durationMs === 'number' ? `Compiled · ${status.durationMs} ms` : 'Ready'}</span></span>
    {/if}
    <div class="flex shrink-0 items-center gap-1.5 @[340px]:gap-3">
      {#if ready}
        <ProofreadingMenu scope={proofScope} report={writingReport} declaration={documentGraph.language} labelClass="hidden @[300px]:inline" />
        <TypstWordCount stats={wordStats} activeFilePath={filePath} rootFilePath={documentGraph.root} />
      {/if}
      <span class="whitespace-nowrap">Ln {line}, Col {column}</span>
    </div>
  </div>

  {#if cite || citeFromNote || formula}
    <div
      class="absolute z-20"
      style:width={formula || citeFromNote ? 'min(420px, calc(100% - 12px))' : 'min(360px, calc(100% - 12px))'}
      style:left="{anchor.x}px"
      style:top={anchor.above ? undefined : `${anchor.y}px`}
      style:bottom={anchor.above ? `${anchor.y}px` : undefined}
      bind:this={menu}
    >
      {#if formula}
        <FormulaEditor
          syntax="typst"
          initialValue={formula.initialValue}
          initialDisplay={formula.initialDisplay}
          editing={formula.editing}
          renderPreview={renderTypstFormula}
          convertLatex={convertPastedLatexToTypst}
          onApply={applyFormula}
          onClose={() => closeFormula()}
        />
      {:else if citeFromNote}
        <CiteFromNote mode="typst" typstCodeMode={citeFromNote.codeMode} sources={workbench.workspace.sources} {notes} source={noteSource} onInsert={insertFromNote} onClose={() => closeCiteFromNote()} />
      {:else if cite}
        <CitationMenu
          query={cite.query}
          sources={ranked}
          {selected}
          listboxId={citationListboxId}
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
