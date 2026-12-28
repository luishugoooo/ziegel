import {
  type SourceHighlight,
  type SourceItem,
  WORKSPACE_FORMAT_VERSION,
  type WorkspaceData,
} from '@ziegel/shared';

export const time = '2026-01-01';
export const highlight: SourceHighlight = {
  id: 'highlight',
  sourceId: 'a',
  attachmentSha256: 'a'.repeat(64),
  anchor: {
    kind: 'pdf',
    page: 1,
    rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
  },
  text: 'A quote',
  color: 'amber',
  author: { id: 'ada', name: 'Ada' },
  createdAt: time,
  updatedAt: time,
};
export function source(
  id: string,
  overrides: Partial<SourceItem> = {},
): SourceItem {
  return {
    id,
    title: id,
    citekey: 'smith2024',
    type: 'article',
    authors: [],
    tags: [],
    collectionIds: [],
    attachments: [],
    highlights: [],
    createdAt: time,
    updatedAt: time,
    ...overrides,
  };
}
export const workspace: WorkspaceData = {
  meta: {
    id: 'workspace',
    name: 'Test',
    createdAt: time,
    updatedAt: time,
    version: WORKSPACE_FORMAT_VERSION,
  },
  collections: [],
  noteCollections: [],
  noteCollectionIds: {},
  sources: [],
};
