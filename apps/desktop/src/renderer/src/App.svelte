<script lang="ts">
  import { chromeViewKey, saveViewState } from './lib/view-state';
  import type { Collection, NoteSummary, SourceItem } from '@ziegel/shared';
  import { Tooltip } from 'bits-ui';
  import { BookDown, CircleCheck, Cloud, Columns2, Copy, Download, FileCode2, History, Library, LogOut, Moon, NotebookText, PanelLeft, Plus, RefreshCw, Settings, Share2, SpellCheck, Users } from 'lucide-svelte';
  import { onMount, tick } from 'svelte';
  import CitationGraphView from './components/graph/CitationGraphView.svelte';
  import CommandPalette, { type PaletteCommand } from './components/layout/CommandPalette.svelte';
  import FileHistoryDialog from './components/layout/FileHistoryDialog.svelte';
  import SettingsDialog from './components/layout/SettingsDialog.svelte';
  import SetupScreen from './components/layout/SetupScreen.svelte';
  import Sidebar, { type CollectionDialogRequest } from './components/layout/Sidebar.svelte';
  import SplitWorkbench from './components/layout/SplitWorkbench.svelte';
  import SyncProjectDialog from './components/layout/SyncProjectDialog.svelte';
  import Titlebar from './components/layout/Titlebar.svelte';
  import ToastStack from './components/layout/ToastStack.svelte';
  import WelcomeScreen from './components/layout/WelcomeScreen.svelte';
  import NoteEditor from './components/notes/NoteEditor.svelte';
  import SourceReader from './components/reader/SourceReader.svelte';
  import AddSourceDialog, { type AddMode } from './components/sources/AddSourceDialog.svelte';
  import DuplicateSourceDialog from './components/sources/DuplicateSourceDialog.svelte';
  import LibraryTable from './components/sources/LibraryTable.svelte';
  import SourceInspector from './components/sources/SourceInspector.svelte';
  import ZoteroImportDialog from './components/sources/ZoteroImportDialog.svelte';
  import TypstAssetPreview from './components/typst/TypstAssetPreview.svelte';
  import TypstEditor from './components/typst/TypstEditor.svelte';
  import TypstPreview from './components/typst/TypstPreview.svelte';
  import TypstTemplateDialog from './components/typst/TypstTemplateDialog.svelte';
  import { normalizeTypstFilePath } from './components/typst/typst-template';
  import type { NoscoAvailability, ZoteroImportMode } from '../../shared/ipc';
  import { shouldShowFirstRunSetup } from '../../shared/setup';
  import type { PreviewToHostMessage } from '../../shared/typst-preview-bridge';
  import Button from './components/ui/Button.svelte';
  import Checkbox from './components/ui/Checkbox.svelte';
  import Dialog from './components/ui/Dialog.svelte';
  import Input from './components/ui/Input.svelte';
  import { extractAttachmentPaths, hasAttachmentFiles } from './lib/pdf-drop';
  import { installWindowSave } from './lib/window-save';
  import { formatShortcut } from './lib/platform';
  import { spellcheck } from './lib/stores/spellcheck.svelte';
  import { theme } from './lib/stores/theme.svelte';
  import { errorMessage, workbench } from './lib/stores/workbench.svelte';
  import {
    normalizeTypstChildPath,
    type TypstTreeNode,
    typstParentFolder,
  } from './lib/typst-tree';

  let paletteOpen = $state(false);
  let searchableTabs = $state<Record<string, { openFind: () => boolean } | undefined>>({});
  let quickOpen = $state(false);
  let settingsOpen = $state(false);
  let syncDialogOpen = $state(false);
  let syncDialogMode = $state<'share' | 'join'>('share');
  let syncJoinToken = $state('');
  let syncJoinNonce = $state(0);
  const pendingUiDeepLinks: Array<
    Extract<import('../../shared/ipc').SyncDeepLinkEvent, { kind: 'join' | 'source' }>
  > = [];
  let historyDialogOpen = $state(false);
  let historyFilePath = $state('');
  let sourceOpen = $state(false);
  let zoteroImportOpen = $state(false);
  let zoteroDefaultMode = $state<ZoteroImportMode | undefined>(undefined);
  let typstTemplateOpen = $state(false);
  let typstTemplateFolder = $state('');
  let addMode = $state<AddMode>('identifier');
  let sourceCollection = $state('');
  let setupPhase = $state<'checking' | 'setup' | 'done'>('checking');
  let setupNosco = $state<NoscoAvailability | null>(null);
  let setupRequest = 0;
  let wasSettingsOpen = false;
  let nameOpen = $state(false);
  let name = $state('');
  let nameTitle = $state('');
  let nameLabel = $state('');
  let nameActionLabel = $state('');
  let nameError = $state('');
  let nameBusy = $state(false);
  let nameSyncAvailable = $state(false);
  let nameSync = $state(true);
  let showNameSync = $derived(nameSyncAvailable && Boolean(workbench.syncAccount?.user));
  let customNameAction = $state<((name: string) => Promise<boolean>) | undefined>();
  let saveName: (name: string) => Promise<boolean>;
  let collectionToDelete = $state<{ collection: Collection; kind: 'sources' | 'notes' } | null>(null);
  let confirmCollectionDelete = $state(false);
  let deletingCollection = $state(false);
  let sourceToDelete = $state<{ source: SourceItem; projectKey: string } | null>(null);
  let confirmSourceDelete = $state(false);
  let deletingSource = $state(false);
  let liveSourceToDelete = $derived(
    sourceToDelete && sourceToDelete.projectKey === workbench.projectKey
      ? (workbench.snapshot?.project.sources.find(
          ({ id }) => id === sourceToDelete?.source.id,
        ) ?? sourceToDelete.source)
      : null,
  );
  let sourceDeleteWarning = $derived.by(() => {
    const source = liveSourceToDelete;
    const others = (workbench.snapshot?.project.sources ?? []).filter(
      ({ id }) => id !== source?.id,
    );
    const note = Boolean(source?.notePath && !others.some((s) => s.notePath === source.notePath));
    const attachment = Boolean(
      source?.attachment?.path &&
        !others.some((s) => s.attachment?.path === source.attachment?.path),
    );
    if (note && attachment) return ' Its linked note and attached file will also be deleted.';
    if (note) return ' Its linked note will also be deleted.';
    if (attachment) return ' Its attached file will also be deleted.';
    return '';
  });
  let noteToDelete = $state<NoteSummary | null>(null);
  let confirmNoteDelete = $state(false);
  let deletingNote = $state(false);
  let typstEntryToDelete = $state<TypstTreeNode | null>(null);
  let confirmTypstDelete = $state(false);
  let deletingTypst = $state(false);
  let dirtyTypstTabsToDelete = $derived(
    typstEntryToDelete
      ? workbench.dirtyTypstTabsUnder(typstEntryToDelete.path)
      : [],
  );

  function refreshSetupState() {
    const id = ++setupRequest;
    void window.ziegel?.setup
      .getState()
      .then((state) => {
        if (id !== setupRequest) return;
        setupNosco = state.nosco ?? null;
        setupPhase = shouldShowFirstRunSetup(state) ? 'setup' : 'done';
      })
      .catch(() => {
        if (id !== setupRequest) return;
        setupPhase = 'done';
      });
  }

  function completeSetup(installed: boolean) {
    setupRequest += 1;
    setupPhase = 'done';
    if (installed) workbench.notify('Nosco installed', 'success');
    void workbench.refreshNoscoAvailability();
  }

  $effect(() => {
    const open = settingsOpen;
    if (wasSettingsOpen && !open && setupPhase === 'setup') {
      refreshSetupState();
    }
    wasSettingsOpen = open;
  });

  function applyUiDeepLink(
    event: Extract<
      import('../../shared/ipc').SyncDeepLinkEvent,
      { kind: 'join' | 'source' }
    >,
  ) {
    if (event.kind === 'join') {
      syncJoinToken = event.token;
      syncJoinNonce += 1;
      syncDialogMode = 'join';
      syncDialogOpen = true;
    } else {
      void workbench.openDeepLinkSource(event);
    }
  }

  $effect(() => {
    if (setupPhase !== 'done' || !pendingUiDeepLinks.length) return;
    const queued = pendingUiDeepLinks.splice(0, pendingUiDeepLinks.length);
    for (const event of queued) applyUiDeepLink(event);
  });

  onMount(() => {
    const stopTheme = theme.connect();
    if (!window.ziegel) {
      setupPhase = 'done';
      workbench.loading = false;
      workbench.error = 'The desktop project service is unavailable.';
      return stopTheme;
    }
    const offWindowSave = installWindowSave(window.ziegel.events.onWindowSaveRequest, async () => {
      await tick();
      return workbench.flushWindowSaves();
    });
    const stopWorkbench = workbench.connect();
    const stopSpellcheck = spellcheck.connect();
    const handleDeepLink = (
      event: import('../../shared/ipc').SyncDeepLinkEvent,
    ) => {
      if (event.kind === 'join' || event.kind === 'source') {
        if (setupPhase !== 'done') {
          pendingUiDeepLinks.push(event);
        } else {
          applyUiDeepLink(event);
        }
      } else if (event.kind === 'auth-completed') {
        workbench.notify('Signed in to Ziegel Sync', 'success');
      } else if (event.kind === 'auth-error' || event.kind === 'billing-error') {
        workbench.notify(event.message, 'error');
      } else if (event.kind === 'billing-return') {
        void workbench.refreshRemoteProjects(true);
        if (event.status === 'success' && event.account.billing?.entitled) {
          workbench.notify('Ziegel Sync subscription active', 'success');
        }
      }
    };
    const offDeepLink = window.ziegel.events.onSyncDeepLink?.(handleDeepLink);
    const offSyncNotification = window.ziegel.events.onSyncNotification?.(
      (event) => workbench.notify(event.message, event.kind),
    );
    void window.ziegel.sync
      ?.consumePendingDeepLinks?.()
      .then((events) => {
        for (const event of events) handleDeepLink(event);
      })
      .catch(() => {});
    refreshSetupState();
    return () => {
      stopTheme();
      offWindowSave?.();
      stopWorkbench();
      stopSpellcheck();
      offDeepLink?.();
      offSyncNotification?.();
    };
  });

  function openSyncShare() {
    syncJoinToken = '';
    syncDialogMode = 'share';
    syncDialogOpen = true;
  }

  function openSyncJoin() {
    syncJoinToken = '';
    syncDialogMode = 'join';
    syncDialogOpen = true;
  }

  async function openFileHistory(path: string) {
    if (!workbench.syncStatus.remoteProjectId) return;
    await workbench.flushEditor(path);
    historyFilePath = path;
    historyDialogOpen = true;
  }

  function openPalette(openFiles = false) {
    quickOpen = openFiles;
    paletteOpen = true;
  }

  function openProject() {
    void workbench.changeProject(() => window.ziegel.projects.open());
  }

  function newProject() {
    nameSync = true;
    requestName('New project', 'Project name', 'Create', '', (value) =>
      workbench.changeProject(() =>
        showNameSync
          ? window.ziegel.projects.create(value, { sync: nameSync })
          : window.ziegel.projects.create(value)));
    nameSyncAvailable = true;
    customNameAction = (value) =>
      workbench.changeProject(() =>
        window.ziegel.projects.create(value, {
          customFolder: true,
          ...(showNameSync ? { sync: nameSync } : {}),
        }));
  }

  $effect(() => {
    saveViewState(chromeViewKey, {
      sidebarOpen: workbench.sidebarOpen,
      sidebarWidth: workbench.sidebarWidth,
      typstSyncScroll: workbench.typstSyncScroll,
      autoMarkAsRead: workbench.autoMarkAsRead,
    });
  });

  function toggleSidebar() { workbench.sidebarOpen = !workbench.sidebarOpen; }

  function openAddSource(mode: AddMode, collection = '') {
    addMode = mode;
    sourceCollection = collection;
    sourceOpen = true;
  }

  function openZoteroImport(mode?: ZoteroImportMode) {
    zoteroDefaultMode = mode;
    zoteroImportOpen = true;
  }

  function importFiles() {
    void workbench.importFilesDialog();
  }

  function dropFiles(event: DragEvent) {
    if (!hasAttachmentFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (setupPhase === 'done' && workbench.snapshot && !workbench.loading)
      void workbench.importFilePaths(extractAttachmentPaths(event.dataTransfer));
  }

  $effect(() => {
    if (!workbench.snapshot) return;
    for (const pane of workbench.panes) {
      const tab = pane.tabs.find(({ id }) => id === pane.activeId);
      if (tab?.kind === 'reader' && workbench.snapshot.project.sources.some(
        ({ id, attachment }) => id === tab.sourceId && attachment?.kind === 'pdf',
      )) void workbench.ensureSemanticIndex(tab.sourceId);
    }
  });

  function requestName(title: string, label: string, actionLabel: string, initial: string, action: (value: string) => Promise<boolean>) {
    nameTitle = title;
    nameLabel = label;
    nameActionLabel = actionLabel;
    nameError = '';
    name = initial;
    saveName = action;
    nameSyncAvailable = false;
    customNameAction = undefined;
    nameOpen = true;
  }

  async function submitName(action = saveName) {
    if (!name.trim() || nameBusy) return;
    nameBusy = true;
    nameError = '';
    try {
      if (await action(name.trim())) nameOpen = false;
    } catch (error) {
      nameError = errorMessage(error);
    } finally {
      nameBusy = false;
    }
  }

  function newDocument(kind: 'notes' | 'typst', collectionId?: string) {
    const isNote = kind === 'notes';
    requestName(isNote ? 'New note' : 'New blank Typst file', isNote ? 'Note name' : 'File name', 'Create', '', async (value) => {
      if (isNote) {
        const clean = value.replace(/\.md$/i, '');
        const title = clean.split('/').at(-1);
        const note = await window.ziegel.notes.create(`notes/${clean}.md`, `# ${title}\n`, collectionId);
        workbench.openTab({ kind: 'note', notePath: note.path });
      } else {
        const file = await window.ziegel.typst.create(normalizeTypstFilePath(value));
        workbench.openTab({ kind: 'typst', filePath: file.path });
      }
      return true;
    });
  }

  function newCollection({ kind, id, name = '', parentId }: CollectionDialogRequest) {
    const api = kind === 'notes' ? window.ziegel.noteCollections : window.ziegel.collections;
    requestName(id ? 'Rename collection' : 'New collection', 'Collection name', id ? 'Rename' : 'Create', name, async (value) => {
      if (id) await api.update(id, { name: value });
      else await api.create({ name: value, parentId });
      return true;
    });
  }

  function deleteCollection(collection: Collection, kind: 'sources' | 'notes') {
    collectionToDelete = { collection, kind };
    confirmCollectionDelete = true;
  }

  async function removeCollection() {
    const target = collectionToDelete;
    if (!target) return;
    deletingCollection = true;
    const api = target.kind === 'notes' ? window.ziegel.noteCollections : window.ziegel.collections;
    await workbench.run(async () => {
      await api.delete(target.collection.id);
      confirmCollectionDelete = false;
      workbench.notify('Collection deleted', 'success');
    });
    deletingCollection = false;
  }

  function deleteSource(source: SourceItem) {
    sourceToDelete = { source, projectKey: workbench.projectKey };
    confirmSourceDelete = true;
  }

  async function removeSource() {
    const target = sourceToDelete;
    if (!target || deletingSource) return;
    if (target.projectKey !== workbench.projectKey) {
      confirmSourceDelete = false;
      return;
    }
    deletingSource = true;
    await workbench.run(async () => {
      await window.ziegel.sources.delete(target.source.id);
      confirmSourceDelete = false;
      workbench.notify('Source deleted', 'success');
    });
    deletingSource = false;
  }

  function renameNote(note: NoteSummary) {
    const initial = note.path.slice('notes/'.length).replace(/\.md$/i, '');
    requestName('Rename note', 'Note name', 'Rename', initial, async (value) => {
      const nextPath = `notes/${value.replace(/\.md$/i, '')}.md`;
      if (nextPath === note.path) return true;
      return await workbench.renameNote(note.path, nextPath);
    });
  }

  function deleteNote(note: NoteSummary) {
    noteToDelete = note;
    confirmNoteDelete = true;
  }

  async function removeNote() {
    const target = noteToDelete;
    if (!target) return;
    deletingNote = true;
    await workbench.run(async () => {
      await window.ziegel.notes.delete(target.path);
      confirmNoteDelete = false;
      workbench.notify('Note deleted', 'success');
    });
    deletingNote = false;
  }

  function newTypstFile(parentFolder = 'typst') {
    requestName(
      parentFolder === 'typst' ? 'New Typst file' : 'New Typst file in folder',
      'File name',
      'Create',
      '',
      async (value) => {
        const target =
          parentFolder === 'typst'
            ? normalizeTypstFilePath(value)
            : normalizeTypstChildPath(parentFolder, value, 'typst');
        const file = await window.ziegel.typst.create(target);
        workbench.openTab({ kind: 'typst', filePath: file.path });
        return true;
      },
    );
  }

  function newTypstFolder(parentFolder = 'typst') {
    requestName(
      parentFolder === 'typst' ? 'New Typst folder' : 'New subfolder',
      'Folder name',
      'Create',
      '',
      async (value) => {
        const target = normalizeTypstChildPath(parentFolder, value, 'folder');
        await window.ziegel.typst.createFolder(target);
        return true;
      },
    );
  }

  function openTypstTemplate(parentFolder = '') {
    typstTemplateFolder = parentFolder;
    typstTemplateOpen = true;
  }

  function renameTypstEntry(node: TypstTreeNode) {
    const parent = typstParentFolder(node.path);
    const initial =
      node.kind === 'typst' ? node.name.replace(/\.typ$/i, '') : node.name;
    requestName(
      node.kind === 'folder' ? 'Rename folder' : 'Rename file',
      node.kind === 'folder' ? 'Folder name' : 'File name',
      'Rename',
      initial,
      async (value) => {
        const nextPath = normalizeTypstChildPath(parent, value, node.kind);
        if (nextPath === node.path) return true;
        await workbench.moveTypstEntry(node.path, nextPath);
        return true;
      },
    );
  }

  function deleteTypstEntry(node: TypstTreeNode) {
    typstEntryToDelete = node;
    confirmTypstDelete = true;
  }

  async function removeTypstEntry() {
    const target = typstEntryToDelete;
    if (!target) return;
    deletingTypst = true;
    await workbench.run(async () => {
      await workbench.deleteTypstEntry(target.path);
      confirmTypstDelete = false;
      workbench.notify(
        target.kind === 'folder' ? 'Folder deleted' : 'File deleted',
        'success',
      );
    });
    deletingTypst = false;
  }

  function exportTypst(filePath?: string) {
    const active = workbench.activeTab;
    const files = workbench.snapshot?.typstFiles ?? [];
    const activeTypstPath =
      active && (active.kind === 'typst' || active.kind === 'typst-preview')
        ? active.filePath
        : undefined;
    const path = filePath ?? (activeTypstPath ??
      files.find((file) => file.path === 'typst/main.typ')?.path ?? files[0]?.path);
    if (!path) {
      workbench.notify('Create a Typst file before exporting.', 'error');
      return;
    }
    void workbench.exportTypst(path);
  }

  function openTypstDiagnostics(filePath: string) {
    const error = workbench.typstErrorFor(filePath);
    const diagnostic = error?.diagnostic;
    workbench.openTypstDiagnostics(error?.filePath ?? filePath, diagnostic?.line !== undefined
      ? { line: diagnostic.line, column: diagnostic.column }
      : undefined);
  }

  let activeTab = $derived(workbench.activeTab);

  $effect(() => {
    const projectKey = workbench.projectKey;
    if (activeTab?.kind !== 'typst') {
      spellcheck.setDocumentLanguage(null, projectKey);
    }
  });
  let activeSource = $derived(
    activeTab && 'sourceId' in activeTab
      ? workbench.snapshot?.project.sources.find(({ id }) => id === activeTab.sourceId)
      : undefined,
  );
  let commands = $derived<PaletteCommand[]>([
    ...(workbench.snapshot ? [
      { label: 'New note', icon: NotebookText, shortcut: formatShortcut('N'), action: () => newDocument('notes') },
      { label: 'New blank Typst file', icon: FileCode2, action: () => newDocument('typst') },
      { label: 'New Typst file from template', icon: FileCode2, action: () => { typstTemplateOpen = true; } },
      { label: 'Add source', icon: Plus, action: () => openAddSource('identifier') },
      { label: 'Copy from another project…', icon: Copy, action: () => openAddSource('project') },
      ...(activeSource && workbench.canMarkSourceRead ? [{
        label: workbench.isSourceRead(activeSource) ? 'Mark source as unread' : 'Mark source as read',
        icon: CircleCheck,
        action: () => void workbench.setSourceRead(activeSource.id, !workbench.isSourceRead(activeSource)),
      }] : []),
      { label: 'Toggle sidebar', icon: PanelLeft, shortcut: formatShortcut('B'), action: toggleSidebar },
      { label: 'Split right', icon: Columns2, shortcut: formatShortcut('\\'), action: () => workbench.splitRight() },
      ...(workbench.panes.length > 1 ? [
        { label: 'Focus next pane', icon: Columns2, action: () => workbench.focusAdjacentPane(1) },
        { label: 'Focus previous pane', icon: Columns2, action: () => workbench.focusAdjacentPane(-1) },
        { label: 'Equalize pane widths', icon: Columns2, action: () => workbench.equalizePanes() },
        { label: 'Close pane', icon: Columns2, action: () => workbench.closePane(workbench.focusedPaneId) },
      ] : []),
      { label: 'Open library table', icon: Library, action: () => workbench.openTab({ kind: 'library' }) },
      ...(workbench.noscoFullAvailable ? [{ label: 'Open citation graph', icon: Share2, action: () => workbench.openTab({ kind: 'graph' }) }] : []),
      ...(activeTab?.kind === 'typst' ? [{
        label: 'Format Typst document', icon: FileCode2,
        action: () => { if (activeTab?.kind === 'typst') workbench.requestTypstFormat(activeTab.filePath); },
      }] : []),
      ...(workbench.syncStatus.remoteProjectId && (activeTab?.kind === 'note' || activeTab?.kind === 'typst') ? [{
        label: 'File history…', icon: History,
        action: () => {
          if (activeTab?.kind === 'note') void openFileHistory(activeTab.notePath);
          else if (activeTab?.kind === 'typst') void openFileHistory(activeTab.filePath);
        },
      }] : []),
      { label: 'Export Typst PDF', icon: Download, action: exportTypst },
      { label: 'Share / Sync project…', icon: Users, action: openSyncShare },
      ...(workbench.syncStatus.state === 'paused'
        ? [{ label: 'Resume sync', icon: RefreshCw, action: () => void workbench.run(() => window.ziegel.sync.resumePaused()) }]
        : []),
      { label: 'Close project', icon: LogOut, action: () => void workbench.closeProject() },
    ] : []),
    { label: 'Import from Zotero…', icon: BookDown, action: () => openZoteroImport() },
    { label: 'Join synced project…', icon: Cloud, action: openSyncJoin },
    { label: spellcheck.enabled ? 'Disable spellcheck' : 'Enable spellcheck', icon: SpellCheck, action: () => void spellcheck.setEnabled(!spellcheck.enabled) },
    { label: 'Toggle theme', icon: Moon, action: () => theme.toggle() },
    { label: 'Settings', icon: Settings, shortcut: formatShortcut(','), action: () => { settingsOpen = true; } },
  ]);

  function isModalOpen() {
    return Boolean(
      paletteOpen ||
        settingsOpen ||
        syncDialogOpen ||
        historyDialogOpen ||
        sourceOpen ||
        zoteroImportOpen ||
        typstTemplateOpen ||
        nameOpen ||
        confirmCollectionDelete ||
        confirmNoteDelete ||
        confirmSourceDelete ||
        confirmTypstDelete ||
        document.querySelector('[role="dialog"][data-state="open"]'),
    );
  }

  function resolveShortcut(
    input: {
      key: string;
      code?: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey: boolean;
      altKey: boolean;
    },
    previewPath?: string,
  ): (() => void) | undefined {
    const key = input.key.toLowerCase();
    if (input.ctrlKey && !input.metaKey && !input.altKey && key === 'tab') {
      if (
        setupPhase === 'done' &&
        workbench.snapshot &&
        !workbench.loading &&
        !isModalOpen()
      ) {
        return () => workbench.cycleTab(input.shiftKey ? -1 : 1);
      }
      return;
    }
    if (!(input.ctrlKey || input.metaKey)) return;
    if (input.altKey) {
      if (
        !input.shiftKey &&
        (key === 'arrowleft' || key === 'arrowright') &&
        setupPhase === 'done' &&
        workbench.snapshot &&
        !workbench.loading &&
        !isModalOpen()
      ) {
        return () => workbench.focusAdjacentPane(key === 'arrowleft' ? -1 : 1);
      }
      return;
    }
    if (paletteOpen && (key === 'k' || key === 'p') && !input.shiftKey)
      return () => { paletteOpen = false; };
    if (isModalOpen()) return;
    if (!input.shiftKey && key === ',') return () => { settingsOpen = true; };
    if (setupPhase !== 'done') return;
    if (!input.shiftKey && (key === 'k' || key === 'p')) return () => openPalette(key === 'p');
    if (!workbench.snapshot || workbench.loading) return;
    const active = workbench.activeTab;
    if (input.shiftKey && key === 'v') {
      if (previewPath) return () => workbench.revealTypstSource(previewPath);
      if (active?.kind === 'typst') return () => workbench.openTypstPreview(active.filePath);
    }
    if (input.shiftKey && (input.code === 'BracketLeft' || input.code === 'BracketRight')) {
      return () => workbench.cycleTab(input.code === 'BracketLeft' ? -1 : 1);
    }
    if (input.shiftKey) return;
    if (key === 's') {
      const path =
        previewPath ??
        (active && (active.kind === 'typst' || active.kind === 'typst-preview')
          ? active.filePath
          : undefined);
      if (path) return () => workbench.requestTypstSave(path);
    }
    if (key === 'b') return toggleSidebar;
    if (key === '\\') return () => workbench.splitRight();
    if (key === 'n') return () => newDocument('notes');
    if (key === 'w') return () => workbench.closeActiveOrPane();
    if (key >= '1' && key <= '9') {
      const index = Number(key) - 1;
      if (index < workbench.panes.length)
        return () => workbench.focusPaneByIndex(index);
    }
  }

  function handleShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'f' &&
      !isModalOpen()
    ) {
      const active = workbench.activeTab;
      if (active && searchableTabs[active.id]?.openFind()) event.preventDefault();
      return;
    }
    const action = resolveShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  }

  function handleReaderShortcut(sourceId: string, event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    const readerId = `reader:${sourceId}`;
    const readerPane = workbench.panes.find((pane) => pane.activeId === readerId);
    if (!readerPane) return;
    workbench.focusPane(readerPane.id);
    handleShortcut(event);
  }

  function handlePreviewShortcut(filePath: string, event: Extract<PreviewToHostMessage, { type: 'shortcut' }>) {
    if (typeof event.key !== 'string' || event.repeat) return;
    const previewId = `typst-preview:${filePath}`;
    const previewPane = workbench.panes.find((pane) => pane.activeId === previewId);
    if (!previewPane) return;
    workbench.focusPane(previewPane.id);
    resolveShortcut(
      {
        ...event,
        ctrlKey: event.ctrlKey ?? !event.metaKey,
      },
      filePath,
    )?.();
  }
