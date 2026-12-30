import { normalizeOpenAlexId, sourceIdentifiers } from './identifiers.js';
import type {
  NoscoBBox,
  NoscoBibItem,
  SemanticPdfIndex,
} from './nosco-contract.js';
import { noscoBibItemToSourceFields } from './nosco-import.js';
import { paragraphs, rootSections } from './reader-semantics.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  normalizeTitle,
  titleSimilarity,
} from './title-matching.js';
import type {
  BibliographicFields,
  SourceAuthor,
  SourceItem,
  SourceType,
} from './types.js';
import {
  canonicalAliases,
  extractStrongIds,
  hasConflictingStrongIds,
  hasUsableTitle,
  isBookCompatibleIsbnMatch,
  type StrongIds,
  WorkMatcherIndex,
  yearsCompatible,
} from './work-matching.js';
import { createDocumentBibResolver } from './workspace-citation-graph.js';

export type CitationOrigin = 'local' | 'openalex';
export type ExternalPaperRole = 'prior' | 'derivative' | 'both' | 'related';

export interface WorkspaceGraphNode {
  kind: 'workspace';
  id: string;
  sourceId: string;
  citekey: string;
  title: string;
  authors: SourceAuthor[];
  year?: string;
  venue?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
  type: SourceType;
  collectionIds: string[];
  hasPdf: boolean;
  hasNoscoIndex: boolean;
  inWorkspaceCitedByCount: number;
  inWorkspaceRefCount: number;
  openAlexId?: string;
  globalCitedByCount?: number;
}

export interface ExternalGraphNode extends BibliographicFields {
  kind: 'external';
  id: string;
  authors: SourceAuthor[];
  oaPdfUrl?: string;
  role: ExternalPaperRole;
  citedByWorkspaceIds: string[];
  citesWorkspaceIds: string[];
  globalCitedByCount?: number;
  importPayload: BibliographicFields & { pdfUrl?: string };
  aliases: string[];
  bibKeys?: string[];
}

export type VisualCitationNode = WorkspaceGraphNode | ExternalGraphNode;

export interface VisualCitationEdge {
  from: string;
  to: string;
  origins: CitationOrigin[];
  localMentionCount: number;
}

export interface VisualSimilarityEdge {
  source: string;
  target: string;
  weight: number;
}

export interface VisualCitationGraph {
  nodes: VisualCitationNode[];
  edges: VisualCitationEdge[];
  similarityEdges: VisualSimilarityEdge[];
  enrichedAt?: string;
  enrichmentTruncated?: boolean;
}

export interface PaperCitationGraph extends VisualCitationGraph {
  centerNodeId: string;
  similarityToCenter: Record<string, number>;
  netBuilt?: boolean;
}

export interface VisualCitationContext {
  fromSourceId: string;
  section?: string;
  page?: number;
  paragraphText: string;
  calloutText: string;
  bboxes?: NoscoBBox[];
}

export interface EnrichedWorkFact extends BibliographicFields {
  openAlexId: string;
  authors: SourceAuthor[];
  oaPdfUrl?: string;
  citedByCount?: number;
  referencedWorkIds: string[];
  relatedWorkIds?: string[];
  fetchedAt: string;
}

export interface PaperNetRecord {
  seedOpenAlexId: string;
  citingIds: string[];
  relatedIds: string[];
  truncated: boolean;
  fetchedAt: string;
}

export interface CitationDiscoveryRecord {
  seedIds: string[];
  focusOpenAlexId?: string;
  candidateIds: string[];
  truncated: boolean;
  fetchedAt: string;
}

export interface CitationEnrichmentCache {
  version: 1;
  works: Record<string, EnrichedWorkFact>;
  sourceResolutions: Record<
    string,
    { fingerprint: string; openAlexId: string | null; resolvedAt: string }
  >;
  bibResolutions: Record<
    string,
    { openAlexId: string | null; resolvedAt: string }
  >;
  discoveries: Record<string, CitationDiscoveryRecord>;
  paperNets?: Record<string, PaperNetRecord>;
  lastEnrichedAt?: string;
}

export function createEmptyEnrichmentCache(): CitationEnrichmentCache {
  return {
    version: 1,
    works: {},
    sourceResolutions: {},
    bibResolutions: {},
    discoveries: {},
    paperNets: {},
  };
}

export function sourceEnrichmentFingerprint(
  source: Partial<SourceItem>,
): string {
  const ids = sourceIdentifiers(source);
  return JSON.stringify([
    ids.DOI ?? '',
    ids.arXiv ?? '',
    ids.PMID ?? '',
    ids.PMCID ?? '',
    ids.ISBN ?? '',
    normalizeTitle(source.title ?? ''),
    firstAuthorKey(source.authors) ?? '',
    source.year ?? '',
  ]);
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function pushToMap<T>(map: Map<string, T[]>, key: string, value: T) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function buildSourceLookup(
  sources: SourceItem[],
  openAlexIds: Map<string, string>,
) {
  const index = new WorkMatcherIndex<SourceItem>();
  for (const source of sources)
    index.add(
      source,
      source,
      extractStrongIds(source, openAlexIds.get(source.id)),
    );
  return index;
}

function pickBestSourceCandidate(
  candidate: Partial<SourceItem>,
  matches: SourceItem[] | undefined,
): SourceItem | undefined {
  if (!matches?.length) return undefined;
  if (matches.length === 1) return matches[0];
  let best = matches[0];
  let bestSim = candidate.title
    ? titleSimilarity(candidate.title, best.title)
    : -1;
  for (let i = 1; i < matches.length; i++) {
    const sim = candidate.title
      ? titleSimilarity(candidate.title, matches[i].title)
      : -1;
    if (sim > bestSim) {
      bestSim = sim;
      best = matches[i];
    }
  }
  return best;
}

function matchCandidateToWorkspaceSource(
  candidate: BibliographicFields,
  openAlexId: string | undefined,
  lookup: WorkMatcherIndex<SourceItem>,
): SourceItem | undefined {
  const ids = extractStrongIds(candidate, openAlexId);
  const exact = lookup.exact(candidate, ids)[0]?.matches;
  if (exact) return pickBestSourceCandidate(candidate, exact);
  const matches = lookup.fuzzy(candidate, ids);
  return matches.length === 1 ? matches[0] : undefined;
}

interface ExternalCluster {
  fields: BibliographicFields & { pdfUrl?: string };
  ids: StrongIds;
  aliases: Set<string>;
  citedByWorkspaceIds: Set<string>;
  citesWorkspaceIds: Set<string>;
  globalCitedByCount?: number;
  oaPdfUrl?: string;
}

function mergePayloadFields(
  target: BibliographicFields & { pdfUrl?: string },
  incoming: BibliographicFields & { pdfUrl?: string },
  preferIncoming = false,
) {
  const pick = <K extends keyof (BibliographicFields & { pdfUrl?: string })>(
    key: K,
  ) => {
    const next = incoming[key];
    const curr = target[key];
    if (next === undefined) return;
    if (preferIncoming || curr === undefined) {
      target[key] = next;
    }
  };
  if (
    hasUsableTitle(incoming.title) &&
    (preferIncoming ||
      !hasUsableTitle(target.title) ||
      incoming.title.length > target.title.length)
  ) {
    target.title = incoming.title;
  }
  if (
    incoming.authors?.length &&
    (preferIncoming ||
      !target.authors?.length ||
      incoming.authors.length > target.authors.length)
  ) {
    target.authors = incoming.authors;
  }
  pick('year');
  pick('venue');
  pick('type');
  pick('doi');
  pick('arxivId');
  pick('pmid');
  pick('pmcid');
  pick('isbn');
  pick('volume');
  pick('issue');
  pick('pages');
  pick('publisher');
  pick('abstract');
  pick('url');
  pick('pdfUrl');
  pick('openAlexId');
}

function bibItemToImportPayload(
  bib: NoscoBibItem,
): BibliographicFields & { pdfUrl?: string } {
  const fields = noscoBibItemToSourceFields(
    bib,
    bib.raw_citation?.trim() || 'Untitled reference',
  );
  return {
    title: fields.title,
    authors: fields.authors,
    year: fields.year,
    venue: fields.venue,
    type: fields.type,
    doi: fields.doi,
    arxivId: fields.arxivId,
    pmid: fields.pmid,
    pmcid: fields.pmcid,
    isbn: fields.isbn,
    volume: fields.volume,
    issue: fields.issue,
    pages: fields.pages,
    publisher: fields.publisher,
    url: fields.url,
  };
}

function workFactToImportPayload(
  fact: EnrichedWorkFact,
): ExternalGraphNode['importPayload'] {
  const {
    oaPdfUrl,
    citedByCount: _count,
    referencedWorkIds: _refs,
    relatedWorkIds: _related,
    fetchedAt: _date,
    ...fields
  } = fact;
  return {
    ...fields,
    authors: fields.authors.length ? fields.authors : undefined,
    pdfUrl: oaPdfUrl,
  };
}

function canonicalIdFromFields(
  fields: BibliographicFields & { pdfUrl?: string },
  ids: StrongIds,
): string {
  if (ids.DOI) return `ext:doi:${ids.DOI}`;
  if (ids.arXiv) return `ext:arxiv:${ids.arXiv}`;
  if (ids.PMID) return `ext:pmid:${ids.PMID}`;
  if (ids.PMCID) return `ext:pmcid:${ids.PMCID}`;
  if (ids.openAlex) return `ext:openalex:${ids.openAlex}`;
  if (ids.ISBN && (!fields.type || fields.type === 'book')) {
    return `ext:isbn:${ids.ISBN}`;
  }
  const author = firstAuthorKey(fields.authors) ?? 'anon';
  const year = fields.year ?? '0000';
  const norm = normalizeTitle(fields.title) || fields.title;
  return `ext:bib:${author}:${year}:${fnv1aHex(norm)}`;
}

function clusterCanonicalId(cluster: ExternalCluster): string {
  return canonicalIdFromFields(cluster.fields, cluster.ids);
}

function resolvedWorkspaceOpenAlexIds(
  sources: SourceItem[],
  cache?: CitationEnrichmentCache | null,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const source of sources) {
    const alias = normalizeOpenAlexId(source.openAlexId);
    if (alias) {
      map.set(source.id, alias);
      continue;
    }
    const res = cache?.sourceResolutions[source.id];
    if (
      res?.openAlexId &&
      res.fingerprint === sourceEnrichmentFingerprint(source)
    ) {
      const id = normalizeOpenAlexId(res.openAlexId);
      if (id) map.set(source.id, id);
    }
  }
  return map;
}

