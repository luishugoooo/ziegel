import {
  createDocumentBibResolver,
  isBookCompatibleIsbnMatch,
  type NoscoBBox,
  type NoscoBibItem,
  noscoBibItemToSourceFields,
  paragraphs,
  rootSections,
  type SemanticPdfIndex,
  sourceIdentifiers,
} from './nosco.js';
import {
  firstAuthorKey,
  firstAuthorMatches,
  isCorruptedOrPlaceholderTitle,
  normalizeTitle,
  titleSimilarity,
} from './title-matching.js';
import type { SourceAuthor, SourceItem, SourceType } from './types.js';

export type CitationOrigin = 'local' | 'openalex';
export type ExternalPaperRole = 'prior' | 'derivative' | 'both';

export interface GraphImportPayload {
  title: string;
  authors?: SourceAuthor[];
  year?: string;
  venue?: string;
  type?: SourceType;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  abstract?: string;
  url?: string;
  pdfUrl?: string;
  openAlexId?: string;
}

export interface ProjectGraphNode {
  kind: 'project';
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
  inProjectCitedByCount: number;
  inProjectRefCount: number;
  openAlexId?: string;
  globalCitedByCount?: number;
}

export interface ExternalGraphNode {
  kind: 'external';
  id: string;
  title: string;
  authors: SourceAuthor[];
  year?: string;
  venue?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  isbn?: string;
  url?: string;
  openAlexId?: string;
  oaPdfUrl?: string;
  role: ExternalPaperRole;
  citedByProjectIds: string[];
  citesProjectIds: string[];
  globalCitedByCount?: number;
  importPayload: GraphImportPayload;
  aliases: string[];
}

export type VisualCitationNode = ProjectGraphNode | ExternalGraphNode;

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

export interface EnrichedWorkFact {
  openAlexId: string;
  title: string;
  authors: SourceAuthor[];
  year?: string;
  venue?: string;
  type?: SourceType;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  pmcid?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  url?: string;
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
  sourceAliases: Record<string, string>;
  lastEnrichedAt?: string;
}

export function createEmptyEnrichmentCache(): CitationEnrichmentCache {
  return {
    version: 1,
    works: {},
    sourceResolutions: {},
    bibResolutions: {},
    discoveries: {},
    sourceAliases: {},
  };
}

export function normalizeOpenAlexId(value?: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const match =
    /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)$/i.exec(
      trimmed,
    );
  return match ? match[1].toUpperCase() : undefined;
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

interface StrongIds {
  DOI?: string;
  arXiv?: string;
  PMID?: string;
  PMCID?: string;
  ISBN?: string;
  openAlex?: string;
}

function extractStrongIds(
  item: Partial<SourceItem>,
  openAlexId?: string,
): StrongIds {
  const base = sourceIdentifiers(item);
  return {
    ...base,
    openAlex: normalizeOpenAlexId(openAlexId),
  };
}

function hasConflictingStrongIds(left: StrongIds, right: StrongIds): boolean {
  for (const key of ['DOI', 'arXiv', 'PMID', 'PMCID', 'openAlex'] as const) {
    if (left[key] && right[key] && left[key] !== right[key]) return true;
  }
  return false;
}

function canonicalAliases(
  item: Partial<SourceItem>,
  openAlexId?: string,
): string[] {
  const ids = extractStrongIds(item, openAlexId);
  const aliases: string[] = [];
  if (ids.DOI) aliases.push(`doi:${ids.DOI}`);
  if (ids.arXiv) aliases.push(`arxiv:${ids.arXiv}`);
  if (ids.PMID) aliases.push(`pmid:${ids.PMID}`);
  if (ids.PMCID) aliases.push(`pmcid:${ids.PMCID}`);
  if (ids.openAlex) aliases.push(`openalex:${ids.openAlex}`);
  if (ids.ISBN && (!item.type || item.type === 'book')) {
    aliases.push(`isbn:${ids.ISBN}`);
  }
  return aliases;
}

