import { describe, expect, test } from 'bun:test';
import {
  buildStrokeOutline,
  CANVAS_POINT_CHUNK_SIZE,
  type CanvasFile,
  type CanvasHighlightItem,
  type CanvasPoint,
  type CanvasStroke,
  canvasBounds,
  canvasContentHeight,
  clampHighlightPlacement,
  computeNextHighlightPlacement,
  createEmptyCanvasFile,
  decodePointChunk,
  diffCanvasItems,
  diffCanvasStrokes,
  encodePointChunk,
  evaluateUniformCubicBSpline,
  hitTestCanvasItem,
  hitTestResizeHandle,
  IDENTITY_AFFINE,
  isValidCanvasFile,
  joinPointChunks,
  MAX_CANVAS_ITEM_WIDTH,
  MIN_CANVAS_ITEM_WIDTH,
  parseCanvasFile,
  renderCanvas2D,
  renderCanvasSvg,
  resizeHighlightPlacement,
  serializeCanvasFile,
  splitPointChunks,
} from '../src/index.js';

function makePoint(
  x: number,
  y: number,
  overrides?: Partial<{
    t: number;
    w: number;
    h: number;
    opacity: number;
    force: number;
    azimuth: number;
    altitude: number;
    secondaryScale: number;
  }>,
): CanvasPoint {
  return [
    x,
    y,
    overrides?.t ?? 0,
    overrides?.w ?? 4,
    overrides?.h ?? 4,
    overrides?.opacity ?? 1,
    overrides?.force ?? 0.5,
    overrides?.azimuth ?? 0,
    overrides?.altitude ?? 1.2,
    overrides?.secondaryScale ?? 1,
  ];
}

function makeStroke(
  id: string,
  z: number,
  points: CanvasPoint[],
  overrides?: Partial<CanvasStroke>,
): CanvasStroke {
  return {
    id,
    z,
    ink: overrides?.ink ?? 'pen',
    color: overrides?.color ?? '#261f1aff',
    semanticColor: overrides?.semanticColor ?? 'ink',
    seed: overrides?.seed ?? 42,
    createdMs: overrides?.createdMs ?? 1_700_000_000_000,
    transform: overrides?.transform ?? [...IDENTITY_AFFINE],
    curve: overrides?.curve ?? 'uniform-cubic-v1',
    points,
  };
}

describe('canvas schema & canonical serialization', () => {
  test('round-trips a CanvasFile deterministically regardless of input order', () => {
    const s1 = makeStroke('a0000000-0000-4000-8000-000000000001', 2, [
      makePoint(10, 20, { t: 0 }),
      makePoint(40, 50, { t: 16 }),
    ]);
    const s2 = makeStroke(
      'b0000000-0000-4000-8000-000000000002',
      1,
      [
        makePoint(100, 120, { t: 0, w: 18, h: 6, azimuth: 0.7 }),
        makePoint(180, 120, { t: 24, w: 18, h: 6, azimuth: 0.7 }),
      ],
      { ink: 'marker', color: '#f0b43cff', semanticColor: 'amber' },
    );

    const fileA: CanvasFile = {
      ...createEmptyCanvasFile({ id: 'canvas-1', paper: 'dots' }),
      strokes: [s1, s2],
      items: [
        {
          id: 'item-2',
          z: 2,
          kind: 'highlight',
          highlightId: 'hl-2',
          x: 60,
          y: 300,
          width: 320,
        },
        {
          id: 'item-1',
          z: 1,
          kind: 'highlight',
          highlightId: 'hl-1',
          x: 40,
          y: 120,
          width: 300,
        },
      ],
    };
    const fileB: CanvasFile = {
      ...fileA,
      strokes: [s2, s1],
      items: [fileA.items[1], fileA.items[0]],
    };

    const jsonA = serializeCanvasFile(fileA);
    const jsonB = serializeCanvasFile(fileB);
    expect(jsonA).toBe(jsonB);
    expect(jsonA.endsWith('\n')).toBe(true);
    expect(jsonA.includes('\r')).toBe(false);

    const parsed = parseCanvasFile(jsonA);
    expect(parsed.strokes.map((s) => s.id)).toEqual([s2.id, s1.id]);
    expect(parsed.items.map((item) => item.id)).toEqual(['item-1', 'item-2']);
  });

  test('rejects duplicate stroke IDs, singular transforms, and invalid values', () => {
    const stroke = makeStroke('dup-stroke', 1, [makePoint(0, 0)]);
    expect(
      isValidCanvasFile({
        ...createEmptyCanvasFile(),
        strokes: [stroke, { ...stroke }],
      }),
    ).toBe(false);

    expect(
      isValidCanvasFile({
        ...createEmptyCanvasFile(),
        strokes: [
          makeStroke('bad-matrix', 1, [makePoint(0, 0)], {
            transform: [0, 0, 0, 0, 10, 10],
          }),
        ],
      }),
    ).toBe(false);

    expect(
      isValidCanvasFile({
        ...createEmptyCanvasFile(),
        strokes: [makeStroke('empty-points', 1, [])],
      }),
    ).toBe(false);
  });
});

