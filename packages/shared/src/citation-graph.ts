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
export type ExternalPaperRole = 'prior' | 'derivative' | 'both';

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
  lastEnrichedAt?: string;
}

export function createEmptyEnrichmentCache(): CitationEnrichmentCache {
  return {
    version: 1,
    works: {},
    sourceResolutions: {},
    bibResolutions: {},
    discoveries: {},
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

  const kept = new Map<string, VisualSimilarityEdge>();
  for (const [id, list] of perNode) {
    list.sort((x, y) => y.weight - x.weight || (x.other < y.other ? -1 : 1));
    for (const { other, weight } of list.slice(
      0,
      MAX_SIMILARITY_NEIGHBORS_PER_NODE,
    )) {
      const [a, b] = orderedPair(id, other);
      const key = `${a}\0${b}`;
      const existing = kept.get(key);
      if (!existing || weight > existing.weight) {
        kept.set(key, { source: a, target: b, weight });
      }
    }
  }
  return [...kept.values()].sort(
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

  // Track raw edges keyed by `from -> to` so repeated mentions or overlapping
  // local+OpenAlex evidence stay deduplicated.
  interface EdgeAcc {
    from: string;
    to: string;
    origins: Set<CitationOrigin>;
    localMentionCount: number;
  }
  const edgeMap = new Map<string, EdgeAcc>();
  const addEdge = (
    from: string,
    to: string,
    origin: CitationOrigin,
    mentions = 0,
  ) => {
    if (from === to) return;
    const key = `${from}\0${to}`;
    let acc = edgeMap.get(key);
    if (!acc) {
      acc = { from, to, origins: new Set(), localMentionCount: 0 };
      edgeMap.set(key, acc);
    }
    acc.origins.add(origin);
    acc.localMentionCount += mentions;
  };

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

    // Count callouts per BibItem in a single pass per document.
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

    for (let refIndex = 0; refIndex < refs.length; refIndex++) {
      const bib = refs[refIndex];
      const payload = bibItemToImportPayload(bib);
      const matched = matchCandidateToWorkspaceSource(
        payload,
        undefined,
        lookup,
      );
      const mentions = mentionsByBib.get(bib) ?? 0;
      if (matched) {
        if (matched.id !== source.id) {
          addEdge(source.id, matched.id, 'local', mentions);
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
            addEdge(source.id, targetWorkspaceId, 'openalex', 0);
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
            addEdge(source.id, matchedWorkspace.id, 'openalex', 0);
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

  const { root, clusters } = clusterExternalWorks(works);
  const clusterToId = new Map<ExternalWork, string>();
  const clusterByFinalId = new Map<string, ExternalWork>();
  for (const cluster of clusters) {
    const workspaceSource = matchCandidateToWorkspaceSource(
      cluster.fields,
      cluster.ids.openAlex,
      lookup,
    );
    if (workspaceSource) {
      clusterToId.set(cluster, workspaceSource.id);
      continue;
    }
    const baseId = clusterCanonicalId(cluster);
    let id = baseId;
    for (let suffix = 2; clusterByFinalId.has(id); suffix++)
      id = `${baseId}:${suffix}`;
    clusterByFinalId.set(id, cluster);
    clusterToId.set(cluster, id);
  }
  for (const work of works) {
    const id = clusterToId.get(root(work));
    if (id) clusterToId.set(work, id);
  }

  // Finalize pending local & OpenAlex edges involving external nodes.
  for (const entry of pendingLocalExternalEdges) {
    const targetId = clusterToId.get(entry.cluster);
    if (targetId)
      addEdge(entry.fromSourceId, targetId, 'local', entry.mentions);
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
    if (fromId && toId) addEdge(fromId, toId, 'openalex', 0);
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
          addEdge(fromExtId, toExtId, 'openalex', 0);
        }
      }
    }
  }

  const edges: VisualCitationEdge[] = [...edgeMap.values()]
    .map((acc) => ({
      from: acc.from,
      to: acc.to,
      origins: [...acc.origins].sort() as CitationOrigin[],
      localMentionCount: acc.localMentionCount,
    }))
    .sort((a, b) =>
      a.from !== b.from ? (a.from < b.from ? -1 : 1) : a.to < b.to ? -1 : 1,
    );

  // Compute distinct in-workspace citation counts for workspace nodes.
  const workspaceIds = new Set(sortedSources.map((s) => s.id));
  const workspaceCitedByCount = new Map<string, number>();
  const workspaceRefCount = new Map<string, number>();
  for (const edge of edges) {
    if (workspaceIds.has(edge.from)) {
      workspaceRefCount.set(
        edge.from,
        (workspaceRefCount.get(edge.from) ?? 0) + 1,
      );
      if (workspaceIds.has(edge.to)) {
        workspaceCitedByCount.set(
          edge.to,
          (workspaceCitedByCount.get(edge.to) ?? 0) + 1,
        );
      }
    }
  }

  const workspaceNodes: WorkspaceGraphNode[] = sortedSources.map((source) => {
    const oaId = sourceOpenAlexIds.get(source.id);
    const fact = oaId ? enrichment?.works[oaId] : undefined;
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
      hasNoscoIndex: Boolean(hasNoscoBySource.get(source.id)),
      inWorkspaceCitedByCount: workspaceCitedByCount.get(source.id) ?? 0,
      inWorkspaceRefCount: workspaceRefCount.get(source.id) ?? 0,
      ...(oaId ? { openAlexId: oaId } : {}),
      ...(fact?.citedByCount !== undefined
        ? { globalCitedByCount: fact.citedByCount }
        : {}),
    };
  });

  const externalNodes: ExternalGraphNode[] = [...clusterByFinalId.entries()]
    .map(([id, cluster]): ExternalGraphNode => {
      const citedBy = [...cluster.citedByWorkspaceIds].sort();
      const cites = [...cluster.citesWorkspaceIds].sort();
      const role: ExternalPaperRole =
        citedBy.length && cites.length
          ? 'both'
          : cites.length
            ? 'derivative'
            : 'prior';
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
    })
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
