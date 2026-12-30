import type {
  PaperCitationGraph,
  VisualCitationEdge,
  VisualCitationGraph,
  VisualCitationNode,
  VisualSimilarityEdge,
} from '@ziegel/shared';
import { authorSortKey } from '@ziegel/shared';
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceRadial,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';

export type GraphSizeMode = 'local' | 'global';
export type GraphRoleFilter = 'all' | 'prior' | 'derivative';
export type PaperGraphRoleFilter = 'all' | 'prior' | 'derivative' | 'related';
export type PaperGraphSizeMode = 'citations' | 'similarity';
export type PaperNodeRelation =
  'center' | 'prior' | 'derivative' | 'both' | 'related';

export interface GraphFilterOptions {
  collectionId: string;
  roleFilter: GraphRoleFilter;
  pinnedNodeId?: string | null;
}

export interface LayoutNode {
  id: string;
  node: VisualCitationNode;
  x: number;
  y: number;
  radius: number;
  scopedDegree: number;
  shortLabel: string;
}

export interface GraphLayoutResult {
  nodes: LayoutNode[];
  nodeById: Map<string, LayoutNode>;
  edges: VisualCitationEdge[];
  similarityEdges: VisualSimilarityEdge[];
}

export interface PaperLayoutNode extends LayoutNode {
  isCenter: boolean;
  similarity: number;
  relation: PaperNodeRelation;
}

export interface PaperGraphLayoutResult {
  centerNodeId: string;
  nodes: PaperLayoutNode[];
  nodeById: Map<string, PaperLayoutNode>;
  edges: VisualCitationEdge[];
  similarityEdges: VisualSimilarityEdge[];
  yearRange: [number, number] | null;
}

export interface CameraTransform {
  x: number;
  y: number;
  scale: number;
}

const SURNAME_PARTICLES = new Set([
  'al',
  'da',
  'das',
  'de',
  'del',
  'della',
  'der',
  'di',
  'dos',
  'du',
  'el',
  'la',
  'le',
  'st',
  'van',
  'von',
]);

function extractDisplaySurname(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const parts = cleaned.split(' ');
  if (parts.length <= 1) return cleaned;
  // Preserve short particle surnames like "van Rossum" or "de Laroussilhe".
  const prev = parts[parts.length - 2].toLowerCase().replace(/\.$/, '');
  if (parts.length === 2 && SURNAME_PARTICLES.has(prev)) {
    return cleaned;
  }
  if (parts.length >= 3 && SURNAME_PARTICLES.has(prev)) {
    return `${parts[parts.length - 2]} ${parts[parts.length - 1]}`;
  }
  // If Nosco placed full given+middle+family name into `last` (e.g. "Markus N Rabe"),
  // keep the trailing surname token.
  if (
    parts.length >= 3 ||
    (parts.length === 2 && /^[A-Z]\.?$/.test(parts[0]))
  ) {
    return parts[parts.length - 1];
  }
  return cleaned;
}

export function formatShortLabel(node: VisualCitationNode): string {
  const first = node.authors[0];
  const rawSurname = authorSortKey(first);
  const surname = extractDisplaySurname(rawSurname);
  const lead = surname
    ? surname.length > 18
      ? `${surname.slice(0, 17)}…`
      : surname
    : node.title.slice(0, 18) + (node.title.length > 18 ? '…' : '');
  return node.year ? `${lead} ${node.year}` : lead;
}

