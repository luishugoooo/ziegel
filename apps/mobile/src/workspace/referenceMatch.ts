import {
  attachmentLabel,
  indexCitationSources,
  matchBibItemToIndexedSources,
  type NoscoBibItem,
  type SourceItem,
} from '@ziegel/shared';
import { pdfFiles } from './workspace';

export interface WorkspaceReferenceMatch {
  sourceId: string;
  title: string;
  hasPdf: boolean;
  attachmentLabel?: string;
}

export function matchReferenceCandidates(
  candidates: readonly NoscoBibItem[],
  sources: readonly SourceItem[],
  currentSourceId?: string,
): (WorkspaceReferenceMatch | null)[] {
  if (!candidates.length || !sources.length) {
    return candidates.map(() => null);
  }
  const index = indexCitationSources([...sources]);
  return candidates.map((bib) => {
    const matched = matchBibItemToIndexedSources(bib, index);
    if (!matched || matched.id === currentSourceId) return null;
    const pdfs = pdfFiles(matched);
    const primary = pdfs[0] ?? matched.attachments[0];
    return {
      sourceId: matched.id,
      title: matched.title,
      hasPdf: pdfs.length > 0,
      attachmentLabel: primary ? attachmentLabel(primary.kind) : undefined,
    };
  });
}
