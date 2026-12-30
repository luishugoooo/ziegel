import type { SourceHighlight, SourceItem } from '@ziegel/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BackHandler,
  type LayoutChangeEvent,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { isNativeCanvasSupported } from '../../modules/ziegel-canvas';
import type { Jump } from '../api';
import {
  AnnotationSheet,
  MetadataSheet,
  NameSheet,
  SourceNoteSheet,
} from '../components/Sheets';
import { SplitDivider } from '../components/SplitDivider';
import { WorkspaceErrorBanner } from '../components/Ui';
import { WorkspaceSidebar } from '../components/WorkspaceSidebar';
import { CanvasPane } from '../panes/CanvasPane';
import { NotePane } from '../panes/NotePane';
import { PdfPane } from '../panes/PdfPane';
import { useTheme } from '../theme';
import {
  selectWorkspaceScreenState,
  workspaceScreenStateEqual,
} from '../workspace/paneSelectors';
import {
  clampSplitPct,
  DEFAULT_SPLIT_PCT,
  resolvePaneVisibility,
  sidebarWidthForWindow,
} from '../workspace/splitLayout';
import { useWorkspaceSelector } from '../workspace/useWorkspace';
import { pdfFiles, type Workspace } from '../workspace/workspace';

export function WorkspaceScreen({
  workspace,
  onExit,
}: {
  workspace: Workspace;
  onExit: () => void;
}) {
  const theme = useTheme();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const compact = winWidth < 900 || winWidth < winHeight;
  const canvasSupported = isNativeCanvasSupported();

  const [sourceId, setSourceId] = useState('');
  const [fileHash, setFileHash] = useState<string | undefined>();
  const [noteId, setNoteId] = useState('');
  const [compactFocus, setCompactFocus] = useState<'pdf' | 'note'>('pdf');
  const [jump, setJump] = useState<Jump | undefined>();
  const [reveal, setReveal] = useState<{ id: string } | undefined>();
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [tab, setTab] = useState<'library' | 'notes'>('library');
  const [filter, setFilter] = useState('');
  const [collection, setCollection] = useState('');
  const [dialog, setDialog] = useState('');
  const [annotation, setAnnotation] = useState<{
    mark: SourceHighlight;
    deleting?: boolean;
  } | null>(null);
  const [splitPct, setSplitPct] = useState(DEFAULT_SPLIT_PCT);
  const [panesWidth, setPanesWidth] = useState(0);

  const sourceIdRef = useRef(sourceId);
  sourceIdRef.current = sourceId;
  const noteIdRef = useRef(noteId);
  noteIdRef.current = noteId;
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const { activePdfKey, activeNoteKind, noteHasWikiLink } =
    useWorkspaceSelector(
      workspace,
      (ws) => selectWorkspaceScreenState(ws, sourceId, fileHash, noteId),
      workspaceScreenStateEqual,
    );

  const hasPdf = Boolean(activePdfKey);
  const hasNote = Boolean(noteId);
  const hasOpenPane = hasPdf || hasNote;

  const dialogSourceId =
    dialog === 'from-source'
      ? sourceId
      : dialog.startsWith('source:')
        ? dialog.slice(7)
        : '';
  const dialogSource = useWorkspaceSelector(workspace, (ws) =>
    dialogSourceId
      ? ws.projection?.workspace.sources.find((s) => s.id === dialogSourceId)
      : undefined,
  );

  const needsCatalog = Boolean(
    (libraryOpen && tab === 'notes') || annotation || noteHasWikiLink,
  );
  useEffect(() => {
    if (needsCatalog) void workspace.prepareCatalog();
  }, [needsCatalog, workspace]);

  const leaveWorkspace = useCallback(async () => {
    const activeNote = noteIdRef.current;
    if (activeNote && workspace.isCanvas(activeNote)) {
      setNoteId('');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    try {
      await workspace.drainCanvasSessions();
      onExitRef.current();
    } catch (error) {
      workspace.fail(error);
    }
  }, [workspace]);

  const handleBack = useCallback(() => {
    if (annotation) {
      setAnnotation(null);
      return true;
    }
    if (dialog) {
      setDialog('');
      return true;
    }
    if (noteIdRef.current) {
      setNoteId('');
      if (sourceIdRef.current) setCompactFocus('pdf');
      else setLibraryOpen(true);
      return true;
    }
    if (sourceIdRef.current) {
      setSourceId('');
      setJump(undefined);
      setLibraryOpen(true);
      return true;
    }
    void leaveWorkspace();
    return true;
  }, [annotation, dialog, leaveWorkspace]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', handleBack);
    return () => sub.remove();
  }, [handleBack]);

  const openSource = useCallback(
    (s: SourceItem, j?: Jump, hash?: string, fromNote = false) => {
      const file = pdfFiles(s).find((f) => !hash || f.sha256 === hash);
      if (!file) {
        workspace.fail('This PDF is unavailable.');
        return;
      }
      const changed = s.id !== sourceIdRef.current;
      setSourceId(s.id);
      setFileHash(file.sha256);
      setJump(j);
      setCompactFocus('pdf');
      setLibraryOpen(false);
      if (compactRef.current) {
        if (!fromNote && !j) setNoteId('');
      } else if (!fromNote && !j && changed) {
        setNoteId('');
      }
    },
    [workspace],
  );

  const openSourceFromNote = useCallback(
    (s: SourceItem, j?: Jump, hash?: string) => openSource(s, j, hash, true),
    [openSource],
  );

  const showNote = useCallback((id: string, highlightId?: string) => {
    setReveal(highlightId ? { id: highlightId } : undefined);
    setNoteId(id);
    setCompactFocus('note');
    setLibraryOpen(false);
  }, []);

  const handleOpenNoteFromSidebar = useCallback(
    (id: string) => {
      showNote(id);
      if (compactRef.current) setSourceId('');
    },
    [showNote],
  );

  const handleImportedPdf = useCallback((id: string, hash: string) => {
    setSourceId(id);
    setFileHash(hash);
    setNoteId('');
    setJump(undefined);
    setCompactFocus('pdf');
    setLibraryOpen(false);
  }, []);

  const handleSelectAttachment = useCallback((sha: string) => {
    setFileHash(sha);
    setJump(undefined);
  }, []);

  const handleBackToLibrary = useCallback(() => {
    setSourceId('');
    setNoteId('');
    setLibraryOpen(true);
  }, []);

  const handleToggleLibrary = useCallback(() => {
    setLibraryOpen((v) => !v);
  }, []);

  const handleHideSidebar = useCallback(() => {
    setLibraryOpen(false);
  }, []);

  const handleCreateNoteFromSource = useCallback(() => {
    setDialog('from-source');
  }, []);

  const handleInspectSource = useCallback((id: string) => {
    setDialog(`source:${id}`);
  }, []);

  const handleAnnotate = useCallback((mark: SourceHighlight) => {
    setAnnotation({ mark });
  }, []);

  const handleConfirmDeleteHighlight = useCallback((mark: SourceHighlight) => {
    setAnnotation({ mark, deleting: true });
  }, []);

  const handleCloseNote = useCallback(() => {
    setNoteId('');
    if (sourceIdRef.current) setCompactFocus('pdf');
    else setLibraryOpen(true);
  }, []);

  const handleCommitSplit = useCallback((nextPct: number) => {
    setSplitPct(nextPct);
  }, []);

  const handlePanesLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    setPanesWidth((prev) =>
      Math.abs(prev - nextWidth) >= 1 ? nextWidth : prev,
    );
  }, []);

  const handleLeavePress = useCallback(() => {
    void leaveWorkspace();
  }, [leaveWorkspace]);

  const showSidebar = libraryOpen || !hasOpenPane;
  const showPanes = hasOpenPane && (!compact || !libraryOpen);
  const {
    showPdf,
    showNote: showNotePane,
    showSplit,
  } = resolvePaneVisibility({
    hasPdf,
    hasNote,
    compact,
    compactFocus,
  });
  const effectiveSplitPct = clampSplitPct(splitPct, panesWidth);
  const dockedSidebarWidth = sidebarWidthForWindow(winWidth);
  const noteToggleLibrary = showPdf ? undefined : handleToggleLibrary;
  const canvasSuspended = Boolean(
    dialog || annotation || (compact && libraryOpen),
  );

  return (
    <View style={[styles.root, { backgroundColor: theme.background }]}>
      <WorkspaceErrorBanner workspace={workspace} />

      <View style={styles.main}>
        {showSidebar ? (
          <WorkspaceSidebar
            workspace={workspace}
            docked={hasOpenPane && !compact}
            dockedWidth={dockedSidebarWidth}
            hasOpenPane={hasOpenPane}
            canvasSupported={canvasSupported}
            sourceId={sourceId}
            noteId={noteId}
            tab={tab}
            filter={filter}
            collection={collection}
            onChangeTab={setTab}
            onChangeFilter={setFilter}
            onChangeCollection={setCollection}
            onLeaveWorkspace={handleLeavePress}
            onHideSidebar={handleHideSidebar}
            onOpenDialog={setDialog}
            onOpenSource={openSource}
            onOpenNote={handleOpenNoteFromSidebar}
            onImportedPdf={handleImportedPdf}
          />
        ) : null}

        {showPanes ? (
          <View style={styles.panes} onLayout={handlePanesLayout}>
            {showPdf ? (
              <View
                style={[
                  styles.pane,
                  showSplit
                    ? { flex: 100 - effectiveSplitPct }
                    : styles.paneFull,
                ]}
              >
                <PdfPane
                  key={activePdfKey}
                  workspace={workspace}
                  sourceId={sourceId}
                  fileHash={fileHash}
                  jump={jump}
                  onSelectAttachment={handleSelectAttachment}
                  onBackToLibrary={handleBackToLibrary}
                  onToggleLibrary={handleToggleLibrary}
                  onCreateNoteFromSource={handleCreateNoteFromSource}
                  onAnnotate={handleAnnotate}
                  onOpenSource={openSource}
                  onInspectSource={handleInspectSource}
                />
              </View>
            ) : null}

            {showNotePane ? (
              <View
                style={[
                  styles.pane,
                  showSplit ? { flex: effectiveSplitPct } : styles.paneFull,
                ]}
              >
                {activeNoteKind === 'canvas' ? (
                  <CanvasPane
                    key={noteId}
                    workspace={workspace}
                    docId={noteId}
                    reveal={reveal}
                    suspended={canvasSuspended}
                    onToggleLibrary={noteToggleLibrary}
                    onOpenSource={openSourceFromNote}
                    onClose={handleCloseNote}
                  />
                ) : (
                  <NotePane
                    key={noteId}
                    workspace={workspace}
                    docId={noteId}
                    reveal={reveal}
                    onToggleLibrary={noteToggleLibrary}
                    onOpenSource={openSourceFromNote}
                    onShowNote={showNote}
                    onConfirmDeleteHighlight={handleConfirmDeleteHighlight}
                    onClose={handleCloseNote}
                  />
                )}
              </View>
            ) : null}

            {showSplit ? (
              <SplitDivider
                splitPct={effectiveSplitPct}
                containerWidth={panesWidth}
                onCommitSplit={handleCommitSplit}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {dialog === 'from-source' && dialogSource ? (
        <SourceNoteSheet
          workspace={workspace}
          source={dialogSource}
          onShow={showNote}
          onClose={() => setDialog('')}
        />
      ) : null}

      {dialog === 'collection' ? (
        <NameSheet
          title="New collection"
          placeholder="Collection name"
          onClose={() => setDialog('')}
          onSave={(name) => setCollection(workspace.collection(name))}
        />
      ) : null}

      {dialog === 'note' ? (
        <NameSheet
          title="New note"
          placeholder="Note title"
          onClose={() => setDialog('')}
          onSave={(name) => showNote(workspace.createNote(name))}
        />
      ) : null}

      {dialog === 'canvas' ? (
        <NameSheet
          title="New canvas"
          placeholder="Canvas title"
          onClose={() => setDialog('')}
          onSave={(name) => showNote(workspace.createCanvas(name))}
        />
      ) : null}

      {dialog.startsWith('source:') && dialogSource ? (
        <MetadataSheet
          workspace={workspace}
          source={dialogSource}
          onClose={() => setDialog('')}
        />
      ) : null}

      {annotation ? (
        <AnnotationSheet
          workspace={workspace}
          highlight={annotation.mark}
          confirmDelete={annotation.deleting}
          canvasSupported={canvasSupported}
          onShow={showNote}
          onOpenSource={openSource}
          onClose={() => setAnnotation(null)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  main: {
    flex: 1,
    flexDirection: 'row',
  },
  panes: {
    flex: 1,
    flexDirection: 'row',
    position: 'relative',
  },
  pane: {
    minWidth: 0,
  },
  paneFull: {
    flex: 1,
  },
});
