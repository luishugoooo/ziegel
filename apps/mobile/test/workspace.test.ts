import { expect, test } from 'bun:test';
import { ChangeSet, Text } from '@codemirror/state';
import {
  createNoteLinkIndex,
  withNoteIdentity,
} from '@ziegel/editor/markdown/syntax';
import { MetaCrdtDoc, projectMetadata, TextCrdtDoc } from '@ziegel/sync-core';
import {
  DEFAULT_MAX_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
  type Frame,
} from '@ziegel-app/sync-protocol';
import {
  highlight,
  source,
  workspace,
} from '../../../packages/sync-core/test/data';
import type { Device, Row } from '../src/api';
import { EditorBridge } from '../src/workspace/editorBridge';
import { selectPdfPaneState } from '../src/workspace/paneSelectors';
import { pinnedSources, Workspace } from '../src/workspace/workspace';
import {
  appendInkPoint,
  computePinchTransform,
  highlightLineRects,
  hit,
  PDF_PAGE_GAP,
  PDF_STACK_PADDING,
  randomId,
  rotate,
  simplifyFreehandPoints,
  strokeSvgPath,
  strokesBoundingRect,
  turnRect,
} from '../workspace/geometry';
import {
  buildVisualLines,
  findTargetLine,
  type RunBox,
} from '../workspace/pdf-selection';

