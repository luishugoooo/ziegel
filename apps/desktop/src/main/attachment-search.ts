import {
  attachmentName,
  type SearchHit,
  type SourceItem,
} from '@ziegel/shared';

// The search index stores one PDF per document. Keep the primary
// document keyed by source ID and give supplemental PDFs independent cache keys.
export function searchDocuments(source: SourceItem): SourceItem[] {
  return [
    source,
    ...source.attachments
      .slice(1)
      .filter((file) => file.kind === 'pdf')
      .map((file) => ({
        ...source,
        id: `${source.id}:${file.sha256}`,
        title: `${source.title} · ${attachmentName(file)}`,
        attachments: [file],
        highlights: [],
        abstract: undefined,
      })),
  ];
}

export function searchLocation(hit: SearchHit): SearchHit {
  const match = hit.sourceId?.match(/^(.+):([a-f0-9]{64})$/);
  if (!match) return hit;
  return { ...hit, sourceId: match[1], attachmentSha256: match[2] };
}
