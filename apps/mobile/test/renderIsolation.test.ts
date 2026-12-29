import { expect, test } from 'bun:test';
import { ChangeSet } from '@codemirror/state';
import type { CanvasFile } from '@ziegel/canvas';
import { highlight } from '../../../packages/sync-core/test/data';
import type { Device } from '../src/api';
import {
  canvasPaneStateEqual,
  notePaneStateEqual,
  pdfPaneStateEqual,
  selectCanvasPaneState,
  selectNotePaneState,
  selectPdfPaneState,
  selectWorkspaceScreenState,
  workspaceScreenStateEqual,
} from '../src/workspace/paneSelectors';
import {
  subscribeWorkspaceSelector,
  workspaceStatus,
} from '../src/workspace/useWorkspace';
import { Workspace } from '../src/workspace/workspace';

async function until(check: () => boolean) {
  const start = Date.now();
  while (!check() && Date.now() - start < 2000) await Bun.sleep(5);
  expect(check()).toBe(true);
}

function memoryDevice(): Pick<
  Device,
  'read' | 'rows' | 'write' | 'ensure' | 'setPins' | 'socket' | 'upload'
> {
  const db = new Map<string, Map<string, string>>();
  return {
    async read(scope, key) {
      return db.get(scope)?.get(key) ?? null;
    },
    async rows(scope) {
      return [...(db.get(scope) ?? [])];
    },
    async write(scope, rows) {
      const table = db.get(scope) ?? new Map<string, string>();
      for (const [key, value] of rows) {
        if (value === null) table.delete(key);
        else table.set(key, value);
      }
      db.set(scope, table);
    },
    async setPins() {},
    async ensure() {
      return 1;
    },
    async socket() {
      throw new Error('Offline');
    },
    async upload() {},
  };
}

const pdfFile = { hash: 'a'.repeat(64), size: 1234, name: 'Paper.pdf' };
const secondPdfFile = { hash: 'b'.repeat(64), size: 4321, name: 'Other.pdf' };

test('changing canvas background or drawing strokes never triggers PdfPane, NotePane, or WorkspaceScreen rerenders', async () => {
  const ws = new Workspace(
    { id: 'ws-isolation', name: 'Isolation' },
    null,
    memoryDevice(),
  );
  await ws.open(true);

  const sourceId = ws.importPdf(pdfFile);
  const canvasId = ws.createCanvas('Scratchpad', 'dots');
  const noteId = ws.createNote('Reading notes');
  await until(() => !ws.saving);

  let rawWorkspaceNotifications = 0;
  const unsubRaw = ws.subscribe(() => {
    rawWorkspaceNotifications++;
  });
  rawWorkspaceNotifications = 0;

  let pdfRenders = 0;
  const unsubPdf = subscribeWorkspaceSelector(
    ws,
    (w) => selectPdfPaneState(w, sourceId, pdfFile.hash),
    () => {
      pdfRenders++;
    },
    pdfPaneStateEqual,
  );

  let screenRenders = 0;
  const unsubScreen = subscribeWorkspaceSelector(
    ws,
    (w) => selectWorkspaceScreenState(w, sourceId, pdfFile.hash, canvasId),
    () => {
      screenRenders++;
    },
    workspaceScreenStateEqual,
  );

  let noteRenders = 0;
  const unsubNote = subscribeWorkspaceSelector(
    ws,
    (w) => selectNotePaneState(w, noteId),
    () => {
      noteRenders++;
    },
    notePaneStateEqual,
  );

  let statusChanges = 0;
  const unsubStatus = subscribeWorkspaceSelector(
    ws,
    workspaceStatus,
    () => {
      statusChanges++;
    },
    Object.is,
  );

  // Scroll the PDF first (mutating workspace.positions silently), then cycle canvas paper.
  ws.position(pdfFile.hash, 3, 0.45);
  ws.editCanvas(canvasId, [{ kind: 'set-paper', paper: 'ruled' }]);
  ws.editCanvas(canvasId, [{ kind: 'set-paper', paper: 'grid' }]);
  ws.editCanvas(canvasId, [{ kind: 'set-paper', paper: 'plain' }]);
  ws.editCanvas(canvasId, [
    {
      kind: 'add-stroke',
      stroke: {
        id: '11111111-1111-4111-8111-111111111111',
        z: 0,
        ink: 'fountain',
        color: '#261f1aff',
        semanticColor: 'ink',
        seed: 7,
        createdMs: 1_700_000_000_000,
        transform: [1, 0, 0, 1, 0, 0],
        curve: 'uniform-cubic-v1',
        points: [
          [20, 40, 0, 4, 2, 1, 0.5, 0.4, 1.1, 1],
          [80, 90, 16, 5, 2, 1, 0.6, 0.4, 1.1, 1],
        ],
      },
    },
  ]);
  await until(() => !ws.saving);

  // Raw workspace notifications DID fire (saving start + flush finish),
  // confirming status updated while all unrelated panes stayed completely isolated.
  expect(rawWorkspaceNotifications).toBeGreaterThanOrEqual(2);
  expect(statusChanges).toBeGreaterThanOrEqual(2);
  expect(pdfRenders).toBe(0);
  expect(screenRenders).toBe(0);
  expect(noteRenders).toBe(0);

  unsubRaw();
  unsubPdf();
  unsubScreen();
  unsubNote();
  unsubStatus();
  ws.close();
});