async function until(check: () => boolean) {
  const start = Date.now();
  while (!check() && Date.now() - start < 2000) await Bun.sleep(5);
  expect(check()).toBe(true);
}
function memory() {
  const db = new Map<string, Map<string, string>>();
  const writes: Row[][] = [];
  let full = false;
  const device: Pick<
    Device,
    'read' | 'rows' | 'write' | 'ensure' | 'setPins' | 'socket' | 'upload'
  > = {
    async read(scope, key) {
      return db.get(scope)?.get(key) ?? null;
    },
    async rows(scope) {
      return [...(db.get(scope) ?? [])];
    },
    async write(scope, rows) {
      if (full) throw new Error('Storage full');
      writes.push(rows);
      const table = db.get(scope) ?? new Map<string, string>();
      for (const [key, value] of rows)
        if (value === null) table.delete(key);
        else table.set(key, value);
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
  return {
    device,
    writes,
    capacity: (ok: boolean) => {
      full = !ok;
    },
  };
}
const ref = { id: 'workspace', name: 'Test' };
const session = {
  origin: 'https://test.invalid',
  user: { id: 'me', email: 'me@example.org', name: 'Me' },
};
const file = { hash: 'a'.repeat(64), size: 1234, name: 'Example.pdf' };
test('local PDF, collection, annotation and note survive restart and a failed atomic save', async () => {
  const { device, capacity, writes } = memory();
  const p = new Workspace(ref, null, device, () => {});
  await p.open(true);
  const collection = p.collection('Papers');
  const id = p.importPdf(file, collection);
  const s = p.projection?.workspace.sources[0];
  if (!s || !p.projection) throw new Error('No source');
  expect(pinnedSources(p.projection, [`collection:${collection}`])).toEqual([
    s,
  ]);
  await until(() => !p.saving);
  p.highlight(s, { ...highlight, sourceId: id });
  await until(() => !p.saving);
  expect(p.noteEntries).toHaveLength(0);
  const updated = p.projection.workspace.sources[0];
  capacity(false);
  const noteId = p.createNote('Reader notes', {
    source: updated,
    citation: true,
    highlights: true,
  });
  await until(() => Boolean(p.writeError));
  expect(() => p.close()).toThrow();
  capacity(true);
  p.retry();
  await until(() => !p.saving);
  expect(writes.at(-1)).toHaveLength(2);
  p.close();
  const restored = new Workspace(ref, null, device, () => {});
  await restored.open();
  await restored.openNote(noteId);
  const saved = restored.projection?.workspace.sources[0];
  if (!saved) throw new Error('Missing PDF');
  expect(saved.highlights[0].text).toBe(highlight.text);
  expect(saved.collectionIds).toEqual([collection]);
  const note = restored.notes.get(noteId);
  expect(note?.text.toString()).toContain('![[hl:highlight]]');
  restored.updateSource(
    saved,
    { title: 'Revised title', authors: [], year: '2026' },
    [],
  );
  expect(note?.text.toString()).toContain('# Reader notes');
  expect(note?.text.toString()).toContain(`[@${saved.citekey}]`);
  expect(restored.projection?.workspace.sources[0].attachments[0]?.sha256).toBe(
    file.hash,
  );
  expect(restored.projection?.workspace.sources[0].collectionIds).toEqual([]);
  const other = restored.createNote('Synthesis');
  restored.embed(other, saved.highlights[0]);
  const synthesis = restored.notes.get(other);
  expect(synthesis?.text.toString()).toContain('![[hl:highlight]]');
  const before = [note, synthesis].map((doc) => doc?.text.toString());
  restored.highlight(saved, {
    ...saved.highlights[0],
    annotation: 'New comment',
  });
  expect(
    restored.projection?.workspace.sources[0].highlights[0].annotation,
  ).toBe('New comment');
  expect([note, synthesis].map((doc) => doc?.text.toString())).toEqual(before);
  restored.highlight(saved, saved.highlights[0], true);
  // Deletion leaves an unresolved reference, preserving independent note text.
  expect(note?.text.toString()).toContain('![[hl:highlight]]');
  expect(restored.projection?.workspace.sources[0].highlights).toHaveLength(0);
  await until(() => !restored.saving);
  restored.close();
});
test('desktop snapshots, offline outbox replay, reconnect, acknowledgements and viewer fencing', async () => {
  const { device } = memory();
  const desktop = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      sources: [
        source('a', {
          attachments: [
            {
              kind: 'pdf',
              path: 'sources/paper.pdf',
              sha256: file.hash,
            },
          ],
        }),
      ],
    },
    [
      { path: 'notes/a.md', docId: 'note', kind: 'text' },
      {
        path: 'sources/paper.pdf',
        docId: 'pdf',
        kind: 'blob',
        blobId: file.hash,
      },
    ],
  );
  const indexBlob = 'b'.repeat(64);
  desktop.pdfIndexes.set(file.hash, {
    schemaVersion: 2,
    blobId: indexBlob,
    noscoVersion: 'v1',
  });
  const text = new TextCrdtDoc('note');
  text.text.insert(0, '# Desktop\n');
  const replica = new Workspace(ref, session, device, () => {});
  for (const doc of [desktop, text])
    await replica.storage.saveDocument(ref.id, doc.docId, {
      seq: 1,
      historyGeneration: 'history',
      snapshot: doc.exportSnapshot(),
    });
  await replica.open();
  expect(selectPdfPaneState(replica, 'a').indexBlob).toBe(indexBlob);
  expect(replica.pdfIndexBlob('c'.repeat(64))).toBeUndefined();
  await replica.openNote('note');
  const paper = replica.projection?.workspace.sources[0];
  if (!paper) throw new Error('Missing paper');
  replica.highlight(paper, highlight);
  const received: string[] = [];
  const stop = replica.watchNote('note', (value) => received.push(value));
  replica.embed('note', highlight);
  const local = replica.notes.get('note');
  if (!local) throw new Error('Missing local note');
  expect(received).toEqual([local.text.toString()]);
  const length = local.text.length;
  replica.editNote(
    'note',
    ChangeSet.of(
      [
        { from: 2, to: 9, insert: 'Tablet 📚' },
        { from: length, insert: 'After the highlight.' },
      ],
      length,
    ),
  );
  expect(replica.notes.get('note')).toBe(local);
  expect(replica.noteSummaries[0].title).toBe('Tablet 📚');
  expect(received).toHaveLength(1);
  stop();
  await until(() => !replica.saving);
  expect(replica.storage.pending.size).toBe(3);
  replica.close();
  // Desktop edits the other end of the note while the tablet is offline.
  const version = text.versionVector();
  text.text.insert(0, 'Desktop edit\n');
  const remote = text.exportUpdates(version);
  version.free();
  const seen = new Set<string>();
  let noteSeq = 2;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, s) {
      if (!s.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, bytes) {
        const frame = decodeFrame(new Uint8Array(bytes as Buffer));
        const send = (f: Frame) => ws.send(encodeFrame(f));
        if (frame.type === 'hello')
          send({
            type: 'welcome',
            wireVersion: 2,
            loroFormatVersion: 1,
            historyGeneration: 'history',
            role: 'editor',
            workspaceId: ref.id,
            serverTime: 1,
            limits: { maxFrameBytes: 1000000, maxBlobBytes: 1000000 },
          });
        if (frame.type === 'subscribe') {
          const { docId } = frame;
          if (docId === 'note')
            send({
              type: 'update',
              seq: 2,
              docId,
              clientOpId: 'desktop',
              payload: remote,
            });
          send({
            type: 'catchup_done',
            docId,
            highWaterSeq: docId === 'note' ? 2 : 1,
          });
        }
        if (frame.type === 'update') {
          const { docId, clientOpId } = frame;
          const seq = docId === 'note' ? ++noteSeq : 2;
          (docId === 'note' ? text : desktop).import(frame.payload);
          seen.add(clientOpId);
          send({ ...frame, seq });
          send({ type: 'ack', seq, clientOpId, docId, duplicate: false });
          if (seen.size === 3) send({ type: 'role_changed', role: 'viewer' });
        }
      },
    },
  });
  device.socket = async () => `ws://127.0.0.1:${server.port}`;
  const restored = new Workspace(ref, session, device, () => {});
  const unwatch = restored.watchNote('note', (value) => received.push(value));
  try {
    await restored.open();
    expect(selectPdfPaneState(restored, 'a').indexBlob).toBe(indexBlob);
    await restored.openNote('note');
    await until(
      () => restored.role === 'viewer' && restored.storage.pending.size === 0,
    );
    expect(projectMetadata(desktop).workspace.sources[0].highlights).toEqual([
      highlight,
    ]);
    expect(text.text.toString()).toContain('![[hl:highlight]]');
    expect(restored.notes.get('note')?.text.toString()).toBe(
      text.text.toString(),
    );
    expect(text.text.toString()).toContain('Desktop edit');
    expect(text.text.toString()).toContain('# Tablet 📚');
    expect(text.text.toString()).toEndWith('After the highlight.');
    expect(received.at(-1)).toBe(text.text.toString());
    expect(seen.size).toBe(3);
    expect(() =>
      restored.editNote(
        'note',
        ChangeSet.of({ from: 0, insert: 'viewer edit' }, text.text.length),
      ),
    ).toThrow('read only');
  } finally {
    unwatch();
    restored.close();
    await server.stop(true);
    desktop.free();
    text.free();
  }
});
test('desktop note identities, edited titles and image assets survive a restart', async () => {
  const { device } = memory();
  const p = new Workspace(ref, null, device, () => {});
  await p.open(true);
  const id = p.createNote('Old title');
  const note = p.notes.get(id);
  if (!note) throw new Error('No note');
  const markdown = withNoteIdentity('# New title\n', 'stable-id');
  p.editNote(
    id,
    ChangeSet.of(
      { from: 0, to: note.text.length, insert: markdown },
      note.text.length,
    ),
  );
  const figure = { ...file, name: 'Figure.png' };
  const path = p.importNoteImage(figure);
  expect(p.importNoteImage(figure)).toBe(path);
  const other = p.importNoteImage({ ...figure, hash: 'b'.repeat(64) });
  expect(other).not.toBe(path);
  await until(() => !p.saving);
  p.close();
  const restored = new Workspace(ref, null, device, () => {});
  await restored.open();
  await restored.openNote(id);
  const index = createNoteLinkIndex(restored.noteSummaries);
  expect(index.resolve({ id: 'stable-id', title: 'Old title' })?.title).toBe(
    'New title',
  );
  expect(index.resolve({ title: 'new title' })?.path).toBe(`notes/${id}.md`);
  expect(restored.noteImages.get(path)).toBe(figure.hash);
  expect(restored.noteImages.get(other)).toBe('b'.repeat(64));
  expect(restored.noteImages.size).toBe(2);
  restored.close();
});
test('rotation round trips and stroke hit testing respect page coordinates', () => {
  const rect = { x: 0.25, y: 0.125, width: 0.5, height: 0.125 };
  for (const angle of [0, 90, 180, 270]) {
    expect(turnRect(turnRect(rect, angle), -angle)).toEqual(rect);
    expect(rotate(rotate({ x: 0.25, y: 0.125 }, angle), -angle)).toEqual({
      x: 0.25,
      y: 0.125,
    });
  }
  const stroke = {
    ...highlight,
    anchor: {
      kind: 'pdf' as const,
      page: 1,
      rects: [],
      strokes: [
        {
          width: 0.005,
          points: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
        },
      ],
    },
  };
  expect(hit(stroke, 1, { x: 0.5, y: 0.5 }, 500, 700)).toBe(true);
  expect(hit(stroke, 2, { x: 0.5, y: 0.5 }, 500, 700)).toBe(false);
});
test('metadata edits preserve the primary PDF and overlapping pins retain all PDFs until final unpin', async () => {
  const supplement = 'b'.repeat(64);
  const { device } = memory();
  const replica = new Workspace(ref, session, device, () => {});
  const doc = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      collections: [
        { id: 'topic', name: 'Topic', createdAt: '2026-01-01' },
        {
          id: 'child',
          parentId: 'topic',
          name: 'Section',
          createdAt: '2026-01-01',
        },
      ],
      sources: [
        source('a', {
          collectionIds: ['child'],
          attachments: [
            {
              kind: 'pdf',
              path: 'sources/paper.pdf',
              sha256: file.hash,
            },
            { kind: 'pdf', path: 'sources/supplement.pdf', sha256: supplement },
          ],
        }),
      ],
    },
    [
      {
        path: 'sources/paper.pdf',
        docId: 'pdf',
        kind: 'blob',
        blobId: file.hash,
      },
      {
        path: 'sources/supplement.pdf',
        docId: 'aaa',
        kind: 'blob',
        blobId: supplement,
      },
    ],
  );
  await replica.storage.saveDocument(ref.id, doc.docId, {
    seq: 1,
    historyGeneration: 'history',
    snapshot: doc.exportSnapshot(),
  });
  const pins: string[][] = [];
  device.setPins = async (_, hashes) => {
    pins.push(hashes);
  };
  let tries = 0;
  device.ensure = async () => {
    if (!tries++) throw new Error('Offline');
    return 1234;
  };
  await replica.open();
  const paper = replica.projection?.workspace.sources[0];
  if (!paper) throw new Error('Missing paper');
  replica.updateSource(
    paper,
    { title: 'Edited', authors: [], year: '2026' },
    paper.collectionIds,
  );
  replica.highlight(paper, { ...highlight, attachmentSha256: supplement });
  await until(() => !replica.saving);
  const updated = replica.projection?.workspace.sources[0];
  expect(updated?.title).toBe('Edited');
  expect(updated?.attachments[0]?.sha256).toBe(file.hash);
  expect(updated?.attachments[1]?.sha256).toBe(supplement);
  expect(updated?.highlights[0].attachmentSha256).toBe(supplement);
  replica.togglePin('collection:topic');
  await until(() => !!replica.pinError);
  await replica.fetchPins();
  expect(replica.pinError).toBe('');
  replica.togglePin('all');
  replica.togglePin('collection:topic');
  expect(pins).toEqual([[file.hash, supplement]]);
  replica.togglePin('all');
  await until(() => pins.length === 2);
  expect(pins[1]).toEqual([]);
  expect(tries).toBe(3);
  replica.close();
  doc.free();
});