describe('binary point chunks', () => {
  test('encodes and decodes multi-chunk point streams accurately', () => {
    const points: CanvasPoint[] = [];
    for (let i = 0; i < CANVAS_POINT_CHUNK_SIZE * 2 + 13; i += 1) {
      points.push(
        makePoint(i * 1.25, Math.sin(i * 0.1) * 50 + 100, {
          t: i * 8,
          w: 3 + (i % 5) * 0.5,
          h: 3 + (i % 3) * 0.5,
          opacity: 0.9,
          force: 0.65,
          azimuth: -Math.PI + (i % 20) * 0.3,
          altitude: 1.1,
          secondaryScale: 1,
        }),
      );
    }

    const chunks = splitPointChunks(points);
    expect(chunks.length).toBe(3);
    expect(chunks[0].byteLength).toBe(4 + CANVAS_POINT_CHUNK_SIZE * 40);

    const decoded = joinPointChunks(chunks);
    expect(decoded.length).toBe(points.length);
    for (let i = 0; i < points.length; i += 1) {
      for (let f = 0; f < 10; f += 1) {
        expect(decoded[i][f]).toBeCloseTo(points[i][f], 4);
      }
    }
  });

  test('rejects truncated or corrupt binary chunks', () => {
    const valid = encodePointChunk([makePoint(1, 2)]);
    expect(() => decodePointChunk(valid.slice(0, 2))).toThrow();
    expect(() =>
      decodePointChunk(valid.slice(0, valid.byteLength - 4)),
    ).toThrow();
    const badVersion = new Uint8Array(valid);
    badVersion[0] = 99;
    expect(() => decodePointChunk(badVersion)).toThrow();
  });
});