interface ExternalWork extends ExternalCluster {
  preferred?: boolean;
  bibKeys: Set<string>;
}

function externalWork(
  payload: BibliographicFields & { pdfUrl?: string },
  fact?: EnrichedWorkFact,
): ExternalWork {
  const originalIds = extractStrongIds(payload);
  const fields = { ...payload };
  if (fact) mergePayloadFields(fields, workFactToImportPayload(fact), true);
  const ids = extractStrongIds(fields);
  return {
    fields,
    ids: {
      ...originalIds,
      ...Object.fromEntries(Object.entries(ids).filter(([, id]) => id)),
    },
    aliases: new Set([
      ...canonicalAliases(payload),
      ...canonicalAliases(fields),
    ]),
    bibKeys: new Set([canonicalIdFromFields(payload, originalIds)]),
    citedByWorkspaceIds: new Set(),
    citesWorkspaceIds: new Set(),
    globalCitedByCount: fact?.citedByCount,
    oaPdfUrl: fact?.oaPdfUrl ?? fields.pdfUrl,
    preferred: Boolean(fact),
  };
}

function mergeExternalWorks(
  target: ExternalWork,
  incoming: ExternalWork,
): void {
  mergePayloadFields(
    target.fields,
    incoming.fields,
    incoming.preferred && !target.preferred,
  );
  for (const [kind, id] of Object.entries(incoming.ids) as Array<
    [keyof StrongIds, string | undefined]
  >) {
    if (id) target.ids[kind] ??= id;
  }
  for (const alias of incoming.aliases) target.aliases.add(alias);
  for (const key of incoming.bibKeys) target.bibKeys.add(key);
  for (const id of incoming.citedByWorkspaceIds)
    target.citedByWorkspaceIds.add(id);
  for (const id of incoming.citesWorkspaceIds) target.citesWorkspaceIds.add(id);
  target.globalCitedByCount ??= incoming.globalCitedByCount;
  target.oaPdfUrl ??= incoming.oaPdfUrl;
  target.preferred ||= incoming.preferred;
}

function clusterExternalWorks(works: ExternalWork[]) {
  const index = new WorkMatcherIndex<ExternalWork>();
  const parents = new Map<ExternalWork, ExternalWork>();
  function root(work: ExternalWork): ExternalWork {
    const parent = parents.get(work);
    if (!parent) return work;
    const representative = root(parent);
    parents.set(work, representative);
    return representative;
  }
  for (const work of works) index.add(work, work.fields, work.ids);
  for (const work of works) {
    const exact = index
      .exact(work.fields, work.ids)
      .flatMap(({ matches }) => matches);
    const matches = new Set(exact.map(root));
    matches.delete(root(work));
    if (!matches.size) {
      const fuzzy = new Set(index.fuzzy(work.fields, work.ids).map(root));
      fuzzy.delete(root(work));
      if (fuzzy.size === 1) matches.add([...fuzzy][0]);
    }
    for (const candidate of matches) {
      const left = root(work);
      const right = root(candidate);
      if (left === right || hasConflictingStrongIds(left.ids, right.ids))
        continue;
      parents.set(right, left);
      mergeExternalWorks(left, right);
    }
  }
  return { root, clusters: [...new Set(works.map(root))] };
}

const MAX_SIMILARITY_NEIGHBORS_PER_NODE = 8;
const MAX_HUB_DEGREE_FOR_PAIRS = 60;
const MIN_SIMILARITY_WEIGHT = 0.08;

function computeSimilarityEdges(
  nodeIds: Set<string>,
  edges: VisualCitationEdge[],
): VisualSimilarityEdge[] {
  const outRefs = new Map<string, Set<string>>();
  const inCiters = new Map<string, Set<string>>();
  for (const { from, to } of edges) {
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) continue;
    let outs = outRefs.get(from);
    if (!outs) {
      outs = new Set();
      outRefs.set(from, outs);
    }
    outs.add(to);
    let ins = inCiters.get(to);
    if (!ins) {
      ins = new Set();
      inCiters.set(to, ins);
    }
    ins.add(from);
  }

  const orderedPair = (left: string, right: string): [string, string] =>
    left < right ? [left, right] : [right, left];
  const pairShared = new Map<string, number>();
  const addPairContribution = (members: string[], degreeCap: number) => {
    if (members.length < 2) return;
    // Cap pair generation for giant review hubs to avoid O(d^2) blowups.
    const capped =
      members.length > degreeCap ? members.slice(0, degreeCap) : members;
    const invNorm = 1 / Math.sqrt(capped.length);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        const [a, b] = orderedPair(capped[i], capped[j]);
        const key = `${a}\0${b}`;
        pairShared.set(key, (pairShared.get(key) ?? 0) + invNorm);
      }
    }
  };

  // Bibliographic coupling: papers citing the same target.
  for (const citers of inCiters.values()) {
    addPairContribution([...citers].sort(), MAX_HUB_DEGREE_FOR_PAIRS);
  }
  // Co-citation: papers cited together by the same citing paper.
  for (const refs of outRefs.values()) {
    addPairContribution([...refs].sort(), MAX_HUB_DEGREE_FOR_PAIRS);
  }

  const neighborCount = (id: string) =>
    (outRefs.get(id)?.size ?? 0) + (inCiters.get(id)?.size ?? 0);

  const perNode = new Map<string, Array<{ other: string; weight: number }>>();
  for (const [key, raw] of pairShared) {
    const [a, b] = key.split('\0');
    const denom = Math.sqrt(
      Math.max(1, neighborCount(a)) * Math.max(1, neighborCount(b)),
    );
    const weight = Math.min(1, raw / Math.max(1, Math.sqrt(denom)));
    if (weight < MIN_SIMILARITY_WEIGHT) continue;
    pushToMap(perNode, a, { other: b, weight });
    pushToMap(perNode, b, { other: a, weight });
  }

  return sortSimilarityEdges(
    selectTopSimilarityEdges(
      perNode,
      () => MAX_SIMILARITY_NEIGHBORS_PER_NODE,
    ).values(),
  );
}

