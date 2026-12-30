import type { VisualCitationEdge } from '@ziegel/shared';
import {
  type CameraTransform,
  connectedPaperIds,
  connectedPaperNetNeighbors,
  type GraphLayoutResult,
  type LayoutNode,
  type PaperGraphLayoutResult,
  type PaperLayoutNode,
} from './graph-layout';

export interface GraphRenderState {
  selectedId: string | null;
  hoveredId: string | null;
  matchedIds: ReadonlySet<string> | null;
}

export interface GraphPalette {
  background: string;
  foreground: string;
  mutedForeground: string;
  primary: string;
  info: string;
  fontSans: string;
}

export function readGraphPalette(element: HTMLElement): GraphPalette {
  const style = getComputedStyle(element);
  const read = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    background: read('--background', '#fbf9f5'),
    foreground: read('--foreground', '#251c16'),
    mutedForeground: read('--muted-foreground', '#7a6c60'),
    primary: read('--primary', '#a74430'),
    info: read('--ziegel-info', '#4f6d9a'),
    fontSans: read('--font-sans', style.fontFamily || 'sans-serif'),
  };
}

export function screenToWorld(
  sx: number,
  sy: number,
  camera: CameraTransform,
): { x: number; y: number } {
  return {
    x: (sx - camera.x) / camera.scale,
    y: (sy - camera.y) / camera.scale,
  };
}

export function hitTestLayoutNode(
  nodes: readonly LayoutNode[],
  wx: number,
  wy: number,
  scale: number,
): LayoutNode | null {
  let nearest: LayoutNode | null = null;
  let distance = Infinity;
  for (const entry of nodes) {
    const d = Math.hypot(wx - entry.x, wy - entry.y);
    if (d < distance && d <= entry.radius + 6 / scale) {
      nearest = entry;
      distance = d;
    }
  }
  return nearest;
}

function drawLink(
  ctx: CanvasRenderingContext2D,
  from: LayoutNode,
  to: LayoutNode,
  directed: boolean,
) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const gap = distance - from.radius - to.radius;
  if (gap < 3) return;
  const ux = dx / distance;
  const uy = dy / distance;
  const tipX = to.x - ux * (to.radius + 2);
  const tipY = to.y - uy * (to.radius + 2);
  const size = directed ? Math.min(6, gap / 2) : 0;
  ctx.beginPath();
  ctx.moveTo(from.x + ux * (from.radius + 1), from.y + uy * (from.radius + 1));
  ctx.lineTo(tipX - ux * size * 0.6, tipY - uy * size * 0.6);
  ctx.stroke();
  if (!directed) return;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - size * (ux - uy / 2), tipY - size * (uy + ux / 2));
  ctx.lineTo(tipX - size * (ux + uy / 2), tipY - size * (uy - ux / 2));
  ctx.closePath();
  ctx.fill();
}

function drawDirectEdges<N extends LayoutNode>(
  ctx: CanvasRenderingContext2D,
  edges: readonly VisualCitationEdge[],
  byId: ReadonlyMap<string, N>,
  focusId: string | null,
  hoveredId: string | null,
  tracing: boolean,
  palette: GraphPalette,
  options: {
    baseAlpha: (edge: VisualCitationEdge, a: N, b: N) => number;
    dashFor: (edge: VisualCitationEdge, highlighted: boolean) => number[];
    highlightedWidth: number;
  },
) {
  ctx.lineCap = 'round';
  for (const highlighted of [false, true]) {
    if (highlighted && !focusId) break;
    for (const edge of edges) {
      const { from, to } = edge;
      if ((from === focusId || to === focusId) !== highlighted) continue;
      const a = byId.get(from);
      const b = byId.get(to);
      if (!a || !b) continue;
      const other = from === focusId ? to : from;
      const ink = from === focusId ? palette.primary : palette.foreground;
      ctx.strokeStyle = ctx.fillStyle = highlighted
        ? ink
        : palette.mutedForeground;
      ctx.globalAlpha = highlighted
        ? tracing && other !== hoveredId
          ? 0.27
          : 0.91
        : options.baseAlpha(edge, a, b);
      ctx.lineWidth = highlighted ? options.highlightedWidth : 1;
      ctx.setLineDash(options.dashFor(edge, highlighted));
      drawLink(ctx, a, b, highlighted);
    }
  }
  ctx.setLineDash([]);
}

