import {
  buildStrokeOutline,
  canvasBounds,
  type OutlinePoint,
  strokeBounds,
} from './geometry.js';
import { compareCanvasOrder } from './schema.js';
import {
  CANVAS_BOTTOM_MARGIN,
  type CanvasBounds,
  type CanvasFile,
  type CanvasPageMode,
  type CanvasPaper,
  type CanvasStroke,
  canvasPalette,
} from './types.js';

/** Minimal Canvas 2D surface subset so `@ziegel/canvas` stays DOM-lib-free in Node/workers. */
export interface Canvas2DContext {
  fillStyle: string | object;
  strokeStyle: string | object;
  lineWidth: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  save(): void;
  restore(): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(): void;
  fill(): void;
}

export interface CanvasRenderOptions {
  pageMode?: CanvasPageMode;
  includePaper?: boolean;
  includeInk?: boolean;
  viewport?: CanvasBounds;
  stepPx?: number;
}

export interface CanvasSvgOptions {
  pageMode?: CanvasPageMode;
  includePaper?: boolean;
  crop?: boolean;
  padding?: number;
  stepPx?: number;
}

export function resolveStrokeColor(
  stroke: Pick<CanvasStroke, 'color' | 'semanticColor' | 'ink'>,
  pageMode: CanvasPageMode = 'paper',
): { hex: string; alpha: number } {
  const palette = canvasPalette[pageMode];
  const rawAlpha = Number.parseInt(stroke.color.slice(7, 9), 16) / 255;
  const baseAlpha = Number.isFinite(rawAlpha) ? rawAlpha : 1;
  const inkAlpha =
    stroke.ink === 'marker' ? Math.min(baseAlpha, 0.36) : baseAlpha;

  if (stroke.semanticColor) {
    return {
      hex: palette.semantic[stroke.semanticColor],
      alpha: inkAlpha,
    };
  }
  const rgbHex = stroke.color.slice(0, 7);
  if (
    (pageMode === 'night' || pageMode === 'adaptive-dark') &&
    isNearBlack(rgbHex)
  ) {
    return { hex: palette.ink, alpha: inkAlpha };
  }
  return { hex: rgbHex, alpha: inkAlpha };
}

function isNearBlack(hex: string): boolean {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return r < 55 && g < 55 && b < 55;
}

function intersects(a: CanvasBounds, b: CanvasBounds): boolean {
  return (
    a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY
  );
}

function drawPaperPattern(
  ctx: Canvas2DContext,
  paper: CanvasPaper,
  width: number,
  height: number,
  guideColor: string,
  originX = 0,
  originY = 0,
): void {
  if (paper === 'plain') return;
  const spacing = 32;
  ctx.save();
  ctx.strokeStyle = guideColor;
  ctx.fillStyle = guideColor;
  ctx.lineWidth = 1;

  const startX = Math.floor(originX / spacing) * spacing;
  const startY = Math.floor(originY / spacing) * spacing;
  const endX = originX + width;
  const endY = originY + height;

  if (paper === 'ruled' || paper === 'grid') {
    ctx.beginPath();
    for (let y = startY; y <= endY; y += spacing) {
      ctx.moveTo(originX, y);
      ctx.lineTo(endX, y);
    }
    if (paper === 'grid') {
      for (let x = startX; x <= endX; x += spacing) {
        ctx.moveTo(x, originY);
        ctx.lineTo(x, endY);
      }
    }
    ctx.stroke();
  } else if (paper === 'dots') {
    for (let y = startY; y <= endY; y += spacing) {
      for (let x = startX; x <= endX; x += spacing) {
        ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
      }
    }
  }
  ctx.restore();
}