describe('B-spline geometry, outlines, and rendering', () => {
  test('uniform cubic B-spline hits exact endpoints for 1..8 asymmetric control points', () => {
    for (const count of [1, 2, 3, 4, 8]) {
      const pts: CanvasPoint[] = [];
      for (let i = 0; i < count; i += 1) {
        pts.push(makePoint(i * 23 + (i % 2) * 7, i * i * 3 + 10));
      }
      const start = evaluateUniformCubicBSpline(pts, 0);
      const end = evaluateUniformCubicBSpline(pts, count - 1);
      expect(start.x).toBeCloseTo(pts[0][0], 5);
      expect(start.y).toBeCloseTo(pts[0][1], 5);
      expect(end.x).toBeCloseTo(pts[count - 1][0], 5);
      expect(end.y).toBeCloseTo(pts[count - 1][1], 5);
    }
  });

  test('unwraps azimuth cleanly across the +/- pi boundary', () => {
    const pts: CanvasPoint[] = [
      makePoint(0, 0, { azimuth: Math.PI - 0.1 }),
      makePoint(50, 0, { azimuth: -Math.PI + 0.1 }),
    ];
    const mid = evaluateUniformCubicBSpline(pts, 0.5);
    expect(Math.abs(Math.abs(mid.azimuth) - Math.PI)).toBeLessThan(0.05);
  });

  test('builds closed outlines for single-point dots, elliptical fountain pens, and transformed strokes', () => {
    const dot = makeStroke('dot-1', 0, [makePoint(50, 60, { w: 8, h: 8 })]);
    const dotOutline = buildStrokeOutline(dot);
    expect(dotOutline.length).toBeGreaterThanOrEqual(8);

    const fountain = makeStroke(
      'fountain-1',
      1,
      [
        makePoint(10, 10, { w: 12, h: 3, azimuth: Math.PI / 4 }),
        makePoint(60, 40, { w: 14, h: 3, azimuth: Math.PI / 4 }),
        makePoint(120, 20, { w: 10, h: 3, azimuth: Math.PI / 4 }),
      ],
      { ink: 'fountain', transform: [1, 0, 0, 1, 200, 100] },
    );
    const outline = buildStrokeOutline(fountain);
    expect(outline.length).toBeGreaterThan(20);
    // Transformed outline should sit near x = 210..320, y = 110..140.
    expect(Math.min(...outline.map((p) => p.x))).toBeGreaterThan(190);
    expect(Math.min(...outline.map((p) => p.y))).toBeGreaterThan(95);
  });

  test('exports deterministic SVG and renders Canvas 2D cleanly', () => {
    const file: CanvasFile = {
      ...createEmptyCanvasFile({ paper: 'grid' }),
      strokes: [
        makeStroke('s-1', 0, [makePoint(20, 20), makePoint(120, 80)]),
        makeStroke(
          's-2',
          1,
          [
            makePoint(20, 60, { w: 20, h: 8 }),
            makePoint(140, 60, { w: 20, h: 8 }),
          ],
          { ink: 'marker', color: '#f0b43cff', semanticColor: 'amber' },
        ),
      ],
    };

    const svg1 = renderCanvasSvg(file, { includePaper: true, crop: true });
    const svg2 = renderCanvasSvg(file, { includePaper: true, crop: true });
    expect(svg1).toBe(svg2);
    expect(svg1).toContain('<svg ');
    expect(svg1).toContain('id="s-s-1"');
    expect(svg1).toContain('id="s-s-2"');
    expect(svg1).toContain('fill-opacity="0.36"');

    const bounds = canvasBounds(file);
    expect(bounds).not.toBeNull();
    expect(canvasContentHeight(file)).toBeGreaterThanOrEqual(1024);

    // Lightweight Canvas 2D smoke test with a recording mock context.
    let fillCalls = 0;
    const mockCtx = {
      save() {},
      restore() {},
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      fill() {
        fillCalls += 1;
      },
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
    } as unknown as CanvasRenderingContext2D;

    renderCanvas2D(mockCtx, file, 1024, { pageMode: 'night' });
    expect(fillCalls).toBe(2);
  });

  test('handles lecture-scale canvas (1,500 strokes) quickly', () => {
    const strokes: CanvasStroke[] = [];
    for (let s = 0; s < 1_500; s += 1) {
      const y = 40 + Math.floor(s / 15) * 36;
      const x = 40 + (s % 15) * 60;
      const pts: CanvasPoint[] = [];
      for (let p = 0; p < 12; p += 1) {
        pts.push(makePoint(x + p * 4, y + Math.sin(p) * 5, { t: p * 8 }));
      }
      strokes.push(makeStroke(`stroke-${s}`, s, pts));
    }
    const file: CanvasFile = {
      ...createEmptyCanvasFile(),
      strokes,
    };

    const start = performance.now();
    const json = serializeCanvasFile(file);
    const reparsed = parseCanvasFile(json);
    const svg = renderCanvasSvg(reparsed, { crop: true, stepPx: 3 });
    const elapsedMs = performance.now() - start;

    expect(reparsed.strokes.length).toBe(1_500);
    expect(svg.length).toBeGreaterThan(1000);
    expect(elapsedMs).toBeLessThan(5_000);
  });
});

test('echoes emit no drawing operations and a move only updates the transform', () => {
  const stroke = makeStroke('stroke', 0, [makePoint(1, 2)]);
  const moved = makeStroke('stroke', 0, stroke.points, {
    transform: [1, 0, 0, 1, 7, 10],
  });
  expect(diffCanvasStrokes([stroke], [structuredClone(stroke)])).toEqual([]);
  expect(diffCanvasStrokes([stroke], [moved])).toEqual([
    { kind: 'transform-stroke', id: stroke.id, transform: moved.transform },
  ]);
  expect(diffCanvasStrokes([stroke], [])).toEqual([
    { kind: 'delete-stroke', id: stroke.id },
  ]);
  expect(diffCanvasStrokes([], [stroke])).toEqual([
    { kind: 'add-stroke', stroke },
  ]);
});

