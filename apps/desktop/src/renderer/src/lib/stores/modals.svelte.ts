import type {
  Collection,
  NoteSummary,
  SourceHighlight,
  SourceItem,
} from '@ziegel/shared';
import { sourceAttachments } from '@ziegel/shared';
import type { ZoteroImportMode } from '../../../../shared/ipc';
import type { AddMode } from '../../components/sources/AddSourceDialog.svelte';
import { normalizeTypstFilePath } from '../../components/typst/typst-template';
import {
  normalizeTypstChildPath,
  type TypstTreeNode,
  typstParentFolder,
} from '../typst-tree';
import { workbench } from './workbench.svelte';

type Surface =
  | 'palette'
  | 'settings'
  | 'sync'
  | 'history'
  | 'source'
  | 'zotero'
  | 'typstTemplate';

type Action = (value: string, sync: boolean) => Promise<boolean>;
interface Prompt {
  title: string;
  label?: string;
  initial?: string;
  message?: () => string;
  warning?: () => string | undefined;
  actionLabel: string;
  action: Action;
  destructive?: boolean;
  sync?: boolean;
  custom?: Action;
}

export type NoteDestination =
  | { kind: 'source'; sourceId: string }
  | { kind: 'highlight'; sourceId: string; highlightId: string }
  | {
      kind: 'figure';
      attachmentSha256?: string;
      sourceId: string;
      page: number;
      label: string;
      caption?: string;
      png: Uint8Array;
    };

export type CopyToWorkspaceRequest =
  | {
      kind: 'sources';
      sourceIds?: string[];
      collectionIds?: string[];
      label?: string;
    }
  | {
      kind: 'notes';
      notePaths?: string[];
      noteCollectionIds?: string[];
      label?: string;
    }
  | {
      kind: 'typst';
      path: string;
      isFolder: boolean;
      label?: string;
    };

class Modals {
  noteDestination = $state.raw<NoteDestination>();
  copyToWorkspace = $state.raw<CopyToWorkspaceRequest>();
  surface = $state<Surface | null>(null);
  request = $state.raw<Prompt>();
  addMode = $state<AddMode>('identifier');
  sourceCollection = $state('');
  initialIdentifier = $state('');
  zoteroDefaultMode = $state<ZoteroImportMode>();
  typstTemplateFolder = $state('');

  createNoteFromSource(sourceId: string) {
    this.noteDestination = { kind: 'source', sourceId };
  }

  addHighlightToNote({ sourceId, id }: SourceHighlight) {
    this.noteDestination = { kind: 'highlight', sourceId, highlightId: id };
  }

  show(surface: Surface) {
    this.surface = surface;
  }

  setOpen(surface: Surface, open: boolean) {
    if (open) this.show(surface);
    else if (this.surface === surface) this.surface = null;
  }

  prompt(request: Prompt) {
    const key = workbench.workspace.workspaceKey;
    const scoped =
      (action: Action): Action =>
      (value, sync) =>
        key === workbench.workspace.workspaceKey
          ? action(value, sync)
          : Promise.resolve(true);
    this.request = {
      ...request,
      action: scoped(request.action),
      custom: request.custom && scoped(request.custom),
    };
  }

  isOpen() {
    return Boolean(
      this.surface ||
        this.request ||
        this.noteDestination ||
        this.copyToWorkspace ||
        document.querySelector('[role="dialog"][data-state="open"]'),
    );
  }
}

export const modals = new Modals();

interface CollectionDialogRequest {
  kind: 'sources' | 'notes';
  id?: string;
  parentId?: string;
  name?: string;
}

function requestName(
  title: string,
  label: string,
  actionLabel: string,
  initial: string,
  action: Action,
) {
  modals.prompt({ title, label, actionLabel, initial, action });
}

function confirm(
  title: string,
  actionLabel: string,
  message: () => string,
  remove: () => Promise<unknown>,
  success: string,
  warning?: () => string | undefined,
) {
  modals.prompt({
    title,
    actionLabel,
    message,
    warning,
    destructive: true,
    async action() {
      await remove();
      workbench.workspace.notify(success, 'success');
      return true;
    },
  });
}

export function deleteCollection(
  collection: Collection,
  kind: 'sources' | 'notes',
) {
  const api =
    kind === 'notes'
      ? window.ziegel.noteCollections
      : window.ziegel.collections;
  confirm(
    'Delete collection?',
    'Delete collection',
    () =>
      `Delete “${collection.name}”? Its ${kind} will stay in the workspace.`,
    () => api.delete(collection.id),
    'Collection deleted',
  );
}

export function deleteSource(source: SourceItem) {
  confirm(
    'Delete source?',
    'Delete source',
    () => {
      const sources = workbench.workspace.snapshot?.workspace.sources ?? [];
      const current = sources.find(({ id }) => id === source.id) ?? source;
      const others = sources.filter(({ id }) => id !== current.id);
      const used = new Set(
        others.flatMap((source) =>
          sourceAttachments(source).map((file) => file.path),
        ),
      );
      const count = sourceAttachments(current).filter(
        (file) => !used.has(file.path),
      ).length;
      const detail =
        (count
          ? ` Its ${count === 1 ? 'attached file' : `${count} attached files`} will also be deleted.`
          : '') +
        (current.highlights.length
          ? ' Notes will keep their links, but these highlights will no longer be available.'
          : '');
      return `Delete “${current.title}” from this workspace?${detail}`;
    },
    () => window.ziegel.sources.delete(source.id),
    'Source deleted',
  );
}