interface EdgeAccumulator {
  add: (
    from: string,
    to: string,
    origin: CitationOrigin,
    mentions?: number,
  ) => void;
  values: () => IterableIterator<{
    from: string;
    to: string;
    origins: Set<CitationOrigin>;
    localMentionCount: number;
  }>;
  toEdges: (allowedIds?: ReadonlySet<string>) => VisualCitationEdge[];
}

function createEdgeAccumulator(): EdgeAccumulator {
  const edgeMap = new Map<
    string,
    {
      from: string;
      to: string;
      origins: Set<CitationOrigin>;
      localMentionCount: number;
    }
  >();
  return {
    add(from, to, origin, mentions = 0) {
      if (from === to) return;
      const key = `${from}\0${to}`;
      let acc = edgeMap.get(key);
      if (!acc) {
        acc = { from, to, origins: new Set(), localMentionCount: 0 };
        edgeMap.set(key, acc);
      }
      acc.origins.add(origin);
      acc.localMentionCount += mentions;
    },
    values: () => edgeMap.values(),
    toEdges(allowedIds) {
      return [...edgeMap.values()]
        .filter(
          (acc) =>
            !allowedIds || (allowedIds.has(acc.from) && allowedIds.has(acc.to)),
        )
        .map((acc) => ({
          from: acc.from,
          to: acc.to,
          origins: [...acc.origins].sort() as CitationOrigin[],
          localMentionCount: acc.localMentionCount,
        }))
        .sort((a, b) =>
          a.from !== b.from ? (a.from < b.from ? -1 : 1) : a.to < b.to ? -1 : 1,
        );
    },
  };
}

function countCalloutMentions(
  doc: SemanticPdfIndex['document'],
): Map<NoscoBibItem, number> {
  const resolve = createDocumentBibResolver(doc, { confirmedOnly: true });
  const mentionsByBib = new Map<NoscoBibItem, number>();
  for (const { paragraph } of paragraphs(rootSections(doc))) {
    for (const callout of paragraph.callouts ?? []) {
      if (callout.kind !== 'Bibr') continue;
      for (const bib of resolve(callout)) {
        mentionsByBib.set(bib, (mentionsByBib.get(bib) ?? 0) + 1);
      }
    }
  }
  return mentionsByBib;
}

function reconcileExternalClusters(
  works: ExternalWork[],
  lookup: WorkMatcherIndex<SourceItem>,
) {
  const { root, clusters } = clusterExternalWorks(works);
  const clusterToId = new Map<ExternalWork, string>();
  const clusterByFinalId = new Map<string, ExternalWork>();
  const matchedWorkspaceIds = new Set<string>();
  for (const cluster of clusters) {
    const workspaceSource = matchCandidateToWorkspaceSource(
      cluster.fields,
      cluster.ids.openAlex,
      lookup,
    );
    if (workspaceSource) {
      clusterToId.set(cluster, workspaceSource.id);
      matchedWorkspaceIds.add(workspaceSource.id);
      continue;
    }
    const baseId = clusterCanonicalId(cluster);
    let id = baseId;
    for (let suffix = 2; clusterByFinalId.has(id); suffix++) {
      id = `${baseId}:${suffix}`;
    }
    clusterByFinalId.set(id, cluster);
    clusterToId.set(cluster, id);
  }
  for (const work of works) {
    const id = clusterToId.get(root(work));
    if (id) clusterToId.set(work, id);
  }
  return { clusterToId, clusterByFinalId, matchedWorkspaceIds };
}

function computeWorkspaceCitationCounts(
  edges: readonly VisualCitationEdge[],
  workspaceIds: ReadonlySet<string>,
) {
  const citedByCount = new Map<string, number>();
  const refCount = new Map<string, number>();
  for (const edge of edges) {
    if (workspaceIds.has(edge.from)) {
      refCount.set(edge.from, (refCount.get(edge.from) ?? 0) + 1);
      if (workspaceIds.has(edge.to)) {
        citedByCount.set(edge.to, (citedByCount.get(edge.to) ?? 0) + 1);
      }
    }
  }
  return { citedByCount, refCount };
}

function buildExternalNode(
  id: string,
  cluster: ExternalWork,
  roleOverride?: ExternalPaperRole,
): ExternalGraphNode {
  const citedBy = [...cluster.citedByWorkspaceIds].sort();
  const cites = [...cluster.citesWorkspaceIds].sort();
  const role: ExternalPaperRole =
    roleOverride ??
    (citedBy.length && cites.length
      ? 'both'
      : cites.length
        ? 'derivative'
        : 'prior');
  return {
    kind: 'external',
    id,
    title: cluster.fields.title,
    authors: cluster.fields.authors ?? [],
    year: cluster.fields.year,
    venue: cluster.fields.venue,
    doi: cluster.fields.doi,
    arxivId: cluster.fields.arxivId,
    pmid: cluster.fields.pmid,
    pmcid: cluster.fields.pmcid,
    isbn: cluster.fields.isbn,
    url: cluster.fields.url,
    ...(cluster.ids.openAlex ? { openAlexId: cluster.ids.openAlex } : {}),
    ...(cluster.oaPdfUrl ? { oaPdfUrl: cluster.oaPdfUrl } : {}),
    role,
    citedByWorkspaceIds: citedBy,
    citesWorkspaceIds: cites,
    ...(cluster.globalCitedByCount !== undefined
      ? { globalCitedByCount: cluster.globalCitedByCount }
      : {}),
    importPayload: cluster.fields,
    aliases: [...cluster.aliases].sort(),
    bibKeys: [...cluster.bibKeys].sort(),
  };
}

function selectTopSimilarityEdges(
  perNode: Map<string, Array<{ other: string; weight: number }>>,
  capForNode: (id: string) => number,
): Map<string, VisualSimilarityEdge> {
  const orderedPair = (left: string, right: string): [string, string] =>
    left < right ? [left, right] : [right, left];
  const kept = new Map<string, VisualSimilarityEdge>();
  for (const [id, list] of perNode) {
    list.sort((x, y) => y.weight - x.weight || (x.other < y.other ? -1 : 1));
    for (const { other, weight } of list.slice(0, capForNode(id))) {
      const [a, b] = orderedPair(id, other);
      const key = `${a}\0${b}`;
      const existing = kept.get(key);
      if (!existing || weight > existing.weight) {
        kept.set(key, { source: a, target: b, weight });
      }
    }
  }
  return kept;
}

function sortSimilarityEdges(
  edges: Iterable<VisualSimilarityEdge>,
): VisualSimilarityEdge[] {
  return [...edges].sort(
    (a, b) =>
      b.weight - a.weight ||
      (a.source !== b.source
        ? a.source < b.source
          ? -1
          : 1
        : a.target < b.target
          ? -1
          : 1),
  );
}

const MAX_EXTERNAL_DERIVATIVE_NODES = 60;

