export const CANVAS_FILE_VERSION = 1 as const;
export const DEFAULT_CANVAS_WIDTH = 1024;
export const CANVAS_GROWTH_STEP = 1024;
export const CANVAS_BOTTOM_MARGIN = 96;
export const CANVAS_POINT_CHUNK_SIZE = 256;
export const CANVAS_POINT_TUPLE_LENGTH = 10;

export const MIN_CANVAS_ITEM_WIDTH = 180;
export const MAX_CANVAS_ITEM_WIDTH = 860;
export const DEFAULT_CANVAS_ITEM_WIDTH = 380;
export const DEFAULT_CANVAS_ITEM_MARGIN = 48;
export const ESTIMATED_CANVAS_ITEM_HEIGHT = 140;

export const MAX_CANVAS_STROKES = 50_000;
export const MAX_CANVAS_POINTS_PER_STROKE = 65_536;
export const MAX_CANVAS_ITEMS = 2_000;
export const MAX_CANVAS_CHUNKS_PER_STROKE = Math.ceil(
  MAX_CANVAS_POINTS_PER_STROKE / CANVAS_POINT_CHUNK_SIZE,
);

export const canvasInks = ['pen', 'monoline', 'fountain', 'marker'] as const;
export type CanvasInk = (typeof canvasInks)[number];

export const canvasPapers = ['plain', 'ruled', 'grid', 'dots'] as const;
export type CanvasPaper = (typeof canvasPapers)[number];

export const canvasCurves = ['uniform-cubic-v1', 'polyline-v1'] as const;
export type CanvasCurve = (typeof canvasCurves)[number];

export const canvasSemanticColors = [
  'ink',
  'amber',
  'ziegel',
  'sage',
  'slate',
] as const;
export type CanvasSemanticColor = (typeof canvasSemanticColors)[number];

export type CanvasAffine = [
  a: number,
  b: number,
  c: number,
  d: number,
  tx: number,
  ty: number,
];

export const IDENTITY_AFFINE: CanvasAffine = [1, 0, 0, 1, 0, 0];

/**
 * Compact 10-tuple representing a single PencilKit / Jetpack Ink control point.
 * Angles (`azimuth`, `altitude`) are in radians.
 */
export type CanvasPoint = [
  x: number,
  y: number,
  timeMs: number,
  width: number,
  height: number,
  opacity: number,
  force: number,
  azimuth: number,
  altitude: number,
  secondaryScale: number,
];

export interface CanvasStrokeHeader {
  id: string;
  z: number;
  ink: CanvasInk;
  /** Light-mode sRGB `#RRGGBBAA` lowercase hex color. */
  color: string;
  semanticColor?: CanvasSemanticColor;
  seed: number;
  createdMs: number;
  curve: CanvasCurve;
  /** Optional SVG path data string for future partial-eraser masks. */
  mask?: string;
}

export interface CanvasStroke extends CanvasStrokeHeader {
  transform: CanvasAffine;
  points: CanvasPoint[];
}

export interface CanvasHighlightPlacement {
  x: number;
  y: number;
  width: number;
}

export interface CanvasHighlightItem extends CanvasHighlightPlacement {
  id: string;
  z: number;
  kind: 'highlight';
  highlightId: string;
}

export type CanvasItem = CanvasHighlightItem;

export interface CanvasFile {
  version: typeof CANVAS_FILE_VERSION;
  id?: string;
  width: number;
  paper: CanvasPaper;
  strokes: CanvasStroke[];
  items: CanvasItem[];
}

export type CanvasOp =
  | { kind: 'add-stroke'; stroke: CanvasStroke }
  | { kind: 'transform-stroke'; id: string; transform: CanvasAffine }
  | { kind: 'delete-stroke'; id: string }
  | { kind: 'upsert-item'; item: CanvasItem }
  | { kind: 'move-item'; id: string; placement: CanvasHighlightPlacement }
  | { kind: 'delete-item'; id: string }
  | { kind: 'set-paper'; paper: CanvasPaper };

export interface CanvasBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface CanvasViewport {
  minX?: number;
  minY: number;
  maxX?: number;
  maxY: number;
}

export type CanvasResizeEdge = 'left' | 'right';

export interface CanvasItemRect {
  id: string;
  z: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasSvgHighlight {
  color: 'amber' | 'ziegel' | 'sage' | 'slate';
  quote: string;
  citation: string;
  annotation?: string;
  missing?: boolean;
}

export type CanvasPageMode = 'paper' | 'sepia' | 'night' | 'adaptive-dark';

export const canvasPalette: Record<
  CanvasPageMode,
  {
    background: string;
    guide: string;
    ink: string;
    semantic: Record<CanvasSemanticColor, string>;
  }
> = {
  paper: {
    background: '#fbf9f5',
    guide: 'rgba(53, 44, 37, 0.11)',
    ink: '#261f1a',
    semantic: {
      ink: '#261f1a',
      amber: '#c88c1e',
      ziegel: '#ba4e38',
      sage: '#58824c',
      slate: '#477099',
    },
  },
  sepia: {
    background: '#f2e8d4',
    guide: 'rgba(66, 51, 36, 0.12)',
    ink: '#2a2018',
    semantic: {
      ink: '#2a2018',
      amber: '#b97e18',
      ziegel: '#b24732',
      sage: '#4e7744',
      slate: '#3f658c',
    },
  },
  night: {
    background: '#1c1612',
    guide: 'rgba(214, 208, 198, 0.12)',
    ink: '#e8e2d8',
    semantic: {
      ink: '#e8e2d8',
      amber: '#ebb353',
      ziegel: '#e87a65',
      sage: '#90b888',
      slate: '#80aace',
    },
  },
  'adaptive-dark': {
    background: 'transparent',
    guide: 'rgba(214, 208, 198, 0.10)',
    ink: '#e8e2d8',
    semantic: {
      ink: '#e8e2d8',
      amber: '#ebb353',
      ziegel: '#e87a65',
      sage: '#90b888',
      slate: '#80aace',
    },
  },
};
