import type {
  ExternalGraphNode,
  ExternalPaperRole,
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
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';

export type GraphSizeMode = 'local' | 'global';
export type GraphRoleFilter = 'all' | 'prior' | 'derivative';

export interface GraphFilterOptions {
  collectionId: string;
  /** 0 = in-project only, 1 = cited by >=1, 2 = cited by >=2. */
  minProjectLinks: number;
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

function scopedProjectIds(
  graph: VisualCitationGraph,
  collectionId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind !== 'project') continue;
    if (!collectionId || node.collectionIds.includes(collectionId)) {
      ids.add(node.id);
    }
  }
  return ids;
}

const DENSE_THRESHOLD_EXTERNAL_LIMIT = 35;
const MIN_SHARED3_FOR_DEFAULT = 5;

export function defaultExternalThreshold(
  graph: VisualCitationGraph | null,
  collectionId: string,
  roleFilter: GraphRoleFilter = 'all',
): number {
  if (!graph) return 1;
  const scope = scopedProjectIds(graph, collectionId);
  let papersWithEdges = 0;
  for (const node of graph.nodes) {
    if (node.kind !== 'project' || !scope.has(node.id)) continue;
    if (node.inProjectRefCount > 0 || node.inProjectCitedByCount > 0) {
      papersWithEdges++;
    }
  }
  if (papersWithEdges < 2) return 1;

  let countAt2 = 0;
  let countAt3 = 0;
  for (const node of graph.nodes) {
    if (node.kind !== 'external') continue;
    if (!matchesRoleFilter(node.role, roleFilter)) continue;
    const links = externalScopedLinkCount(node, scope, roleFilter);
    if (links >= 2) countAt2++;
    if (links >= 3) countAt3++;
  }
  if (countAt2 === 0) return 1;
  if (
    countAt2 > DENSE_THRESHOLD_EXTERNAL_LIMIT &&
    countAt3 >= MIN_SHARED3_FOR_DEFAULT
  ) {
    return 3;
  }
  return 2;
}

function externalScopedLinkCount(
  node: ExternalGraphNode,
  scope: Set<string>,
  roleFilter: GraphRoleFilter,
): number {
  const connected = new Set<string>();
  if (roleFilter !== 'derivative') {
    for (const id of node.citedByProjectIds) {
      if (scope.has(id)) connected.add(id);
    }
  }
  if (roleFilter !== 'prior') {
    for (const id of node.citesProjectIds) {
      if (scope.has(id)) connected.add(id);
    }
  }
  return connected.size;
}

function matchesRoleFilter(
  role: ExternalPaperRole,
  filter: GraphRoleFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'prior') return role === 'prior' || role === 'both';
  return role === 'derivative' || role === 'both';
}

function matchesExternalFilter(
  node: ExternalGraphNode,
  options: GraphFilterOptions,
  links: number,
): boolean {
  return (
    options.minProjectLinks > 0 &&
    matchesRoleFilter(node.role, options.roleFilter) &&
    links >= options.minProjectLinks
  );
}

export function getPinnedNodeId(
  graph: VisualCitationGraph | null,
  options: GraphFilterOptions,
  selectedId: string | null,
): string | null {
  if (!graph || !selectedId) return null;
  const node = graph.nodes.find(({ id }) => id === selectedId);
  if (!node) return null;
  if (node.kind === 'project') {
    return options.collectionId &&
      !node.collectionIds.includes(options.collectionId)
      ? node.id
      : null;
  }
  const scope = scopedProjectIds(graph, options.collectionId);
  const links = externalScopedLinkCount(node, scope, options.roleFilter);
  return matchesExternalFilter(node, options, links) ? null : node.id;
}