export function buildVisualCitationGraph(
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
  enrichment?: CitationEnrichmentCache | null,
): VisualCitationGraph {
  const sourceOpenAlexIds = resolvedWorkspaceOpenAlexIds(sources, enrichment);
  const lookup = buildSourceLookup(sources, sourceOpenAlexIds);
  const works: ExternalWork[] = [];
  const edgeAcc = createEdgeAccumulator();

  // Track cluster references per workspace source before canonical IDs are finalized.
  const pendingLocalExternalEdges: Array<{
    fromSourceId: string;
    cluster: ExternalWork;
    mentions: number;
  }> = [];

  const hasNoscoBySource = new Map<string, boolean>();
  const sortedSources = [...sources].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  // Pass 1: Local Nosco references (strictly ignore fallback indices).
  for (const source of sortedSources) {
    const index = indicesBySourceId[source.id];
    const isNosco = index?.engine === 'nosco';
    hasNoscoBySource.set(source.id, isNosco);
    if (!isNosco) continue;
    const doc = index.document;
    const refs = doc.references ?? [];
    if (!refs.length) continue;

    const mentionsByBib = countCalloutMentions(doc);

    for (const bib of refs) {
      const payload = bibItemToImportPayload(bib);
      const matched = matchCandidateToWorkspaceSource(
        payload,
        undefined,
        lookup,
      );
      const mentions = mentionsByBib.get(bib) ?? 0;
      if (matched) {
        if (matched.id !== source.id) {
          edgeAcc.add(source.id, matched.id, 'local', mentions);
        }
        continue;
      }
      const bibKey = canonicalIdFromFields(payload, extractStrongIds(payload));
      const resolved = normalizeOpenAlexId(
        enrichment?.bibResolutions[bibKey]?.openAlexId,
      );
      const cluster = externalWork(
        payload,
        resolved ? enrichment?.works[resolved] : undefined,
      );
      works.push(cluster);
      cluster.citedByWorkspaceIds.add(source.id);
      pendingLocalExternalEdges.push({
        fromSourceId: source.id,
        cluster,
        mentions,
      });
    }
  }

  // Track OpenAlex-derived edges referencing clusters before final ID assignment.
  const pendingOpenAlexEdges: Array<{
    from:
      | { kind: 'workspace'; id: string }
      | { kind: 'cluster'; cluster: ExternalWork };
    to:
      | { kind: 'workspace'; id: string }
      | { kind: 'cluster'; cluster: ExternalWork };
  }> = [];

  const workspaceIdByOpenAlex = new Map<string, string>();
  for (const [sourceId, oaId] of sourceOpenAlexIds) {
    if (!workspaceIdByOpenAlex.has(oaId))
      workspaceIdByOpenAlex.set(oaId, sourceId);
  }

  let enrichmentTruncated = false;

  // Pass 3: OpenAlex workspace referenced_works (covers PDF-less sources & extra refs).
  if (enrichment) {
    for (const source of sortedSources) {
      const oaId = sourceOpenAlexIds.get(source.id);
      if (!oaId) continue;
      const fact = enrichment.works[oaId];
      if (!fact) continue;
      for (const rawRefId of fact.referencedWorkIds) {
        const refOaId = normalizeOpenAlexId(rawRefId);
        if (!refOaId) continue;
        const targetWorkspaceId = workspaceIdByOpenAlex.get(refOaId);
        if (targetWorkspaceId) {
          if (targetWorkspaceId !== source.id) {
            edgeAcc.add(source.id, targetWorkspaceId, 'openalex', 0);
          }
          continue;
        }
        const refFact = enrichment.works[refOaId];
        if (!refFact) continue;
        const refPayload = workFactToImportPayload(refFact);
        const matchedWorkspace = matchCandidateToWorkspaceSource(
          refPayload,
          refOaId,
          lookup,
        );
        if (matchedWorkspace) {
          if (matchedWorkspace.id !== source.id) {
            edgeAcc.add(source.id, matchedWorkspace.id, 'openalex', 0);
          }
          continue;
        }
        const cluster = externalWork(refPayload, refFact);
        works.push(cluster);
        cluster.citedByWorkspaceIds.add(source.id);
        pendingOpenAlexEdges.push({
          from: { kind: 'workspace', id: source.id },
          to: { kind: 'cluster', cluster },
        });
      }
    }

    // Pass 4: Forward / derivative discovery from cached discovery records.
    const candidateOverlap = new Map<string, Set<string>>();
    for (const record of Object.values(enrichment.discoveries)) {
      if (record.truncated) enrichmentTruncated = true;
      for (const rawCandidateId of record.candidateIds) {
        const candOaId = normalizeOpenAlexId(rawCandidateId);
        if (!candOaId || workspaceIdByOpenAlex.has(candOaId)) continue;
        const fact = enrichment.works[candOaId];
        if (!fact) continue;
        // Skip if candidate actually matches a workspace source by DOI/fuzzy metadata.
        if (
          matchCandidateToWorkspaceSource(
            workFactToImportPayload(fact),
            candOaId,
            lookup,
          )
        ) {
          continue;
        }
        let citedWorkspaces = candidateOverlap.get(candOaId);
        for (const rawRef of fact.referencedWorkIds) {
          const refOa = normalizeOpenAlexId(rawRef);
          const wsId = refOa ? workspaceIdByOpenAlex.get(refOa) : undefined;
          if (!wsId) continue;
          if (!citedWorkspaces) {
            citedWorkspaces = new Set();
            candidateOverlap.set(candOaId, citedWorkspaces);
          }
          citedWorkspaces.add(wsId);
        }
      }
    }

    const rankedDerivatives = [...candidateOverlap.entries()]
      .sort((a, b) => {
        const overlapDiff = b[1].size - a[1].size;
        if (overlapDiff !== 0) return overlapDiff;
        const citesA = enrichment.works[a[0]]?.citedByCount ?? 0;
        const citesB = enrichment.works[b[0]]?.citedByCount ?? 0;
        return citesB - citesA || (a[0] < b[0] ? -1 : 1);
      })
      .slice(0, MAX_EXTERNAL_DERIVATIVE_NODES);

    for (const [candOaId, citedWorkspaceIds] of rankedDerivatives) {
      const fact = enrichment.works[candOaId];
      if (!fact) continue;
      const cluster = externalWork(workFactToImportPayload(fact), fact);
      works.push(cluster);
      for (const wsId of citedWorkspaceIds) {
        cluster.citesWorkspaceIds.add(wsId);
        pendingOpenAlexEdges.push({
          from: { kind: 'cluster', cluster },
          to: { kind: 'workspace', id: wsId },
        });
      }
    }
  }

  const { clusterToId, clusterByFinalId } = reconcileExternalClusters(
    works,
    lookup,
  );

  // Finalize pending local & OpenAlex edges involving external nodes.
  for (const entry of pendingLocalExternalEdges) {
    const targetId = clusterToId.get(entry.cluster);
    if (targetId)
      edgeAcc.add(entry.fromSourceId, targetId, 'local', entry.mentions);
  }
  for (const entry of pendingOpenAlexEdges) {
    const fromId =
      entry.from.kind === 'workspace'
        ? entry.from.id
        : clusterToId.get(entry.from.cluster);
    const toId =
      entry.to.kind === 'workspace'
        ? entry.to.id
        : clusterToId.get(entry.to.cluster);
    if (fromId && toId) edgeAcc.add(fromId, toId, 'openalex', 0);
  }

  // Pass 5: Inter-external edges ONLY between admitted external nodes.
  if (enrichment) {
    const externalIdByOpenAlex = new Map<string, string>();
    for (const [finalId, cluster] of clusterByFinalId) {
      if (cluster.ids.openAlex) {
        externalIdByOpenAlex.set(cluster.ids.openAlex, finalId);
      }
    }
    for (const [fromExtId, cluster] of clusterByFinalId) {
      const oaId = cluster.ids.openAlex;
      if (!oaId) continue;
      const fact = enrichment.works[oaId];
      if (!fact) continue;
      for (const rawRef of fact.referencedWorkIds) {
        const refOa = normalizeOpenAlexId(rawRef);
        const toExtId = refOa ? externalIdByOpenAlex.get(refOa) : undefined;
        if (toExtId && toExtId !== fromExtId) {
          edgeAcc.add(fromExtId, toExtId, 'openalex', 0);
        }
      }
    }
  }

  const edges = edgeAcc.toEdges();
  const workspaceIds = new Set(sortedSources.map((s) => s.id));
  const { citedByCount: workspaceCitedByCount, refCount: workspaceRefCount } =
    computeWorkspaceCitationCounts(edges, workspaceIds);

  const workspaceNodes: WorkspaceGraphNode[] = sortedSources.map((source) => {
    const oaId = sourceOpenAlexIds.get(source.id);
    return buildWorkspaceNode(
      source,
      Boolean(hasNoscoBySource.get(source.id)),
      oaId,
      oaId ? enrichment?.works[oaId] : undefined,
      workspaceCitedByCount.get(source.id) ?? 0,
      workspaceRefCount.get(source.id) ?? 0,
    );
  });

  const externalNodes: ExternalGraphNode[] = [...clusterByFinalId.entries()]
    .map(([id, cluster]) => buildExternalNode(id, cluster))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const nodes: VisualCitationNode[] = [...workspaceNodes, ...externalNodes];
  const nodeIds = new Set(nodes.map((node) => node.id));
  const similarityEdges = computeSimilarityEdges(nodeIds, edges);

  return {
    nodes,
    edges,
    similarityEdges,
    ...(enrichment?.lastEnrichedAt
      ? { enrichedAt: enrichment.lastEnrichedAt }
      : {}),
    ...(enrichmentTruncated ? { enrichmentTruncated: true } : {}),
  };
}