function drawNodeLabels<N extends LayoutNode & { isCenter?: boolean }>(
  ctx: CanvasRenderingContext2D,
  nodes: N[],
  byId: ReadonlyMap<string, N>,
  width: number,
  height: number,
  camera: CameraTransform,
  palette: GraphPalette,
  focusId: string | null,
  matchedIds: ReadonlySet<string> | null,
  neighbors: ReadonlySet<string>,
  active: (id: string) => boolean,
  dimmed: (id: string) => boolean,
  priority: (item: N) => number,
) {
  nodes.sort((a, b) => priority(b) - priority(a));
  const focus = focusId ? byId.get(focusId) : null;
  const occupied = nodes.map(({ id, x, y, radius }) => ({
    dimmed: dimmed(id),
    left: x - radius - 1,
    right: x + radius + 1,
    top: y - radius - 1,
    bottom: y + radius + 1,
  }));

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = palette.background;
  ctx.lineWidth = 3;

  for (const { id, node, x, y, radius, shortLabel, isCenter } of nodes) {
    if (dimmed(id) || x < 0 || y < 0 || x > width || y > height) continue;
    ctx.font = `${isCenter ? 600 : 500} ${isCenter ? 11.5 : 11}px ${palette.fontSans}`;
    const half = ctx.measureText(shortLabel).width / 2 + 3;
    const cx = Math.max(half, Math.min(width - half, x));
    const offset = radius + (isCenter ? 15 : 12);
    const positions = [
      [cx, y + offset],
      [cx, y - offset],
    ];
    if (focus && !isCenter && y < focus.y) positions.reverse();
    if (isCenter || active(id) || neighbors.has(id)) {
      positions.push([x + radius + half + 4, y], [x - radius - half - 4, y]);
    }

    let placed = false;
    for (const [lx, ly] of positions) {
      const left = lx - half;
      const right = lx + half;
      const top = ly - 8;
      const bottom = ly + 8;
      if (left < 0 || top < 0 || right > width || bottom > height) continue;
      if (
        !isCenter &&
        occupied.some(
          (box) =>
            !(box.dimmed && active(id)) &&
            left < box.right &&
            right > box.left &&
            top < box.bottom &&
            bottom > box.top,
        )
      ) {
        continue;
      }
      const padding =
        isCenter || focus || matchedIds
          ? 2
          : Math.max(2, 10 * (1 - camera.scale));
      occupied.push({
        dimmed: false,
        left: left - padding,
        right: right + padding,
        top: top - padding,
        bottom: bottom + padding,
      });
      ctx.globalAlpha = 1;
      ctx.fillStyle =
        isCenter || active(id)
          ? palette.primary
          : node.kind === 'workspace'
            ? palette.foreground
            : palette.mutedForeground;
      ctx.strokeText(shortLabel, lx, ly);
      ctx.fillText(shortLabel, lx, ly);
      placed = true;
      break;
    }

    if (isCenter && !placed) {
      const ly = Math.min(height - 10, y + offset);
      ctx.globalAlpha = 1;
      ctx.fillStyle = palette.primary;
      ctx.strokeText(shortLabel, cx, ly);
      ctx.fillText(shortLabel, cx, ly);
    }
  }
}

