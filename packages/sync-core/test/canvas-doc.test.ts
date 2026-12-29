import { describe, expect, test } from 'bun:test';
import {
  type CanvasPoint,
  type CanvasStroke,
  IDENTITY_AFFINE,
  parseCanvasFile,
} from '@ziegel/canvas';
import { WORKSPACE_FORMAT_VERSION } from '@ziegel/shared';
import { CanvasCrdtDoc, MetaCrdtDoc, projectMetadata } from '../src/index.js';

function makePoint(x: number, y: number, t = 0): CanvasPoint {
  return [x, y, t, 4, 4, 1, 0.5, 0, 1.2, 1];
}

function makeStroke(
  id: string,
  z: number,
  x0: number,
  y0: number,
  pointCount = 8,
): CanvasStroke {
  const points: CanvasPoint[] = [];
  for (let i = 0; i < pointCount; i += 1) {
    points.push(makePoint(x0 + i * 5, y0 + i * 2, i * 8));
  }
  return {
    id,
    z,
    ink: 'pen',
    color: '#261f1aff',
    semanticColor: 'ink',
    seed: 123,
    createdMs: 1_700_000_000_000 + z,
    transform: [...IDENTITY_AFFINE],
    curve: 'uniform-cubic-v1',
    points,
  };
}

describe('CanvasCrdtDoc CRDT convergence and projection', () => {
  test('converges concurrent draws, moves, and delete-wins-over-move across replicas', () => {
    const a = new CanvasCrdtDoc('canvas-1');
    const b = new CanvasCrdtDoc('canvas-1');
    try {
      a.markInitialized({ id: 'canvas-1', paper: 'dots' });
      const s1 = makeStroke('a0000000-0000-4000-8000-000000000001', 0, 10, 20);
      const s2 = makeStroke('a0000000-0000-4000-8000-000000000002', 1, 40, 50);
      a.addStroke(s1);
      a.addStroke(s2);
      b.import(a.exportSnapshot());

      const va = a.versionVector();
      const vb = b.versionVector();
      try {
        // Replica A moves s1 and adds s3; Replica B deletes s1 and adds s4.
        a.updateStrokeTransform(s1.id, [1, 0, 0, 1, 100, 50]);
        a.addStroke(
          makeStroke('a0000000-0000-4000-8000-000000000003', 2, 80, 90),
        );

        b.deleteStroke(s1.id);
        b.addStroke(
          makeStroke('b0000000-0000-4000-8000-000000000004', 2, 120, 130),
        );

        const deltaA = a.exportUpdates(va);
        const deltaB = b.exportUpdates(vb);
        a.import(deltaB);
        b.import(deltaA);
      } finally {
        va.free();
        vb.free();
      }

      // Both replicas must converge byte-for-byte.
      const jsonA = a.toCanonicalJson();
      const jsonB = b.toCanonicalJson();
      expect(jsonA).toBe(jsonB);

      const file = parseCanvasFile(jsonA);
      // s1 was deleted concurrently with a move -> tombstone wins.
      expect(file.strokes.map((s) => s.id)).toEqual([
        'a0000000-0000-4000-8000-000000000002',
        'a0000000-0000-4000-8000-000000000003',
        'b0000000-0000-4000-8000-000000000004',
      ]);
      // Tombstoned ID cannot be resurrected.
      expect(() => a.addStroke(s1)).toThrow();
    } finally {
      a.free();
      b.free();
    }
  });

  test('supports embedded highlight items and placement updates concurrently', () => {
    const a = new CanvasCrdtDoc('canvas-items');
    const b = new CanvasCrdtDoc('canvas-items');
    try {
      a.markInitialized({ paper: 'ruled' });
      a.upsertItem({
        id: 'item-1',
        z: 0,
        kind: 'highlight',
        highlightId: 'hl-42',
        x: 50,
        y: 120,
        width: 320,
      });
      b.import(a.exportSnapshot());

      const va = a.versionVector();
      try {
        a.moveItem('item-1', { x: 140, y: 260, width: 360 });
        b.import(a.exportUpdates(va));
      } finally {
        va.free();
      }

      const file = b.toCanvasFile();
      expect(file.paper).toBe('ruled');
      expect(file.items).toEqual([
        {
          id: 'item-1',
          z: 0,
          kind: 'highlight',
          highlightId: 'hl-42',
          x: 140,
          y: 260,
          width: 360,
        },
      ]);
    } finally {
      a.free();
      b.free();
    }
  });

  test('keeps lasso transform updates tiny and 1,000-stroke snapshots well below 32 MiB', () => {
    const doc = new CanvasCrdtDoc('canvas-scale');
    try {
      doc.markInitialized({ paper: 'dots' });
      for (let i = 0; i < 1_000; i += 1) {
        doc.addStroke(
          makeStroke(`s-${String(i).padStart(4, '0')}`, i, i % 500, i, 24),
        );
      }
      const snapshot = doc.exportSnapshot();
      // 1,000 24-point strokes with Float32 chunks should stay well under 3 MiB.
      expect(snapshot.byteLength).toBeLessThan(3 * 1024 * 1024);

      const before = doc.versionVector();
      try {
        doc.updateStrokeTransform('s-0000', [1, 0, 0, 1, 50, 75]);
        const transformDelta = doc.exportUpdates(before);
        // Lasso move only touches transform register, not point chunks.
        expect(transformDelta.byteLength).toBeLessThan(512);
      } finally {
        before.free();
      }
    } finally {
      doc.free();
    }
  });

  test('projects canvas entries and noteCollections in MetaCrdtDoc', () => {
    const now = '2026-12-29T12:00:00.000Z';
    const meta = MetaCrdtDoc.bootstrap(
      {
        meta: {
          id: 'ws-1',
          name: 'Lecture Notes',
          createdAt: now,
          updatedAt: now,
          version: WORKSPACE_FORMAT_VERSION,
        },
        collections: [],
        noteCollections: [{ id: 'col-1', name: 'Math', createdAt: now }],
        noteCollectionIds: {
          'notes/lecture-1.zcanvas': ['col-1'],
        },
        sources: [],
      },
      [
        {
          path: 'notes/lecture-1.zcanvas',
          kind: 'canvas',
          docId: 'doc-canvas-1',
        },
      ],
    );
    try {
      const projection = projectMetadata(meta);
      const entry = projection.entries.find(
        (e) => e.path === 'notes/lecture-1.zcanvas',
      );
      expect(entry).toEqual({
        path: 'notes/lecture-1.zcanvas',
        name: 'lecture-1.zcanvas',
        docId: 'doc-canvas-1',
        kind: 'canvas',
      });
      expect(
        projection.workspace.noteCollectionIds['notes/lecture-1.zcanvas'],
      ).toEqual(['col-1']);
    } finally {
      meta.free();
    }
  });
});

