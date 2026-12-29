import {
  formatAuthorName,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  FlatList,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { isNativeCanvasSupported } from '../../modules/ziegel-canvas';
import type { Jump } from '../api';
import { Icon } from '../components/Icon';
import {
  AnnotationSheet,
  MetadataSheet,
  NameSheet,
  SourceNoteSheet,
} from '../components/Sheets';
import { ErrorBanner, IconButton } from '../components/Ui';
import { device } from '../device';
import { CanvasPane } from '../panes/CanvasPane';
import { NotePane } from '../panes/NotePane';
import { PdfPane } from '../panes/PdfPane';
import { useTheme } from '../theme';
import { useWorkspace } from '../workspace/useWorkspace';
import {
  collectionTree,
  type Pin as PinKey,
  pdfFiles,
  type Workspace,
} from '../workspace/workspace';

export function WorkspaceScreen({
  workspace,
  onExit,
}: {
  workspace: Workspace;
  onExit: () => void;
}) {
  useWorkspace(workspace);
  const theme = useTheme();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const compact = winWidth < 900 || winWidth < winHeight;
  const canvasSupported = isNativeCanvasSupported();

  const [sourceId, setSourceId] = useState('');
  const [fileHash, setFileHash] = useState<string | undefined>();
  const [noteId, setNoteId] = useState('');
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
  const [splitPct, setSplitPct] = useState(42);
  const panesWidthRef = useRef(1);
  const splitStartRef = useRef(42);

  const data = workspace.projection?.workspace;
  const source = data?.sources.find((s) => s.id === sourceId);
  const files = useMemo(() => (source ? pdfFiles(source) : []), [source]);
  const activeFile = files.find((f) => f.sha256 === fileHash) ?? files[0];
  const hasOpenPane = Boolean(activeFile || noteId);

  const needsCatalog = Boolean(
    (libraryOpen && tab === 'notes') ||
      annotation ||
      (noteId &&
        !workspace.isCanvas(noteId) &&
        workspace.noteText(noteId)?.includes('[[')),
  );
  useEffect(() => {
    if (needsCatalog) void workspace.prepareCatalog();
  }, [needsCatalog, workspace]);

  const leaveWorkspace = useCallback(async () => {
    if (noteId && workspace.isCanvas(noteId)) {
      setNoteId('');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    try {
      await workspace.drainCanvasSessions();
      onExit();
    } catch (error) {
      workspace.fail(error);
    }
  }, [noteId, workspace, onExit]);

  const handleBack = useCallback(() => {
    if (annotation) {
      setAnnotation(null);
      return true;
    }
    if (dialog) {
      setDialog('');
      return true;
    }
    if (noteId) {
      setNoteId('');
      if (!source) setLibraryOpen(true);
      return true;
    }
    if (source) {
      setSourceId('');
      setJump(undefined);
      setLibraryOpen(true);
      return true;
    }
    void leaveWorkspace();
    return true;
  }, [annotation, dialog, noteId, source, leaveWorkspace]);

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
      const changed = s.id !== sourceId;
      setSourceId(s.id);
      setFileHash(file.sha256);
      setJump(j);
      setLibraryOpen(false);
      if (compact || (!fromNote && !j && changed)) setNoteId('');
    },
    [compact, sourceId, workspace],
  );

  const openSourceFromNote = useCallback(
    (s: SourceItem, j?: Jump, hash?: string) => openSource(s, j, hash, true),
    [openSource],
  );

  const showNote = useCallback((id: string, highlightId?: string) => {
    setReveal(highlightId ? { id: highlightId } : undefined);
    setNoteId(id);
    setLibraryOpen(false);
  }, []);

  const status = workspace.saving
    ? 'Saving…'
    : !workspace.session
      ? 'On this device'
      : workspace.role === 'viewer'
        ? 'Read only'
        : workspace.state.status === 'ready'
          ? workspace.storage.pending.size
            ? 'Syncing…'
            : 'Synced'
          : workspace.state.status === 'backoff'
            ? 'Offline'
            : workspace.state.status;

  const term = filter.trim().toLowerCase();
  const collectionIds = useMemo(
    () => (data && collection ? collectionTree(data, collection) : null),
    [data, collection],
  );

  const sources = useMemo(() => {
    if (!data) return [];
    const recent = (s: SourceItem) =>
      Math.max(
        0,
        ...pdfFiles(s).map((f) => workspace.positions[f.sha256]?.at ?? 0),
      );
    return data.sources
      .filter(
        (s) =>
          (!collectionIds ||
            s.collectionIds.some((c) => collectionIds.has(c))) &&
          [
            s.title,
            s.year,
            s.citekey,
            ...s.authors.map(formatAuthorName),
            ...s.tags,
          ]
            .join(' ')
            .toLowerCase()
            .includes(term),
      )
      .sort((a, b) => recent(b) - recent(a) || a.title.localeCompare(b.title));
  }, [data, collectionIds, term, workspace.positions]);

  const noteEntries = useMemo(() => {
    return workspace.allNoteEntries.filter((entry) => {
      const searchable =
        entry.kind === 'canvas'
          ? workspace.canvasTitle(entry)
          : (workspace.noteText(entry.docId) ?? entry.name);
      return searchable.toLowerCase().includes(term);
    });
  }, [workspace.allNoteEntries, term, workspace]);

  const bannerMessage =
    workspace.writeError ||
    workspace.error ||
    workspace.pinError ||
    ('reason' in workspace.state ? workspace.state.reason : '');

  const dividerResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        splitStartRef.current = splitPct;
      },
      onPanResponderMove: (_evt, gesture) => {
        const w = Math.max(1, panesWidthRef.current);
        const deltaPct = (-gesture.dx / w) * 100;
        const next = Math.min(
          62,
          Math.max(28, splitStartRef.current + deltaPct),
        );
        setSplitPct(next);
      },
    }),
  ).current;

  function renderPinButton(key: PinKey) {
    if (!workspace.session) return null;
    const active = workspace.pins.includes(key);
    return (
      <IconButton
        icon={active ? 'pin.slash' : 'pin'}
        label={active ? 'Unpin' : 'Keep offline'}
        active={active}
        size={15}
        onPress={() => workspace.togglePin(key)}
      />
    );
  }

  const showSidebar = libraryOpen || !hasOpenPane;
  const showPanes = hasOpenPane && (!compact || !libraryOpen);
  const metadataSource = dialog.startsWith('source:')
    ? data?.sources.find((s) => s.id === dialog.slice(7))
    : undefined;

  return (
    <View style={[styles.root, { backgroundColor: theme.background }]}>
      {bannerMessage ? (
        <ErrorBanner
          message={bannerMessage}
          onPress={() => {
            if (workspace.writeError) workspace.retry();
            else if (workspace.error) workspace.fail('');
            else if (workspace.pinError) void workspace.fetchPins();
            else workspace.fail('');
          }}
        />
      ) : null}

      <View style={styles.main}>
        {showSidebar ? (
          <View
            style={[
              styles.sidebar,
              hasOpenPane && !compact
                ? styles.sidebarDocked
                : styles.sidebarFull,
              {
                backgroundColor: theme.sidebar,
                borderRightColor: theme.border,
              },
            ]}
          >
            <View
              style={[
                styles.sidebarHeader,
                { borderBottomColor: theme.border },
              ]}
            >
              <IconButton
                icon="chevron.left"
                label="Workspaces"
                onPress={() => void leaveWorkspace()}
              />
              <Text
                numberOfLines={1}
                style={[styles.workspaceName, { color: theme.foreground }]}
              >
                {workspace.ref.name}
              </Text>
              {renderPinButton('all')}
              {hasOpenPane ? (
                <IconButton
                  icon="sidebar.left"
                  label="Hide library"
                  onPress={() => setLibraryOpen(false)}
                />
              ) : null}
            </View>

            <View style={styles.toolbarRow}>
              <View
                style={[
                  styles.segmented,
                  {
                    backgroundColor: theme.background,
                    borderColor: theme.border,
                  },
                ]}
              >
                <Pressable
                  onPress={() => setTab('library')}
                  style={[
                    styles.segItem,
                    tab === 'library' && { backgroundColor: theme.accent },
                  ]}
                >
                  <Text
                    style={[
                      styles.segText,
                      {
                        color:
                          tab === 'library'
                            ? theme.foreground
                            : theme.mutedForeground,
                      },
                    ]}
                  >
                    Library
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setTab('notes')}
                  style={[
                    styles.segItem,
                    tab === 'notes' && { backgroundColor: theme.accent },
                  ]}
                >
                  <Text
                    style={[
                      styles.segText,
                      {
                        color:
                          tab === 'notes'
                            ? theme.foreground
                            : theme.mutedForeground,
                      },
                    ]}
                  >
                    Notes
                  </Text>
                </Pressable>
              </View>

              {workspace.writable && data ? (
                <View style={styles.actionGroup}>
                  {tab === 'notes' ? (
                    <>
                      {canvasSupported ? (
                        <IconButton
                          icon="pencil.tip"
                          label="New canvas"
                          onPress={() => setDialog('canvas')}
                        />
                      ) : null}
                      <IconButton
                        icon="plus"
                        label="New note"
                        onPress={() => setDialog('note')}
                      />
                    </>
                  ) : (
                    <>
                      <IconButton
                        icon="folder.badge.plus"
                        label="New collection"
                        onPress={() => setDialog('collection')}
                      />
                      <IconButton
                        icon="doc.badge.plus"
                        label="Import PDF"
                        onPress={() => {
                          void device.pick('pdf').then((file) => {
                            if (!file) return;
                            const id = workspace.importPdf(file, collection);
                            setSourceId(id);
                            setFileHash(file.hash);
                            setNoteId('');
                            setJump(undefined);
                            setLibraryOpen(false);
                          });
                        }}
                      />
                    </>
                  )}
                </View>
              ) : null}
            </View>

            <View
              style={[
                styles.searchWrap,
                {
                  backgroundColor: theme.background,
                  borderColor: theme.border,
                },
              ]}
            >
              <Icon
                name="magnifyingglass"
                size={14}
                color={theme.mutedForeground}
              />
              <TextInput
                value={filter}
                onChangeText={setFilter}
                placeholder={tab === 'notes' ? 'Find a note' : 'Find a source'}
                placeholderTextColor={theme.mutedForeground}
                clearButtonMode="while-editing"
                style={[styles.searchInput, { color: theme.foreground }]}
              />
            </View>

            {tab === 'library' && data && data.collections.length > 0 ? (
              <View style={styles.collectionsRow}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.collectionsScroll}
                >
                  <Pressable
                    onPress={() => setCollection('')}
                    style={[
                      styles.collectionChip,
                      {
                        borderColor: !collection ? theme.primary : theme.border,
                        backgroundColor: !collection
                          ? theme.accent
                          : theme.background,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.collectionChipText,
                        { color: theme.foreground },
                      ]}
                    >
                      All
                    </Text>
                  </Pressable>
                  {data.collections.map((c) => {
                    const active = c.id === collection;
                    return (
                      <Pressable
                        key={c.id}
                        onPress={() => setCollection(active ? '' : c.id)}
                        style={[
                          styles.collectionChip,
                          {
                            borderColor: active ? theme.primary : theme.border,
                            backgroundColor: active
                              ? theme.accent
                              : theme.background,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.collectionChipText,
                            { color: theme.foreground },
                          ]}
                        >
                          {c.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                {workspace.session ? (
                  <View style={styles.collectionPinSlot}>
                    {collection
                      ? renderPinButton(`collection:${collection}`)
                      : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            <View style={styles.listArea}>
              {!data ? (
                <Text
                  style={[styles.emptyText, { color: theme.mutedForeground }]}
                >
                  Waiting for workspace data…
                </Text>
              ) : tab === 'notes' ? (
                <FlatList
                  data={noteEntries}
                  keyExtractor={(item) => item.docId}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.listContent}
                  ListEmptyComponent={
                    <Text
                      style={[
                        styles.emptyText,
                        { color: theme.mutedForeground },
                      ]}
                    >
                      No notes yet
                    </Text>
                  }
                  renderItem={({ item }) => {
                    const isCanvas = item.kind === 'canvas';
                    const active = noteId === item.docId;
                    return (
                      <Pressable
                        onPress={() => {
                          showNote(item.docId);
                          if (compact) setSourceId('');
                        }}
                        style={({ pressed }) => [
                          styles.listRow,
                          active && { backgroundColor: theme.accent },
                          pressed && { backgroundColor: theme.accent },
                        ]}
                      >
                        <Icon
                          name={isCanvas ? 'pencil.tip' : 'doc.text'}
                          size={16}
                          color={active ? theme.primary : theme.mutedForeground}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.rowTitle,
                            { color: theme.foreground },
                            active && { fontWeight: '600' },
                          ]}
                        >
                          {workspace.entryTitle(item)}
                        </Text>
                      </Pressable>
                    );
                  }}
                />
              ) : (
                <FlatList
                  data={sources}
                  keyExtractor={(item) => item.id}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.listContent}
                  ListEmptyComponent={
                    <Text
                      style={[
                        styles.emptyText,
                        { color: theme.mutedForeground },
                      ]}
                    >
                      {data.sources.length
                        ? 'No matching sources'
                        : 'Import a PDF to start reading.'}
                    </Text>
                  }
                  renderItem={({ item: s }) => {
                    const active = sourceId === s.id;
                    const hasPdf = pdfFiles(s).length > 0;
                    const metaLine = [
                      s.authors.map(formatAuthorName).join(', '),
                      s.year,
                      !hasPdf ? 'No PDF' : '',
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <View
                        style={[
                          styles.sourceRow,
                          active && { backgroundColor: theme.accent },
                        ]}
                      >
                        <Pressable
                          onPress={() => openSource(s)}
                          style={styles.sourceMain}
                        >
                          <Icon
                            name="book"
                            size={16}
                            color={
                              active ? theme.primary : theme.mutedForeground
                            }
                          />
                          <View style={styles.sourceText}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.rowTitle,
                                { color: theme.foreground },
                                active && { fontWeight: '600' },
                              ]}
                            >
                              {s.title}
                            </Text>
                            {metaLine ? (
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.rowMeta,
                                  { color: theme.mutedForeground },
                                ]}
                              >
                                {metaLine}
                              </Text>
                            ) : null}
                          </View>
                        </Pressable>
                        {hasPdf ? renderPinButton(`source:${s.id}`) : null}
                        <IconButton
                          icon="info.circle"
                          label={`Details for ${s.title}`}
                          size={15}
                          onPress={() => setDialog(`source:${s.id}`)}
                        />
                      </View>
                    );
                  }}
                />
              )}
            </View>

            <View
              style={[styles.sidebarFooter, { borderTopColor: theme.border }]}
            >
              {workspace.downloading ? (
                <View style={styles.footerStatus}>
                  <Icon
                    name="icloud.and.arrow.down"
                    size={14}
                    color={theme.mutedForeground}
                  />
                  <Text
                    style={[
                      styles.footerText,
                      { color: theme.mutedForeground },
                    ]}
                  >
                    Downloading PDFs…
                  </Text>
                </View>
              ) : (
                <Text
                  style={[styles.footerText, { color: theme.mutedForeground }]}
                >
                  {status}
                </Text>
              )}
            </View>
          </View>
        ) : null}

        {showPanes ? (
          <View
            style={styles.panes}
            onLayout={(e) => {
              panesWidthRef.current = e.nativeEvent.layout.width;
            }}
          >
            {source && activeFile ? (
              <View
                style={[
                  styles.pane,
                  noteId && !compact ? { flex: 100 - splitPct } : { flex: 1 },
                ]}
              >
                <PdfPane
                  key={source.id + activeFile.sha256}
                  workspace={workspace}
                  source={source}
                  files={files}
                  attachment={activeFile}
                  status={status}
                  jump={jump}
                  onSelectAttachment={(sha) => {
                    setFileHash(sha);
                    setJump(undefined);
                  }}
                  onBackToLibrary={() => {
                    setSourceId('');
                    setNoteId('');
                    setLibraryOpen(true);
                  }}
                  onToggleLibrary={() => setLibraryOpen((v) => !v)}
                  onCreateNoteFromSource={() => setDialog('from-source')}
                  onAnnotate={(mark) => setAnnotation({ mark })}
                />
              </View>
            ) : null}

            {activeFile && noteId && !compact ? (
              <View
                {...dividerResponder.panHandlers}
                style={[styles.divider, { backgroundColor: theme.border }]}
              />
            ) : null}

            {noteId ? (
              <View
                style={[
                  styles.pane,
                  activeFile && !compact ? { flex: splitPct } : { flex: 1 },
                ]}
              >
                {workspace.isCanvas(noteId) ? (
                  <CanvasPane
                    key={noteId}
                    workspace={workspace}
                    docId={noteId}
                    reveal={reveal}
                    suspended={Boolean(
                      dialog || annotation || (compact && libraryOpen),
                    )}
                    onToggleLibrary={
                      !activeFile ? () => setLibraryOpen((v) => !v) : undefined
                    }
                    onOpenSource={openSourceFromNote}
                    onClose={() => {
                      setNoteId('');
                      if (!source) setLibraryOpen(true);
                    }}
                  />
                ) : (
                  <NotePane
                    key={noteId}
                    workspace={workspace}
                    docId={noteId}
                    reveal={reveal}
                    onToggleLibrary={
                      !activeFile ? () => setLibraryOpen((v) => !v) : undefined
                    }
                    onOpenSource={openSourceFromNote}
                    onShowNote={(id) => showNote(id)}
                    onConfirmDeleteHighlight={(mark) =>
                      setAnnotation({ mark, deleting: true })
                    }
                    onClose={() => {
                      setNoteId('');
                      if (!source) setLibraryOpen(true);
                    }}
                  />
                )}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {dialog === 'from-source' && source ? (
        <SourceNoteSheet
          workspace={workspace}
          source={source}
          onShow={(id) => showNote(id)}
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

      {metadataSource ? (
        <MetadataSheet
          workspace={workspace}
          source={metadataSource}
          onClose={() => setDialog('')}
        />
      ) : null}

      {annotation ? (
        <AnnotationSheet
          workspace={workspace}
          highlight={annotation.mark}
          confirmDelete={annotation.deleting}
          canvasSupported={canvasSupported}
          onShow={(id, hlId) => showNote(id, hlId)}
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
  sidebar: {
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  sidebarDocked: {
    width: 288,
  },
  sidebarFull: {
    flex: 1,
  },
  sidebarHeader: {
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  workspaceName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
  },
  toolbarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 6,
  },
  segmented: {
    flex: 1,
    flexDirection: 'row',
    borderRadius: 8,
    borderWidth: 1,
    padding: 2,
  },
  segItem: {
    flex: 1,
    height: 28,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segText: {
    fontSize: 13,
    fontWeight: '500',
  },
  actionGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 10,
    marginBottom: 8,
    paddingHorizontal: 10,
    height: 34,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  collectionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 36,
    paddingLeft: 10,
    paddingRight: 6,
    marginBottom: 8,
  },
  collectionPinSlot: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  collectionsScroll: {
    alignItems: 'center',
    gap: 6,
    paddingRight: 8,
  },
  collectionChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  collectionChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  listArea: {
    flex: 1,
  },
  listContent: {
    paddingHorizontal: 6,
    paddingBottom: 16,
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
    paddingHorizontal: 20,
    paddingVertical: 28,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 7,
  },
  sourceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 7,
    paddingLeft: 10,
    paddingRight: 4,
  },
  sourceMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
  },
  sourceText: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: '500',
  },
  rowMeta: {
    fontSize: 12,
  },
  sidebarFooter: {
    height: 36,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  footerText: {
    fontSize: 12,
  },
  panes: {
    flex: 1,
    flexDirection: 'row',
  },
  pane: {
    minWidth: 0,
  },
  divider: {
    width: 6,
  },
});