const MAX_PAPER_NET_NODES = 42;
const MAX_PAPER_NET_SIMILARITY_NEIGHBORS = 5;
const MIN_PAPER_NET_SIMILARITY = 0.08;

function buildWorkspaceNode(
  source: SourceItem,
  hasNoscoIndex: boolean,
  openAlexId: string | undefined,
  fact: EnrichedWorkFact | undefined,
  inWorkspaceCitedByCount: number,
  inWorkspaceRefCount: number,
): WorkspaceGraphNode {
  return {
    kind: 'workspace',
    id: source.id,
    sourceId: source.id,
    citekey: source.citekey,
    title: source.title,
    authors: source.authors,
    year: source.year,
    venue: source.venue,
    doi: source.doi,
    arxivId: source.arxivId,
    pmid: source.pmid,
    pmcid: source.pmcid,
    isbn: source.isbn,
    type: source.type,
    collectionIds: source.collectionIds,
    hasPdf: source.attachments.some((file) => file.kind === 'pdf'),
    hasNoscoIndex,
    inWorkspaceCitedByCount,
    inWorkspaceRefCount,
    ...(openAlexId ? { openAlexId } : {}),
    ...(fact?.citedByCount !== undefined
      ? { globalCitedByCount: fact.citedByCount }
      : {}),
  };
}

/**
 * Builds a standalone Connected-Papers-style citation net centered on a single
 * workspace paper. Combines local Nosco citations (when available) with cached
 * OpenAlex prior, derivative, co-cited, and bibliographically-coupled works.
 */
