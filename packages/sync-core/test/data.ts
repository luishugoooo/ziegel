import type { PdfHighlight, ProjectData, SourceItem } from '@ziegel/shared';

export const time = '2026-01-01';
export const highlight: PdfHighlight = {
  id: 'highlight',
  sourceId: 'a',
  page: 1,
  text: 'A quote',
  color: 'amber',
  rects: [],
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
    highlights: [],
    createdAt: time,
    updatedAt: time,
    ...overrides,
  };
}
export const project: ProjectData = {
  meta: {
    id: 'project',
    name: 'Test',
    createdAt: time,
    updatedAt: time,
    version: 1,
  },
  collections: [],
  noteCollections: [],
  noteCollectionIds: {},
  sources: [],
};