export function drawGraphCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  dpr: number,
  layout: GraphLayoutResult,
  camera: CameraTransform,
  state: GraphRenderState,
  palette: GraphPalette,
) {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  // Draw in CSS pixels so type, dashes and arrowheads stay legible at any zoom.
  const nodes = layout.nodes.map((entry) => ({
    ...entry,
    x: entry.x * camera.scale + camera.x,
    y: entry.y * camera.scale + camera.y,
    radius: Math.max(3, entry.radius * camera.scale),
  }));
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const { selectedId, hoveredId, matchedIds } = state;
  const focusId = matchedIds ? null : (selectedId ?? hoveredId);
  const neighbors = focusId
    ? connectedPaperIds(layout, focusId)
    : new Set<string>();
  const active = (id: string) => id === selectedId || id === hoveredId;
  const dimmed = (id: string) =>
    !active(id) &&
    (matchedIds ? !matchedIds.has(id) : !!focusId && !neighbors.has(id));
  const tracing =
    hoveredId !== focusId && Boolean(hoveredId && neighbors.has(hoveredId));

  drawDirectEdges(
    ctx,
    layout.edges,
    byId,
    focusId,
    hoveredId,
    tracing,
    palette,
    {
      baseAlpha: (_edge, a, b) => {
        const betweenExternal =
          a.node.kind === 'external' && b.node.kind === 'external';
        return (
          (betweenExternal ? 0.08 : 0.32) * (focusId || matchedIds ? 0.32 : 1)
        );
      },
      dashFor: (edge) => (!edge.origins.includes('local') ? [3, 3] : []),
      highlightedWidth: 1.6,
    },
  );

  for (const { id, node, x, y, radius } of nodes) {
    const emphasized = active(id) || matchedIds?.has(id);
    if (emphasized) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 3, 0, Math.PI * 2);
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 3;
      ctx.globalAlpha = 0.22;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.background;
    ctx.fill();
    ctx.globalAlpha = dimmed(id) ? 0.22 : 1;
    if (node.kind === 'workspace') {
      ctx.fillStyle = node.hasNoscoIndex
        ? palette.foreground
        : palette.mutedForeground;
      ctx.fill();
      ctx.strokeStyle = palette.background;
    } else {
      ctx.strokeStyle =
        node.role === 'derivative' ? palette.info : palette.mutedForeground;
      ctx.setLineDash([3.5, 2.5]);
    }
    if (emphasized) ctx.strokeStyle = palette.primary;
    ctx.lineWidth = emphasized ? 2 : 1.35;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  drawNodeLabels(
    ctx,
    nodes,
    byId,
    width,
    height,
    camera,
    palette,
    focusId,
    matchedIds,
    neighbors,
    active,
    dimmed,
    (item) =>
      (item.id === hoveredId ? 10000 : 0) +
      (item.id === selectedId ? 5000 : 0) +
      (matchedIds?.has(item.id) ? 2000 : 0) +
      (item.node.kind === 'workspace' ? 100 : 0) +
      item.scopedDegree,
  );
  ctx.restore();
}

function lerpChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function lerpRgb(
  from: [number, number, number],
  to: [number, number, number],
  t: number,
): string {
  const clamped = Math.max(0, Math.min(1, t));
  return `rgb(${lerpChannel(from[0], to[0], clamped)}, ${lerpChannel(from[1], to[1], clamped)}, ${lerpChannel(from[2], to[2], clamped)})`;
}

/**
 * Connected-Papers-inspired publication year shading tuned for Ziegel's
 * warm parchment (light) and roasted walnut (dark) surfaces.
 */
export function paperYearFill(
  year: string | undefined,
  yearRange: [number, number] | null,
  dark: boolean,
): string {
  const num = year?.trim() ? Number(year) : NaN;
  let t = 0.5;
  if (yearRange && Number.isFinite(num) && num >= 1500 && num <= 2999) {
    const span = yearRange[1] - yearRange[0];
    t = span > 0 ? Math.max(0, Math.min(1, (num - yearRange[0]) / span)) : 0.65;
  }
  const stops: Array<[number, number, number]> = dark
    ? [
        [58, 50, 44],
        [91, 117, 136],
        [164, 196, 218],
      ]
    : [
        [234, 227, 217],
        [152, 173, 189],
        [52, 79, 102],
      ];
  return t <= 0.5
    ? lerpRgb(stops[0], stops[1], t * 2)
    : lerpRgb(stops[1], stops[2], (t - 0.5) * 2);
}

