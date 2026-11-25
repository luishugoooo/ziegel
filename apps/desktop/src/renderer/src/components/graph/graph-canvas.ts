import type {
  CameraTransform,
  GraphLayoutResult,
  LayoutNode,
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
  border: string;
  primary: string;
  info: string;
  secondary: string;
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
    border: read('--border', '#ddd6cc'),
    primary: read('--primary', '#a74430'),
    info: read('--ziegel-info', '#4f6d9a'),
    secondary: read('--secondary', '#ede6dc'),
    fontSans:
      style.fontFamily ||
      "'Inter Variable', 'Inter', system-ui, -apple-system, sans-serif",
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
  const pad = Math.max(4, 6 / Math.max(0.4, scale));
  for (let i = nodes.length - 1; i >= 0; i--) {
    const entry = nodes[i];
    const dx = wx - entry.x;
    const dy = wy - entry.y;
    const hitR = entry.radius + pad;
    if (dx * dx + dy * dy <= hitR * hitR) return entry;
  }
  return null;
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  targetRadius: number,
) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.hypot(dx, dy);
  if (dist < targetRadius + 8) return;
  const ux = dx / dist;
  const uy = dy / dist;
  const tipX = toX - ux * (targetRadius + 3);
  const tipY = toY - uy * (targetRadius + 3);
  const size = 6;
  const angle = Math.atan2(uy, ux);
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(
    tipX - size * Math.cos(angle - Math.PI / 6),
    tipY - size * Math.sin(angle - Math.PI / 6),
  );
  ctx.lineTo(
    tipX - size * Math.cos(angle + Math.PI / 6),
    tipY - size * Math.sin(angle + Math.PI / 6),
  );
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

  if (!layout.nodes.length) {
    ctx.restore();
    return;
  }

  const focusId = state.hoveredId ?? state.selectedId;
  const focusNeighbors = new Set<string>();
  if (focusId) {
    focusNeighbors.add(focusId);
    for (const edge of layout.edges) {
      if (edge.from === focusId) focusNeighbors.add(edge.to);
      if (edge.to === focusId) focusNeighbors.add(edge.from);
    }
  }

  ctx.translate(camera.x, camera.y);
  ctx.scale(camera.scale, camera.scale);

  // 1. Quiet background edges (directed citations at rest).
  ctx.lineCap = 'round';
  for (const edge of layout.edges) {
    const a = layout.nodeById.get(edge.from);
    const b = layout.nodeById.get(edge.to);
    if (!a || !b) continue;
    const isFocused =
      focusId !== null && (edge.from === focusId || edge.to === focusId);
    if (isFocused) continue;
    const isInterExternal =
      a.node.kind === 'external' && b.node.kind === 'external';
    ctx.save();
    ctx.globalAlpha = focusId
      ? isInterExternal
        ? 0.025
        : 0.08
      : isInterExternal
        ? 0.06
        : 0.28;
    ctx.strokeStyle = palette.mutedForeground;
    ctx.lineWidth = Math.max(
      isInterExternal ? 0.6 : 0.85,
      (isInterExternal ? 0.75 : 1.15) / Math.sqrt(camera.scale),
    );
    if (!edge.origins.includes('local')) {
      ctx.setLineDash([3, 3]);
    }
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  // 2. Highlighted directed citation edges for the focused node.
  if (focusId) {
    for (const edge of layout.edges) {
      if (edge.from !== focusId && edge.to !== focusId) continue;
      const a = layout.nodeById.get(edge.from);
      const b = layout.nodeById.get(edge.to);
      if (!a || !b) continue;
      const isOutgoing = edge.from === focusId;
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = isOutgoing ? palette.primary : palette.foreground;
      ctx.fillStyle = isOutgoing ? palette.primary : palette.foreground;
      ctx.lineWidth = Math.max(1.2, 1.6 / Math.sqrt(camera.scale));
      if (!edge.origins.includes('local')) {
        ctx.setLineDash([4, 3]);
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      drawArrowHead(ctx, a.x, a.y, b.x, b.y, b.radius);
      ctx.restore();
    }
  }

  // 3. Nodes: solid (project) vs hollow dashed-ring (missing / external).
  for (const entry of layout.nodes) {
    const { node, x, y, radius } = entry;
    const isSelected = state.selectedId === node.id;
    const isHovered = state.hoveredId === node.id;
    const isSearchMatch = state.matchedIds?.has(node.id) ?? false;
    const dimmed =
      (focusId !== null && !focusNeighbors.has(node.id)) ||
      (state.matchedIds !== null && !isSearchMatch && !isSelected);

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.18 : 1;

    if (isSearchMatch && !isSelected) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 4.5, 0, Math.PI * 2);
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = dimmed ? 0.25 : 0.45;
      ctx.stroke();
      ctx.globalAlpha = dimmed ? 0.18 : 1;
    }

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);

    if (node.kind === 'project') {
      ctx.fillStyle = node.hasNoscoIndex
        ? palette.foreground
        : palette.mutedForeground;
      ctx.fill();
      ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.2;
      ctx.strokeStyle =
        isSelected || isHovered ? palette.primary : palette.background;
      ctx.stroke();
    } else {
      ctx.fillStyle = palette.background;
      ctx.fill();
      ctx.lineWidth = isSelected || isHovered ? 2.2 : 1.5;
      ctx.strokeStyle =
        isSelected || isHovered
          ? palette.primary
          : node.role === 'derivative'
            ? palette.info
            : palette.mutedForeground;
      ctx.setLineDash(isSelected ? [] : [3.5, 2.5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  // 4. Progressive collision-culled labels.
  const fontSize = Math.max(9.5, Math.min(12.5, 11 / camera.scale ** 0.35));
  ctx.font = `500 ${fontSize}px ${palette.fontSans}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  const labelOrder = [...layout.nodes].sort((a, b) => {
    const score = (item: LayoutNode) =>
      (item.id === state.selectedId ? 10_000 : 0) +
      (item.id === state.hoveredId ? 5_000 : 0) +
      (state.matchedIds?.has(item.id) ? 2_000 : 0) +
      (focusNeighbors.has(item.id) ? 500 : 0) +
      (item.node.kind === 'project' ? 20 : 0) +
      item.scopedDegree * 5 +
      item.radius;
    return score(b) - score(a);
  });

  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const entry of labelOrder) {
    const isKey =
      entry.id === state.selectedId ||
      entry.id === state.hoveredId ||
      (state.matchedIds?.has(entry.id) ?? false);
    if (!isKey && camera.scale < 0.45 && entry.scopedDegree < 2) continue;
    const dimmed =
      (focusId !== null && !focusNeighbors.has(entry.id)) ||
      (state.matchedIds !== null && !isKey);
    if (dimmed && !isKey) continue;

    const text = entry.shortLabel;
    const tw = ctx.measureText(text).width + 6;
    const th = fontSize + 4;
    const lx = entry.x;
    const ly = entry.y + entry.radius + 4;
    const box = { x1: lx - tw / 2, y1: ly, x2: lx + tw / 2, y2: ly + th };
    if (
      !isKey &&
      placed.some(
        (other) =>
          box.x1 < other.x2 &&
          box.x2 > other.x1 &&
          box.y1 < other.y2 &&
          box.y2 > other.y1,
      )
    ) {
      continue;
    }
    placed.push(box);

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.28 : isKey ? 1 : 0.85;
    ctx.fillStyle = palette.background;
    ctx.fillRect(box.x1, box.y1 - 1, tw, th);
    ctx.fillStyle =
      isKey && (entry.id === state.selectedId || entry.id === state.hoveredId)
        ? palette.primary
        : entry.node.kind === 'project'
          ? palette.foreground
          : palette.mutedForeground;
    ctx.fillText(text, lx, ly + 1);
    ctx.restore();
  }

  ctx.restore();
}