test('workspace open is lazy and catalog scans release inactive document handles', async () => {
  const { device } = memory();
  const seed = new Workspace(ref, null, device);
  await seed.open(true);
  const ids = Array.from({ length: 40 }, (_, i) =>
    seed.createNote(`Paper ${i}`),
  );
  await until(() => !seed.saving);
  seed.close();
  const reads: string[] = [];
  const restored = new Workspace(ref, null, {
    ...device,
    async read(scope, key) {
      reads.push(key);
      return device.read(scope, key);
    },
  });
  await restored.open();
  expect(restored.notes.size).toBe(0);
  expect(reads.some((key) => ids.includes(key))).toBe(false);
  await Promise.all([restored.openNote(ids[0]), restored.openNote(ids[0])]);
  expect(reads.filter((key) => key === ids[0])).toHaveLength(1);
  expect(restored.notes.size).toBe(1);
  await restored.prepareCatalog();
  expect(restored.notes.size).toBe(1);
  expect(restored.noteSummaries.map((n) => n.title)).toContain('Paper 39');
  expect(restored.noteText(ids[24])).toContain('Paper 24');
  await restored.openNote(ids[1]);
  expect([...restored.notes.keys()]).toEqual([ids[1]]);
  restored.closeNote(ids[1]);
  expect(restored.notes.size).toBe(0);
  restored.close();
});