export function drawPaperGraphCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  dpr: number,
  layout: PaperGraphLayoutResult,
  camera: CameraTransform,
  state: GraphRenderState,
  palette: GraphPalette,
  dark: boolean,
) {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const nodes = layout.nodes.map((entry) => ({
    ...entry,
    x: entry.x * camera.scale + camera.x,
    y: entry.y * camera.scale + camera.y,
    radius: Math.max(entry.isCenter ? 7 : 3.5, entry.radius * camera.scale),
  }));
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const { selectedId, hoveredId, matchedIds } = state;
  const focusId = matchedIds ? null : (selectedId ?? hoveredId);
  const neighbors = focusId
    ? connectedPaperNetNeighbors(layout, focusId)
    : new Set<string>();
  const active = (id: string) => id === selectedId || id === hoveredId;
  const dimmed = (id: string) =>
    !active(id) &&
    id !== layout.centerNodeId &&
    (matchedIds ? !matchedIds.has(id) : !!focusId && !neighbors.has(id));
  const tracing =
    hoveredId !== focusId && Boolean(hoveredId && neighbors.has(hoveredId));

  // 1. Similarity web (Connected-Papers net underneath direct citation links).
  ctx.lineCap = 'round';
  ctx.setLineDash([]);
  for (const highlighted of [false, true]) {
    if (highlighted && !focusId) break;
    for (const sim of layout.similarityEdges) {
      const incident =
        Boolean(focusId) && (sim.source === focusId || sim.target === focusId);
      if (incident !== highlighted) continue;
      const a = byId.get(sim.source);
      const b = byId.get(sim.target);
      if (!a || !b) continue;
      const other = sim.source === focusId ? sim.target : sim.source;
      ctx.strokeStyle = palette.mutedForeground;
      ctx.lineWidth = highlighted
        ? 0.9 + sim.weight * 1.5
        : 0.65 + sim.weight * 1.3;
      ctx.globalAlpha = highlighted
        ? tracing && other !== hoveredId
          ? 0.14
          : 0.24 + sim.weight * 0.34
        : (0.09 + sim.weight * 0.2) * (focusId || matchedIds ? 0.26 : 1);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }

  // 2. Direct citation links (directional arrows when focused/hovered).
  drawDirectEdges(
    ctx,
    layout.edges,
    byId,
    focusId,
    hoveredId,
    tracing,
    palette,
    {
      baseAlpha: (edge) => {
        const involvesCenter =
          edge.from === layout.centerNodeId || edge.to === layout.centerNodeId;
        return (
          (involvesCenter ? 0.26 : 0.16) * (focusId || matchedIds ? 0.26 : 1)
        );
      },
      dashFor: (edge, highlighted) =>
        !edge.origins.includes('local') && highlighted ? [3.5, 3] : [],
      highlightedWidth: 1.65,
    },
  );

  // 3. Draw surrounding nodes first, then the pinned center paper on top.
  const drawOrder = [...nodes].sort(
    (a, b) => Number(a.isCenter) - Number(b.isCenter),
  );
  for (const { id, node, x, y, radius, isCenter } of drawOrder) {
    const emphasized = active(id) || matchedIds?.has(id);
    if (isCenter) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 6, 0, Math.PI * 2);
      ctx.fillStyle = palette.primary;
      ctx.globalAlpha = emphasized ? 0.2 : 0.13;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(x, y, radius + 3, 0, Math.PI * 2);
      ctx.fillStyle = palette.background;
      ctx.globalAlpha = 1;
      ctx.fill();
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = emphasized ? 2.4 : 1.9;
      ctx.stroke();
    } else if (emphasized) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 3;
      ctx.globalAlpha = 0.24;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.background;
    ctx.fill();

    ctx.globalAlpha = dimmed(id) ? 0.22 : 1;
    ctx.fillStyle = paperYearFill(node.year, layout.yearRange, dark);
    ctx.fill();

    if (isCenter) {
      ctx.strokeStyle = palette.background;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else if (node.kind === 'workspace') {
      ctx.strokeStyle = emphasized ? palette.primary : palette.foreground;
      ctx.lineWidth = emphasized ? 2 : 1.75;
      ctx.stroke();
    } else {
      ctx.strokeStyle = emphasized ? palette.primary : palette.mutedForeground;
      ctx.setLineDash(emphasized ? [] : [3, 2.5]);
      ctx.lineWidth = emphasized ? 2 : 1.15;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // 4. Non-overlapping labels (pinned center paper always highest priority).
  drawNodeLabels(
    ctx,
    nodes,
    byId,
    width,
    height,
    camera,
    palette,
    focusId,
    matchedIds,
    neighbors,
    active,
    dimmed,
    (item: PaperLayoutNode) =>
      (item.isCenter ? 20000 : 0) +
      (item.id === hoveredId ? 10000 : 0) +
      (item.id === selectedId ? 5000 : 0) +
      (matchedIds?.has(item.id) ? 2000 : 0) +
      (item.node.kind === 'workspace' ? 200 : 0) +
      Math.round(item.similarity * 100) +
      item.scopedDegree,
  );
  ctx.restore();
}
