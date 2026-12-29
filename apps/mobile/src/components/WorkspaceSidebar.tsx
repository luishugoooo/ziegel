import { formatAuthorName, type SourceItem } from '@ziegel/shared';
import { memo, useMemo } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { device } from '../device';
import { useTheme } from '../theme';
import { PANE_HEADER_HEIGHT } from '../workspace/splitLayout';
import { useWorkspaceSelector } from '../workspace/useWorkspace';
import {
  collectionTree,
  type Pin as PinKey,
  pdfFiles,
  type Workspace,
} from '../workspace/workspace';
import { Icon, type IconName } from './Icon';
import { IconButton, WorkspaceStatusText } from './Ui';

const SEG_HIT_SLOP = { top: 5, bottom: 5, left: 2, right: 2 } as const;
const CHIP_HIT_SLOP = { top: 5, bottom: 5, left: 2, right: 2 } as const;

function sourceIconName(source: SourceItem, hasPdf: boolean): IconName {
  if (hasPdf) return 'book';
  const primary = source.attachments[0];
  if (primary?.kind === 'snapshot' || (!primary && source.type === 'webpage')) {
    return 'globe';
  }
  if (source.type === 'book') return 'book.closed';
  return 'doc';
}

const SidebarFooter = memo(function SidebarFooter({
  workspace,
}: {
  workspace: Workspace;
}) {
  const theme = useTheme();
  const downloading = useWorkspaceSelector(workspace, (ws) => ws.downloading);
  return (
    <View style={[styles.sidebarFooter, { borderTopColor: theme.border }]}>
      {downloading ? (
        <View style={styles.footerStatus}>
          <Icon
            name="arrow.down.circle"
            size={14}
            color={theme.mutedForeground}
          />
          <Text style={[styles.footerText, { color: theme.mutedForeground }]}>
            Downloading PDFs…
          </Text>
        </View>
      ) : (
        <WorkspaceStatusText workspace={workspace} style={styles.footerText} />
      )}
    </View>
  );
});

export interface WorkspaceSidebarProps {
  workspace: Workspace;
  docked: boolean;
  dockedWidth: number;
  hasOpenPane: boolean;
  canvasSupported: boolean;
  sourceId: string;
  noteId: string;
  tab: 'library' | 'notes';
  filter: string;
  collection: string;
  onChangeTab: (tab: 'library' | 'notes') => void;
  onChangeFilter: (filter: string) => void;
  onChangeCollection: (collection: string) => void;
  onLeaveWorkspace: () => void;
  onHideSidebar: () => void;
  onOpenDialog: (dialog: string) => void;
  onOpenSource: (source: SourceItem) => void;
  onOpenNote: (docId: string) => void;
  onImportedPdf: (sourceId: string, hash: string) => void;
}

