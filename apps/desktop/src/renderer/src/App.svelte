<script lang="ts">
 import {syncStore} from './lib/stores/sync.svelte';
  import { sourceAttachment } from '@ziegel/shared';
  import {readerId as attachmentTabId} from './lib/workspace-layout';
  import { savePreferences } from './lib/storage';
  import { modals, newCollection, newDocument, openAddSource, openTypstTemplate, openZoteroImport, deleteSource } from './lib/stores/modals.svelte';
  import NoteDestinationDialog from './components/notes/NoteDestinationDialog.svelte';
  import ConfirmPromptDialog from './components/layout/ConfirmPromptDialog.svelte';
  import { Tooltip } from 'bits-ui';
  import { BookDown, BookOpen, BookPlus, CircleCheck, Cloud, Columns2, Copy, Download, Eye, FileCode2, FileUp, FolderOpen, FolderPlus, History, Info, LayoutTemplate, Library, LogOut, Moon, NotebookText, PanelLeft, Plus, RefreshCw, Search, Settings, Share2, SpellCheck, Table2, Users, X } from 'lucide-svelte';
  import { onMount, tick, untrack } from 'svelte';
  import CitationGraphView from './components/graph/CitationGraphView.svelte';
  import CommandPalette, { type PaletteCommand } from './components/layout/CommandPalette.svelte';
  import CopyToWorkspaceDialog from './components/layout/CopyToWorkspaceDialog.svelte';
  import FileHistoryDialog from './components/layout/FileHistoryDialog.svelte';
  import SettingsDialog from './components/layout/SettingsDialog.svelte';
  import SetupScreen from './components/layout/SetupScreen.svelte';
  import Sidebar from './components/layout/Sidebar.svelte';
  import SplitWorkbench from './components/layout/SplitWorkbench.svelte';
  import SyncWorkspaceDialog from './components/layout/SyncWorkspaceDialog.svelte';
  import Titlebar from './components/layout/Titlebar.svelte';
  import ToastStack from './components/layout/ToastStack.svelte';
  import WelcomeScreen from './components/layout/WelcomeScreen.svelte';
  import NoteEditor from './components/notes/NoteEditor.svelte';
  import CanvasViewer from './components/notes/CanvasViewer.svelte';
  import SourceReader from './components/reader/SourceReader.svelte';
  import BibliographyDialog from './components/sources/BibliographyDialog.svelte';
  import AddSourceDialog from './components/sources/AddSourceDialog.svelte';
  import DuplicateSourceDialog from './components/sources/DuplicateSourceDialog.svelte';
  import LibraryTable from './components/sources/LibraryTable.svelte';
  import SourceInspector from './components/sources/SourceInspector.svelte';
  import ZoteroImportDialog from './components/sources/ZoteroImportDialog.svelte';
  import TypstAssetPreview from './components/typst/TypstAssetPreview.svelte';
  import TypstEditor from './components/typst/TypstEditor.svelte';
  import TypstPreview from './components/typst/TypstPreview.svelte';
  import TypstTemplateDialog from './components/typst/TypstTemplateDialog.svelte';
  import type { NoscoAvailability } from '../../shared/ipc';
  import { shouldShowFirstRunSetup } from '../../shared/setup';
  import type { PreviewToHostMessage } from '../../shared/typst-preview-bridge';
  import { extractAttachmentPaths, hasAttachmentFiles } from './lib/pdf-drop';
  import { installWindowSave } from './lib/window-save';
  import { formatShortcut } from '@ziegel/editor/core';
  import { spellcheck } from './lib/stores/spellcheck.svelte';
  import { theme } from './lib/stores/theme.svelte';
  import { workbench } from './lib/stores/workbench.svelte';

  let quickOpen = $state(false);
  let syncDialogMode = $state<'share' | 'join'>('share');
  let syncJoinToken = $state('');
  let syncJoinNonce = $state(0);
  const pendingUiDeepLinks: Array<
    Extract<import('../../shared/ipc').SyncDeepLinkEvent, { kind: 'join' | 'source' }>
  > = [];
  let historyFilePath = $state('');
  let setupPhase = $state<'checking' | 'setup' | 'done'>('checking');
  let setupNosco = $state<NoscoAvailability | null>(null);
  let setupNoscoDownloadBytes = $state<number | undefined>(undefined);
  let setupRequest = 0;
  let wasSettingsOpen = false;
  function refreshSetupState() {
    const id = ++setupRequest;
    void window.ziegel?.setup
      .getState()
      .then((state) => {
        if (id !== setupRequest) return;
        setupNosco = state.nosco ?? null;
        setupNoscoDownloadBytes = state.noscoDownloadBytes;
        setupPhase = shouldShowFirstRunSetup(state) ? 'setup' : 'done';
      })
      .catch(() => {
        if (id !== setupRequest) return;
        setupPhase = 'done';
      });
  }

  function completeSetup(noscoInstalled: boolean) {
    setupRequest += 1;
    setupPhase = 'done';
    if (noscoInstalled) {
      workbench.workspace.notify('PDF engine installed', 'success');
    }
    void workbench.semantic.refreshNoscoAvailability();
  }

  $effect(() => {
    const open = (modals.surface === 'settings');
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
      modals.show('sync');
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
      workbench.workspace.loading = false;
      workbench.workspace.error = 'The desktop workspace service is unavailable.';
      return stopTheme;
    }
    const offWindowSave = installWindowSave(window.ziegel.events.onWindowSaveRequest, async () => {
      await tick();
      return workbench.layout.flushWindowSaves();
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
        workbench.workspace.notify('Signed in to Ziegel Sync', 'success');
      } else if (event.kind === 'auth-error' || event.kind === 'billing-error') {
        workbench.workspace.notify(event.message, 'error');
      } else if (event.kind === 'billing-return') {
        void workbench.refreshRemoteWorkspaces(true);
        if (event.status === 'success' && event.account.billing?.entitled) {
          workbench.workspace.notify('Ziegel Sync plan active', 'success');
        }
      }
    };
    const offDeepLink = window.ziegel.events.onSyncDeepLink?.(handleDeepLink);
    const offSyncNotification = window.ziegel.events.onSyncNotification?.(
      (event) => workbench.workspace.notify(event.message, event.kind),
    );
    void window.ziegel.sync
      ?.consumePendingDeepLinks?.()
      .then((events) => {
        for (const event of events) handleDeepLink(event);
      })
      .catch(() => {});
    const onBeforeUnload = () => {
      flushChromePrefs();
      workbench.layout.flushPersistLayout();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    refreshSetupState();
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      flushChromePrefs();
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
    modals.show('sync');
  }

  function openSyncJoin() {
    syncJoinToken = '';
    syncDialogMode = 'join';
    modals.show('sync');
  }

  async function openFileHistory(path: string) {
    if (!workbench.syncStatus.remoteWorkspaceId) return;
    await workbench.layout.flushEditor(path);
    historyFilePath = path;
    modals.show('history');
  }

  function openPalette(openFiles = false) {
    quickOpen = openFiles;
    modals.show('palette');
  }

  function openWorkspace() {
    void workbench.workspace.changeWorkspace(() => window.ziegel.workspaces.open());
  }

  function newWorkspace() {
    const canSync = Boolean(workbench.syncAccount?.user);
    modals.prompt({
      title: 'New workspace',
      label: 'Workspace name',
      actionLabel: 'Create',
      sync: canSync,
      action: (name, sync) => workbench.workspace.changeWorkspace(() =>
        window.ziegel.workspaces.create(name, canSync ? { sync } : undefined)),
      custom: (name, sync) => workbench.workspace.changeWorkspace(() =>
        window.ziegel.workspaces.create(name, { customFolder: true, ...(canSync ? { sync } : {}) })),
    });
  }

  let chromeSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingChromePrefs:
    | {
        sidebarOpen: boolean;
        sidebarWidth: number;
        typstSyncScroll: boolean;
        autoMarkAsRead: boolean;
      }
    | undefined;
  function flushChromePrefs() {
    if (chromeSaveTimer !== undefined) {
      clearTimeout(chromeSaveTimer);
      chromeSaveTimer = undefined;
    }
    if (pendingChromePrefs) {
      savePreferences({ chrome: pendingChromePrefs });
      pendingChromePrefs = undefined;
    }
  }
  $effect(() => {
    const chrome = {
      sidebarOpen: workbench.layout.sidebarOpen,
      sidebarWidth: workbench.layout.sidebarWidth,
      typstSyncScroll: workbench.typst.typstSyncScroll,
      autoMarkAsRead: workbench.sources.autoMarkAsRead,
    };
    pendingChromePrefs = chrome;
    clearTimeout(chromeSaveTimer);
    chromeSaveTimer = setTimeout(() => {
      chromeSaveTimer = undefined;
      savePreferences({ chrome });
      pendingChromePrefs = undefined;
    }, 150);
    return () => clearTimeout(chromeSaveTimer);
  });

  function toggleSidebar() { workbench.layout.sidebarOpen = !workbench.layout.sidebarOpen; }

  function importFiles() {
    void workbench.sources.importFilesDialog();
  }

  function dropFiles(event: DragEvent) {
    if (!hasAttachmentFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (setupPhase === 'done' && workbench.workspace.snapshot && !workbench.workspace.loading)
      void workbench.sources.importFilePaths(extractAttachmentPaths(event.dataTransfer));
  }

  $effect(() => {
    const sourcesById = workbench.workspace.sourcesById;
    if (sourcesById.size === 0) return;
    for (const pane of workbench.layout.panes) {
      const tab = pane.tabs.find(({ id }) => id === pane.activeId);
      if (
        tab?.kind === 'reader' &&
        (() => {
          const source = sourcesById.get(tab.sourceId);
          return source ? sourceAttachment(source, tab.attachmentSha256)?.kind === 'pdf' : false;
        })()
      )
        void workbench.semantic.ensureSemanticIndex(tab.sourceId,tab.attachmentSha256);
    }
  });

  function exportTypst(filePath?: string) {
    const active = workbench.layout.activeTab;
    const files = workbench.workspace.snapshot?.typstFiles ?? [];
    const activeTypstPath =
      active?.kind === 'typst'
        ? workbench.typst.documentRootFor(active.filePath)
        : active?.kind === 'typst-preview'
          ? active.filePath
          : undefined;
    const preferred = workbench.typst.preferredDocumentRoots.find((path) =>
      files.some((file) => file.path === path),
    );
    const path =
      filePath ??
      activeTypstPath ??
      (preferred ? workbench.typst.documentRootFor(preferred) : undefined) ??
      files.find((file) => workbench.typst.documentRoots.has(file.path))?.path ??
      files[0]?.path;
    if (!path) {
      workbench.workspace.notify('Create a Typst file before exporting.', 'error');
      return;
    }
    void workbench.typst.exportTypst(path);
  }

  function openTypstDiagnostics(filePath: string) {
    const error = workbench.typst.typstErrorFor(filePath);
    const diagnostic = error?.diagnostic;
    workbench.typst.openTypstDiagnostics(error?.filePath ?? filePath, diagnostic?.line !== undefined
      ? { line: diagnostic.line, column: diagnostic.column }
      : undefined);
  }

  let activeTab = $derived(workbench.layout.activeTab);

  let lastFocusSession = '';
  let lastFocusedTypst = '';
  let lastFocusedTypstPath: string | null = null;
  let lastSyncedPreviewKey = '';
  $effect(() => {
    const workspaceKey = workbench.workspace.workspaceKey;
    const generation = workbench.workspace.generation;
    const session = workspaceKey ? `${workspaceKey}\0${generation}` : '';
    if (session !== lastFocusSession) {
      lastFocusSession = session;
      lastFocusedTypst = '';
      lastFocusedTypstPath = null;
      lastSyncedPreviewKey = '';
    }
    if (!session || !workbench.workspace.snapshot) return;
    const typstFiles = workbench.workspace.typstFiles;
    const exists = (path: string) => typstFiles.some((file) => file.path === path);
    if (activeTab?.kind === 'typst') {
      const targetRoot = workbench.typst.documentRootFor(activeTab.filePath);
      const previewKey = `${session}\0${activeTab.filePath}\0${targetRoot}`;
      if (previewKey !== lastSyncedPreviewKey) {
        lastSyncedPreviewKey = previewKey;
        untrack(() => workbench.typst.syncOpenPreviewFor(activeTab.filePath));
      }
      if (!exists(targetRoot)) return;
      const key = `${session}\0${targetRoot}`;
      if (key !== lastFocusedTypst) {
        lastFocusedTypst = key;
        lastFocusedTypstPath = targetRoot;
        void window.ziegel.typst.lspFocus(targetRoot).catch((failure) => {
          if (lastFocusedTypst === key) {
            lastFocusedTypst = '';
            lastFocusedTypstPath = null;
          }
          console.error(failure);
        });
      }
      return;
    }
    if (activeTab?.kind === 'typst-preview') {
      if (!exists(activeTab.filePath)) return;
      const key = `${session}\0${activeTab.filePath}`;
      if (key !== lastFocusedTypst) {
        lastFocusedTypst = key;
        lastFocusedTypstPath = activeTab.filePath;
        void window.ziegel.typst.lspFocus(activeTab.filePath).catch((failure) => {
          if (lastFocusedTypst === key) {
            lastFocusedTypst = '';
            lastFocusedTypstPath = null;
          }
          console.error(failure);
        });
      }
      return;
    }
    lastSyncedPreviewKey = '';
    if (lastFocusedTypstPath && !exists(lastFocusedTypstPath)) {
      const clearedSession = session;
      lastFocusedTypst = '';
      lastFocusedTypstPath = null;
      void window.ziegel.typst.lspFocus(null).catch((failure) => {
        if (lastFocusSession === clearedSession) console.error(failure);
      });
    }
  });
  let activeSource = $derived(
    activeTab && 'sourceId' in activeTab
      ? workbench.workspace.sourcesById.get(activeTab.sourceId)
      : undefined,
  );
  let commands = $derived<PaletteCommand[]>([
    ...(workbench.workspace.snapshot ? [
      { label: 'New note', keywords: 'create markdown document write', icon: NotebookText, shortcut: formatShortcut('N'), action: () => newDocument('notes') },
      { label: 'New blank Typst file', keywords: 'create typ manuscript paper', icon: FileCode2, action: () => newDocument('typst') },
      { label: 'New Typst file from template', keywords: 'create typ manuscript paper starter', icon: LayoutTemplate, action: () => openTypstTemplate('') },
      { label: 'Add source', keywords: 'paper doi arxiv isbn url bibtex citation reference lookup', icon: Plus, action: () => openAddSource('identifier') },
      { label: 'Import PDF or EPUB…', keywords: 'attach file upload document source', icon: FileUp, action: importFiles },
      { label: 'Copy from another workspace…', keywords: 'transfer import sources', icon: Copy, action: () => openAddSource('workspace') },
      { label: 'New source collection', keywords: 'folder group organize library', icon: FolderPlus, action: () => newCollection({ kind: 'sources' }) },
      { label: 'New note collection', keywords: 'folder group organize notes', icon: FolderPlus, action: () => newCollection({ kind: 'notes' }) },
      ...(activeSource ? [
        {
          label: 'Create note from source…',
          keywords: 'highlights summary reading notes',
          icon: BookPlus,
          action: () => modals.createNoteFromSource(activeSource.id),
        },
        ...(activeTab?.kind === 'reader' ? [{
          label: 'Inspect source metadata',
          keywords: 'edit details bibtex citekey authors tags info',
          icon: Info,
          action: () => workbench.layout.openTab({ kind: 'source', sourceId: activeSource.id }),
        }] : []),
        ...(activeTab?.kind === 'source' && activeSource.attachments.length ? [{
          label: 'Open source reader',
          keywords: 'pdf epub read document',
          icon: BookOpen,
          action: () => workbench.sources.openSource(activeSource),
        }] : []),
        ...(activeTab?.kind !== 'paper-graph' ? [{
          label: 'Open paper citation graph',
          keywords: 'connected papers network references citing related map',
          icon: Share2,
          action: () => workbench.layout.openTab({ kind: 'paper-graph', sourceId: activeSource.id }),
        }] : []),
        ...(workbench.sources.canMarkSourceRead ? [{
          label: workbench.sources.isSourceRead(activeSource) ? 'Mark source as unread' : 'Mark source as read',
          keywords: 'reading status toggle',
          icon: CircleCheck,
          action: () => void workbench.sources.setSourceRead(activeSource.id, !workbench.sources.isSourceRead(activeSource)),
        }] : []),
      ] : []),
      { label: 'Toggle sidebar', keywords: 'panel navigation hide show left', icon: PanelLeft, shortcut: formatShortcut('Shift', 'B'), action: toggleSidebar },
      { label: 'Split right', keywords: 'pane column side by side view', icon: Columns2, shortcut: formatShortcut('\\'), action: () => workbench.layout.splitRight() },
      ...(workbench.layout.panes.length > 1 ? [
        { label: 'Focus next pane', keywords: 'switch split right', icon: Columns2, action: () => workbench.layout.focusAdjacentPane(1) },
        { label: 'Focus previous pane', keywords: 'switch split left', icon: Columns2, action: () => workbench.layout.focusAdjacentPane(-1) },
        { label: 'Equalize pane widths', keywords: 'balance reset split size', icon: Columns2, action: () => workbench.layout.equalizePanes() },
        { label: 'Close pane', keywords: 'remove split column', icon: Columns2, action: () => workbench.layout.closePane(workbench.layout.focusedPaneId) },
      ] : []),
      ...(activeTab ? [
        ...(activeTab.kind === 'reader' || activeTab.kind === 'note' || activeTab.kind === 'typst' ? [{
          label: 'Find in current tab',
          keywords: 'search document text page',
          icon: Search,
          shortcut: formatShortcut('F'),
          action: () => { workbench.layout.openTabFind(); },
        }] : []),
        {
          label: 'Close tab',
          keywords: 'dismiss current view',
          icon: X,
          shortcut: formatShortcut('W'),
          action: () => workbench.layout.closeActiveOrPane(),
        },
      ] : []),
      { label: 'Open library table', keywords: 'sources papers references bibliography filter', icon: Library, action: () => workbench.layout.openTab({ kind: 'library' }) },
      ...(workbench.semantic.noscoFullAvailable ? [{ label: 'Open citation graph', keywords: 'network references map papers visual', icon: Share2, action: () => workbench.layout.openTab({ kind: 'graph' }) }] : []),
      ...(activeTab?.kind === 'note' ? [{
        label: 'Insert 2×2 table',
        keywords: '2x2 markdown grid',
        icon: Table2,
        action: () => { workbench.layout.insertTabTable(); },
      }] : []),
      ...(activeTab?.kind === 'typst' ? [
        {
          label: 'Open Typst preview',
          keywords: 'live pdf render view side',
          icon: Eye,
          shortcut: formatShortcut('Shift', 'V'),
          action: () => { if (activeTab?.kind === 'typst') workbench.typst.openTypstPreview(activeTab.filePath); },
        },
        {
          label: 'Format Typst document',
          keywords: 'pretty indent style clean',
          icon: FileCode2,
          action: () => { if (activeTab?.kind === 'typst') workbench.typst.requestTypstFormat(activeTab.filePath); },
        },
      ] : []),
      ...(activeTab?.kind === 'typst-preview' ? [{
        label: 'Reveal Typst source',
        keywords: 'editor code jump',
        icon: FileCode2,
        shortcut: formatShortcut('Shift', 'V'),
        action: () => { if (activeTab?.kind === 'typst-preview') workbench.typst.revealTypstSource(activeTab.filePath); },
      }] : []),
      ...(workbench.syncStatus.remoteWorkspaceId && (activeTab?.kind === 'note' || activeTab?.kind === 'typst') ? [{
        label: 'File history…',
        keywords: 'revisions versions restore sync',
        icon: History,
        action: () => {
          if (activeTab?.kind === 'note') void openFileHistory(activeTab.notePath);
          else if (activeTab?.kind === 'typst') void openFileHistory(activeTab.filePath);
        },
      }] : []),
      { label: 'Export Typst PDF', keywords: 'compile build render print document', icon: Download, action: exportTypst },
      { label: 'Share / Sync workspace…', keywords: 'cloud collaborate invite members', icon: Users, action: openSyncShare },
      ...(workbench.syncStatus.state === 'paused'
        ? [{ label: 'Resume sync', keywords: 'cloud unpause', icon: RefreshCw, action: () => void workbench.workspace.run(() => window.ziegel.sync.resumePaused()) }]
        : []),
      { label: 'Reveal workspace folder', keywords: 'finder explorer show files disk', icon: FolderOpen, action: () => void workbench.workspace.run(() => window.ziegel.shell.revealWorkspace()) },
      { label: 'Close workspace', keywords: 'exit leave project', icon: LogOut, action: () => void workbench.workspace.closeWorkspace() },
    ] : []),
    { label: 'New workspace…', keywords: 'create project folder', icon: FolderPlus, action: newWorkspace },
    { label: 'Open workspace…', keywords: 'switch folder project', icon: FolderOpen, action: openWorkspace },
    { label: 'Import from Zotero…', keywords: 'library migrate references papers', icon: BookDown, action: () => openZoteroImport() },
    { label: 'Join synced workspace…', keywords: 'cloud invite token collaborate', icon: Cloud, action: openSyncJoin },
    { label: spellcheck.enabled ? 'Disable proofreading' : 'Enable proofreading', keywords: 'spellcheck spelling grammar language', icon: SpellCheck, action: () => void spellcheck.setEnabled(!spellcheck.enabled) },
    { label: 'Toggle theme', keywords: 'dark light mode appearance color', icon: Moon, action: () => theme.toggle() },
    { label: 'Settings', keywords: 'preferences options config account', icon: Settings, shortcut: formatShortcut(','), action: () => { modals.show('settings'); } },
  ]);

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
        workbench.workspace.snapshot &&
        !workbench.workspace.loading &&
        !modals.isOpen()
      ) {
        return () => workbench.layout.cycleTab(input.shiftKey ? -1 : 1);
      }
      return;
    }
    if (!(input.ctrlKey || input.metaKey)) return;
    if (input.altKey) {
      if (
        !input.shiftKey &&
        (key === 'arrowleft' || key === 'arrowright') &&
        setupPhase === 'done' &&
        workbench.workspace.snapshot &&
        !workbench.workspace.loading &&
        !modals.isOpen()
      ) {
        return () => workbench.layout.focusAdjacentPane(key === 'arrowleft' ? -1 : 1);
      }
      return;
    }
    if (modals.surface === 'palette' && key === 'p') {
      const targetQuickOpen = !input.shiftKey;
      return () => {
        if (quickOpen !== targetQuickOpen) quickOpen = targetQuickOpen;
        else modals.setOpen('palette', false);
      };
    }
    if (modals.isOpen()) return;
    if (!input.shiftKey && key === ',') return () => { modals.show('settings'); };
    if (setupPhase !== 'done') return;
    if (key === 'p') return () => openPalette(!input.shiftKey);
    if (!workbench.workspace.snapshot || workbench.workspace.loading) return;
    const active = workbench.layout.activeTab;
    if (input.shiftKey && key === 'b') return toggleSidebar;
    if (input.shiftKey && key === 't') return () => workbench.layout.reopenClosedTab();
    if (input.shiftKey && key === 'v') {
      if (previewPath) return () => workbench.typst.revealTypstSource(previewPath);
      if (active?.kind === 'typst') return () => workbench.typst.openTypstPreview(active.filePath);
    }
    if (input.shiftKey && (input.code === 'BracketLeft' || input.code === 'BracketRight')) {
      return () => workbench.layout.cycleTab(input.code === 'BracketLeft' ? -1 : 1);
    }
    if (input.shiftKey) return;
    if (key === 's') {
      const path =
        previewPath ??
        (active && (active.kind === 'typst' || active.kind === 'typst-preview')
          ? active.filePath
          : undefined);
      if (path) return () => workbench.typst.requestTypstSave(path);
    }
    if (key === '\\') return () => workbench.layout.splitRight();
    if (key === 'n') return () => newDocument('notes');
    if (key === 'w') return () => workbench.layout.closeActiveOrPane();
    if (key >= '1' && key <= '9') {
      const index = Number(key) - 1;
      if (index < workbench.layout.panes.length)
        return () => workbench.layout.focusPaneByIndex(index);
    }
  }

  function handleShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'f' &&
      !modals.isOpen()
    ) {
      if (workbench.layout.openTabFind()) event.preventDefault();
      return;
    }
    const action = resolveShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  }

  function handleReaderShortcut(readerId: string, event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;

    const readerPane = workbench.layout.panes.find((pane) => pane.activeId === readerId);
    if (!readerPane) return;
    workbench.layout.focusPane(readerPane.id);
    handleShortcut(event);
  }

  function handlePreviewShortcut(filePath: string, event: Extract<PreviewToHostMessage, { type: 'shortcut' }>) {
    if (typeof event.key !== 'string' || event.repeat) return;
    const previewId = `typst-preview:${filePath}`;
    const previewPane = workbench.layout.panes.find((pane) => pane.activeId === previewId);
    if (!previewPane) return;
    workbench.layout.focusPane(previewPane.id);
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
  onfocus={() => {
    if (workbench.syncAccount?.user) void syncStore.refreshAccount();
  }}
  onkeydown={handleShortcut}
  ondragover={(event) => { if (hasAttachmentFiles(event.dataTransfer)) event.preventDefault(); }}
  ondrop={dropFiles}
/>

<Tooltip.Provider delayDuration={500}>
  <div class="flex h-full min-h-0 flex-col">
    <Titlebar
      {newWorkspace}
      {openWorkspace}
      importFromZotero={() => openZoteroImport()}
      openSettings={() => { modals.show('settings'); }}
      openPalette={() => openPalette()}
      {openSyncShare}
      {openSyncJoin}
      setupActive={setupPhase !== 'done'}
    />
    {#if setupPhase === 'checking'}
      <main class="min-h-0 flex-1" aria-busy="true"></main>
    {:else if setupPhase === 'setup'}
      <SetupScreen
        nosco={setupNosco}
        noscoDownloadBytes={setupNoscoDownloadBytes}
        openSettings={() => { modals.show('settings'); }}
        onComplete={completeSetup}
      />
    {:else if workbench.workspace.snapshot}
      {#key workbench.workspace.workspaceKey}
        <main class="flex min-h-0 flex-1">
          {#if workbench.layout.sidebarOpen}
            <Sidebar />
          {/if}
          <SplitWorkbench>
            {#snippet renderReader(sourceId, instanceId, hash)}
              {const source = $derived(workbench.workspace.sourcesById.get(sourceId))}
              {#if source}
                {const attachment = $derived(sourceAttachment(source, hash))}
                <SourceReader
                  {instanceId}
                  {source}
                  attachmentSha256={hash}
                  sources={workbench.workspace.citationSources}
                  semanticIndex={workbench.semantic.semanticIndices[attachment?.sha256 ?? ""]}
                  citationGraph={workbench.semantic.citationGraph}
                  onOpenSourceInspector={(id) => workbench.layout.openTab({ kind: 'source', sourceId: id })}
                  onOpenSourceReader={(id) => workbench.layout.openTab({ kind: 'reader', sourceId: id }, { target: 'sibling' })}
                  onAddReferenceSource={(bib) => workbench.sources.addReferenceSource(bib)}
                  onNotify={(message, kind) => workbench.workspace.notify(message, kind)}
                  onShortcut={(event) => handleReaderShortcut(attachmentTabId(sourceId,hash), event)}
                />
              {/if}
            {/snippet}
            {#snippet renderNote(notePath, instanceId)}
              {#if notePath.toLowerCase().endsWith('.zcanvas')}
                <CanvasViewer
                  {instanceId}
                  {notePath}
                  sources={workbench.workspace.sources}
                  onJumpToHighlight={(sourceId, page, highlightId, inCurrentPane, attachmentSha256) => workbench.jumpToLocation(sourceId, { page, highlightId, attachmentSha256 }, { target: inCurrentPane ? 'focused' : 'sibling' })}
                  onNotify={(message, kind) => workbench.workspace.notify(message, kind)}
                />
              {:else}
                <NoteEditor
                  {instanceId}
                  {notePath}
                  sources={workbench.workspace.sources}
                  citationSources={workbench.workspace.citationSources}
                  onJumpToHighlight={(sourceId, page, highlightId, inCurrentPane, attachmentSha256) => workbench.jumpToLocation(sourceId, { page, highlightId, attachmentSha256 }, { target: inCurrentPane ? 'focused' : 'sibling' })}
                  onOpenSourceReader={(sourceId, inCurrentPane) => workbench.layout.openTab({ kind: 'reader', sourceId }, { target: inCurrentPane ? 'focused' : 'sibling' })}
                  onAddSource={() => openAddSource('identifier')}
                  onDirtyChange={(dirty) => workbench.layout.setTabDirty(`note:${notePath}`, dirty)}
                  onOpenHistory={(path) => void openFileHistory(path)}
                  onNotify={(message, kind) => workbench.workspace.notify(message, kind)}
                />
              {/if}
            {/snippet}
            {#snippet renderTypst(filePath, instanceId)}
              <TypstEditor
                {instanceId}
                {filePath}
                sources={workbench.workspace.citationSources}
                notes={workbench.workspace.notes}
                diagnostics={workbench.typst.diagnosticsFor(filePath)}
                onOpenPreview={(path) => workbench.typst.openTypstPreview(path)}
                onAddSource={() => openAddSource('identifier')}
                onDirtyChange={(dirty) => workbench.layout.setTabDirty(`typst:${filePath}`, dirty)}
                onOpenHistory={(path) => void openFileHistory(path)}
                onNotify={(message, kind) => workbench.workspace.notify(message, kind)}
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
              {const source = $derived(workbench.workspace.sourcesById.get(sourceId))}
              {#if source}<SourceInspector {source} {deleteSource} />{/if}
            {/snippet}
            {#snippet renderLibrary()}<LibraryTable />{/snippet}
            {#snippet renderGraph()}<CitationGraphView />{/snippet}
            {#snippet renderPaperGraph(sourceId)}<CitationGraphView {sourceId} />{/snippet}
          </SplitWorkbench>
        </main>
      {/key}
    {:else}
      <WelcomeScreen {openWorkspace} importFromZotero={() => openZoteroImport()} />
    {/if}
  </div>

  <CommandPalette bind:open={() => modals.surface === 'palette', (open) => modals.setOpen('palette', open)} {quickOpen} {commands} />
  {#if workbench.sources.bibliography}
    <BibliographyDialog request={workbench.sources.bibliography} />
  {/if}
  <AddSourceDialog
    bind:open={() => modals.surface === 'source', (open) => modals.setOpen('source', open)}
    initialMode={modals.addMode}
    initialCollection={modals.sourceCollection}
    initialIdentifier={modals.initialIdentifier}
    openZoteroImport={() => {
      modals.setOpen('source', false);
      openZoteroImport('current-workspace');
    }}
  />
  <ZoteroImportDialog bind:open={() => modals.surface === 'zotero', (open) => modals.setOpen('zotero', open)} defaultMode={modals.zoteroDefaultMode} />
  <TypstTemplateDialog bind:open={() => modals.surface === 'typstTemplate', (open) => modals.setOpen('typstTemplate', open)} initialFolder={modals.typstTemplateFolder} />
  <DuplicateSourceDialog
    conflict={workbench.sources.pendingConflicts[0] ?? null}
    busy={workbench.sources.resolvingConflict}
    onResolve={(action) => void workbench.sources.resolveConflict(action)}
  />
  <SettingsDialog bind:open={() => modals.surface === 'settings', (open) => modals.setOpen('settings', open)} />
  <SyncWorkspaceDialog
    bind:open={() => modals.surface === 'sync', (open) => modals.setOpen('sync', open)}
    bind:mode={syncDialogMode}
    initialToken={syncJoinToken}
    initialTokenNonce={syncJoinNonce}
  />
  <FileHistoryDialog bind:open={() => modals.surface === 'history', (open) => modals.setOpen('history', open)} filePath={historyFilePath} />
  {#if modals.noteDestination}
    {#key modals.noteDestination}
      <NoteDestinationDialog request={modals.noteDestination} />
    {/key}
  {/if}
  {#if modals.copyToWorkspace}
    {#key modals.copyToWorkspace}
      <CopyToWorkspaceDialog request={modals.copyToWorkspace} />
    {/key}
  {/if}
  <ConfirmPromptDialog />
  <ToastStack />
</Tooltip.Provider>