test('disk import deletes absent ink and restores tombstoned strokes with fresh identities', () => {
  const doc = new CanvasCrdtDoc('disk');
  try {
    doc.markInitialized({ id: 'disk' });
    doc.addStroke(makeStroke('original', 0, 25.123, 80.563));
    const file = parseCanvasFile(doc.toCanonicalJson());
    const before = doc.versionVector();
    try {
      doc.importCanvasFile(file);
      const after = doc.versionVector();
      try {
        expect(after.compare(before)).toBe(0);
      } finally {
        after.free();
      }
    } finally {
      before.free();
    }
    doc.importCanvasFile({ ...file, strokes: [] });
    expect(doc.toCanvasFile().strokes).toHaveLength(0);
    doc.importCanvasFile(file);
    const restored = parseCanvasFile(doc.toCanonicalJson()).strokes;
    expect(restored).toHaveLength(1);
    expect(restored[0].id).not.toBe('original');
    expect(restored[0].points).toEqual(file.strokes[0].points);
    expect(() => doc.addStroke(file.strokes[0])).toThrow('tombstoned');
  } finally {
    doc.free();
  }
});

test('embedded highlight items enforce delete-wins-over-move and undo restore with fresh IDs', () => {
  const a = new CanvasCrdtDoc('canvas-item-delete');
  const b = new CanvasCrdtDoc('canvas-item-delete');
  try {
    a.markInitialized({ paper: 'dots' });
    a.upsertItem({
      id: 'item-1',
      z: 0,
      kind: 'highlight',
      highlightId: 'hl-99',
      x: 48,
      y: 64,
      width: 360,
    });
    b.import(a.exportSnapshot());

    const va = a.versionVector();
    const vb = b.versionVector();
    try {
      // Replica A moves & resizes item-1; Replica B deletes item-1 concurrently.
      a.moveItem('item-1', { x: 180, y: 140, width: 480 });
      b.deleteItem('item-1');

      const deltaA = a.exportUpdates(va);
      const deltaB = b.exportUpdates(vb);
      a.import(deltaB);
      b.import(deltaA);
    } finally {
      va.free();
      vb.free();
    }

    expect(a.toCanonicalJson()).toBe(b.toCanonicalJson());
    expect(a.toCanvasFile().items).toHaveLength(0);
    // Tombstoned item ID cannot be resurrected directly.
    expect(() =>
      a.upsertItem({
        id: 'item-1',
        z: 0,
        kind: 'highlight',
        highlightId: 'hl-99',
        x: 48,
        y: 64,
        width: 360,
      }),
    ).toThrow('tombstoned');

    // Undo deletion by inserting a fresh UUID converges cleanly across replicas.
    const va2 = a.versionVector();
    try {
      a.upsertItem({
        id: 'item-1-restored',
        z: 0,
        kind: 'highlight',
        highlightId: 'hl-99',
        x: 48,
        y: 64,
        width: 360,
      });
      b.import(a.exportUpdates(va2));
    } finally {
      va2.free();
    }

    expect(a.toCanonicalJson()).toBe(b.toCanonicalJson());
    expect(b.toCanvasFile().items).toEqual([
      {
        id: 'item-1-restored',
        z: 0,
        kind: 'highlight',
        highlightId: 'hl-99',
        x: 48,
        y: 64,
        width: 360,
      },
    ]);
  } finally {
    a.free();
    b.free();
  }
});