test('rejects points that overflow Float32 and bounds work for large azimuths', () => {
  expect(() => encodePointChunk([makePoint(1e40, 0)])).toThrow();
  const sample = evaluateUniformCubicBSpline(
    [makePoint(0, 0), makePoint(2, 2, { azimuth: 1e22 })],
    0.5,
  );
  expect(Math.abs(sample.azimuth)).toBeLessThanOrEqual(Math.PI);
});

describe('embedded highlight items: placement, resize, hit-testing, diffing, and SVG', () => {
  test('diffs item additions, moves/resizes, header updates, deletions, and echoes', () => {
    const item: CanvasHighlightItem = {
      id: 'item-1',
      z: 0,
      kind: 'highlight',
      highlightId: 'hl-1',
      x: 48,
      y: 64,
      width: 380,
    };
    const moved: CanvasHighlightItem = { ...item, x: 120, y: 200, width: 460 };
    const reordered: CanvasHighlightItem = { ...item, z: 3 };

    expect(diffCanvasItems([item], [structuredClone(item)])).toEqual([]);
    expect(diffCanvasItems([], [item])).toEqual([
      { kind: 'upsert-item', item },
    ]);
    expect(diffCanvasItems([item], [moved])).toEqual([
      {
        kind: 'move-item',
        id: item.id,
        placement: { x: 120, y: 200, width: 460 },
      },
    ]);
    expect(diffCanvasItems([item], [reordered])).toEqual([
      { kind: 'upsert-item', item: reordered },
    ]);
    expect(diffCanvasItems([item], [])).toEqual([
      { kind: 'delete-item', id: item.id },
    ]);
  });

  test('clamps and resizes highlight card bounds cleanly from left and right edges', () => {
    const clamped = clampHighlightPlacement(
      { x: -20, y: -50, width: 40 },
      1024,
    );
    expect(clamped).toEqual({ x: 0, y: 0, width: MIN_CANVAS_ITEM_WIDTH });

    const tooWide = clampHighlightPlacement(
      { x: 900, y: 100, width: 1200 },
      1024,
    );
    expect(tooWide.width).toBe(MAX_CANVAS_ITEM_WIDTH);
    expect(tooWide.x + tooWide.width).toBeLessThanOrEqual(1024);

    // Resize right edge wider and clamp to right boundary / max width
    const rightGrown = resizeHighlightPlacement(
      { x: 100, y: 80, width: 320 },
      'right',
      200,
      1024,
    );
    expect(rightGrown).toEqual({ x: 100, y: 80, width: 520 });

    const rightShrunk = resizeHighlightPlacement(
      { x: 100, y: 80, width: 320 },
      'right',
      -500,
      1024,
    );
    expect(rightShrunk).toEqual({
      x: 100,
      y: 80,
      width: MIN_CANVAS_ITEM_WIDTH,
    });

    // Resize left edge keeps right edge anchored
    const leftMoved = resizeHighlightPlacement(
      { x: 200, y: 80, width: 300 },
      'left',
      -80,
      1024,
    );
    expect(leftMoved).toEqual({ x: 120, y: 80, width: 380 });
    expect(leftMoved.x + leftMoved.width).toBe(500);

    const leftClampedMin = resizeHighlightPlacement(
      { x: 200, y: 80, width: 300 },
      'left',
      400,
      1024,
    );
    expect(leftClampedMin.width).toBe(MIN_CANVAS_ITEM_WIDTH);
    expect(leftClampedMin.x + leftClampedMin.width).toBe(500);
  });

  test('places newly embedded highlights cleanly inside viewport without stacking invisibly', () => {
    const file = createEmptyCanvasFile({ width: 1024 });
    const viewport = { minY: 400, maxY: 1000 };
    const placements: CanvasHighlightItem[] = [];

    for (let i = 0; i < 6; i += 1) {
      const next = computeNextHighlightPlacement(
        { ...file, items: placements },
        { viewport },
      );
      expect(next.y).toBeGreaterThanOrEqual(viewport.minY);
      expect(next.y).toBeLessThan(viewport.maxY);
      expect(next.x).toBeGreaterThanOrEqual(0);
      expect(next.x + next.width).toBeLessThanOrEqual(file.width);
      for (const prev of placements) {
        const sameOrigin =
          Math.abs(prev.x - next.x) < 20 && Math.abs(prev.y - next.y) < 20;
        expect(sameOrigin).toBe(false);
      }
      placements.push({
        id: `item-${i}`,
        z: i,
        kind: 'highlight',
        highlightId: `hl-${i}`,
        ...next,
      });
    }

    // Without viewport, new embed lands below existing strokes and items.
    const below = computeNextHighlightPlacement({
      ...file,
      items: placements,
      strokes: [makeStroke('s-low', 0, [makePoint(50, 1500)])],
    });
    expect(below.y).toBeGreaterThan(1500);
  });

  test('hit-tests overlapping cards front-to-back with exact-before-slop precedence and resize handles', () => {
    const back = { id: 'back', z: 1, x: 100, y: 100, width: 300, height: 100 };
    const front = {
      id: 'front',
      z: 2,
      x: 200,
      y: 120,
      width: 300,
      height: 100,
    };

    // Overlapping interior picks frontmost z
    expect(hitTestCanvasItem([back, front], { x: 250, y: 150 }, 10)?.id).toBe(
      'front',
    );
    // Point inside `back` but within slop of `front` still picks exact interior hit (`back`)
    expect(hitTestCanvasItem([back, front], { x: 195, y: 150 }, 12)?.id).toBe(
      'back',
    );
    // Point outside both but inside slop of `front` hits `front`
    expect(hitTestCanvasItem([back, front], { x: 508, y: 150 }, 10)?.id).toBe(
      'front',
    );
    expect(hitTestCanvasItem([back, front], { x: 540, y: 150 }, 10)).toBeNull();

    expect(hitTestResizeHandle(back, { x: 104, y: 150 }, 16)).toBe('left');
    expect(hitTestResizeHandle(back, { x: 396, y: 150 }, 16)).toBe('right');
    expect(hitTestResizeHandle(back, { x: 250, y: 150 }, 16)).toBeNull();
    expect(hitTestResizeHandle(back, { x: 100, y: 260 }, 16)).toBeNull();
  });

  test('renders embedded highlight cards beneath ink strokes in SVG export including missing state', () => {
    const file: CanvasFile = {
      ...createEmptyCanvasFile({ paper: 'dots' }),
      strokes: [
        makeStroke('s-top', 0, [makePoint(60, 80), makePoint(180, 90)]),
      ],
      items: [
        {
          id: 'item-live',
          z: 0,
          kind: 'highlight',
          highlightId: 'hl-live',
          x: 48,
          y: 48,
          width: 340,
        },
        {
          id: 'item-missing',
          z: 1,
          kind: 'highlight',
          highlightId: 'hl-deleted',
          x: 48,
          y: 240,
          width: 300,
        },
      ],
    };

    const svg = renderCanvasSvg(file, {
      includePaper: true,
      resolveHighlight(id) {
        if (id === 'hl-live') {
          return {
            color: 'ziegel',
            quote:
              'Situated cognition frames knowledge as inseparable from activity and context.',
            citation: 'Smith 2021, p. 12',
            annotation: 'Key definition for chapter 2.',
          };
        }
        return null;
      },
    });

    expect(svg).toContain('id="item-item-live"');
    expect(svg).toContain('Smith 2021, p. 12');
    expect(svg).toContain('Key definition for chapter 2.');
    expect(svg).toContain('id="item-item-missing"');
    expect(svg).toContain('Highlight unavailable');
    expect(svg).toContain('stroke-dasharray="4 3"');
    // Embedded highlight cards must render before ink strokes so ink appears on top.
    expect(svg.indexOf('id="item-item-live"')).toBeLessThan(
      svg.indexOf('id="s-s-top"'),
    );
  });
});