export function buildPaperCitationGraph(
  centerSourceId: string,
  sources: SourceItem[],
  indicesBySourceId: Record<string, SemanticPdfIndex>,
  enrichment?: CitationEnrichmentCache | null,
): PaperCitationGraph | null {
  const centerSource = sources.find((s) => s.id === centerSourceId);
  if (!centerSource) return null;

  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const sourceOpenAlexIds = resolvedWorkspaceOpenAlexIds(sources, enrichment);
  const lookup = buildSourceLookup(sources, sourceOpenAlexIds);
  const workspaceIdByOpenAlex = new Map<string, string>();
  for (const [sourceId, oaId] of sourceOpenAlexIds) {
    if (!workspaceIdByOpenAlex.has(oaId)) {
      workspaceIdByOpenAlex.set(oaId, sourceId);
    }
  }

  const centerOaId = sourceOpenAlexIds.get(centerSource.id);
  const centerFact = centerOaId ? enrichment?.works[centerOaId] : undefined;
  const paperNet = centerOaId ? enrichment?.paperNets?.[centerOaId] : undefined;

  const hasNoscoBySource = new Map<string, boolean>();
  for (const source of sources) {
    hasNoscoBySource.set(
      source.id,
      indicesBySourceId[source.id]?.engine === 'nosco',
    );
  }

  const edgeAcc = createEdgeAccumulator();

  const works: ExternalWork[] = [];
  const pendingLocalEdges: Array<{
    fromWorkspaceId: string;
    cluster: ExternalWork;
    mentions: number;
  }> = [];
  const pendingOpenAlexEdges: Array<{
    from:
      | { kind: 'workspace'; id: string }
      | { kind: 'cluster'; cluster: ExternalWork };
    to:
      | { kind: 'workspace'; id: string }
      | { kind: 'cluster'; cluster: ExternalWork };
  }> = [];

  const candidateWorkspaceIds = new Set<string>([centerSource.id]);
  const centerPriorIds = new Set<string>();
  const centerDerivativeIds = new Set<string>();
  const centerMentionCounts = new Map<string, number>();

  // Local Nosco references from the center paper.
  const centerIndex = indicesBySourceId[centerSource.id];
  if (centerIndex?.engine === 'nosco') {
    const doc = centerIndex.document;
    const refs = doc.references ?? [];
    if (refs.length) {
      const mentionsByBib = countCalloutMentions(doc);
      for (const bib of refs) {
        const payload = bibItemToImportPayload(bib);
        const mentions = mentionsByBib.get(bib) ?? 0;
        const matched = matchCandidateToWorkspaceSource(
          payload,
          undefined,
          lookup,
        );
        if (matched) {
          if (matched.id !== centerSource.id) {
            candidateWorkspaceIds.add(matched.id);
            centerPriorIds.add(matched.id);
            centerMentionCounts.set(
              matched.id,
              (centerMentionCounts.get(matched.id) ?? 0) + mentions,
            );
            edgeAcc.add(centerSource.id, matched.id, 'local', mentions);
          }
          continue;
        }
        const bibKey = canonicalIdFromFields(
          payload,
          extractStrongIds(payload),
        );
        const resolvedOa = normalizeOpenAlexId(
          enrichment?.bibResolutions[bibKey]?.openAlexId,
        );
        const cluster = externalWork(
          payload,
          resolvedOa ? enrichment?.works[resolvedOa] : undefined,
        );
        works.push(cluster);
        cluster.citedByWorkspaceIds.add(centerSource.id);
        pendingLocalEdges.push({
          fromWorkspaceId: centerSource.id,
          cluster,
          mentions,
        });
      }
    }
  }

  // Local Nosco workspace sources that cite the center paper (or share refs).
  for (const source of sources) {
    if (source.id === centerSource.id) continue;
    const index = indicesBySourceId[source.id];
    if (index?.engine !== 'nosco') continue;
    const doc = index.document;
    const refs = doc.references ?? [];
    if (!refs.length) continue;
    let mentionsByBib: Map<NoscoBibItem, number> | undefined;
    for (const bib of refs) {
      const payload = bibItemToImportPayload(bib);
      const matched = matchCandidateToWorkspaceSource(
        payload,
        undefined,
        lookup,
      );
      if (matched?.id === centerSource.id) {
        mentionsByBib ??= countCalloutMentions(doc);
        candidateWorkspaceIds.add(source.id);
        centerDerivativeIds.add(source.id);
        edgeAcc.add(
          source.id,
          centerSource.id,
          'local',
          mentionsByBib.get(bib) ?? 0,
        );
      }
    }
  }

  // OpenAlex candidate ingestion for the center paper.
  const openAlexRelatedSet = new Set<string>();
  const coCitedByOpenAlex = new Map<string, number>();
  let totalObservedCiters = 0;

  if (enrichment && centerOaId) {
    const addOpenAlexCandidate = (
      oaId: string,
      relation: 'prior' | 'derivative' | 'related',
    ) => {
      if (oaId === centerOaId) return;
      const wsId = workspaceIdByOpenAlex.get(oaId);
      if (wsId) {
        if (wsId !== centerSource.id) {
          candidateWorkspaceIds.add(wsId);
          if (relation === 'prior') {
            centerPriorIds.add(wsId);
            edgeAcc.add(centerSource.id, wsId, 'openalex', 0);
          } else if (relation === 'derivative') {
            centerDerivativeIds.add(wsId);
            edgeAcc.add(wsId, centerSource.id, 'openalex', 0);
          }
        }
        return;
      }
      const fact = enrichment.works[oaId];
      if (!fact) return;
      const payload = workFactToImportPayload(fact);
      const matchedWs = matchCandidateToWorkspaceSource(payload, oaId, lookup);
      if (matchedWs) {
        if (matchedWs.id !== centerSource.id) {
          candidateWorkspaceIds.add(matchedWs.id);
          if (relation === 'prior') {
            centerPriorIds.add(matchedWs.id);
            edgeAcc.add(centerSource.id, matchedWs.id, 'openalex', 0);
          } else if (relation === 'derivative') {
            centerDerivativeIds.add(matchedWs.id);
            edgeAcc.add(matchedWs.id, centerSource.id, 'openalex', 0);
          }
        }
        return;
      }
      const cluster = externalWork(payload, fact);
      works.push(cluster);
      if (relation === 'prior') {
        cluster.citedByWorkspaceIds.add(centerSource.id);
        pendingOpenAlexEdges.push({
          from: { kind: 'workspace', id: centerSource.id },
          to: { kind: 'cluster', cluster },
        });
      } else if (relation === 'derivative') {
        cluster.citesWorkspaceIds.add(centerSource.id);
        pendingOpenAlexEdges.push({
          from: { kind: 'cluster', cluster },
          to: { kind: 'workspace', id: centerSource.id },
        });
      }
    };

    // Prior works from center's OpenAlex referenced_works.
    for (const rawRef of centerFact?.referencedWorkIds ?? []) {
      const refOa = normalizeOpenAlexId(rawRef);
      if (refOa) addOpenAlexCandidate(refOa, 'prior');
    }

    // Derivative works from paperNet (or fallback to any cached discovery citing center).
    const citingOaIds = new Set<string>();
    for (const rawId of paperNet?.citingIds ?? []) {
      const oaId = normalizeOpenAlexId(rawId);
      if (oaId && oaId !== centerOaId) citingOaIds.add(oaId);
    }
    if (!paperNet) {
      for (const record of Object.values(enrichment.discoveries)) {
        for (const rawId of record.candidateIds) {
          const oaId = normalizeOpenAlexId(rawId);
          if (!oaId || oaId === centerOaId) continue;
          const fact = enrichment.works[oaId];
          if (
            fact?.referencedWorkIds.some(
              (ref) => normalizeOpenAlexId(ref) === centerOaId,
            )
          ) {
            citingOaIds.add(oaId);
          }
        }
      }
    }
    // Also check other workspace sources whose OpenAlex refs cite center.
    for (const [sourceId, oaId] of sourceOpenAlexIds) {
      if (sourceId === centerSource.id) continue;
      const fact = enrichment.works[oaId];
      if (
        fact?.referencedWorkIds.some(
          (ref) => normalizeOpenAlexId(ref) === centerOaId,
        )
      ) {
        citingOaIds.add(oaId);
      }
    }

    totalObservedCiters = citingOaIds.size;
    for (const citerOaId of citingOaIds) {
      addOpenAlexCandidate(citerOaId, 'derivative');
      const fact = enrichment.works[citerOaId];
      if (!fact) continue;
      for (const rawRef of fact.referencedWorkIds) {
        const refOa = normalizeOpenAlexId(rawRef);
        if (!refOa || refOa === centerOaId) continue;
        coCitedByOpenAlex.set(refOa, (coCitedByOpenAlex.get(refOa) ?? 0) + 1);
      }
    }

    // Related / co-cited / bibliographically-coupled sibling works.
    for (const rawId of centerFact?.relatedWorkIds ?? []) {
      const oaId = normalizeOpenAlexId(rawId);
      if (oaId && oaId !== centerOaId) {
        openAlexRelatedSet.add(oaId);
        addOpenAlexCandidate(oaId, 'related');
      }
    }
    for (const rawId of paperNet?.relatedIds ?? []) {
      const oaId = normalizeOpenAlexId(rawId);
      if (oaId && oaId !== centerOaId) {
        addOpenAlexCandidate(oaId, 'related');
      }
    }

    // Include other workspace sources that share references with center.
    const centerRefSet = new Set(
      (centerFact?.referencedWorkIds ?? [])
        .map((id) => normalizeOpenAlexId(id))
        .filter((id): id is string => Boolean(id)),
    );
    if (centerRefSet.size) {
      for (const [sourceId, oaId] of sourceOpenAlexIds) {
        if (sourceId === centerSource.id) continue;
        const fact = enrichment.works[oaId];
        if (!fact) continue;
        let shared = 0;
        for (const rawRef of fact.referencedWorkIds) {
          const refOa = normalizeOpenAlexId(rawRef);
          if (refOa && centerRefSet.has(refOa)) shared++;
        }
        if (shared >= 2) candidateWorkspaceIds.add(sourceId);
      }
    }
  }

  // Cluster and reconcile all external candidate works.
  const { clusterToId, clusterByFinalId, matchedWorkspaceIds } =
    reconcileExternalClusters(works, lookup);
  for (const id of matchedWorkspaceIds) {
    if (id !== centerSource.id) candidateWorkspaceIds.add(id);
  }

  for (const entry of pendingLocalEdges) {
    const targetId = clusterToId.get(entry.cluster);
    if (!targetId || targetId === centerSource.id) continue;
    centerPriorIds.add(targetId);
    centerMentionCounts.set(
      targetId,
      (centerMentionCounts.get(targetId) ?? 0) + entry.mentions,
    );
    edgeAcc.add(entry.fromWorkspaceId, targetId, 'local', entry.mentions);
  }
  for (const entry of pendingOpenAlexEdges) {
    const fromId =
      entry.from.kind === 'workspace'
        ? entry.from.id
        : clusterToId.get(entry.from.cluster);
    const toId =
      entry.to.kind === 'workspace'
        ? entry.to.id
        : clusterToId.get(entry.to.cluster);
    if (!fromId || !toId || fromId === toId) continue;
    if (fromId === centerSource.id) centerPriorIds.add(toId);
    if (toId === centerSource.id) centerDerivativeIds.add(fromId);
    edgeAcc.add(fromId, toId, 'openalex', 0);
  }

  // Build full reference sets per candidate node (OpenAlex + direct local refs)
  // for authentic Connected-Papers bibliographic coupling & similarity.
  const openAlexIdForNode = (id: string): string | undefined => {
    const wsOa = sourceOpenAlexIds.get(id);
    if (wsOa) return wsOa;
    return clusterByFinalId.get(id)?.ids.openAlex;
  };
  const citedByCountForNode = (id: string): number | undefined => {
    const oaId = openAlexIdForNode(id);
    if (oaId && enrichment?.works[oaId]?.citedByCount !== undefined) {
      return enrichment.works[oaId].citedByCount;
    }
    return clusterByFinalId.get(id)?.globalCitedByCount;
  };

  const fullRefsByNode = new Map<string, Set<string>>();
  const collectFullRefs = (id: string): Set<string> => {
    let refs = fullRefsByNode.get(id);
    if (refs) return refs;
    refs = new Set<string>();
    const oaId = openAlexIdForNode(id);
    const fact = oaId ? enrichment?.works[oaId] : undefined;
    for (const rawRef of fact?.referencedWorkIds ?? []) {
      const norm = normalizeOpenAlexId(rawRef);
      if (norm) refs.add(`oa:${norm}`);
    }
    fullRefsByNode.set(id, refs);
    return refs;
  };

  // Seed direct local edges into reference sets too so offline Nosco works cluster.
  for (const edge of edgeAcc.values()) {
    const targetOa = openAlexIdForNode(edge.to);
    collectFullRefs(edge.from).add(
      targetOa ? `oa:${targetOa}` : `id:${edge.to}`,
    );
  }
  const centerFullRefs = collectFullRefs(centerSource.id);

  // Score every candidate node's similarity to the center paper.
  const allCandidateIds = new Set<string>();
  for (const wsId of candidateWorkspaceIds) {
    if (wsId !== centerSource.id) allCandidateIds.add(wsId);
  }
  for (const extId of clusterByFinalId.keys()) {
    allCandidateIds.add(extId);
  }

  const similarityById = new Map<string, number>([[centerSource.id, 1]]);
  interface ScoredCandidate {
    id: string;
    isWorkspace: boolean;
    relation: 'prior' | 'derivative' | 'both' | 'related';
    similarity: number;
    rankScore: number;
  }
  const scored: ScoredCandidate[] = [];

  for (const id of allCandidateIds) {
    const isPrior = centerPriorIds.has(id);
    const isDerivative = centerDerivativeIds.has(id);
    const relation: ScoredCandidate['relation'] =
      isPrior && isDerivative
        ? 'both'
        : isPrior
          ? 'prior'
          : isDerivative
            ? 'derivative'
            : 'related';

    const refs = collectFullRefs(id);
    let sharedRefs = 0;
    if (centerFullRefs.size && refs.size) {
      const [smaller, larger] =
        refs.size <= centerFullRefs.size
          ? [refs, centerFullRefs]
          : [centerFullRefs, refs];
      for (const ref of smaller) {
        if (larger.has(ref)) sharedRefs++;
      }
    }
    const bc =
      sharedRefs > 0
        ? sharedRefs /
          Math.sqrt(Math.max(1, refs.size) * Math.max(1, centerFullRefs.size))
        : 0;

    const oaId = openAlexIdForNode(id);
    const sharedCiters = oaId ? (coCitedByOpenAlex.get(oaId) ?? 0) : 0;
    const cc =
      sharedCiters > 0 && totalObservedCiters > 0
        ? Math.min(
            1,
            sharedCiters / Math.max(1, Math.sqrt(totalObservedCiters)),
          )
        : 0;

    const mentions = centerMentionCounts.get(id) ?? 0;
    const direct =
      relation === 'both'
        ? 0.52
        : relation === 'prior'
          ? 0.36 + Math.min(0.18, 0.06 * Math.log2(1 + mentions))
          : relation === 'derivative'
            ? 0.34
            : 0;
    const oaRelated = oaId && openAlexRelatedSet.has(oaId) ? 0.24 : 0;

    const rawSignal = direct + 0.65 * bc + 0.6 * cc + oaRelated;
    const similarity = Math.min(
      0.98,
      Math.max(0.06, 1 - Math.exp(-1.55 * rawSignal)),
    );
    const citedByCount = citedByCountForNode(id) ?? 0;
    const isWorkspace = sourceById.has(id);
    const rankScore =
      similarity +
      0.045 * Math.log10(1 + citedByCount) +
      (isWorkspace ? 0.12 : 0);

    similarityById.set(id, similarity);
    scored.push({ id, isWorkspace, relation, similarity, rankScore });
  }

  // Balanced Connected-Papers selection around the center paper.
  const compareCandidates = (a: ScoredCandidate, b: ScoredCandidate) =>
    b.rankScore - a.rankScore || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const admittedIds = new Set<string>([centerSource.id]);
  const maxNeighbors = MAX_PAPER_NET_NODES - 1;
  const admit = (list: ScoredCandidate[], quota: number) => {
    let added = 0;
    for (const item of list) {
      if (admittedIds.size - 1 >= maxNeighbors || added >= quota) break;
      if (admittedIds.has(item.id)) continue;
      admittedIds.add(item.id);
      added++;
    }
  };

  // Prioritize direct workspace links first, then balanced prior/derivative/related
  // (8 + 12 + 12 + 9 = 41 = MAX_PAPER_NET_NODES - 1 so no role can starve another).
  admit(
    scored
      .filter((c) => c.isWorkspace && c.relation !== 'related')
      .sort(compareCandidates),
    8,
  );
  admit(
    scored
      .filter((c) => c.relation === 'both' || c.relation === 'prior')
      .sort(compareCandidates),
    12,
  );
  admit(
    scored
      .filter((c) => c.relation === 'both' || c.relation === 'derivative')
      .sort(compareCandidates),
    12,
  );
  admit(
    scored.filter((c) => c.relation === 'related').sort(compareCandidates),
    9,
  );
  // Fill any remaining slots with the strongest remaining candidates overall.
  admit([...scored].sort(compareCandidates), maxNeighbors);

  // Add inter-node citation edges between all admitted nodes (local + OpenAlex).
  const admittedIdByOpenAlex = new Map<string, string>();
  for (const id of admittedIds) {
    const oaId = openAlexIdForNode(id);
    if (oaId && !admittedIdByOpenAlex.has(oaId)) {
      admittedIdByOpenAlex.set(oaId, id);
    }
  }

  if (enrichment) {
    for (const fromId of admittedIds) {
      const fromOa = openAlexIdForNode(fromId);
      if (!fromOa) continue;
      const fact = enrichment.works[fromOa];
      if (!fact) continue;
      for (const rawRef of fact.referencedWorkIds) {
        const refOa = normalizeOpenAlexId(rawRef);
        const toId = refOa ? admittedIdByOpenAlex.get(refOa) : undefined;
        if (toId && toId !== fromId) {
          edgeAcc.add(fromId, toId, 'openalex', 0);
        }
      }
    }
  }

  // Local Nosco edges between any two admitted workspace nodes.
  for (const fromId of admittedIds) {
    if (fromId === centerSource.id) continue;
    const index = indicesBySourceId[fromId];
    if (index?.engine !== 'nosco') continue;
    const doc = index.document;
    const refs = doc.references ?? [];
    if (!refs.length) continue;
    for (const bib of refs) {
      const payload = bibItemToImportPayload(bib);
      const matched = matchCandidateToWorkspaceSource(
        payload,
        undefined,
        lookup,
      );
      if (matched && matched.id !== fromId && admittedIds.has(matched.id)) {
        edgeAcc.add(fromId, matched.id, 'local', 0);
      }
    }
  }

  const edges = edgeAcc.toEdges(admittedIds);

  // Compute pairwise Connected-Papers similarity net among admitted nodes using
  // full reference sets (bibliographic coupling) + observed co-citation.
  const admittedList = [...admittedIds].sort();
  const admittedCiters = new Map<string, Set<string>>();
  for (const edge of edges) {
    let citers = admittedCiters.get(edge.to);
    if (!citers) {
      citers = new Set();
      admittedCiters.set(edge.to, citers);
    }
    citers.add(edge.from);
  }
  // Include the full citing pool from OpenAlex for co-citation between admitted nodes.
  if (enrichment && paperNet) {
    for (const rawCiterId of paperNet.citingIds) {
      const citerOa = normalizeOpenAlexId(rawCiterId);
      const fact = citerOa ? enrichment.works[citerOa] : undefined;
      if (!fact) continue;
      for (const rawRef of fact.referencedWorkIds) {
        const refOa = normalizeOpenAlexId(rawRef);
        const targetId = refOa ? admittedIdByOpenAlex.get(refOa) : undefined;
        if (!targetId) continue;
        let citers = admittedCiters.get(targetId);
        if (!citers) {
          citers = new Set();
          admittedCiters.set(targetId, citers);
        }
        citers.add(`oa:${citerOa}`);
      }
    }
  }

  const perNodeSim = new Map<
    string,
    Array<{ other: string; weight: number }>
  >();
  for (let i = 0; i < admittedList.length; i++) {
    const a = admittedList[i];
    const refsA = collectFullRefs(a);
    const citersA = admittedCiters.get(a);
    for (let j = i + 1; j < admittedList.length; j++) {
      const b = admittedList[j];
      const refsB = collectFullRefs(b);
      const citersB = admittedCiters.get(b);

      let sharedRefs = 0;
      if (refsA.size && refsB.size) {
        const [small, big] =
          refsA.size <= refsB.size ? [refsA, refsB] : [refsB, refsA];
        for (const r of small) {
          if (big.has(r)) sharedRefs++;
        }
      }
      const bc =
        sharedRefs > 0
          ? sharedRefs /
            Math.sqrt(Math.max(1, refsA.size) * Math.max(1, refsB.size))
          : 0;

      let sharedCiters = 0;
      if (citersA?.size && citersB?.size) {
        const [small, big] =
          citersA.size <= citersB.size
            ? [citersA, citersB]
            : [citersB, citersA];
        for (const c of small) {
          if (big.has(c)) sharedCiters++;
        }
      }
      const cc =
        sharedCiters > 0 && citersA && citersB
          ? sharedCiters /
            Math.sqrt(Math.max(1, citersA.size) * Math.max(1, citersB.size))
          : 0;

      let weight = Math.min(1, bc * 0.75 + cc * 0.75);
      // Center-to-neighbor pairs inherit a floor from similarityToCenter if related.
      if (a === centerSource.id || b === centerSource.id) {
        const other = a === centerSource.id ? b : a;
        const centerSim = similarityById.get(other) ?? 0;
        weight = Math.max(weight, centerSim * 0.5);
      }
      if (weight < MIN_PAPER_NET_SIMILARITY) continue;
      pushToMap(perNodeSim, a, { other: b, weight });
      pushToMap(perNodeSim, b, { other: a, weight });
    }
  }

  const keptSim = selectTopSimilarityEdges(perNodeSim, (id) =>
    id === centerSource.id
      ? Math.min(12, MAX_PAPER_NET_NODES)
      : MAX_PAPER_NET_SIMILARITY_NEIGHBORS,
  );

  // Ensure no admitted node floats completely disconnected from the net.
  const hasAnyLink = new Set<string>();
  for (const edge of edges) {
    hasAnyLink.add(edge.from);
    hasAnyLink.add(edge.to);
  }
  for (const sim of keptSim.values()) {
    hasAnyLink.add(sim.source);
    hasAnyLink.add(sim.target);
  }
  for (const id of admittedList) {
    if (id === centerSource.id || hasAnyLink.has(id)) continue;
    const [a, b] =
      centerSource.id < id ? [centerSource.id, id] : [id, centerSource.id];
    keptSim.set(`${a}\0${b}`, {
      source: a,
      target: b,
      weight: Math.max(
        MIN_PAPER_NET_SIMILARITY,
        similarityById.get(id) ?? 0.15,
      ),
    });
  }

  const similarityEdges = sortSimilarityEdges(keptSim.values());
  const { citedByCount: workspaceCitedByCount, refCount: workspaceRefCount } =
    computeWorkspaceCitationCounts(edges, new Set(sourceById.keys()));

  const workspaceNodes: WorkspaceGraphNode[] = [];
  const externalNodes: ExternalGraphNode[] = [];
  const similarityToCenter: Record<string, number> = {};

  for (const id of admittedList) {
    similarityToCenter[id] = Number((similarityById.get(id) ?? 0.1).toFixed(3));
    const source = sourceById.get(id);
    if (source) {
      const oaId = sourceOpenAlexIds.get(source.id);
      workspaceNodes.push(
        buildWorkspaceNode(
          source,
          Boolean(hasNoscoBySource.get(source.id)),
          oaId,
          oaId ? enrichment?.works[oaId] : undefined,
          workspaceCitedByCount.get(source.id) ?? 0,
          workspaceRefCount.get(source.id) ?? 0,
        ),
      );
      continue;
    }
    const cluster = clusterByFinalId.get(id);
    if (!cluster) continue;
    const isPrior = centerPriorIds.has(id);
    const isDerivative = centerDerivativeIds.has(id);
    const role: ExternalPaperRole =
      isPrior && isDerivative
        ? 'both'
        : isPrior
          ? 'prior'
          : isDerivative
            ? 'derivative'
            : 'related';
    externalNodes.push(buildExternalNode(id, cluster, role));
  }

  return {
    centerNodeId: centerSource.id,
    nodes: [...workspaceNodes, ...externalNodes],
    edges,
    similarityEdges,
    similarityToCenter,
    netBuilt: Boolean(paperNet),
    ...(paperNet?.fetchedAt ? { enrichedAt: paperNet.fetchedAt } : {}),
    ...(paperNet?.truncated ? { enrichmentTruncated: true } : {}),
  };
}

