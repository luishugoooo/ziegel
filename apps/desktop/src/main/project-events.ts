import type { FileChange } from './project-files';

export type { ProjectChangeEvent } from '../shared/ipc';

import type {
  Collection,
  HighlightInsertionOrder,
  ProjectData,
  SourceHighlight,
  SourceItem,
  TypstEntryKind,
} from '@ziegel/shared';
import type { ProjectMutationOrigin, TypstImportItem } from '../shared/ipc';

export type { ProjectMutationOrigin };

export interface ProjectMutationBase {
  projectId: string;
  projectPath: string;
}

export type ProjectMutationPayload =
  | {
      type: 'project:activated';
      data: ProjectData;
    }
  | {
      type: 'project:closed';
    }
  | {
      type: 'project:renamed';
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
      noteUpdated?: {
        path: string;
        content: string;
        created?: boolean;
        assetPaths?: string[];
      };
    }
  | {
      type: 'source:deleted';
      sourceId: string;
      removedAttachmentPath?: string;
      removedNotePath?: string;
    }
  | {
      type: 'source:merged';
      targetId: string;
      duplicateId: string;
      notes: Array<{ path: string; content: string; created: boolean }>;
      typstFiles?: Array<{ path: string; content: string }>;
    }
  | {
      type: 'highlight:upserted';
      sourceId: string;
      highlight: SourceHighlight;
      created: boolean;
      insertionOrder?: HighlightInsertionOrder;
      notePath?: string;
      noteContent?: string;
      noteCreated?: boolean;
    }
  | {
      type: 'highlight:deleted';
      sourceId: string;
      highlightId: string;
      notePath?: string;
      noteContent?: string;
      noteCreated?: boolean;
    }
  | {
      type: 'note:written';
      path: string;
      content: string;
      created: boolean;
      assetPath?: string;
      linkedSourceId?: string;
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
      type: 'project:bulkImported';
      notes: Array<{
        path: string;
        content: string;
        created: boolean;
      }>;
    };

export type ProjectMutationEvent = ProjectMutationBase & ProjectMutationPayload;

export interface ProjectCommand extends ProjectMutationBase {
  mutations: ProjectMutationPayload[];
  files: FileChange[];
  upsertedSources: SourceItem[];
  previousSources: ReadonlyMap<string, SourceItem>;
  deletedSourceIds: string[];
  metadataChanged: boolean;
}

/** Commit authorities run inside the project queue and cannot enter it again. */
export interface ProjectMutationObserver {
  commit?: (command: ProjectCommand, data: ProjectData) => Promise<boolean>;
  ensureAttachmentAvailable?: (
    projectPath: string,
    attachmentPath: string,
  ) => Promise<void>;
  assertWritable?: (projectId: string, projectPath: string) => void;
  /** Runs in the serialized queue before opening reads the project files. */
  onProjectOpening?: (context: {
    projectId?: string;
    projectPath: string;
    currentData?: ProjectData;
  }) =>
    | undefined
    | { data?: ProjectData }
    | Promise<undefined | { data?: ProjectData }>;
  onProjectMutation?: (
    event: ProjectMutationEvent,
    data: ProjectData,
  ) => void | Promise<void>;
}

export interface SyncProjectionUpdate {
  changedSourceIds?: ReadonlySet<string>;
  data?: ProjectData;
  reloadFromDisk?: boolean;
  updatedNotes?: Array<{ path: string; content: string | null }>;
  /** Note paths whose summary cache should be invalidated without emitting NOTE_UPDATED. */
  refreshNotePaths?: string[];
  typstChanged?: boolean;
  updatedPdfHashes?: ReadonlySet<string>;
}
