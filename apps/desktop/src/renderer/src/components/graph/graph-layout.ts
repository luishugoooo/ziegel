import type {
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

interface SimLink extends SimulationLinkDatum<SimNode> {
  source: string | SimNode;
  target: string | SimNode;
  strength: number;
  distance: number;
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