/**
 * Lazily resolves exact in-PDF citation contexts (including paragraph bboxes)
 * from one Nosco-indexed citing source to a target workspace or external node.
 */
export function collectVisualCitationContexts(
  fromSource: SourceItem,
  fromIndex: SemanticPdfIndex | null | undefined,
  targetNode: VisualCitationNode,
  enrichment?: CitationEnrichmentCache | null,
): VisualCitationContext[] {
  if (fromIndex?.engine !== 'nosco') return [];
  const doc = fromIndex.document;
  const refs = doc.references ?? [];
  if (!refs.length) return [];

  const targetAliases = new Set(
    targetNode.kind === 'external'
      ? targetNode.aliases
      : canonicalAliases(targetNode, targetNode.openAlexId),
  );
  const targetIds = extractStrongIds(targetNode, targetNode.openAlexId);
  const matchingBibs = new Set<NoscoBibItem>();

  for (const bib of refs) {
    const payload = bibItemToImportPayload(bib);
    const bibIds = extractStrongIds(payload);
    if (hasConflictingStrongIds(bibIds, targetIds)) continue;
    const bibKey = canonicalIdFromFields(payload, bibIds);
    if (
      targetNode.kind === 'external' &&
      targetNode.bibKeys?.includes(bibKey)
    ) {
      matchingBibs.add(bib);
      continue;
    }
    const bibAliases = canonicalAliases(payload);
    const resolvedOaId = enrichment
      ? normalizeOpenAlexId(
          enrichment.bibResolutions[canonicalIdFromFields(payload, bibIds)]
            ?.openAlexId,
        )
      : undefined;
    if (resolvedOaId) {
      bibAliases.push(`openalex:${resolvedOaId}`);
      const fact = enrichment?.works[resolvedOaId];
      if (fact) {
        for (const alias of canonicalAliases(
          workFactToImportPayload(fact),
          resolvedOaId,
        )) {
          bibAliases.push(alias);
        }
      }
    }

    const exactHit = bibAliases.some((alias) => {
      if (!targetAliases.has(alias)) return false;
      if (alias.startsWith('isbn:')) {
        return isBookCompatibleIsbnMatch(payload, targetNode);
      }
      return true;
    });
    if (exactHit) {
      matchingBibs.add(bib);
      continue;
    }

    if (
      hasUsableTitle(payload.title) &&
      hasUsableTitle(targetNode.title) &&
      firstAuthorMatches(payload.authors, targetNode.authors) &&
      yearsCompatible(payload.year, targetNode.year) &&
      titleSimilarity(payload.title, targetNode.title) >= 0.86
    ) {
      matchingBibs.add(bib);
    }
  }

  if (!matchingBibs.size) return [];
  const resolve = createDocumentBibResolver(doc, { confirmedOnly: true });
  const contexts: VisualCitationContext[] = [];
  for (const { paragraph, section } of paragraphs(rootSections(doc))) {
    for (const callout of paragraph.callouts ?? []) {
      if (callout.kind !== 'Bibr') continue;
      if (resolve(callout).some((bib) => matchingBibs.has(bib))) {
        contexts.push({
          fromSourceId: fromSource.id,
          section,
          page: paragraph.bboxes?.[0]?.page,
          paragraphText: paragraph.text ?? '',
          calloutText: callout.text ?? '',
          ...(paragraph.bboxes?.length ? { bboxes: paragraph.bboxes } : {}),
        });
      }
    }
  }
  return contexts;
}