// Keep the complete filtered graph available for search and citation traversal.
// Only the overview needs to fit on the canvas.
export function scopeGraph(
  graph: VisualCitationGraph,
  options: GraphFilterOptions,
) {
  const workspaces = new Set<string>();
  const external = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === 'external') external.add(node.id);
    else if (
      !options.collectionId ||
      node.collectionIds.includes(options.collectionId)
    ) {
      workspaces.add(node.id);
    }
  }

  const links = new Map<string, Set<string>>();
  const mentions = new Map<string, number>();
  const edges = graph.edges.filter((edge) => {
    const { from, to } = edge;
    if (workspaces.has(from) && workspaces.has(to)) return true;
    if (external.has(from) && external.has(to)) return true;
    const outgoing = workspaces.has(from);
    const workspace = outgoing ? from : to;
    const other = outgoing ? to : from;
    if (!workspaces.has(workspace) || !external.has(other)) {
      // An imported paper can still be selected in a collection it hasn't joined.
      return (
        (from === options.pinnedNodeId && workspaces.has(to)) ||
        (to === options.pinnedNodeId && workspaces.has(from))
      );
    }
    if (options.roleFilter === (outgoing ? 'derivative' : 'prior'))
      return false;
    let connected = links.get(other);
    if (!connected) {
      connected = new Set();
      links.set(other, connected);
    }
    connected.add(workspace);
    mentions.set(other, (mentions.get(other) ?? 0) + edge.localMentionCount);
    return true;
  });

  const nodes = graph.nodes.filter(
    ({ id }) =>
      workspaces.has(id) || links.has(id) || id === options.pinnedNodeId,
  );
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const scopedEdges = edges.filter(
    ({ from, to }) => nodeById.has(from) && nodeById.has(to),
  );
  const scopedDegreeById = new Map<string, number>();
  for (const [id, connected] of links) scopedDegreeById.set(id, connected.size);
  for (const { from, to } of scopedEdges) {
    for (const id of [from, to]) {
      if (workspaces.has(id))
        scopedDegreeById.set(id, (scopedDegreeById.get(id) ?? 0) + 1);
    }
  }

  const overviewIds = chooseOverview(workspaces, links, mentions);
  if (options.pinnedNodeId) overviewIds.add(options.pinnedNodeId);

  return {
    nodes,
    nodeById,
    edges: scopedEdges,
    similarityEdges: graph.similarityEdges,
    scopedDegreeById,
    overviewIds,
  };
}

function chooseOverview(
  workspaces: Set<string>,
  links: Map<string, Set<string>>,
  mentions: Map<string, number>,
) {
  // Shared works and repeated mentions in PDFs are useful starting points.
  // Take turns between sources so one long bibliography can't crowd out another.
  const ranked = Array.from(links, ([id, connected]) => ({
    id,
    connected,
    score:
      2 * Math.log2(connected.size) + Math.log2(1 + (mentions.get(id) ?? 0)),
  })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const bySource = new Map<string, string[]>();
  for (const { id, connected } of ranked) {
    for (const source of connected) {
      const papers = bySource.get(source);
      if (papers) papers.push(id);
      else bySource.set(source, [id]);
    }
  }
  const overviewIds = new Set(workspaces);
  const budget = Math.max(
    bySource.size,
    Math.ceil(12 * Math.sqrt(bySource.size)),
  );
  for (
    let round = 0;
    bySource.size && overviewIds.size < workspaces.size + budget;
    round++
  ) {
    for (const [source, papers] of bySource) {
      overviewIds.add(papers[round]);
      if (round + 1 === papers.length) bySource.delete(source);
      if (overviewIds.size >= workspaces.size + budget) break;
    }
  }
  return overviewIds;
}

function nodeRadius(
  node: VisualCitationNode,
  scopedDegree: number,
  sizeMode: GraphSizeMode,
): number {
  const base = node.kind === 'workspace' ? 9 : 7.5;
  if (sizeMode === 'global' && node.globalCitedByCount !== undefined) {
    return Math.min(24, base + Math.log10(node.globalCitedByCount + 1) * 3.8);
  }
  return Math.min(22, base + Math.log2(1 + scopedDegree) * 2.2);
}

interface SimNode extends SimulationNodeDatum {
  id: string;
  radius: number;
  x: number;
  y: number;
}

interface SimLink<N extends SimNode = SimNode> extends SimulationLinkDatum<N> {
  source: string | N;
  target: string | N;
  strength: number;
  distance: number;
}

function buildNeighborMap(
  edges: readonly VisualCitationEdge[],
  similarityEdges: readonly VisualSimilarityEdge[],
): Map<string, string[]> {
  const neighbors = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    const list = neighbors.get(a);
    if (list) list.push(b);
    else neighbors.set(a, [b]);
  };
  for (const sim of similarityEdges) {
    add(sim.source, sim.target);
    add(sim.target, sim.source);
  }
  for (const edge of edges) {
    add(edge.from, edge.to);
    add(edge.to, edge.from);
  }
  return neighbors;
}