</script>

<svelte:window
  onkeydown={handleShortcut}
  ondragover={(event) => { if (hasAttachmentFiles(event.dataTransfer)) event.preventDefault(); }}
  ondrop={dropFiles}
/>

<Tooltip.Provider delayDuration={500}>
  <div class="flex h-full min-h-0 flex-col">
    <Titlebar
      {newProject}
      {openProject}
      importFromZotero={() => openZoteroImport()}
      openSettings={() => { settingsOpen = true; }}
      openPalette={() => openPalette()}
      {openSyncShare}
      {openSyncJoin}
      setupActive={setupPhase !== 'done'}
    />
    {#if setupPhase === 'checking'}
      <main class="min-h-0 flex-1" aria-busy="true"></main>
    {:else if setupPhase === 'setup'}
      <SetupScreen
        availability={setupNosco}
        openSettings={() => { settingsOpen = true; }}
        onComplete={completeSetup}
      />
    {:else if workbench.snapshot}
      {#key workbench.projectKey}
        <main class="flex min-h-0 flex-1">
          {#if workbench.sidebarOpen}
            <Sidebar
              addSource={openAddSource}
              {importFiles}
              importFromZotero={() => openZoteroImport('current-project')}
              {newCollection}
              {deleteCollection}
              {deleteSource}
              {newDocument}
              {newTypstFile}
              {newTypstFolder}
              newTypstTemplate={openTypstTemplate}
              {renameNote}
              {deleteNote}
              {renameTypstEntry}
              {deleteTypstEntry}
            />
          {/if}
          <SplitWorkbench>
            {#snippet renderReader(sourceId)}
              {@const source = workbench.snapshot?.project.sources.find(({ id }) => id === sourceId)}
              {#if source}
                <SourceReader
                  bind:this={searchableTabs[`reader:${sourceId}`]}
                  {source}
                  sources={workbench.snapshot?.project.sources ?? []}
                  semanticIndex={workbench.semanticIndices[sourceId]}
                  citationGraph={workbench.citationGraph}
                  jumpTarget={workbench.readerJumpTargets[sourceId] ?? null}
                  onConsumeJumpTarget={(nonce) => workbench.consumeReaderJumpTarget(sourceId, nonce)}
                  linkedNoteOpen={Boolean(source.notePath && workbench.isTabVisible({ kind: 'note', notePath: source.notePath }))}
                  onOpenLinkedNote={(id, highlightId) => void workbench.openLinkedNote(id, highlightId, 'sibling')}
                  onOpenSourceInspector={(id) => workbench.openTab({ kind: 'source', sourceId: id })}
                  onOpenSourceReader={(id) => workbench.openTab({ kind: 'reader', sourceId: id }, { target: 'sibling' })}
                  onAddReferenceSource={(bib) => workbench.addReferenceSource(bib)}
                  onNotify={(message, kind) => workbench.notify(message, kind)}
                  onShortcut={(event) => handleReaderShortcut(sourceId, event)}
                />
              {/if}
            {/snippet}
            {#snippet renderNote(notePath)}
              {@const sources = workbench.snapshot?.project.sources ?? []}
              {@const update = workbench.noteExternalUpdates[notePath]}
              <NoteEditor
                bind:this={searchableTabs[`note:${notePath}`]}
                {notePath}
                {sources}
                jumpTarget={workbench.noteJumpTarget}
                onConsumeJumpTarget={(nonce) => workbench.consumeNoteJumpTarget(nonce)}
                linkedSource={sources.find((source) => source.notePath === notePath) ?? null}
                externalUpdate={update && update.content !== null ? { path: update.path, content: update.content, nonce: update.nonce } : null}
                onJumpToHighlight={(sourceId, page, highlightId, inCurrentPane) => workbench.jumpToHighlight(sourceId, page, highlightId, inCurrentPane ? 'focused' : 'sibling')}
                onOpenSourceReader={(sourceId, inCurrentPane) => workbench.openTab({ kind: 'reader', sourceId }, { target: inCurrentPane ? 'focused' : 'sibling' })}
                onDirtyChange={(dirty) => workbench.setTabDirty(`note:${notePath}`, dirty)}
                onOpenHistory={(path) => void openFileHistory(path)}
                onNotify={(message, kind) => workbench.notify(message, kind)}
              />
            {/snippet}
            {#snippet renderTypst(filePath)}
              <TypstEditor
                bind:this={searchableTabs[`typst:${filePath}`]}
                {filePath}
                sources={workbench.snapshot?.project.sources ?? []}
                notes={workbench.snapshot?.notes ?? []}
                diagnostics={workbench.typstDiagnostics[filePath]}
                openDiagnosticsNonce={workbench.typstDiagnosticsOpenNonce[filePath]}
                jumpToLine={workbench.typstJumpTargets[filePath]}
                onOpenPreview={(path) => workbench.openTypstPreview(path)}
                onAddSource={() => openAddSource('identifier')}
                onDirtyChange={(dirty) => workbench.setTabDirty(`typst:${filePath}`, dirty)}
                onOpenHistory={(path) => void openFileHistory(path)}
                onNotify={(message, kind) => workbench.notify(message, kind)}
              />
            {/snippet}
            {#snippet renderTypstPreview(filePath)}
              <TypstPreview
                {filePath}
                onOpenDiagnostics={() => openTypstDiagnostics(filePath)}
                onShortcut={(event) => handlePreviewShortcut(filePath, event)}
              />
            {/snippet}
            {#snippet renderTypstAsset(filePath)}
              <TypstAssetPreview {filePath} />
            {/snippet}
            {#snippet renderSource(sourceId)}
              {@const source = workbench.snapshot?.project.sources.find(({ id }) => id === sourceId)}
              {#if source}<SourceInspector {source} {deleteSource} />{/if}
            {/snippet}
            {#snippet renderLibrary()}<LibraryTable {deleteSource} />{/snippet}
            {#snippet renderGraph()}<CitationGraphView />{/snippet}
          </SplitWorkbench>
        </main>
      {/key}
    {:else}
      <WelcomeScreen {openProject} importFromZotero={() => openZoteroImport()} />
    {/if}
  </div>

  <CommandPalette bind:open={paletteOpen} {quickOpen} {commands} />
  <AddSourceDialog
    bind:open={sourceOpen}
    initialMode={addMode}
    initialCollection={sourceCollection}
    openZoteroImport={() => {
      sourceOpen = false;
      openZoteroImport('current-project');
    }}
  />
  <ZoteroImportDialog bind:open={zoteroImportOpen} defaultMode={zoteroDefaultMode} />
  <TypstTemplateDialog bind:open={typstTemplateOpen} initialFolder={typstTemplateFolder} />
  <DuplicateSourceDialog
    conflict={workbench.pendingConflicts[0] ?? null}
    busy={workbench.resolvingConflict}
    onResolve={(action) => void workbench.resolveConflict(action)}
  />
  <SettingsDialog bind:open={settingsOpen} />
  <SyncProjectDialog
    bind:open={syncDialogOpen}
    bind:mode={syncDialogMode}
    initialToken={syncJoinToken}
    initialTokenNonce={syncJoinNonce}
  />
  <FileHistoryDialog bind:open={historyDialogOpen} filePath={historyFilePath} />
  <Dialog bind:open={nameOpen} title={nameTitle} busy={nameBusy}>
    <form class="grid gap-3" onsubmit={(event) => { event.preventDefault(); void submitName(); }}>
      <Input aria-label={nameLabel} placeholder={nameLabel} bind:value={name} required disabled={nameBusy} />
      {#if showNameSync}
        <div class="text-xs text-muted-foreground">
          <Checkbox label="Sync project" bind:checked={nameSync} disabled={nameBusy} />
        </div>
      {/if}
      {#if nameError}<p role="alert" class="text-xs text-destructive">{nameError}</p>{/if}
      <div class="flex justify-end gap-2">
        <Button variant="outline" disabled={nameBusy} onclick={() => { nameOpen = false; }}>Cancel</Button>
        {#if customNameAction}
          <Button variant="outline" disabled={nameBusy || !name.trim()} onclick={() => void submitName(customNameAction)}>Choose custom folder…</Button>
        {/if}
        <Button type="submit" variant="default" disabled={nameBusy || !name.trim()}>{nameActionLabel}</Button>
      </div>
    </form>
  </Dialog>
  <Dialog bind:open={confirmCollectionDelete} title="Delete collection?" busy={deletingCollection}>
    <p>Delete “{collectionToDelete?.collection.name}”? Its {collectionToDelete?.kind === 'notes' ? 'notes' : 'sources'} will stay in the project.</p>
    <div class="flex justify-end gap-2">
      <Button variant="outline" disabled={deletingCollection} onclick={() => { confirmCollectionDelete = false; }}>Cancel</Button>
      <Button variant="destructive" disabled={deletingCollection} onclick={() => void removeCollection()}>Delete collection</Button>
    </div>
  </Dialog>
  <Dialog bind:open={confirmSourceDelete} title="Delete source?" busy={deletingSource}>
    <p class="break-words">Delete “{liveSourceToDelete?.title}” from this project?{sourceDeleteWarning}</p>
    <div class="flex justify-end gap-2">
      <Button variant="outline" disabled={deletingSource} onclick={() => { confirmSourceDelete = false; }}>Cancel</Button>
      <Button variant="destructive" disabled={deletingSource} onclick={() => void removeSource()}>Delete source</Button>
    </div>
  </Dialog>
  <Dialog bind:open={confirmNoteDelete} title="Delete note?" busy={deletingNote}>
    <p>Delete “{noteToDelete?.title}”? This removes the Markdown file from the project.</p>
    <div class="flex justify-end gap-2">
      <Button variant="outline" disabled={deletingNote} onclick={() => { confirmNoteDelete = false; }}>Cancel</Button>
      <Button variant="destructive" disabled={deletingNote} onclick={() => void removeNote()}>Delete note</Button>
    </div>
  </Dialog>
  <Dialog
    bind:open={confirmTypstDelete}
    title={typstEntryToDelete?.kind === 'folder' ? 'Delete folder?' : 'Delete file?'}
    busy={deletingTypst}
  >
    <div class="grid gap-2">
      <p class="break-words">
        Delete “{typstEntryToDelete?.path.slice('typst/'.length)}”?
        {typstEntryToDelete?.kind === 'folder'
          ? ' This permanently removes the folder and all files inside it.'
          : ' This removes the file from the project.'}
      </p>
      {#if dirtyTypstTabsToDelete.length}
        <p role="alert" class="text-xs text-destructive">
          {dirtyTypstTabsToDelete.length === 1
            ? 'An open tab has unsaved changes that will be lost:'
            : `${dirtyTypstTabsToDelete.length} open tabs have unsaved changes that will be lost:`}
          {dirtyTypstTabsToDelete
            .map((tab) => ('filePath' in tab ? tab.filePath.slice('typst/'.length) : ''))
            .filter(Boolean)
            .join(', ')}
        </p>
      {/if}
    </div>
    <div class="flex justify-end gap-2">
      <Button variant="outline" disabled={deletingTypst} onclick={() => { confirmTypstDelete = false; }}>Cancel</Button>
      <Button variant="destructive" disabled={deletingTypst} onclick={() => void removeTypstEntry()}>
        {typstEntryToDelete?.kind === 'folder' ? 'Delete folder' : 'Delete file'}
      </Button>
    </div>
  </Dialog>
  <ToastStack />
</Tooltip.Provider>