export const WorkspaceSidebar = memo(function WorkspaceSidebar({
  workspace,
  docked,
  dockedWidth,
  hasOpenPane,
  canvasSupported,
  sourceId,
  noteId,
  tab,
  filter,
  collection,
  onChangeTab,
  onChangeFilter,
  onChangeCollection,
  onLeaveWorkspace,
  onHideSidebar,
  onOpenDialog,
  onOpenSource,
  onOpenNote,
  onImportedPdf,
}: WorkspaceSidebarProps) {
  const theme = useTheme();

  const snapshot = useWorkspaceSelector(
    workspace,
    (ws) => ({
      projection: ws.projection,
      writable: ws.writable,
      pins: ws.pins,
      positions: ws.positions,
      noteSummaries: ws.noteSummaries,
    }),
    (a, b) =>
      a.projection === b.projection &&
      a.writable === b.writable &&
      a.pins === b.pins &&
      a.positions === b.positions &&
      a.noteSummaries === b.noteSummaries,
  );

  const data = snapshot.projection?.workspace;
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
        ...pdfFiles(s).map((f) => snapshot.positions[f.sha256]?.at ?? 0),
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
  }, [data, collectionIds, term, snapshot.positions]);

  const noteEntries = useMemo(() => {
    if (!snapshot.projection) return [];
    const summaryTitles = new Map(
      snapshot.noteSummaries.map((summary) => [summary.path, summary.title]),
    );
    return workspace.allNoteEntries.filter((entry) => {
      const searchable =
        entry.kind === 'canvas'
          ? workspace.canvasTitle(entry)
          : (workspace.noteText(entry.docId) ??
            summaryTitles.get(entry.path) ??
            entry.name);
      return searchable.toLowerCase().includes(term);
    });
  }, [snapshot.projection, snapshot.noteSummaries, term, workspace]);

  function renderPinButton(key: PinKey) {
    if (!workspace.session) return null;
    const active = snapshot.pins.includes(key);
    return (
      <IconButton
        icon={active ? 'arrow.down.circle.fill' : 'arrow.down.circle'}
        label={active ? 'Remove offline copy' : 'Keep offline'}
        active={active}
        size={15}
        onPress={() => workspace.togglePin(key)}
      />
    );
  }

  return (
    <View
      style={[
        styles.sidebar,
        docked ? { width: dockedWidth } : styles.sidebarFull,
        {
          backgroundColor: theme.sidebar,
          borderRightColor: theme.border,
        },
      ]}
    >
      <View style={[styles.sidebarHeader, { borderBottomColor: theme.border }]}>
        <IconButton
          icon="chevron.left"
          label="Workspaces"
          onPress={onLeaveWorkspace}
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
            onPress={onHideSidebar}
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
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === 'library' }}
            onPress={() => onChangeTab('library')}
            hitSlop={SEG_HIT_SLOP}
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
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === 'notes' }}
            onPress={() => onChangeTab('notes')}
            hitSlop={SEG_HIT_SLOP}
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
                    tab === 'notes' ? theme.foreground : theme.mutedForeground,
                },
              ]}
            >
              Notes
            </Text>
          </Pressable>
        </View>

        {snapshot.writable && data ? (
          <View style={styles.actionGroup}>
            {tab === 'notes' ? (
              <>
                {canvasSupported ? (
                  <IconButton
                    icon="pencil.tip.crop.circle.badge.plus"
                    label="New canvas"
                    onPress={() => onOpenDialog('canvas')}
                  />
                ) : null}
                <IconButton
                  icon="note.text.badge.plus"
                  label="New note"
                  onPress={() => onOpenDialog('note')}
                />
              </>
            ) : (
              <>
                <IconButton
                  icon="folder.badge.plus"
                  label="New collection"
                  onPress={() => onOpenDialog('collection')}
                />
                <IconButton
                  icon="doc.badge.plus"
                  label="Import PDF"
                  onPress={() => {
                    void device.pick('pdf').then((file) => {
                      if (!file) return;
                      const id = workspace.importPdf(file, collection);
                      onImportedPdf(id, file.hash);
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
        <Icon name="magnifyingglass" size={14} color={theme.mutedForeground} />
        <TextInput
          value={filter}
          onChangeText={onChangeFilter}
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
              accessibilityRole="button"
              accessibilityState={{ selected: !collection }}
              onPress={() => onChangeCollection('')}
              hitSlop={CHIP_HIT_SLOP}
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
                style={[styles.collectionChipText, { color: theme.foreground }]}
              >
                All
              </Text>
            </Pressable>
            {data.collections.map((c) => {
              const active = c.id === collection;
              return (
                <Pressable
                  key={c.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => onChangeCollection(active ? '' : c.id)}
                  hitSlop={CHIP_HIT_SLOP}
                  style={[
                    styles.collectionChip,
                    {
                      borderColor: active ? theme.primary : theme.border,
                      backgroundColor: active ? theme.accent : theme.background,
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
              {collection ? renderPinButton(`collection:${collection}`) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.listArea}>
        {!data ? (
          <Text style={[styles.emptyText, { color: theme.mutedForeground }]}>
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
                style={[styles.emptyText, { color: theme.mutedForeground }]}
              >
                No notes yet
              </Text>
            }
            renderItem={({ item }) => {
              const isCanvas = item.kind === 'canvas';
              const active = noteId === item.docId;
              return (
                <Pressable
                  onPress={() => onOpenNote(item.docId)}
                  style={({ pressed }) => [
                    styles.listRow,
                    active && { backgroundColor: theme.accent },
                    pressed && { backgroundColor: theme.accent },
                  ]}
                >
                  <Icon
                    name={isCanvas ? 'scribble.variable' : 'note.text'}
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
                style={[styles.emptyText, { color: theme.mutedForeground }]}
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
                    onPress={() => onOpenSource(s)}
                    style={styles.sourceMain}
                  >
                    <Icon
                      name={sourceIconName(s, hasPdf)}
                      size={16}
                      color={active ? theme.primary : theme.mutedForeground}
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
                    onPress={() => onOpenDialog(`source:${s.id}`)}
                  />
                </View>
              );
            }}
          />
        )}
      </View>

      <SidebarFooter workspace={workspace} />
    </View>
  );
});

const styles = StyleSheet.create({
  sidebar: {
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  sidebarFull: {
    flex: 1,
  },
  sidebarHeader: {
    height: PANE_HEADER_HEIGHT,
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
    paddingBottom: 8,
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
    height: 34,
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
    height: 38,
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
    height: 44,
    paddingLeft: 10,
    paddingRight: 6,
    marginBottom: 6,
  },
  collectionPinSlot: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  collectionsScroll: {
    alignItems: 'center',
    gap: 6,
    paddingRight: 8,
  },
  collectionChip: {
    minHeight: 34,
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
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
    minHeight: 44,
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
    minHeight: 44,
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
});