function seedNearNeighbors(
  id: string,
  neighbors: ReadonlyMap<string, string[]>,
  previousPositions: ReadonlyMap<string, { x: number; y: number }> | undefined,
  jitterAngle: number,
  jitterDistance: number,
): { x: number; y: number } | undefined {
  if (!previousPositions?.size) return undefined;
  let sumX = 0;
  let sumY = 0;
  let count = 0;
  for (const other of neighbors.get(id) ?? []) {
    const otherPos = previousPositions.get(other);
    if (otherPos) {
      sumX += otherPos.x;
      sumY += otherPos.y;
      count++;
    }
  }
  if (!count) return undefined;
  return {
    x: sumX / count + Math.cos(jitterAngle) * jitterDistance,
    y: sumY / count + Math.sin(jitterAngle) * jitterDistance,
  };
}

function buildForceLinks<N extends SimNode>(
  edges: readonly VisualCitationEdge[],
  similarityEdges: readonly VisualSimilarityEdge[],
  config: {
    simStrengthBase: number;
    simStrengthScale: number;
    simDistanceBase: number;
    simDistanceScale: number;
    edgeBoostStrength: number;
    edgeMaxStrength: number;
    edgeMinDistance: number;
    edgeDistanceDelta: number;
    edgeOnlyStrength: number;
    edgeOnlyDistance: number;
  },
): SimLink<N>[] {
  const orderedPair = (left: string, right: string): [string, string] =>
    left < right ? [left, right] : [right, left];
  const linkMap = new Map<string, SimLink<N>>();
  for (const sim of similarityEdges) {
    const [a, b] = orderedPair(sim.source, sim.target);
    linkMap.set(`${a}\0${b}`, {
      source: a,
      target: b,
      strength: config.simStrengthBase + sim.weight * config.simStrengthScale,
      distance: config.simDistanceBase - sim.weight * config.simDistanceScale,
    });
  }
  for (const edge of edges) {
    const [a, b] = orderedPair(edge.from, edge.to);
    const key = `${a}\0${b}`;
    const existing = linkMap.get(key);
    if (existing) {
      existing.strength = Math.min(
        config.edgeMaxStrength,
        existing.strength + config.edgeBoostStrength,
      );
      existing.distance = Math.max(
        config.edgeMinDistance,
        existing.distance - config.edgeDistanceDelta,
      );
    } else {
      linkMap.set(key, {
        source: a,
        target: b,
        strength: config.edgeOnlyStrength,
        distance: config.edgeOnlyDistance,
      });
    }
  }
  return [...linkMap.values()];
}

export function computeGraphLayout(
  scope: ReturnType<typeof scopeGraph>,
  selectedId: string | null,
  sizeMode: GraphSizeMode,
  previousPositions?: ReadonlyMap<string, { x: number; y: number }>,
): GraphLayoutResult {
  const { scopedDegreeById, overviewIds } = scope;
  const visible = (id: string) => overviewIds.has(id) || id === selectedId;
  const nodes = scope.nodes.filter(({ id }) => visible(id));
  const edges = scope.edges.filter(
    ({ from, to }) => visible(from) && visible(to),
  );
  const similarityEdges = scope.similarityEdges.filter(
    ({ source, target }) => visible(source) && visible(target),
  );
  if (!nodes.length) {
    return { nodes: [], nodeById: new Map(), edges: [], similarityEdges: [] };
  }

  const neighbors = buildNeighborMap(edges, similarityEdges);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  let preservedCount = 0;
  const simNodes: SimNode[] = nodes.map((node, index) => {
    const degree = scopedDegreeById.get(node.id) ?? 0;
    const radius = nodeRadius(node, degree, sizeMode);
    let pos = previousPositions?.get(node.id);
    if (pos) {
      preservedCount++;
      return { id: node.id, radius, x: pos.x, y: pos.y, fx: pos.x, fy: pos.y };
    }
    pos = seedNearNeighbors(
      node.id,
      neighbors,
      previousPositions,
      index * goldenAngle,
      28,
    );
    if (!pos) {
      const r = 24 + Math.sqrt(index + 1) * 34;
      const theta = index * goldenAngle;
      pos = { x: Math.cos(theta) * r, y: Math.sin(theta) * r };
    }
    return { id: node.id, radius, x: pos.x, y: pos.y };
  });

  if (preservedCount < simNodes.length) {
    const ticks = preservedCount >= simNodes.length * 0.5 ? 45 : 130;
    settleNewNodes(simNodes, edges, similarityEdges, ticks);
  }

  const layoutNodes: LayoutNode[] = nodes.map((node, index) => ({
    id: node.id,
    node,
    x: Number.isFinite(simNodes[index].x) ? simNodes[index].x : 0,
    y: Number.isFinite(simNodes[index].y) ? simNodes[index].y : 0,
    radius: simNodes[index].radius,
    scopedDegree: scopedDegreeById.get(node.id) ?? 0,
    shortLabel: formatShortLabel(node),
  }));
  const nodeById = new Map(layoutNodes.map((entry) => [entry.id, entry]));

  return { nodes: layoutNodes, nodeById, edges, similarityEdges };
}