export function deleteNote(note: NoteSummary) {
  const isCanvas =
    note.kind === 'canvas' || note.path.toLowerCase().endsWith('.zcanvas');
  confirm(
    isCanvas ? 'Delete canvas?' : 'Delete note?',
    isCanvas ? 'Delete canvas' : 'Delete note',
    () =>
      `Delete “${note.title}”? This removes the ${isCanvas ? 'canvas' : 'Markdown'} file from the workspace.`,
    () => window.ziegel.notes.delete(note.path),
    isCanvas ? 'Canvas deleted' : 'Note deleted',
  );
}

export function deleteTypstEntry(node: TypstTreeNode) {
  const folder = node.kind === 'folder';
  const label = folder ? 'folder' : 'file';
  confirm(
    `Delete ${label}?`,
    `Delete ${label}`,
    () =>
      `Delete “${node.path.slice('typst/'.length)}”? ${
        folder
          ? 'This permanently removes the folder and all files inside it.'
          : 'This removes the file from the workspace.'
      }`,
    () => workbench.typst.deleteTypstEntry(node.path),
    folder ? 'Folder deleted' : 'File deleted',
    () => {
      const paths = workbench.typst
        .dirtyTypstTabsUnder(node.path)
        .flatMap((tab) =>
          tab.kind === 'typst' ? [tab.filePath.slice('typst/'.length)] : [],
        );
      return paths.length
        ? `Unsaved changes will be lost in ${paths.join(', ')}.`
        : undefined;
    },
  );
}

export function mergeSource(target: SourceItem, duplicate: SourceItem) {
  confirm(
    'Merge sources?',
    'Merge sources',
    () => `Merge “${duplicate.title}” into “${target.title}”?`,
    () => workbench.sources.mergeSources(target.id, duplicate.id),
    'Sources merged',
  );
}

export function openAddSource(mode: AddMode, collection = '', identifier = '') {
  modals.addMode = mode;
  modals.sourceCollection = collection;
  modals.initialIdentifier = identifier;
  modals.show('source');
}

export function openCopyToWorkspace(request: CopyToWorkspaceRequest) {
  modals.copyToWorkspace = request;
}

export function openZoteroImport(mode?: ZoteroImportMode) {
  modals.zoteroDefaultMode = mode;
  modals.show('zotero');
}

export function openTypstTemplate(parentFolder = '') {
  modals.typstTemplateFolder = parentFolder;
  modals.show('typstTemplate');
}

export function newDocument(kind: 'notes' | 'typst', collectionId?: string) {
  const isNote = kind === 'notes';
  requestName(
    isNote ? 'New note' : 'New blank Typst file',
    isNote ? 'Note name' : 'File name',
    'Create',
    '',
    async (value) => {
      if (isNote) {
        const clean = value.replace(/\.md$/i, '');
        const title = clean.split('/').at(-1);
        const note = await window.ziegel.notes.create(
          `notes/${clean}.md`,
          `# ${title}\n`,
          collectionId,
        );
        workbench.layout.openTab({ kind: 'note', notePath: note.path });
      } else {
        const file = await window.ziegel.typst.create(
          normalizeTypstFilePath(value),
        );
        workbench.layout.openTab({ kind: 'typst', filePath: file.path });
      }
      return true;
    },
  );
}

export function newCollection({
  kind,
  id,
  name = '',
  parentId,
}: CollectionDialogRequest) {
  const api =
    kind === 'notes'
      ? window.ziegel.noteCollections
      : window.ziegel.collections;
  requestName(
    id ? 'Rename collection' : 'New collection',
    'Collection name',
    id ? 'Rename' : 'Create',
    name,
    async (value) => {
      if (id) await api.update(id, { name: value });
      else await api.create({ name: value, parentId });
      return true;
    },
  );
}

export function renameNote(note: NoteSummary) {
  const isCanvas =
    note.kind === 'canvas' || note.path.toLowerCase().endsWith('.zcanvas');
  const ext = isCanvas ? '.zcanvas' : '.md';
  const extRe = isCanvas ? /\.zcanvas$/i : /\.md$/i;
  const initial = note.path.slice('notes/'.length).replace(extRe, '');
  requestName(
    isCanvas ? 'Rename canvas' : 'Rename note',
    isCanvas ? 'Canvas name' : 'Note name',
    'Rename',
    initial,
    async (value) => {
      const nextPath = `notes/${value.replace(extRe, '')}${ext}`;
      if (nextPath === note.path) return true;
      return await workbench.renameNote(note.path, nextPath);
    },
  );
}

export function newTypstFile(parentFolder = 'typst') {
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
      workbench.layout.openTab({ kind: 'typst', filePath: file.path });
      return true;
    },
  );
}

export function newTypstFolder(parentFolder = 'typst') {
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

export function renameTypstEntry(node: TypstTreeNode) {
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
      await workbench.typst.moveTypstEntry(node.path, nextPath);
      return true;
    },
  );
}