function hasUsableTitle(title?: string): boolean {
  const trimmed = title?.trim();
  if (!trimmed || trimmed.length < 4) return false;
  return !isCorruptedOrPlaceholderTitle(trimmed);
}

function yearsCompatible(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const na = Number(a);
  const nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) && Math.abs(na - nb) <= 1;
}

function pushToMap<T>(map: Map<string, T[]>, key: string | undefined, item: T) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

interface SourceLookup {
  byDoi: Map<string, SourceItem[]>;
  byArxiv: Map<string, SourceItem[]>;
  byPmid: Map<string, SourceItem[]>;
  byPmcid: Map<string, SourceItem[]>;
  byIsbn: Map<string, SourceItem[]>;
  byOpenAlex: Map<string, SourceItem[]>;
  byFirstAuthor: Map<string, SourceItem[]>;
  idsBySource: Map<string, StrongIds>;
}

function buildSourceLookup(
  sources: SourceItem[],
  sourceOpenAlexIds: Map<string, string>,
): SourceLookup {
  const byDoi = new Map<string, SourceItem[]>();
  const byArxiv = new Map<string, SourceItem[]>();
  const byPmid = new Map<string, SourceItem[]>();
  const byPmcid = new Map<string, SourceItem[]>();
  const byIsbn = new Map<string, SourceItem[]>();
  const byOpenAlex = new Map<string, SourceItem[]>();
  const byFirstAuthor = new Map<string, SourceItem[]>();
  const idsBySource = new Map<string, StrongIds>();
  for (const source of sources) {
    const ids = extractStrongIds(source, sourceOpenAlexIds.get(source.id));
    idsBySource.set(source.id, ids);
    pushToMap(byDoi, ids.DOI, source);
    pushToMap(byArxiv, ids.arXiv, source);
    pushToMap(byPmid, ids.PMID, source);
    pushToMap(byPmcid, ids.PMCID, source);
    pushToMap(byIsbn, ids.ISBN, source);
    pushToMap(byOpenAlex, ids.openAlex, source);
    pushToMap(byFirstAuthor, firstAuthorKey(source.authors), source);
  }
  return {
    byDoi,
    byArxiv,
    byPmid,
    byPmcid,
    byIsbn,
    byOpenAlex,
    byFirstAuthor,
    idsBySource,
  };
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

function matchCandidateToProjectSource(
  candidate: Partial<SourceItem>,
  openAlexId: string | undefined,
  lookup: SourceLookup,
): SourceItem | undefined {
  const ids = extractStrongIds(candidate, openAlexId);
  const exact =
    (ids.openAlex
      ? pickBestSourceCandidate(candidate, lookup.byOpenAlex.get(ids.openAlex))
      : undefined) ??
    (ids.DOI
      ? pickBestSourceCandidate(candidate, lookup.byDoi.get(ids.DOI))
      : undefined) ??
    (ids.arXiv
      ? pickBestSourceCandidate(candidate, lookup.byArxiv.get(ids.arXiv))
      : undefined) ??
    (ids.PMID
      ? pickBestSourceCandidate(candidate, lookup.byPmid.get(ids.PMID))
      : undefined) ??
    (ids.PMCID
      ? pickBestSourceCandidate(candidate, lookup.byPmcid.get(ids.PMCID))
      : undefined) ??
    (ids.ISBN
      ? pickBestSourceCandidate(
          candidate,
          lookup.byIsbn
            .get(ids.ISBN)
            ?.filter((src) => isBookCompatibleIsbnMatch(candidate, src)),
        )
      : undefined);
  if (exact) return exact;

  if (!hasUsableTitle(candidate.title)) return undefined;
  const author = firstAuthorKey(candidate.authors);
  if (!author) return undefined;
  const pool = lookup.byFirstAuthor.get(author);
  if (!pool?.length) return undefined;

  let best: SourceItem | undefined;
  let bestSim = 0;
  let matchCount = 0;
  for (const source of pool) {
    const srcIds = lookup.idsBySource.get(source.id);
    if (srcIds && hasConflictingStrongIds(ids, srcIds)) continue;
    if (!firstAuthorMatches(candidate.authors, source.authors)) continue;
    if (!yearsCompatible(candidate.year, source.year)) continue;
    const sim = titleSimilarity(candidate.title ?? '', source.title);
    if (sim < 0.86) continue;
    matchCount++;
    if (sim > bestSim) {
      bestSim = sim;
      best = source;
    }
  }
  return matchCount === 1 ? best : undefined;
}

interface ExternalCluster {
  fields: GraphImportPayload;
  ids: StrongIds;
  aliases: Set<string>;
  citedByProjectIds: Set<string>;
  citesProjectIds: Set<string>;
  globalCitedByCount?: number;
  oaPdfUrl?: string;
}

function mergePayloadFields(
  target: GraphImportPayload,
  incoming: GraphImportPayload,
  preferIncoming = false,
) {
  const pick = <K extends keyof GraphImportPayload>(key: K) => {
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

function bibItemToImportPayload(bib: NoscoBibItem): GraphImportPayload {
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

function workFactToImportPayload(fact: EnrichedWorkFact): GraphImportPayload {
  return {
    title: fact.title,
    authors: fact.authors.length ? fact.authors : undefined,
    year: fact.year,
    venue: fact.venue,
    type: fact.type,
    doi: fact.doi,
    arxivId: fact.arxivId,
    pmid: fact.pmid,
    pmcid: fact.pmcid,
    volume: fact.volume,
    issue: fact.issue,
    pages: fact.pages,
    publisher: fact.publisher,
    url: fact.url,
    pdfUrl: fact.oaPdfUrl,
    openAlexId: fact.openAlexId,
  };
}

function canonicalIdFromFields(
  fields: GraphImportPayload,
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

function resolvedProjectOpenAlexIds(
  sources: SourceItem[],
  cache?: CitationEnrichmentCache | null,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!cache) return map;
  for (const source of sources) {
    const alias = normalizeOpenAlexId(cache.sourceAliases[source.id]);
    if (alias) {
      map.set(source.id, alias);
      continue;
    }
    const res = cache.sourceResolutions[source.id];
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

class ExternalClusterIndex {
  readonly clusters: ExternalCluster[] = [];
  private readonly byAlias = new Map<string, ExternalCluster[]>();
  private readonly byFirstAuthor = new Map<string, ExternalCluster[]>();

  reindex(cluster: ExternalCluster) {
    this.indexCluster(cluster);
  }

  private indexCluster(cluster: ExternalCluster) {
    for (const alias of cluster.aliases) {
      const bucket = this.byAlias.get(alias);
      if (!bucket) this.byAlias.set(alias, [cluster]);
      else if (!bucket.includes(cluster)) bucket.push(cluster);
    }
    const author = firstAuthorKey(cluster.fields.authors);
    if (author) {
      const bucket = this.byFirstAuthor.get(author);
      if (!bucket) this.byFirstAuthor.set(author, [cluster]);
      else if (!bucket.includes(cluster)) bucket.push(cluster);
    }
  }

  find(
    payload: GraphImportPayload,
    openAlexId?: string,
  ): ExternalCluster | undefined {
    const ids = extractStrongIds(payload, openAlexId);
    const aliases = canonicalAliases(payload, openAlexId);
    for (const alias of aliases) {
      const bucket = this.byAlias.get(alias);
      if (!bucket?.length) continue;
      if (alias.startsWith('isbn:')) {
        const compatible = bucket.find(
          (c) =>
            !hasConflictingStrongIds(ids, c.ids) &&
            isBookCompatibleIsbnMatch(payload, c.fields),
        );
        if (compatible) return compatible;
        continue;
      }
      const exact = bucket.find((c) => !hasConflictingStrongIds(ids, c.ids));
      if (exact) return exact;
    }

    if (!hasUsableTitle(payload.title)) return undefined;
    const author = firstAuthorKey(payload.authors);
    if (!author) return undefined;
    const pool = this.byFirstAuthor.get(author);
    if (!pool?.length) return undefined;

    let best: ExternalCluster | undefined;
    let bestSim = 0;
    let matchCount = 0;
    for (const cluster of pool) {
      if (hasConflictingStrongIds(ids, cluster.ids)) continue;
      if (!hasUsableTitle(cluster.fields.title)) continue;
      if (!firstAuthorMatches(payload.authors, cluster.fields.authors))
        continue;
      if (!yearsCompatible(payload.year, cluster.fields.year)) continue;
      const sim = titleSimilarity(payload.title, cluster.fields.title);
      if (sim < 0.86) continue;
      matchCount++;
      if (sim > bestSim) {
        bestSim = sim;
        best = cluster;
      }
    }
    return matchCount === 1 ? best : undefined;
  }

  upsert(
    payload: GraphImportPayload,
    options?: {
      openAlexId?: string;
      preferIncoming?: boolean;
      citedByCount?: number;
      oaPdfUrl?: string;
    },
  ): ExternalCluster {
    const oaId = normalizeOpenAlexId(options?.openAlexId ?? payload.openAlexId);
    const existing = this.find(payload, oaId);
    if (existing) {
      mergePayloadFields(existing.fields, payload, options?.preferIncoming);
      const mergedOa = oaId ?? existing.ids.openAlex;
      const nextIds = extractStrongIds(existing.fields, mergedOa);
      existing.ids = {
        ...((nextIds.DOI ?? existing.ids.DOI)
          ? { DOI: nextIds.DOI ?? existing.ids.DOI }
          : {}),
        ...((nextIds.arXiv ?? existing.ids.arXiv)
          ? { arXiv: nextIds.arXiv ?? existing.ids.arXiv }
          : {}),
        ...((nextIds.PMID ?? existing.ids.PMID)
          ? { PMID: nextIds.PMID ?? existing.ids.PMID }
          : {}),
        ...((nextIds.PMCID ?? existing.ids.PMCID)
          ? { PMCID: nextIds.PMCID ?? existing.ids.PMCID }
          : {}),
        ...((nextIds.ISBN ?? existing.ids.ISBN)
          ? { ISBN: nextIds.ISBN ?? existing.ids.ISBN }
          : {}),
        ...(mergedOa ? { openAlex: mergedOa } : {}),
      };
      for (const alias of canonicalAliases(
        existing.fields,
        existing.ids.openAlex,
      )) {
        existing.aliases.add(alias);
      }
      if (options?.citedByCount !== undefined) {
        existing.globalCitedByCount = options.citedByCount;
      }
      if (options?.oaPdfUrl && !existing.oaPdfUrl) {
        existing.oaPdfUrl = options.oaPdfUrl;
        existing.fields.pdfUrl ??= options.oaPdfUrl;
      }
      this.indexCluster(existing);
      return existing;
    }
    const copy: GraphImportPayload = {
      ...payload,
      ...(oaId ? { openAlexId: oaId } : {}),
    };
    const ids = extractStrongIds(copy, oaId);
    const cluster: ExternalCluster = {
      fields: copy,
      ids,
      aliases: new Set(canonicalAliases(copy, oaId)),
      citedByProjectIds: new Set(),
      citesProjectIds: new Set(),
      globalCitedByCount: options?.citedByCount,
      oaPdfUrl: options?.oaPdfUrl ?? copy.pdfUrl,
    };
    this.clusters.push(cluster);
    this.indexCluster(cluster);
    return cluster;
  }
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
  const sourceOpenAlexIds = resolvedProjectOpenAlexIds(sources, enrichment);
  const lookup = buildSourceLookup(sources, sourceOpenAlexIds);
  const clusters = new ExternalClusterIndex();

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

  // Track cluster references per project source before canonical IDs are finalized.
  const pendingLocalExternalEdges: Array<{
    fromSourceId: string;
    cluster: ExternalCluster;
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
    const resolve = createDocumentBibResolver(doc);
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
      const matched = matchCandidateToProjectSource(payload, undefined, lookup);
      const mentions = mentionsByBib.get(bib) ?? 0;
      if (matched) {
        if (matched.id !== source.id) {
          addEdge(source.id, matched.id, 'local', mentions);
        }
        continue;
      }
      const cluster = clusters.upsert(payload);
      cluster.citedByProjectIds.add(source.id);
      pendingLocalExternalEdges.push({
        fromSourceId: source.id,
        cluster,
        mentions,
      });
    }
  }

  // Pass 2: Attach cached OpenAlex enrichments to existing local external clusters,
  // and reconcile any enriched cluster that now matches a project source.
  const clusterToProjectId = new Map<ExternalCluster, string>();
  if (enrichment) {
    for (const cluster of clusters.clusters) {
      const prelimId = clusterCanonicalId(cluster);
      const resolvedOaId =
        cluster.ids.openAlex ??
        normalizeOpenAlexId(enrichment.bibResolutions[prelimId]?.openAlexId);
      if (!resolvedOaId) continue;
      const fact = enrichment.works[resolvedOaId];
      if (!fact) continue;
      const payload = workFactToImportPayload(fact);
      mergePayloadFields(cluster.fields, payload, true);
      cluster.ids = {
        ...cluster.ids,
        ...extractStrongIds(cluster.fields, resolvedOaId),
        openAlex: resolvedOaId,
      };
      for (const alias of canonicalAliases(cluster.fields, resolvedOaId)) {
        cluster.aliases.add(alias);
      }
      if (fact.citedByCount !== undefined) {
        cluster.globalCitedByCount = fact.citedByCount;
      }
      if (fact.oaPdfUrl) {
        cluster.oaPdfUrl = fact.oaPdfUrl;
        cluster.fields.pdfUrl ??= fact.oaPdfUrl;
      }
      clusters.reindex(cluster);
      const matchedProject = matchCandidateToProjectSource(
        cluster.fields,
        resolvedOaId,
        lookup,
      );
      if (matchedProject) {
        clusterToProjectId.set(cluster, matchedProject.id);
      }
    }
  }

  // Track OpenAlex-derived edges referencing clusters before final ID assignment.
  const pendingOpenAlexEdges: Array<{
    from:
      | { kind: 'project'; id: string }
      | { kind: 'cluster'; cluster: ExternalCluster };
    to:
      | { kind: 'project'; id: string }
      | { kind: 'cluster'; cluster: ExternalCluster };
  }> = [];

  const projectIdByOpenAlex = new Map<string, string>();
  for (const [sourceId, oaId] of sourceOpenAlexIds) {
    if (!projectIdByOpenAlex.has(oaId)) projectIdByOpenAlex.set(oaId, sourceId);
  }

  let enrichmentTruncated = false;

  // Pass 3: OpenAlex project referenced_works (covers PDF-less sources & extra refs).
  if (enrichment) {
    for (const source of sortedSources) {
      const oaId = sourceOpenAlexIds.get(source.id);
      if (!oaId) continue;
      const fact = enrichment.works[oaId];
      if (!fact) continue;
      for (const rawRefId of fact.referencedWorkIds) {
        const refOaId = normalizeOpenAlexId(rawRefId);
        if (!refOaId) continue;
        const targetProjectId = projectIdByOpenAlex.get(refOaId);
        if (targetProjectId) {
          if (targetProjectId !== source.id) {
            addEdge(source.id, targetProjectId, 'openalex', 0);
          }
          continue;
        }
        const refFact = enrichment.works[refOaId];
        if (!refFact) continue;
        const refPayload = workFactToImportPayload(refFact);
        const matchedProject = matchCandidateToProjectSource(
          refPayload,
          refOaId,
          lookup,
        );
        if (matchedProject) {
          if (matchedProject.id !== source.id) {
            addEdge(source.id, matchedProject.id, 'openalex', 0);
          }
          continue;
        }
        const cluster = clusters.upsert(refPayload, {
          openAlexId: refOaId,
          preferIncoming: true,
          citedByCount: refFact.citedByCount,
          oaPdfUrl: refFact.oaPdfUrl,
        });
        cluster.citedByProjectIds.add(source.id);
        pendingOpenAlexEdges.push({
          from: { kind: 'project', id: source.id },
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
        if (!candOaId || projectIdByOpenAlex.has(candOaId)) continue;
        const fact = enrichment.works[candOaId];
        if (!fact) continue;
        // Skip if candidate actually matches a project source by DOI/fuzzy metadata.
        if (
          matchCandidateToProjectSource(
            workFactToImportPayload(fact),
            candOaId,
            lookup,
          )
        ) {
          continue;
        }
        let citedProjects = candidateOverlap.get(candOaId);
        for (const rawRef of fact.referencedWorkIds) {
          const refOa = normalizeOpenAlexId(rawRef);
          const projId = refOa ? projectIdByOpenAlex.get(refOa) : undefined;
          if (!projId) continue;
          if (!citedProjects) {
            citedProjects = new Set();
            candidateOverlap.set(candOaId, citedProjects);
          }
          citedProjects.add(projId);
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

    for (const [candOaId, citedProjectIds] of rankedDerivatives) {
      const fact = enrichment.works[candOaId];
      if (!fact) continue;
      const cluster = clusters.upsert(workFactToImportPayload(fact), {
        openAlexId: candOaId,
        preferIncoming: true,
        citedByCount: fact.citedByCount,
        oaPdfUrl: fact.oaPdfUrl,
      });
      for (const projId of citedProjectIds) {
        cluster.citesProjectIds.add(projId);
        pendingOpenAlexEdges.push({
          from: { kind: 'cluster', cluster },
          to: { kind: 'project', id: projId },
        });
      }
    }
  }

  // Coalesce external clusters that now match by strong ID or clean enriched
  // title/author/year (e.g. a local DOI-less bib item matching an enriched
  // arXiv/OpenAlex cluster), then assign final deterministic IDs.
  const coalescedIndex = new ExternalClusterIndex();
  const survivingByOriginal = new Map<ExternalCluster, ExternalCluster>();
  const orderedForCoalesce = [...clusters.clusters].sort((a, b) => {
    const scoreA = (a.ids.openAlex ? 2 : 0) + (a.ids.DOI ? 1 : 0);
    const scoreB = (b.ids.openAlex ? 2 : 0) + (b.ids.DOI ? 1 : 0);
    return scoreB - scoreA;
  });
  for (const cluster of orderedForCoalesce) {
    if (clusterToProjectId.has(cluster)) continue;
    const merged = coalescedIndex.upsert(cluster.fields, {
      openAlexId: cluster.ids.openAlex,
      preferIncoming: false,
      citedByCount: cluster.globalCitedByCount,
      oaPdfUrl: cluster.oaPdfUrl,
    });
    for (const alias of cluster.aliases) merged.aliases.add(alias);
    for (const pid of cluster.citedByProjectIds)
      merged.citedByProjectIds.add(pid);
    for (const pid of cluster.citesProjectIds) merged.citesProjectIds.add(pid);
    if (
      cluster.globalCitedByCount !== undefined &&
      merged.globalCitedByCount === undefined
    ) {
      merged.globalCitedByCount = cluster.globalCitedByCount;
    }
    if (cluster.oaPdfUrl && !merged.oaPdfUrl) {
      merged.oaPdfUrl = cluster.oaPdfUrl;
    }
    coalescedIndex.reindex(merged);
    survivingByOriginal.set(cluster, merged);
  }

  const clusterToId = new Map<ExternalCluster, string>();
  const clusterByFinalId = new Map<string, ExternalCluster>();
  for (const cluster of coalescedIndex.clusters) {
    const id = clusterCanonicalId(cluster);
    const merged = clusterByFinalId.get(id);
    if (merged) {
      mergePayloadFields(merged.fields, cluster.fields, false);
      for (const alias of cluster.aliases) merged.aliases.add(alias);
      for (const pid of cluster.citedByProjectIds)
        merged.citedByProjectIds.add(pid);
      for (const pid of cluster.citesProjectIds)
        merged.citesProjectIds.add(pid);
      if (
        cluster.globalCitedByCount !== undefined &&
        merged.globalCitedByCount === undefined
      ) {
        merged.globalCitedByCount = cluster.globalCitedByCount;
      }
      if (cluster.oaPdfUrl && !merged.oaPdfUrl) {
        merged.oaPdfUrl = cluster.oaPdfUrl;
      }
      clusterToId.set(cluster, id);
    } else {
      clusterByFinalId.set(id, cluster);
      clusterToId.set(cluster, id);
    }
  }
  for (const cluster of clusters.clusters) {
    const reconciledProjectId = clusterToProjectId.get(cluster);
    if (reconciledProjectId) {
      clusterToId.set(cluster, reconciledProjectId);
      continue;
    }
    const surviving = survivingByOriginal.get(cluster);
    const finalId = surviving ? clusterToId.get(surviving) : undefined;
    if (finalId) clusterToId.set(cluster, finalId);
  }

  // Finalize pending local & OpenAlex edges involving external nodes.
  for (const entry of pendingLocalExternalEdges) {
    const targetId = clusterToId.get(entry.cluster);
    if (targetId)
      addEdge(entry.fromSourceId, targetId, 'local', entry.mentions);
  }
  for (const entry of pendingOpenAlexEdges) {
    const fromId =
      entry.from.kind === 'project'
        ? entry.from.id
        : clusterToId.get(entry.from.cluster);
    const toId =
      entry.to.kind === 'project'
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

  // Compute distinct in-project citation counts for project nodes.
  const projectIds = new Set(sortedSources.map((s) => s.id));
  const projectCitedByCount = new Map<string, number>();
  const projectRefCount = new Map<string, number>();
  for (const edge of edges) {
    if (projectIds.has(edge.from)) {
      projectRefCount.set(edge.from, (projectRefCount.get(edge.from) ?? 0) + 1);
      if (projectIds.has(edge.to)) {
        projectCitedByCount.set(
          edge.to,
          (projectCitedByCount.get(edge.to) ?? 0) + 1,
        );
      }
    }
  }

  const projectNodes: ProjectGraphNode[] = sortedSources.map((source) => {
    const oaId = sourceOpenAlexIds.get(source.id);
    const fact = oaId ? enrichment?.works[oaId] : undefined;
    return {
      kind: 'project',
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
      hasPdf: source.attachment?.kind === 'pdf',
      hasNoscoIndex: Boolean(hasNoscoBySource.get(source.id)),
      inProjectCitedByCount: projectCitedByCount.get(source.id) ?? 0,
      inProjectRefCount: projectRefCount.get(source.id) ?? 0,
      ...(oaId ? { openAlexId: oaId } : {}),
      ...(fact?.citedByCount !== undefined
        ? { globalCitedByCount: fact.citedByCount }
        : {}),
    };
  });

  const externalNodes: ExternalGraphNode[] = [...clusterByFinalId.entries()]
    .map(([id, cluster]): ExternalGraphNode => {
      const citedBy = [...cluster.citedByProjectIds].sort();
      const cites = [...cluster.citesProjectIds].sort();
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
        citedByProjectIds: citedBy,
        citesProjectIds: cites,
        ...(cluster.globalCitedByCount !== undefined
          ? { globalCitedByCount: cluster.globalCitedByCount }
          : {}),
        importPayload: cluster.fields,
        aliases: [...cluster.aliases].sort(),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const nodes: VisualCitationNode[] = [...projectNodes, ...externalNodes];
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
 * from one Nosco-indexed citing source to a target project or external node.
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
  const resolve = createDocumentBibResolver(doc);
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