function settleNewNodes(
  simNodes: SimNode[],
  edges: VisualCitationEdge[],
  similarityEdges: VisualSimilarityEdge[],
  ticks: number,
) {
  const links = buildForceLinks<SimNode>(edges, similarityEdges, {
    simStrengthBase: 0.12,
    simStrengthScale: 0.4,
    simDistanceBase: 165,
    simDistanceScale: 50,
    edgeBoostStrength: 0.16,
    edgeMaxStrength: 0.7,
    edgeMinDistance: 105,
    edgeDistanceDelta: 18,
    edgeOnlyStrength: 0.22,
    edgeOnlyDistance: 135,
  });

  const simulation = forceSimulation<SimNode>(simNodes)
    .stop()
    .force(
      'link',
      forceLink<SimNode, SimLink>(links)
        .id((d) => d.id)
        .distance((d) => d.distance)
        .strength((d) => d.strength),
    )
    .force('charge', forceManyBody<SimNode>().strength(-360).distanceMax(560))
    .force(
      'collide',
      forceCollide<SimNode>()
        .radius((d) => d.radius + 28)
        .iterations(2),
    )
    .force('x', forceX<SimNode>(0).strength(0.035))
    .force('y', forceY<SimNode>(0).strength(0.035));

  simulation.tick(ticks);
}

export function connectedPaperIds(layout: GraphLayoutResult, id: string) {
  const connected = new Set([id]);
  for (const { from, to } of layout.edges) {
    if (from === id) connected.add(to);
    if (to === id) connected.add(from);
  }
  return connected;
}

export function fitCameraToLayout(
  nodes: readonly LayoutNode[],
  width: number,
  height: number,
  padding = 56,
): CameraTransform {
  if (!nodes.length || width <= 0 || height <= 0) {
    return { x: width / 2, y: height / 2, scale: 1 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - node.radius);
    maxX = Math.max(maxX, node.x + node.radius);
    minY = Math.min(minY, node.y - node.radius);
    maxY = Math.max(maxY, node.y + node.radius);
  }
  const spanX = Math.max(80, maxX - minX);
  const spanY = Math.max(80, maxY - minY);
  const availW = Math.max(width / 2, width - padding * 2);
  const availH = Math.max(height / 2, height - padding * 2);
  const scale = Math.min(1.35, availW / spanX, availH / spanY);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    x: width / 2 - cx * scale,
    y: height / 2 - cy * scale,
    scale,
  };
}

function paperNodeRadius(
  node: VisualCitationNode,
  isCenter: boolean,
  similarity: number,
  degree: number,
  sizeMode: PaperGraphSizeMode,
): number {
  if (isCenter) {
    if (sizeMode === 'citations' && node.globalCitedByCount !== undefined) {
      return Math.max(
        15,
        Math.min(24, 11 + Math.log10(node.globalCitedByCount + 1) * 3.2),
      );
    }
    return 16;
  }
  if (sizeMode === 'citations' && node.globalCitedByCount !== undefined) {
    return Math.min(23, 7 + Math.log10(node.globalCitedByCount + 1) * 3.6);
  }
  return Math.min(20, 7 + similarity * 9.5 + Math.log2(1 + degree) * 1.2);
}

interface CenteredSimNode extends SimNode {
  targetRadius: number;
}