function tracePolygon(
  ctx: Canvas2DContext,
  outline: readonly OutlinePoint[],
): void {
  if (outline.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(outline[0].x, outline[0].y);
  for (let i = 1; i < outline.length; i += 1) {
    ctx.lineTo(outline[i].x, outline[i].y);
  }
  ctx.closePath();
}

/**
 * Renders a `CanvasFile` onto an HTML5 Canvas 2D context in logical canvas coordinates.
 * Translucent marker strokes are filled as a single closed outline polygon so there are
 * no dark overlap seams within a stroke.
 */
export function renderCanvas2D(
  ctx: Canvas2DContext,
  file: CanvasFile,
  height: number,
  options?: CanvasRenderOptions,
): void {
  const pageMode = options?.pageMode ?? 'paper';
  const includePaper = options?.includePaper ?? true;
  const palette = canvasPalette[pageMode];
  const viewport = options?.viewport;

  if (includePaper) {
    if (palette.background !== 'transparent') {
      ctx.fillStyle = palette.background;
      ctx.fillRect(
        viewport?.minX ?? 0,
        viewport?.minY ?? 0,
        viewport?.width ?? file.width,
        viewport?.height ?? height,
      );
    }
    drawPaperPattern(
      ctx,
      file.paper,
      viewport?.width ?? file.width,
      viewport?.height ?? height,
      palette.guide,
      viewport?.minX ?? 0,
      viewport?.minY ?? 0,
    );
  }

  if (options?.includeInk === false) return;
  const ordered = [...file.strokes].sort(compareCanvasOrder);
  for (const stroke of ordered) {
    if (viewport && !intersects(strokeBounds(stroke), viewport)) continue;
    const outline = buildStrokeOutline(stroke, options?.stepPx ?? 2.0);
    if (outline.length < 3) continue;
    const { hex, alpha } = resolveStrokeColor(stroke, pageMode);
    const avgOpacity =
      stroke.points.reduce((sum, pt) => sum + pt[5], 0) / stroke.points.length;

    ctx.save();
    ctx.fillStyle = hex;
    ctx.globalAlpha = Math.min(1, Math.max(0, alpha * avgOpacity));
    if (
      stroke.ink === 'marker' &&
      (pageMode === 'paper' || pageMode === 'sepia')
    ) {
      ctx.globalCompositeOperation = 'multiply';
    }
    tracePolygon(ctx, outline);
    ctx.fill();
    ctx.restore();
  }
}

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

export function outlineToSvgPath(outline: readonly OutlinePoint[]): string {
  if (outline.length < 3) return '';
  const parts: string[] = [`M${fmt(outline[0].x)} ${fmt(outline[0].y)}`];
  for (let i = 1; i < outline.length; i += 1) {
    parts.push(`L${fmt(outline[i].x)} ${fmt(outline[i].y)}`);
  }
  parts.push('Z');
  return parts.join('');
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function renderPaperSvg(
  paper: CanvasPaper,
  minX: number,
  minY: number,
  width: number,
  height: number,
  background: string,
  guide: string,
): string[] {
  const lines: string[] = [];
  if (background !== 'transparent') {
    lines.push(
      `  <rect x="${fmt(minX)}" y="${fmt(minY)}" width="${fmt(width)}" height="${fmt(height)}" fill="${escapeXmlAttr(background)}"/>`,
    );
  }
  if (paper === 'plain') return lines;
  const spacing = 32;
  const patternId = `ziegel-paper-${paper}`;
  if (paper === 'dots') {
    lines.push(
      `  <defs><pattern id="${patternId}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse"><circle cx="0" cy="0" r="0.9" fill="${escapeXmlAttr(guide)}"/></pattern></defs>`,
    );
  } else if (paper === 'ruled') {
    lines.push(
      `  <defs><pattern id="${patternId}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse"><path d="M0 ${spacing} H${spacing}" stroke="${escapeXmlAttr(guide)}" stroke-width="1" fill="none"/></pattern></defs>`,
    );
  } else if (paper === 'grid') {
    lines.push(
      `  <defs><pattern id="${patternId}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse"><path d="M0 ${spacing} H${spacing} M${spacing} 0 V${spacing}" stroke="${escapeXmlAttr(guide)}" stroke-width="1" fill="none"/></pattern></defs>`,
    );
  }
  lines.push(
    `  <rect x="${fmt(minX)}" y="${fmt(minY)}" width="${fmt(width)}" height="${fmt(height)}" fill="url(#${patternId})"/>`,
  );
  return lines;
}

/**
 * Exports a deterministic, standalone SVG string suitable for Typst `#image(...)`
 * and external sharing.
 */
export function renderCanvasSvg(
  file: CanvasFile,
  options?: CanvasSvgOptions,
): string {
  const pageMode = options?.pageMode ?? 'paper';
  const includePaper = options?.includePaper ?? false;
  const crop = options?.crop ?? true;
  const padding = options?.padding ?? 16;
  const palette = canvasPalette[pageMode];

  const bounds = canvasBounds(file);
  const minX = crop && bounds ? bounds.minX - padding : 0;
  const minY = crop && bounds ? bounds.minY - padding : 0;
  const width =
    crop && bounds ? Math.max(1, bounds.width + padding * 2) : file.width;
  const height =
    crop && bounds
      ? Math.max(1, bounds.height + padding * 2)
      : Math.max(
          file.width,
          bounds ? Math.ceil(bounds.maxY + CANVAS_BOTTOM_MARGIN) : file.width,
        );

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(minX)} ${fmt(minY)} ${fmt(width)} ${fmt(height)}" width="${fmt(width)}" height="${fmt(height)}">`,
  ];

  if (includePaper) {
    lines.push(
      ...renderPaperSvg(
        file.paper,
        minX,
        minY,
        width,
        height,
        palette.background,
        palette.guide,
      ),
    );
  }

  const ordered = [...file.strokes].sort(compareCanvasOrder);
  for (const stroke of ordered) {
    const outline = buildStrokeOutline(stroke, options?.stepPx ?? 2.0);
    const d = outlineToSvgPath(outline);
    if (!d) continue;
    const { hex, alpha } = resolveStrokeColor(stroke, pageMode);
    const avgOpacity =
      stroke.points.reduce((sum, pt) => sum + pt[5], 0) / stroke.points.length;
    const fillOpacity = Math.min(1, Math.max(0, alpha * avgOpacity));
    const opacityAttr =
      fillOpacity < 0.999 ? ` fill-opacity="${fmt(fillOpacity)}"` : '';
    lines.push(
      `  <path id="s-${escapeXmlAttr(stroke.id)}" d="${d}" fill="${escapeXmlAttr(hex)}"${opacityAttr}/>`,
    );
  }

  lines.push('</svg>\n');
  return lines.join('\n');
}
