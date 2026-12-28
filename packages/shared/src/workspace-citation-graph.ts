import type {
  NoscoBBox,
  NoscoBibItem,
  NoscoCallout,
  NoscoDocument,
  NoscoFootnote,
  SemanticPdfIndex,
} from './nosco-contract.js';
import {
  indexCitationSources,
  matchBibItemToIndexedSources,
} from './nosco-import.js';
import { paragraphs, rootSections } from './reader-semantics.js';
import type { SourceItem } from './types.js';

export interface CitationContext {
  section?: string;
  page?: number;
  paragraphText: string;
  calloutText: string;
  bboxes?: NoscoBBox[];
}

export interface CitedByEntry {
  citingSourceId: string;
  bibItem: NoscoBibItem;
  contexts: CitationContext[];
}

export interface ReferenceMatch {
  bibItem: NoscoBibItem;
  matchedSourceId?: string;
}

export interface WorkspaceCitationGraph {
  referencesBySource: Record<string, ReferenceMatch[]>;
  citedBySource: Record<string, CitedByEntry[]>;
}

function targetIds(callout: NoscoCallout, confirmedOnly: boolean) {
  if (callout.target_match === 'unmatched') return [];
  if (confirmedOnly && callout.target_match === 'ambiguous') {
    // Groups with multiple IDs contain alternatives for a single printed work.
    return [
      ...new Set(
        callout.target_groups.filter((group) => group.length === 1).flat(),
      ),
    ];
  }
  return callout.target_ids;
}

export function createDocumentBibResolver(
  document: NoscoDocument,
  { confirmedOnly = false } = {},
) {
  const byId = new Map(
    (document.references ?? [])
      .filter(({ id }) => id)
      .map((item) => [item.id, item]),
  );
  return (callout: NoscoCallout): NoscoBibItem[] => {
    if (callout.kind !== 'Bibr') return [];
    return targetIds(callout, confirmedOnly).flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    });
  };
}

export function resolveBibItems(
  callout: NoscoCallout,
  document: NoscoDocument,
): NoscoBibItem[] {
  return createDocumentBibResolver(document)(callout);
}

export function resolveFootnote(
  callout: NoscoCallout,
  document: NoscoDocument,
): NoscoFootnote | undefined {
  if (callout.kind !== 'Bibr' && callout.kind !== 'Footnote') return undefined;
  return resolveCalloutTarget(callout, document.footnotes ?? []);
}

export function resolveCalloutTarget<T extends { id?: string | null }>(
  callout: NoscoCallout,
  items: T[],
): T | undefined {
  for (const id of targetIds(callout, true)) {
    const item = items.find((entry) => entry.id === id);
    if (item) return item;
  }
}

export function buildCitationGraph(
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
): WorkspaceCitationGraph {
  const sourceIndex = indexCitationSources(sources);
  const references = new Map<string, ReferenceMatch[]>();
  const citedBy = new Map<string, CitedByEntry[]>();
  for (const source of sources) {
    const doc = indicesBySourceId[source.id]?.document;
    if (!doc) continue;
    const byId = new Map<string, CitationContext[]>();

    for (const { paragraph, section } of paragraphs(rootSections(doc))) {
      for (const callout of paragraph.callouts ?? []) {
        if (callout.kind !== 'Bibr') continue;
        const ids = targetIds(callout, true);
        if (!ids.length) continue;
        const context = {
          section,
          page: paragraph.bboxes?.[0]?.page,
          paragraphText: paragraph.text ?? '',
          calloutText: callout.text ?? '',
        };
        for (const id of ids) {
          const contexts = byId.get(id);
          if (contexts) contexts.push(context);
          else byId.set(id, [context]);
        }
      }
    }
    references.set(
      source.id,
      (doc.references ?? []).map((bibItem) => {
        const matched = matchBibItemToIndexedSources(bibItem, sourceIndex);
        if (!matched) return { bibItem };
        if (matched.id !== source.id) {
          const contexts = byId.get(bibItem.id ?? '') ?? [];
          const entries = citedBy.get(matched.id) ?? [];
          entries.push({ citingSourceId: source.id, bibItem, contexts });
          citedBy.set(matched.id, entries);
        }
        return { bibItem, matchedSourceId: matched.id };
      }),
    );
  }
  return {
    referencesBySource: Object.fromEntries(references),
    citedBySource: Object.fromEntries(citedBy),
  };
}