export function computePaperGraphLayout(
  graph: PaperCitationGraph,
  options: {
    roleFilter: PaperGraphRoleFilter;
    sizeMode: PaperGraphSizeMode;
  },
  previousPositions?: ReadonlyMap<string, { x: number; y: number }>,
): PaperGraphLayoutResult {
  const { centerNodeId } = graph;
  const priorSet = new Set<string>();
  const derivativeSet = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from === centerNodeId) priorSet.add(edge.to);
    if (edge.to === centerNodeId) derivativeSet.add(edge.from);
  }

  const relationOf = (id: string): PaperNodeRelation => {
    if (id === centerNodeId) return 'center';
    const prior = priorSet.has(id);
    const derivative = derivativeSet.has(id);
    if (prior && derivative) return 'both';
    if (prior) return 'prior';
    if (derivative) return 'derivative';
    return 'related';
  };

  const keepRelation = (relation: PaperNodeRelation): boolean => {
    if (relation === 'center' || options.roleFilter === 'all') return true;
    if (options.roleFilter === 'prior')
      return relation === 'prior' || relation === 'both';
    if (options.roleFilter === 'derivative')
      return relation === 'derivative' || relation === 'both';
    return relation === 'related';
  };

  const nodes = graph.nodes.filter((n) => keepRelation(relationOf(n.id)));
  const keptIds = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter(
    ({ from, to }) => keptIds.has(from) && keptIds.has(to),
  );
  const similarityEdges = graph.similarityEdges.filter(
    ({ source, target }) => keptIds.has(source) && keptIds.has(target),
  );

  if (!nodes.length) {
    return {
      centerNodeId,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      similarityEdges: [],
      yearRange: null,
    };
  }

  const degreeById = new Map<string, number>();
  for (const edge of edges) {
    degreeById.set(edge.from, (degreeById.get(edge.from) ?? 0) + 1);
    degreeById.set(edge.to, (degreeById.get(edge.to) ?? 0) + 1);
  }

  const neighbors = buildNeighborMap(edges, similarityEdges);

  // Deterministic angular seeding so the net unfolds cleanly without tangling.
  const relationOrder: Record<PaperNodeRelation, number> = {
    center: 0,
    prior: 1,
    both: 2,
    related: 3,
    derivative: 4,
  };
  const nonCenterOrdered = nodes
    .filter((n) => n.id !== centerNodeId)
    .sort((a, b) => {
      const ra = relationOrder[relationOf(a.id)];
      const rb = relationOrder[relationOf(b.id)];
      if (ra !== rb) return ra - rb;
      const ya = Number(a.year) || 0;
      const yb = Number(b.year) || 0;
      if (ya !== yb) return ya - yb;
      return a.id < b.id ? -1 : 1;
    });
  const seedAngleById = new Map<string, number>();
  const nonCenterCount = Math.max(1, nonCenterOrdered.length);
  for (let i = 0; i < nonCenterOrdered.length; i++) {
    seedAngleById.set(
      nonCenterOrdered[i].id,
      -Math.PI + (i / nonCenterCount) * Math.PI * 2,
    );
  }

  let preservedCount = 0;
  const simNodes: CenteredSimNode[] = nodes.map((node, index) => {
    const isCenter = node.id === centerNodeId;
    const similarity = isCenter
      ? 1
      : (graph.similarityToCenter[node.id] ?? 0.2);
    const degree = degreeById.get(node.id) ?? 0;
    const radius = paperNodeRadius(
      node,
      isCenter,
      similarity,
      degree,
      options.sizeMode,
    );
    if (isCenter) {
      preservedCount++;
      return { id: node.id, radius, targetRadius: 0, x: 0, y: 0, fx: 0, fy: 0 };
    }

    const targetRadius = 100 + (1 - similarity) * 205;
    const prev = previousPositions?.get(node.id);
    if (prev) {
      preservedCount++;
      return {
        id: node.id,
        radius,
        targetRadius,
        x: prev.x,
        y: prev.y,
        fx: prev.x,
        fy: prev.y,
      };
    }

    const theta = seedAngleById.get(node.id) ?? index * 2.399;
    const pos = seedNearNeighbors(
      node.id,
      neighbors,
      previousPositions,
      theta + 0.3,
      36,
    ) ?? {
      x: Math.cos(theta) * targetRadius,
      y: Math.sin(theta) * targetRadius,
    };
    return {
      id: node.id,
      radius,
      targetRadius,
      x: pos.x,
      y: pos.y,
    };
  });

  if (preservedCount < simNodes.length) {
    const ticks = preservedCount >= simNodes.length * 0.5 ? 60 : 180;
    settleCenteredNet(simNodes, edges, similarityEdges, ticks);
  }

  let minYear = Infinity;
  let maxYear = -Infinity;
  const layoutNodes: PaperLayoutNode[] = nodes.map((node, index) => {
    const isCenter = node.id === centerNodeId;
    const yearNum = Number(node.year);
    if (Number.isFinite(yearNum) && yearNum >= 1500 && yearNum <= 2999) {
      minYear = Math.min(minYear, yearNum);
      maxYear = Math.max(maxYear, yearNum);
    }
    const similarity = isCenter
      ? 1
      : (graph.similarityToCenter[node.id] ?? 0.2);
    return {
      id: node.id,
      node,
      x: isCenter
        ? 0
        : Number.isFinite(simNodes[index].x)
          ? simNodes[index].x
          : 0,
      y: isCenter
        ? 0
        : Number.isFinite(simNodes[index].y)
          ? simNodes[index].y
          : 0,
      radius: simNodes[index].radius,
      scopedDegree: degreeById.get(node.id) ?? 0,
      shortLabel: formatShortLabel(node),
      isCenter,
      similarity,
      relation: relationOf(node.id),
    };
  });

  const nodeById = new Map(layoutNodes.map((entry) => [entry.id, entry]));
  const yearRange: [number, number] | null =
    Number.isFinite(minYear) && Number.isFinite(maxYear)
      ? [minYear, maxYear]
      : null;

  return {
    centerNodeId,
    nodes: layoutNodes,
    nodeById,
    edges,
    similarityEdges,
    yearRange,
  };
}