test('local edits coalesce, replay after interruption and checkpoint atomically after retry', async () => {
  const { device, writes, capacity } = memory();
  const p = new Workspace(ref, null, device);
  await p.open(true);
  const id = p.createNote('Log');
  await until(() => !p.saving);
  const baseline = writes.length;
  function append(workspace: Workspace, count: number) {
    const doc = workspace.notes.get(id);
    if (!doc) throw new Error('No note');
    for (let i = 0; i < count; i++) {
      const at = doc.text.length;
      workspace.editNote(id, ChangeSet.of({ from: at, insert: 'x' }, at));
    }
  }
  append(p, 32);
  await until(() => !p.saving);
  expect(writes.length - baseline).toBe(1);
  expect(writes.at(-1)?.[0][0]).toBe(`tail:${id}`);
  // Simulate process loss after a durable journal write, without close().
  const restored = new Workspace(ref, null, device);
  await restored.open();
  await restored.openNote(id);
  expect(restored.noteText(id)).toBe(`# Log\n\n${'x'.repeat(32)}`);
  capacity(false);
  append(restored, 35);
  await until(() => !!restored.writeError);
  expect(() => restored.close()).toThrow();
  capacity(true);
  restored.retry();
  await until(() => !restored.saving);
  expect(
    writes.some(
      (rows) =>
        rows.some(([key, val]) => key === `tail:${id}` && val === null) &&
        rows.some(([key]) => key === id),
    ),
  ).toBe(true);
  restored.close();
  p.close();
  const again = new Workspace(ref, null, device);
  await again.open();
  await again.openNote(id);
  expect(again.noteText(id)).toBe(`# Log\n\n${'x'.repeat(67)}`);
  again.close();
});

test('ink decimation retains endpoints and meaningful movement', () => {
  const points = [{ x: 0, y: 0 }];
  for (let i = 1; i <= 100; i++)
    appendInkPoint(points, { x: i / 100000, y: 0 }, 1000, 1000);
  expect(points.length).toBe(2);
  appendInkPoint(points, { x: 0.001, y: 0 }, 1000, 1000, true);
  expect(points.at(-1)).toEqual({ x: 0.001, y: 0 });
});

test('edits during a native write form a second durable batch even after leaving the note', async () => {
  const { device, writes } = memory();
  const p = new Workspace(ref, null, device);
  await p.open(true);
  const id = p.createNote('Draft');
  await until(() => !p.saving);
  const before = writes.length;
  const write = device.write;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let blocked = false;
  device.write = async (scope, rows) => {
    blocked = true;
    await gate;
    return write(scope, rows);
  };
  function append(insert: string) {
    const at = p.noteText(id)?.length ?? 0;
    p.editNote(id, ChangeSet.of({ from: at, insert }, at));
  }
  append('A');
  await until(() => blocked);
  for (const letter of 'BCDEFG') append(letter);
  p.closeNote(id);
  expect(p.saving).toBe(true);
  resume();
  await until(() => !p.saving);
  expect(writes.length - before).toBe(2);
  expect(p.notes.size).toBe(0);
  await p.openNote(id);
  expect(p.noteText(id)).toBe('# Draft\n\nABCDEFG');
  p.close();
});

