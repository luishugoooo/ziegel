import type { FileChange } from './workspace-files';

export type { WorkspaceChangeEvent } from '../shared/ipc';

import type {
  Collection,
  SourceItem,
  TypstEntryKind,
  WorkspaceData,
} from '@ziegel/shared';
import type { TypstImportItem, WorkspaceMutationOrigin } from '../shared/ipc';

export type { WorkspaceMutationOrigin };

export interface WorkspaceMutationBase {
  workspaceId: string;
  workspacePath: string;
}

export type WorkspaceMutationPayload =
  | {
      type: 'workspace:activated';
      data: WorkspaceData;
    }
  | {
      type: 'workspace:closed';
    }
  | {
      type: 'workspace:renamed';
      name: string;
    }
  | {
      type: 'collection:upserted';
      kind: 'source' | 'note';
      collection: Collection;
    }
  | {
      type: 'collection:deleted';
      kind: 'source' | 'note';
      id: string;
      reparentedTo?: string | null;
    }
  | {
      type: 'source:upserted';
      source: SourceItem;
      attachmentChanged?: boolean;
    }
  | {
      type: 'source:deleted';
      sourceId: string;
    }
  | {
      type: 'source:citekeyChanged';
      sourceId: string;
      notes: Array<{ path: string; content: string }>;
      typstFiles: Array<{ path: string; content: string }>;
    }
  | {
      type: 'source:merged';
      targetId: string;
      duplicateId: string;
      notes: Array<{ path: string; content: string }>;
      typstFiles?: Array<{ path: string; content: string }>;
    }
  | {
      type: 'note:written';
      path: string;
      content: string;
      created: boolean;
      collectionIds?: string[];
    }
  | {
      type: 'note:imageImported';
      path: string;
    }
  | {
      type: 'note:collectionsUpdated';
      path: string;
      collectionIds: string[];
    }
  | {
      type: 'note:moved';
      path: string;
      newPath: string;
      content: string;
    }
  | {
      type: 'note:deleted';
      path: string;
    }
  | {
      type: 'typst:folderCreated';
      path: string;
    }
  | {
      type: 'typst:fileWritten';
      path: string;
      content: string;
      created: boolean;
    }
  | {
      type: 'typst:entryMoved';
      path: string;
      newPath: string;
      kind: TypstEntryKind;
    }
  | {
      type: 'typst:entryDeleted';
      path: string;
      isDirectory: boolean;
    }
  | {
      type: 'typst:filesImported';
      items: TypstImportItem[];
    }
  | {
      type: 'workspace:bulkImported';
      notes: Array<{ path: string; content: string }>;
    };

export type WorkspaceMutationEvent = WorkspaceMutationBase &
  WorkspaceMutationPayload;

export interface WorkspaceCommand extends WorkspaceMutationBase {
  mutations: WorkspaceMutationPayload[];
  files: FileChange[];
  upsertedSources: SourceItem[];
  previousSources: ReadonlyMap<string, SourceItem>;
  deletedSourceIds: string[];
  metadataChanged: boolean;
}

/** Commit authorities run inside the workspace queue and cannot enter it again. */
export interface WorkspaceMutationObserver {
  commit?: (command: WorkspaceCommand, data: WorkspaceData) => Promise<boolean>;
  cachedCopyBlob?: (
    workspacePath: string,
    path: string,
  ) => Promise<string | undefined>;
  ensureAttachmentAvailable?: (
    workspacePath: string,
    attachmentPath: string,
  ) => Promise<void>;
  assertWritable?: (workspaceId: string, workspacePath: string) => void;
  /** Release background transports before the manager loads a draft or deletes the folder. */
  beforeInactiveWrite?: (workspacePath: string) => void | Promise<void>;
  assertInactiveWritable?: (
    workspaceId: string,
    workspacePath: string,
  ) => Promise<{ data: WorkspaceData; reservedPaths: string[] } | undefined>;
  /** Runs in the serialized queue before opening reads the workspace files. */
  onWorkspaceOpening?: (context: {
    workspaceId?: string;
    workspacePath: string;
    currentData?: WorkspaceData;
  }) =>
    | undefined
    | { data?: WorkspaceData }
    | Promise<undefined | { data?: WorkspaceData }>;
  onWorkspaceMutation?: (
    event: WorkspaceMutationEvent,
    data: WorkspaceData,
  ) => void | Promise<void>;
  onWorkspaceDeleted?: (workspaceId: string) => void | Promise<void>;
}

export interface SyncProjectionUpdate {
  changedSourceIds?: ReadonlySet<string>;
  data?: WorkspaceData;
  reloadFromDisk?: boolean;
  updatedNotes?: Array<{ path: string; content: string | null }>;
  /** Note paths whose summary cache should be invalidated without emitting NOTE_UPDATED. */
  refreshNotePaths?: string[];
  typstChanged?: boolean;
  updatedPdfHashes?: ReadonlySet<string>;
}