function settleCenteredNet(
  simNodes: CenteredSimNode[],
  edges: VisualCitationEdge[],
  similarityEdges: VisualSimilarityEdge[],
  ticks: number,
) {
  const links = buildForceLinks<CenteredSimNode>(edges, similarityEdges, {
    simStrengthBase: 0.16,
    simStrengthScale: 0.5,
    simDistanceBase: 200,
    simDistanceScale: 115,
    edgeBoostStrength: 0.14,
    edgeMaxStrength: 0.75,
    edgeMinDistance: 85,
    edgeDistanceDelta: 15,
    edgeOnlyStrength: 0.2,
    edgeOnlyDistance: 130,
  });

  const simulation = forceSimulation<CenteredSimNode>(simNodes)
    .stop()
    .force(
      'link',
      forceLink<CenteredSimNode, SimLink<CenteredSimNode>>(links)
        .id((d) => d.id)
        .distance((d) => d.distance)
        .strength((d) => d.strength),
    )
    .force(
      'radial',
      forceRadial<CenteredSimNode>((d) => d.targetRadius, 0, 0).strength((d) =>
        d.targetRadius === 0 ? 0 : 0.14,
      ),
    )
    .force(
      'charge',
      forceManyBody<CenteredSimNode>().strength(-340).distanceMax(520),
    )
    .force(
      'collide',
      forceCollide<CenteredSimNode>()
        .radius((d) => d.radius + 26)
        .iterations(3),
    );

  simulation.tick(ticks);
}

export function connectedPaperNetNeighbors(
  layout: PaperGraphLayoutResult,
  id: string,
): Set<string> {
  const connected = new Set<string>([id]);
  for (const { from, to } of layout.edges) {
    if (from === id) connected.add(to);
    if (to === id) connected.add(from);
  }
  for (const { source, target } of layout.similarityEdges) {
    if (source === id) connected.add(target);
    if (target === id) connected.add(source);
  }
  return connected;
}

export function fitCameraToCenteredLayout(
  nodes: readonly LayoutNode[],
  width: number,
  height: number,
  padding = 56,
): CameraTransform {
  if (!nodes.length || width <= 0 || height <= 0) {
    return { x: width / 2, y: height / 2, scale: 1 };
  }
  let maxExtentX = 80;
  let maxExtentY = 80;
  for (const node of nodes) {
    maxExtentX = Math.max(maxExtentX, Math.abs(node.x) + node.radius);
    maxExtentY = Math.max(maxExtentY, Math.abs(node.y) + node.radius);
  }
  const availHalfW = Math.max(width / 4, width / 2 - padding);
  const availHalfH = Math.max(height / 4, height / 2 - padding);
  const scale = Math.min(
    1.25,
    availHalfW / maxExtentX,
    availHalfH / maxExtentY,
  );
  return {
    x: width / 2,
    y: height / 2,
    scale,
  };
}