export function filterVisualGraph(
  graph: VisualCitationGraph,
  options: GraphFilterOptions,
): {
  nodes: VisualCitationNode[];
  edges: VisualCitationEdge[];
  similarityEdges: VisualSimilarityEdge[];
  scopedDegreeById: Map<string, number>;
} {
  const scope = scopedProjectIds(graph, options.collectionId);
  const visibleNodes: VisualCitationNode[] = [];
  const visibleIds = new Set<string>();
  const scopedDegreeById = new Map<string, number>();

  for (const node of graph.nodes) {
    if (node.kind === 'project') {
      if (!scope.has(node.id) && node.id !== options.pinnedNodeId) continue;
      visibleNodes.push(node);
      visibleIds.add(node.id);
      continue;
    }
    const links = externalScopedLinkCount(node, scope, options.roleFilter);
    if (
      node.id === options.pinnedNodeId ||
      matchesExternalFilter(node, options, links)
    ) {
      visibleNodes.push(node);
      visibleIds.add(node.id);
      scopedDegreeById.set(node.id, links);
    }
  }

  const edges = graph.edges.filter(
    (edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to),
  );
  for (const edge of edges) {
    if (scope.has(edge.to)) {
      scopedDegreeById.set(edge.to, (scopedDegreeById.get(edge.to) ?? 0) + 1);
    }
    if (scope.has(edge.from)) {
      scopedDegreeById.set(
        edge.from,
        (scopedDegreeById.get(edge.from) ?? 0) + 1,
      );
    }
  }

  const similarityEdges = graph.similarityEdges.filter(
    (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
  );

  return { nodes: visibleNodes, edges, similarityEdges, scopedDegreeById };
}

function nodeRadius(
  node: VisualCitationNode,
  scopedDegree: number,
  sizeMode: GraphSizeMode,
): number {
  const base = node.kind === 'project' ? 9 : 7.5;
  if (sizeMode === 'global' && node.globalCitedByCount !== undefined) {
    return Math.min(24, base + Math.log10(node.globalCitedByCount + 1) * 3.8);
  }
  const weight =
    node.kind === 'project'
      ? node.inProjectCitedByCount + Math.min(4, scopedDegree * 0.35)
      : scopedDegree;
  return Math.min(22, base + Math.sqrt(Math.max(0, weight)) * 2.8);
}

interface SimNode extends SimulationNodeDatum {
  id: string;
  radius: number;
  x: number;
  y: number;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  source: string | SimNode;
  target: string | SimNode;
  strength: number;
  distance: number;
}

export function computeGraphLayout(
  graph: VisualCitationGraph,
  filter: GraphFilterOptions,
  sizeMode: GraphSizeMode,
  previousPositions?: ReadonlyMap<string, { x: number; y: number }>,
): GraphLayoutResult {
  const { nodes, edges, similarityEdges, scopedDegreeById } = filterVisualGraph(
    graph,
    filter,
  );
  if (!nodes.length) {
    return { nodes: [], nodeById: new Map(), edges: [], similarityEdges: [] };
  }

  // Build adjacency for placing newly introduced nodes near existing neighbors.
  const neighbors = new Map<string, string[]>();
  const addNeighbor = (a: string, b: string) => {
    const list = neighbors.get(a);
    if (list) list.push(b);
    else neighbors.set(a, [b]);
  };
  for (const edge of edges) {
    addNeighbor(edge.from, edge.to);
    addNeighbor(edge.to, edge.from);
  }
  for (const sim of similarityEdges) {
    addNeighbor(sim.source, sim.target);
    addNeighbor(sim.target, sim.source);
  }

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
    if (previousPositions?.size) {
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      for (const other of neighbors.get(node.id) ?? []) {
        const otherPos = previousPositions.get(other);
        if (otherPos) {
          sumX += otherPos.x;
          sumY += otherPos.y;
          count++;
        }
      }
      if (count > 0) {
        const jitterAngle = index * goldenAngle;
        pos = {
          x: sumX / count + Math.cos(jitterAngle) * 28,
          y: sumY / count + Math.sin(jitterAngle) * 28,
        };
      }
    }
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
  // Combine similarity & direct citation links for force positioning.
  const orderedPair = (left: string, right: string): [string, string] =>
    left < right ? [left, right] : [right, left];
  const linkMap = new Map<string, SimLink>();
  for (const sim of similarityEdges) {
    const [a, b] = orderedPair(sim.source, sim.target);
    linkMap.set(`${a}\0${b}`, {
      source: a,
      target: b,
      strength: 0.12 + sim.weight * 0.4,
      distance: 165 - sim.weight * 50,
    });
  }
  for (const edge of edges) {
    const [a, b] = orderedPair(edge.from, edge.to);
    const key = `${a}\0${b}`;
    const existing = linkMap.get(key);
    if (existing) {
      existing.strength = Math.min(0.7, existing.strength + 0.16);
      existing.distance = Math.max(105, existing.distance - 18);
    } else {
      linkMap.set(key, {
        source: a,
        target: b,
        strength: 0.22,
        distance: 135,
      });
    }
  }

  const simulation = forceSimulation<SimNode>(simNodes)
    .stop()
    .force(
      'link',
      forceLink<SimNode, SimLink>([...linkMap.values()])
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
  const availW = Math.max(120, width - padding * 2);
  const availH = Math.max(120, height - padding * 2);
  const scale = Math.max(
    0.25,
    Math.min(1.35, Math.min(availW / spanX, availH / spanY)),
  );
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    x: width / 2 - cx * scale,
    y: height / 2 - cy * scale,
    scale,
  };
}
