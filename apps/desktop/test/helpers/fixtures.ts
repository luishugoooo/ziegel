import { type SourceItem, WORKSPACE_FORMAT_VERSION } from '@ziegel/shared';
import type { WorkspaceSnapshot } from '../../src/shared/ipc';

const timestamp = '2026-01-01T00:00:00.000Z';

export function makeSource(
  id: string,
  overrides: Partial<SourceItem> = {},
): SourceItem {
  return {
    id,
    citekey: id,
    type: 'article',
    title: `Source ${id}`,
    authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
    year: '2025',
    abstract: `Default abstract for ${id}.`,
    tags: [],
    collectionIds: [],
    attachments: [],
    highlights: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

export function makeSnapshot(
  workspaceId: string,
  path: string,
  sources: SourceItem[],
): WorkspaceSnapshot {
  return {
    path,
    workspace: {
      meta: {
        id: workspaceId,
        name: workspaceId,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: WORKSPACE_FORMAT_VERSION,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources,
    },
    notes: [],
    typstFiles: [],
    typstAssets: [],
    typstFolders: [],
  };
}