test('creating new notes/canvases or editing unrelated sources does not rerender PdfPane, while editing its own highlights does', async () => {
  const ws = new Workspace(
    { id: 'ws-pdf-isolation', name: 'PDF Isolation' },
    null,
    memoryDevice(),
  );
  await ws.open(true);

  const primaryId = ws.importPdf(pdfFile);
  const otherId = ws.importPdf(secondPdfFile);
  await until(() => !ws.saving);

  let pdfRenders = 0;
  const unsubPdf = subscribeWorkspaceSelector(
    ws,
    (w) => selectPdfPaneState(w, primaryId, pdfFile.hash),
    () => {
      pdfRenders++;
    },
    pdfPaneStateEqual,
  );

  // Unrelated metadata changes rebuild workspace.projection, yet PdfPane stays isolated.
  ws.createCanvas('Another canvas');
  ws.createNote('Another note');
  const otherSource = ws.projection?.workspace.sources.find(
    (s) => s.id === otherId,
  );
  if (!otherSource) throw new Error('Missing other source');
  ws.updateSource(
    otherSource,
    { title: 'Renamed other paper', authors: [], year: '2026' },
    [],
  );
  await until(() => !ws.saving);
  expect(pdfRenders).toBe(0);

  // Adding a highlight on the open PDF source DOES notify PdfPane.
  const primarySource = ws.projection?.workspace.sources.find(
    (s) => s.id === primaryId,
  );
  if (!primarySource) throw new Error('Missing primary source');
  ws.highlight(primarySource, {
    ...highlight,
    id: 'hl-primary',
    sourceId: primaryId,
    attachmentSha256: pdfFile.hash,
  });
  await until(() => !ws.saving);
  expect(pdfRenders).toBe(1);

  unsubPdf();
  ws.close();
});

test('CanvasPane ignores unrelated PDF highlights and note edits, but updates when an embedded highlight changes', async () => {
  const ws = new Workspace(
    { id: 'ws-canvas-isolation', name: 'Canvas Isolation' },
    null,
    memoryDevice(),
  );
  await ws.open(true);

  const sourceId = ws.importPdf(pdfFile);
  const canvasId = ws.createCanvas('Lecture Canvas');
  const noteId = ws.createNote('Side Note');
  await until(() => !ws.saving);

  const source = ws.projection?.workspace.sources.find(
    (s) => s.id === sourceId,
  );
  if (!source) throw new Error('Missing source');
  const embeddedMark = {
    ...highlight,
    id: 'hl-embedded',
    sourceId,
    attachmentSha256: pdfFile.hash,
    annotation: 'Initial note',
  };
  ws.highlight(source, embeddedMark);
  await ws.embedHighlightInCanvas(canvasId, embeddedMark);
  await until(() => !ws.saving);

  let currentFile: CanvasFile | null =
    ws.canvases.get(canvasId)?.toCanvasFile() ?? null;
  const unwatch = ws.watchCanvas(canvasId, (file) => {
    currentFile = file;
  });

  let canvasRenders = 0;
  const unsubCanvas = subscribeWorkspaceSelector(
    ws,
    (w) => selectCanvasPaneState(w, canvasId, currentFile, true),
    () => {
      canvasRenders++;
    },
    canvasPaneStateEqual,
  );

  // Unrelated PDF highlight and Markdown note edit must NOT rerender CanvasPane.
  const latestSource = ws.projection?.workspace.sources.find(
    (s) => s.id === sourceId,
  );
  if (!latestSource) throw new Error('Missing latest source');
  ws.highlight(latestSource, {
    ...highlight,
    id: 'hl-unrelated',
    sourceId,
    attachmentSha256: pdfFile.hash,
    text: 'Not embedded in canvas',
  });
  await ws.openNote(noteId);
  const noteLen = ws.notes.get(noteId)?.text.length ?? 0;
  ws.editNote(
    noteId,
    ChangeSet.of({ from: noteLen, insert: 'Extra markdown text' }, noteLen),
  );
  await until(() => !ws.saving);
  expect(canvasRenders).toBe(0);

  // Updating the embedded highlight's comment DOES notify CanvasPane so its card stays synced.
  const refreshedSource = ws.projection?.workspace.sources.find(
    (s) => s.id === sourceId,
  );
  if (!refreshedSource) throw new Error('Missing refreshed source');
  ws.highlight(refreshedSource, {
    ...embeddedMark,
    annotation: 'Updated comment',
  });
  await until(() => !ws.saving);
  expect(canvasRenders).toBe(1);

  unsubCanvas();
  unwatch();
  ws.closeNote(noteId);
  ws.close();
});