test('dismissing a pending annotation does not modify or retain its destination', async () => {
  const { device } = memory();
  const p = new Workspace(ref, null, device);
  await p.open(true);
  const sourceId = p.importPdf(file);
  const paper = p.projection?.workspace.sources[0];
  if (!paper) throw new Error('No paper');
  const mark = { ...highlight, sourceId };
  p.highlight(paper, mark);
  const target = p.createNote('Destination');
  const active = p.createNote('Active');
  await until(() => !p.saving);
  const abort = new AbortController();
  const pending = p.embedInNote(target, mark, abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow();
  expect([...p.notes.keys()]).toEqual([active]);
  await p.openNote(target);
  expect(p.noteText(target)).toBe('# Destination\n\n');
  p.close();
});

test('rejected sync frames preserve queued edits, the active note and manifest', async () => {
  const { device } = memory();
  const replica = new Workspace(ref, session, device);
  const desktop = MetaCrdtDoc.bootstrap(workspace, []);
  await replica.storage.saveDocument(ref.id, desktop.docId, {
    seq: 1,
    historyGeneration: 'history',
    snapshot: desktop.exportSnapshot(),
  });
  await replica.open();
  const id = replica.createNote('Original');
  const append = (value: string) => {
    const length = replica.noteText(id)?.length ?? 0;
    replica.editNote(id, ChangeSet.of({ from: length, insert: value }, length));
  };
  append('before');
  const oversized = 'x'.repeat(DEFAULT_MAX_FRAME_BYTES);
  const previous = replica.notes.get(id);
  let observed: TextCrdtDoc | undefined;
  const unsubscribe = replica.subscribe((p) => {
    observed = p.notes.get(id);
  });
  expect(() => append(oversized)).toThrow('Frame exceeds maximum size');
  unsubscribe();
  expect(observed).not.toBe(previous);
  expect(observed).toBe(replica.notes.get(id));
  const before = '# Original\n\nbefore';
  expect(replica.noteText(id)).toBe(before);
  expect(replica.notes.get(id)?.text.toString()).toBe(before);
  expect(() => replica.createNote(oversized)).toThrow(
    'Frame exceeds maximum size',
  );
  // The caller handles the exception without a duplicate workspace banner.
  expect(replica.error).toBe('');
  expect([...replica.notes.keys()]).toEqual([id]);
  expect(replica.noteEntries.map((entry) => entry.docId)).toEqual([id]);
  append(' after');
  replica.collection('Still writable');
  await until(() => !replica.saving);
  const text = new TextCrdtDoc(id);
  const entries = await replica.storage.listOutbox();
  expect(entries).toHaveLength(5);
  for (const entry of entries)
    (entry.docId === id ? text : desktop).import(entry.payload);
  expect(text.text.toString()).toBe(`${before} after`);
  expect(replica.noteText(id)).toBe(text.text.toString());
  expect(replica.projection).toEqual(projectMetadata(desktop));
  expect(replica.noteEntries).toHaveLength(1);
  replica.close();
  text.free();
  desktop.free();
}, 30000);

test('mobile rejects missing schema on open and fences invalid remote workspace versions', async () => {
  const { device } = memory();
  const broken = new Workspace(ref, null, device);
  const doc = MetaCrdtDoc.bootstrap(workspace, []);
  doc.meta.delete('appSchemaVersion');
  await broken.storage.saveDocument(ref.id, doc.docId, {
    seq: 0,
    snapshot: doc.exportSnapshot(),
  });
  await expect(broken.open()).rejects.toThrow('Unsupported app schema');
  broken.close();
  doc.free();

  const remoteMemory = memory();
  const synced = new Workspace(ref, session, remoteMemory.device);
  const valid = MetaCrdtDoc.bootstrap(workspace, []);
  await synced.storage.saveDocument(ref.id, valid.docId, {
    seq: 1,
    snapshot: valid.exportSnapshot(),
  });
  await synced.open();
  expect(synced.writable).toBe(true);
  const client = (
    synced as unknown as {
      client?: {
        options: { onDocument?: (id: string, snapshot: Uint8Array) => void };
      };
    }
  ).client;
  valid.setWorkspaceMeta({ version: 3 });
  client?.options.onDocument?.(valid.docId, valid.exportSnapshot());
  expect(synced.projection).toBeUndefined();
  expect(synced.writable).toBe(false);
  expect(synced.state.status).toBe('fenced-update-required');
  expect(() => synced.collection('Should fail')).toThrow('read only');
  expect(synced.saving).toBe(false);
  synced.close();
  valid.free();
});

test('mobile image import targets projected notes/assets winner and deletion accepts valid persisted annotations', async () => {
  const { device } = memory();
  const doc = MetaCrdtDoc.bootstrap(
    {
      ...workspace,
      sources: [
        source('a', {
          attachments: [
            { kind: 'pdf', path: 'sources/paper.pdf', sha256: file.hash },
          ],
          highlights: [
            {
              ...highlight,
              id: 'orphaned-hl',
              sourceId: 'a',
              // Simulate a persisted annotation whose original attachment was detached.
              attachmentSha256: 'c'.repeat(64),
              anchor: {
                kind: 'pdf',
                page: 1,
                rects: [],
                strokes: [
                  {
                    width: 0.15,
                    points: [
                      { x: 0.1, y: 0.1 },
                      { x: 0.2, y: 0.2 },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      ],
    },
    [
      { path: 'notes', kind: 'folder', docId: 'notes-root' },
      { path: 'sources', kind: 'folder', docId: 'sources-root' },
      {
        path: 'sources/paper.pdf',
        kind: 'blob',
        docId: 'paper-doc',
        blobId: file.hash,
      },
    ],
  );
  const notesRoot = doc.manifest
    .roots()
    .find((node) => node.data.get('docId') === 'notes-root');
  if (!notesRoot) throw new Error('Missing notes root');
  doc.createManifestEntry(
    { docId: 'z', kind: 'folder', name: 'assets' },
    notesRoot.id,
  );
  doc.createManifestEntry(
    { docId: 'a', kind: 'folder', name: 'assets' },
    notesRoot.id,
  );

  const replica = new Workspace(ref, null, device);
  await replica.storage.saveDocument(ref.id, doc.docId, {
    seq: 0,
    snapshot: doc.exportSnapshot(),
  });
  await replica.open();

  const imgPath = replica.importNoteImage({
    hash: 'b'.repeat(64),
    size: 42,
    name: 'diagram.png',
  });
  expect(imgPath).toMatch(/^notes\/assets\/[^/]+\.png$/);
  expect(replica.noteImages.get(imgPath)).toBe('b'.repeat(64));

  const persisted = replica.projection?.workspace.sources[0];
  if (!persisted) throw new Error('Missing source');
  expect(persisted.highlights).toHaveLength(1);
  // Deleting a persisted annotation whose attachment was detached must succeed.
  replica.highlight(persisted, persisted.highlights[0], true);
  expect(replica.projection?.workspace.sources[0].highlights).toHaveLength(0);

  await until(() => !replica.saving);
  replica.close();
  doc.free();

  // Mixed-case notes/Assets folder must fail explicitly instead of returning a broken image path.
  const mixedMemory = memory();
  const mixedDoc = MetaCrdtDoc.bootstrap(workspace, [
    { path: 'notes', kind: 'folder', docId: 'notes-root' },
  ]);
  const mixedNotes = mixedDoc.manifest
    .roots()
    .find((node) => node.data.get('docId') === 'notes-root');
  if (!mixedNotes) throw new Error('Missing notes root');
  mixedDoc.createManifestEntry(
    { docId: 'a-upper', kind: 'folder', name: 'Assets' },
    mixedNotes.id,
  );
  const mixedReplica = new Workspace(ref, null, mixedMemory.device);
  await mixedReplica.storage.saveDocument(ref.id, mixedDoc.docId, {
    seq: 0,
    snapshot: mixedDoc.exportSnapshot(),
  });
  await mixedReplica.open();
  expect(() =>
    mixedReplica.importNoteImage({
      hash: 'd'.repeat(64),
      size: 42,
      name: 'broken.png',
    }),
  ).toThrow('Folder unavailable: notes/assets');
  mixedReplica.close();
  mixedDoc.free();
});

test('canvas notes create, edit, embed highlights, rollback invalid ops, and survive restart without polluting Markdown catalog', async () => {
  const { device } = memory();
  const p = new Workspace(ref, null, device, () => {});
  await p.open(true);
  const srcId = p.importPdf(file);
  const s = p.projection?.workspace.sources[0];
  if (!s) throw new Error('Missing source');
  p.highlight(s, { ...highlight, sourceId: srcId });
  await until(() => !p.saving);

  const canvasId = p.createCanvas('Lecture 1: Proofs', 'dots');
  const duplicateId = p.createCanvas('Lecture 1: Proofs', 'ruled');
  expect(p.canvasEntries).toHaveLength(2);
  expect(p.noteEntries).toHaveLength(0);
  expect(p.canvasEntries.map((e) => e.name).sort()).toEqual([
    'Lecture 1 Proofs 2.zcanvas',
    'Lecture 1 Proofs.zcanvas',
  ]);
  expect(p.isCanvas(canvasId)).toBe(true);
  expect(p.isCanvas(duplicateId)).toBe(true);

  await p.openCanvas(canvasId);
  p.editCanvas(canvasId, [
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
    { kind: 'set-paper', paper: 'grid' },
  ]);

  // Invalid op must roll back cleanly without corrupting existing strokes.
  expect(() =>
    p.editCanvas(canvasId, [
      {
        kind: 'transform-stroke',
        id: '11111111-1111-4111-8111-111111111111',
        transform: [0, 0, 0, 0, 0, 0],
      },
    ]),
  ).toThrow();

  const savedSource = p.projection?.workspace.sources[0];
  if (!savedSource) throw new Error('Missing source');
  await p.embedHighlightInCanvas(canvasId, savedSource.highlights[0]);

  await p.prepareCatalog();
  expect(p.noteText(canvasId)).toBeUndefined();
  expect(p.noteSummaries).toHaveLength(0);

  await until(() => !p.saving);
  p.close();

  const restored = new Workspace(ref, null, device, () => {});
  await restored.open();
  await restored.openCanvas(canvasId);
  const loaded = restored.canvases.get(canvasId)?.toCanvasFile();
  expect(loaded?.paper).toBe('grid');
  expect(loaded?.strokes).toHaveLength(1);
  expect(loaded?.strokes[0].id).toBe('11111111-1111-4111-8111-111111111111');
  expect(loaded?.items).toHaveLength(1);
  expect(loaded?.items[0].highlightId).toBe(highlight.id);
  restored.close();
});

test('randomId generates valid UUID v4 even when crypto.randomUUID is unavailable', () => {
  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  expect(randomId()).toMatch(uuidPattern);

  const original = crypto.randomUUID;
  Object.defineProperty(crypto, 'randomUUID', {
    value: undefined,
    configurable: true,
  });
  try {
    const a = randomId();
    const b = randomId();
    expect(a).toMatch(uuidPattern);
    expect(b).toMatch(uuidPattern);
    expect(a).not.toBe(b);
  } finally {
    Object.defineProperty(crypto, 'randomUUID', {
      value: original,
      configurable: true,
    });
  }
});

test('vector stroke simplification, SVG paths, bounds, and line rect merging produce valid PDF anchors', () => {
  const dense = Array.from({ length: 20 }, (_, i) => ({
    x: 0.1 + i * 0.02,
    y: 0.2 + (i === 10 ? 0.05 : 0),
  }));
  const simplified = simplifyFreehandPoints(dense, 0.002, 1.3);
  expect(simplified.length).toBeLessThan(dense.length);
  expect(simplified[0]).toEqual({ x: 0.1, y: 0.2 });
  expect(simplified.at(-1)).toEqual({ x: 0.48, y: 0.2 });

  const path = strokeSvgPath(simplified, 0, 612, 792);
  expect(path.startsWith('M ')).toBe(true);
  expect(path).toContain(' Q ');

  const bounds = strokesBoundingRect(
    [{ style: 'pen', width: 0.0035, points: simplified }],
    792 / 612,
  );
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(1);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(1);

  const merged = highlightLineRects(
    [
      { x: 0.1, y: 0.2, width: 0.15, height: 0.02 },
      { x: 0.25, y: 0.201, width: 0.2, height: 0.019 },
      { x: 0.1, y: 0.25, width: 0.3, height: 0.02 },
    ],
    1.3,
  );
  expect(merged).toHaveLength(2);
  expect(merged[0].width).toBeCloseTo(0.35, 3);
});

test('visual line selection keeps drags within a column on multi-column layouts', () => {
  const run = (
    left: number,
    right: number,
    top: number,
    bottom: number,
  ): RunBox => ({
    hitTarget: true,
    orientation: 'horizontal',
    ascending: true,
    left,
    right,
    top,
    bottom,
    breakBefore: false,
  });
  const lines = buildVisualLines([
    run(20, 200, 100, 116),
    run(20, 180, 122, 138),
    run(280, 460, 100, 116),
    run(280, 460, 122, 138),
  ]);
  expect(lines).toHaveLength(4);
  const leftLine = findTargetLine(lines, 100, 108, 'horizontal');
  expect(leftLine?.inlineStart).toBe(20);
  const rightLine = findTargetLine(lines, 350, 108, 'horizontal');
  expect(rightLine?.inlineStart).toBe(280);
  // Staying in left column near gap does not jump into right column.
  const stayLeft = findTargetLine(lines, 215, 108, 'horizontal', leftLine);
  expect(stayLeft?.inlineStart).toBe(20);
});

test('crossing WebView and remote edits retain UTF-16 offsets and converge', () => {
  const host = new EditorBridge(true);
  const editor = new EditorBridge(false);
  let a = Text.of(['A😀B']);
  let b = a;
  const remote = ChangeSet.of({ from: 1, insert: 'r' }, a.length);
  const first = ChangeSet.of({ from: 1, insert: 'x' }, b.length);
  const second = ChangeSet.of(
    { from: 2, to: 4, insert: '😊' },
    first.newLength,
  );
  const sent = host.send(remote);
  const edits = [editor.send(first), editor.send(second)];
  a = remote.apply(a);
  b = second.apply(first.apply(b));
  for (const edit of edits) a = host.receive(edit, a.length).apply(a);
  b = editor.receive(sent, b.length).apply(b);
  host.acknowledge(sent.seq);
  editor.acknowledge(edits[1].seq);
  expect(a.toString()).toBe('Arx😊B');
  expect(b.toString()).toBe(a.toString());
  expect(() => host.receive(edits[0], a.length)).toThrow(
    'Missing editor changes',
  );
});

test('closing a canvas drains final native revisions before freeing its replica', async () => {
  const { device } = memory();
  const ws = new Workspace(ref, null, device);
  await ws.open(true);
  const id = ws.createCanvas('Lab');
  await until(() => !ws.saving);
  const release = ws.holdCanvas(id);
  ws.finishCanvasSession(
    Promise.resolve()
      .then(() => {
        ws.editCanvas(id, [{ kind: 'set-paper', paper: 'ruled' }]);
      })
      .finally(release),
  );
  ws.closeCanvas(id);
  expect(() => ws.close()).toThrow('Wait for local changes');
  await ws.drainCanvasSessions();
  ws.close();
  const restored = new Workspace(ref, null, device);
  await restored.open();
  await restored.openCanvas(id);
  expect(restored.canvases.get(id)?.paper).toBe('ruled');
  restored.close();
});

test('canvas embedded highlights place in viewport without stacking, resize/move, delete without removing source highlight, and undo cleanly', async () => {
  const { device } = memory();
  const ws = new Workspace(ref, null, device, () => {});
  await ws.open(true);
  const srcId = ws.importPdf(file);
  const s = ws.projection?.workspace.sources[0];
  if (!s) throw new Error('Missing source');

  const hl1 = {
    ...highlight,
    id: 'hl-a',
    sourceId: srcId,
    text: 'First quote',
  };
  const hl2 = {
    ...highlight,
    id: 'hl-b',
    sourceId: srcId,
    text: 'Second quote',
  };
  ws.highlight(s, hl1);
  ws.highlight(s, hl2);
  await until(() => !ws.saving);

  const canvasId = ws.createCanvas('Reading Notes');
  await ws.openCanvas(canvasId);
  const unregister = ws.registerCanvasViewport(canvasId, async () => ({
    minY: 500,
    maxY: 1100,
  }));

  const savedSource = ws.projection?.workspace.sources[0];
  if (!savedSource) throw new Error('Missing saved source');
  const first = await ws.embedHighlightInCanvas(
    canvasId,
    savedSource.highlights[0],
  );
  const second = await ws.embedHighlightInCanvas(
    canvasId,
    savedSource.highlights[1],
  );
  unregister();

  // Both embeds land inside the visible viewport and do not stack on top of each other.
  expect(first.y).toBeGreaterThanOrEqual(500);
  expect(first.y).toBeLessThan(1100);
  expect(second.y).toBeGreaterThanOrEqual(500);
  expect(second.y).toBeLessThan(1100);
  expect(
    Math.abs(first.x - second.x) >= 20 || Math.abs(first.y - second.y) >= 20,
  ).toBe(true);

  // Move and resize the first embedded card.
  ws.editCanvas(canvasId, [
    {
      kind: 'move-item',
      id: first.id,
      placement: { x: 140, y: 620, width: 520 },
    },
  ]);

  // Delete the first embedded card from the canvas; source PDF highlight MUST stay intact.
  ws.editCanvas(canvasId, [{ kind: 'delete-item', id: first.id }]);
  expect(
    ws.canvases
      .get(canvasId)
      ?.toCanvasFile()
      .items.map((item) => item.id),
  ).toEqual([second.id]);
  expect(
    ws.projection?.workspace.sources[0].highlights.map((h) => h.id).sort(),
  ).toEqual(['hl-a', 'hl-b']);

  // Undo deletion by upserting a fresh UUID (avoiding permanent CRDT tombstone reuse).
  const restoredId = crypto.randomUUID();
  ws.editCanvas(canvasId, [
    {
      kind: 'upsert-item',
      item: {
        ...first,
        id: restoredId,
        x: 140,
        y: 620,
        width: 520,
      },
    },
  ]);
  await until(() => !ws.saving);
  ws.close();

  const reloaded = new Workspace(ref, null, device, () => {});
  await reloaded.open();
  await reloaded.openCanvas(canvasId);
  const loadedItems =
    reloaded.canvases.get(canvasId)?.toCanvasFile().items ?? [];
  expect(loadedItems).toHaveLength(2);
  const restoredItem = loadedItems.find((item) => item.id === restoredId);
  expect(restoredItem).toEqual({
    id: restoredId,
    z: first.z,
    kind: 'highlight',
    highlightId: first.highlightId,
    x: 140,
    y: 620,
    width: 520,
  });
  reloaded.close();
});

test('computePinchTransform matches settled scroll bounds and compensates native scroll drift', () => {
  const viewportWidth = 820;
  const viewportHeight = 1000;
  const ratio = 792 / 612;
  const pageCount = 3;

  const makeSnapshot = (
    startZoom: number,
    pageIndex: number,
    scrollLeft: number,
    scrollTop: number,
    midX: number,
    midY: number,
  ) => {
    const startPageWidth = (viewportWidth - PDF_STACK_PADDING * 2) * startZoom;
    const startNodeHeight = startPageWidth * ratio;
    const startStackWidth = Math.max(
      viewportWidth,
      startPageWidth + PDF_STACK_PADDING * 2,
    );
    const startNodeOffsetLeft = (startStackWidth - startPageWidth) / 2;
    const startNodeOffsetTop =
      PDF_STACK_PADDING + pageIndex * (startNodeHeight + PDF_PAGE_GAP);
    const startStackHeight =
      PDF_STACK_PADDING * 2 + pageCount * (startNodeHeight + PDF_PAGE_GAP);
    const originX = scrollLeft + midX;
    const originY = scrollTop + midY;
    return {
      startNodeOffsetLeft,
      snapshot: {
        viewportWidth,
        viewportHeight,
        startPageWidth,
        startNodeOffsetTop,
        startNodeHeight,
        startStackHeight,
        pageIndex,
        pageCount,
        anchorXFrac: (originX - startNodeOffsetLeft) / startPageWidth,
        anchorYFrac: (originY - startNodeOffsetTop) / startNodeHeight,
        originX,
        originY,
      },
    };
  };

  // Identity at start of pinch.
  const identity = makeSnapshot(1, 0, 0, 0, 250, 300);
  const startResult = computePinchTransform(
    identity.snapshot,
    1,
    250,
    300,
    0,
    0,
  );
  expect(startResult.scale).toBeCloseTo(1, 6);
  expect(startResult.tx).toBeCloseTo(0, 6);
  expect(startResult.ty).toBeCloseTo(0, 6);

  // Zooming out from 2x scrolled right to 1x smoothly settles page left at padding (no snap on release).
  const zoomOut = makeSnapshot(2, 0, 600, 200, 400, 400);
  const outResult = computePinchTransform(
    zoomOut.snapshot,
    1,
    400,
    400,
    600,
    200,
  );
  const previewLeftEdge =
    zoomOut.snapshot.originX +
    (zoomOut.startNodeOffsetLeft - zoomOut.snapshot.originX) * outResult.scale +
    outResult.tx -
    600;
  expect(outResult.clampedScrollLeft).toBe(0);
  expect(previewLeftEdge).toBeCloseTo(PDF_STACK_PADDING, 5);

  // Zooming out below 1x centers the page horizontally during preview rather than snapping on release.
  const subOne = makeSnapshot(1, 0, 0, 0, 200, 300);
  const subResult = computePinchTransform(subOne.snapshot, 0.6, 200, 300, 0, 0);
  const expectedWidth = (viewportWidth - PDF_STACK_PADDING * 2) * 0.6;
  const expectedCenteredLeft = (viewportWidth - expectedWidth) / 2;
  const subPreviewLeft =
    subOne.snapshot.originX +
    (subOne.startNodeOffsetLeft - subOne.snapshot.originX) * subResult.scale +
    subResult.tx;
  expect(subPreviewLeft).toBeCloseTo(expectedCenteredLeft, 5);

  // Mid-pinch native scroll drift is cancelled out identically in screen coordinates.
  const base = computePinchTransform(identity.snapshot, 1.8, 280, 320, 0, 0);
  const drifted = computePinchTransform(
    identity.snapshot,
    1.8,
    280,
    320,
    45,
    110,
  );
  expect(drifted.tx - 45).toBeCloseTo(base.tx, 6);
  expect(drifted.ty - 110).toBeCloseTo(base.ty, 6);
});
