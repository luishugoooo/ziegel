import {
  type CameraTransform,
  connectedPaperIds,
  type GraphLayoutResult,
  type LayoutNode,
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

  // Paint direct connections last. Hovering a neighbor traces just that path
  // without changing the direction of the selected paper's arrows.
  const tracing =
    hoveredId !== focusId && hoveredId && neighbors.has(hoveredId);
  ctx.lineCap = 'round';
  for (const highlighted of [false, true]) {
    if (highlighted && !focusId) break;
    for (const edge of layout.edges) {
      const { from, to } = edge;
      if ((from === focusId || to === focusId) !== highlighted) continue;
      const a = byId.get(from);
      const b = byId.get(to);
      if (!a || !b) continue;
      const online = !edge.origins.includes('local');
      const betweenExternal =
        a.node.kind === 'external' && b.node.kind === 'external';
      const other = from === focusId ? to : from;
      const ink = from === focusId ? palette.primary : palette.foreground;
      ctx.strokeStyle = ctx.fillStyle = highlighted
        ? ink
        : palette.mutedForeground;
      ctx.globalAlpha = highlighted
        ? tracing && other !== hoveredId
          ? 0.28
          : 0.92
        : (betweenExternal ? 0.08 : 0.32) * (focusId || matchedIds ? 0.32 : 1);
      ctx.lineWidth = highlighted ? 1.6 : 1;
      ctx.setLineDash(online ? [3, 3] : []);
      drawLink(ctx, a, b, highlighted);
    }
  }
  ctx.setLineDash([]);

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

  const priority = (item: LayoutNode) =>
    (item.id === hoveredId ? 10000 : 0) +
    (item.id === selectedId ? 5000 : 0) +
    (matchedIds?.has(item.id) ? 2000 : 0) +
    (item.node.kind === 'workspace' ? 100 : 0) +
    item.scopedDegree;
  nodes.sort((a, b) => priority(b) - priority(a));

  // Reserve the circles before placing text, including for search matches.
  const focus = focusId ? byId.get(focusId) : null;
  const occupied = nodes.map(({ id, x, y, radius }) => ({
    dimmed: dimmed(id),
    left: x - radius - 1,
    right: x + radius + 1,
    top: y - radius - 1,
    bottom: y + radius + 1,
  }));
  ctx.font = `500 11px ${palette.fontSans}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = palette.background;
  ctx.lineWidth = 3;
  for (const { id, node, x, y, radius, shortLabel } of nodes) {
    if (dimmed(id) || x < 0 || y < 0 || x > width || y > height) continue;
    const half = ctx.measureText(shortLabel).width / 2 + 3;
    const cx = Math.max(half, Math.min(width - half, x));
    const offset = radius + 12;
    // Prefer the side facing away from the focused link and its arrowhead.
    const positions = [
      [cx, y + offset],
      [cx, y - offset],
    ];
    if (focus && y < focus.y) positions.reverse();
    if (active(id) || neighbors.has(id))
      positions.push([x + radius + half + 4, y], [x - radius - half - 4, y]);
    for (const [lx, ly] of positions) {
      const left = lx - half;
      const right = lx + half;
      const top = ly - 8;
      const bottom = ly + 8;
      if (left < 0 || top < 0 || right > width || bottom > height) continue;
      if (
        occupied.some(
          (box) =>
            !(box.dimmed && active(id)) &&
            left < box.right &&
            right > box.left &&
            top < box.bottom &&
            bottom > box.top,
        )
      )
        continue;
      const padding =
        focus || matchedIds ? 2 : Math.max(2, 10 * (1 - camera.scale));
      occupied.push({
        dimmed: false,
        left: left - padding,
        right: right + padding,
        top: top - padding,
        bottom: bottom + padding,
      });
      ctx.globalAlpha = 1;
      ctx.fillStyle = active(id)
        ? palette.primary
        : node.kind === 'workspace'
          ? palette.foreground
          : palette.mutedForeground;
      ctx.strokeText(shortLabel, lx, ly);
      ctx.fillText(shortLabel, lx, ly);
      break;
    }
  }
  ctx.restore();
}
