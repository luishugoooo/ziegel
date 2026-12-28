import { expect, spyOn, test } from 'bun:test';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  META_DOC_ID,
} from '@ziegel-app/sync-protocol';
import {
  APP_SCHEMA_VERSION,
  type DurableDocument,
  MetaCrdtDoc,
  type OutboxEntry,
  SyncClient,
  type SyncState,
  type SyncStorageAdapter,
  TextCrdtDoc,
} from '../src/index.js';
import { workspace } from './data.js';

const note = 'note';
const key = (workspaceId: string, docId: string) =>
  JSON.stringify([workspaceId, docId]);

class MemoryStorage implements SyncStorageAdapter {
  readonly documents = new Map<string, DurableDocument>();
  readonly outbox = new Map<string, OutboxEntry[]>();
  beforeSave?: (docId: string) => Promise<void>;

  async loadDocument(workspaceId: string, docId: string) {
    return this.documents.get(key(workspaceId, docId));
  }

  async saveDocument(
    workspaceId: string,
    docId: string,
    value: DurableDocument,
  ) {
    await this.beforeSave?.(docId);
    this.documents.set(key(workspaceId, docId), value);
  }

  async appendOutbox(workspaceId: string, entry: OutboxEntry) {
    this.outbox.set(workspaceId, [
      ...(this.outbox.get(workspaceId) ?? []),
      entry,
    ]);
  }

  async listOutbox(workspaceId: string) {
    return [...(this.outbox.get(workspaceId) ?? [])];
  }

  async removeOutbox(workspaceId: string, id: string) {
    this.outbox.set(
      workspaceId,
      (this.outbox.get(workspaceId) ?? []).filter(
        (entry) => entry.clientOpId !== id,
      ),
    );
  }
}

class Socket extends EventTarget {
  binaryType: BinaryType = 'blob';
  readyState = 0;
  sent: Frame[] = [];
  send(data: Uint8Array) {
    this.sent.push(decodeFrame(data));
  }
  close() {
    this.dispatchEvent(new Event('close'));
  }
  receive(...frames: Frame[]) {
    for (const frame of frames)
      this.dispatchEvent(
        new MessageEvent('message', { data: encodeFrame(frame) }),
      );
  }
  frames<T extends Frame['type']>(type: T): Frame<T>[] {
    return this.sent.filter((frame): frame is Frame<T> => frame.type === type);
  }
}

function harness(
  storage = new MemoryStorage(),
  prepareSend?: ConstructorParameters<typeof SyncClient>[0]['prepareSend'],
) {
  const sockets: Socket[] = [];
  const projected: string[] = [];
  const states: SyncState[] = [];
  const pendingWork: number[] = [];
  const errors: unknown[] = [];
  const client = new SyncClient({
    workspaceId: workspace.meta.id,
    clientId: 'test-client',
    appVersion: '0.1.0',
    storage,
    prepareSend,
    openSocket: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    },
    onState: (state) => states.push(state),
    onPendingWork: (count) => pendingWork.push(count),
    onDocument: (id) => projected.push(id),
    onError: (error) => errors.push(error),
  });
  return { client, storage, sockets, states, pendingWork, errors, projected };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(2);
  expect(predicate()).toBe(true);
}

const welcome: Frame<'welcome'> = {
  type: 'welcome',
  wireVersion: 2,
  loroFormatVersion: 1,
  historyGeneration: 'gen-1',
  role: 'editor',
  workspaceId: workspace.meta.id,
  serverTime: 1,
  limits: { maxFrameBytes: 100_000, maxBlobBytes: 100_000 },
};
const snapshot = (
  docId: string,
  cutoffSeq: number,
  payload: Uint8Array,
): Frame<'snapshot_chunk'> => ({
  type: 'snapshot_chunk',
  chunkIndex: 0,
  chunkCount: 1,
  totalBytes: payload.length,
  docId,
  cutoffSeq,
  payload,
});
const update = (
  docId: string,
  seq: number,
  payload: Uint8Array,
  clientOpId = 'remote',
): Frame<'update'> => ({
  type: 'update',
  docId,
  seq,
  payload,
  clientOpId,
});
const done = (docId: string, highWaterSeq: number): Frame<'catchup_done'> => ({
  type: 'catchup_done',
  docId,
  highWaterSeq,
});

async function connect(
  h: ReturnType<typeof harness>,
  options: Partial<Frame<'welcome'>> = {},
) {
  h.client.start();
  await until(() => h.sockets.length > 0);
  await Promise.resolve();
  const socket = h.sockets.at(-1);
  if (!socket) throw new Error('Missing socket');
  socket.dispatchEvent(new Event('open'));
  expect(socket.frames('hello')).toHaveLength(1);
  socket.receive({ ...welcome, ...options });
  return socket;
}

async function catchUpMeta(socket: Socket, meta: MetaCrdtDoc, afterSeq = 0) {
  await until(() =>
    socket.frames('subscribe').some((frame) => frame.docId === META_DOC_ID),
  );
  expect(socket.frames('subscribe')[0].afterSeq).toBe(afterSeq);
  if (afterSeq === 0)
    socket.receive(snapshot(META_DOC_ID, 1, meta.exportSnapshot()));
  socket.receive(done(META_DOC_ID, 1));
}

test('catches up server metadata before flushing or projecting, and fences newer schemas', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const base = meta.versionVector();
  meta.setWorkspaceMeta({ name: 'My offline edit' });
  await h.client.enqueue(META_DOC_ID, meta.exportUpdates(base), 'offline');
  const serverMeta = MetaCrdtDoc.bootstrap(workspace, []);
  const serverBase = serverMeta.versionVector();
  try {
    const socket = await connect(h);
    await until(() => socket.frames('subscribe').length === 1);
    socket.receive(snapshot(META_DOC_ID, 1, serverMeta.exportSnapshot()));
    await until(
      () =>
        h.storage.documents.get(key(welcome.workspaceId, META_DOC_ID))?.seq ===
        1,
    );
    expect(h.client.state.status).toBe('catching-up');
    expect(socket.frames('update')).toHaveLength(0);
    expect(h.projected).toEqual([]);
    serverMeta.meta.set('appSchemaVersion', APP_SCHEMA_VERSION + 1);
    socket.receive(
      update(META_DOC_ID, 2, serverMeta.exportUpdates(serverBase)),
      done(META_DOC_ID, 2),
    );
    await until(() => h.client.state.status === 'fenced-update-required');
    expect(socket.frames('update')).toHaveLength(0);
    expect(h.projected).toEqual([]);
    expect(
      (await h.storage.listOutbox(welcome.workspaceId)).map(
        (entry) => entry.clientOpId,
      ),
    ).toEqual(['offline']);
  } finally {
    h.client.stop();
  }
});

test('live schema fencing persists the cursor but suppresses projection and further writes', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => h.projected.length === 1);
    const base = meta.versionVector();
    meta.meta.set('appSchemaVersion', APP_SCHEMA_VERSION + 1);
    socket.receive(update(META_DOC_ID, 2, meta.exportUpdates(base)));
    await until(() => h.client.state.status === 'fenced-update-required');
    expect(h.projected).toEqual([META_DOC_ID]);
    await until(
      () =>
        h.storage.documents.get(key(welcome.workspaceId, META_DOC_ID))?.seq ===
        2,
    );
    await expect(
      h.client.enqueue(META_DOC_ID, meta.exportUpdates(base)),
    ).rejects.toThrow('fenced');
    expect(socket.frames('update')).toHaveLength(0);
  } finally {
    h.client.stop();
  }
});

test('wire and Loro compatibility are checked before any subscription', async () => {
  for (const options of [{ wireVersion: 1 }, { loroFormatVersion: 2 }]) {
    const h = harness();
    try {
      const socket = await connect(h, options);
      await until(() => h.client.state.status === 'fenced-update-required');
      expect(socket.frames('subscribe')).toHaveLength(0);
    } finally {
      h.client.stop();
    }
  }
});

test('persists cursors only after durable contiguity and resumes after a gap', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const base = meta.versionVector();
  meta.setWorkspaceMeta({ name: 'Changed' });
  let release: (() => void) | undefined;
  let entered = false;
  h.storage.beforeSave = async () => {
    entered = true;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => entered);
    expect(h.projected).toEqual([]);
    expect(
      await h.storage.loadDocument(welcome.workspaceId, META_DOC_ID),
    ).toBeUndefined();
    release?.();
    await until(() => h.client.state.status === 'ready');
    socket.receive(update(META_DOC_ID, 3, meta.exportUpdates(base)));
    await until(() => h.errors.length === 1);
    expect(String(h.errors[0])).toContain('sequence gap');
    expect(
      (await h.storage.loadDocument(welcome.workspaceId, META_DOC_ID))?.seq,
    ).toBe(1);
    await until(() => h.sockets.length === 2);
    const reconnect = h.sockets[1];
    reconnect.dispatchEvent(new Event('open'));
    reconnect.receive(welcome);
    await catchUpMeta(reconnect, meta, 1);
    await until(() => h.projected.length === 2);
  } finally {
    release?.();
    h.client.stop();
  }
});

test('lazy subscriptions, role downgrade, and revocation preserve unsent edits', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const local = new TextCrdtDoc(note);
  local.text.insert(0, 'retained');
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => h.client.state.status === 'ready');
    expect(socket.frames('subscribe').map((frame) => frame.docId)).toEqual([
      META_DOC_ID,
    ]);
    await h.client.subscribe(note);
    socket.receive(done(note, 0), { type: 'role_changed', role: 'viewer' });
    await until(() =>
      h.states.some(
        (state) => state.status === 'ready' && state.role === 'viewer',
      ),
    );
    await h.client.enqueue(note, local.exportUpdates(), 'viewer-edit');
    expect(socket.frames('update')).toHaveLength(0);
    await h.client.unsubscribe(note);
    expect(socket.frames('unsubscribe')).toEqual([
      { type: 'unsubscribe', docId: note },
    ]);
    socket.receive({ type: 'revoked', reason: 'Removed' });
    await until(() => h.client.state.status === 'revoked');
    const reconstructed = (await h.client.loadLocalDocument(
      note,
    )) as TextCrdtDoc;
    expect(reconstructed.text.toString()).toBe('retained');
    expect(await h.storage.listOutbox(welcome.workspaceId)).toHaveLength(1);
  } finally {
    h.client.stop();
  }
});

test('offline edits and idempotent retries converge across history-preserving server compaction', async () => {
  const a = harness();
  const b = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const server = new TextCrdtDoc(note);
  server.text.insert(0, 'Shared');
  const initial = server.exportSnapshot();
  for (const h of [a, b]) {
    await h.storage.saveDocument(welcome.workspaceId, note, {
      historyGeneration: welcome.historyGeneration,
      seq: 1,
      snapshot: initial,
    });
    await h.client.subscribe(note);
  }
  const aLocal = (await a.client.loadLocalDocument(note)) as TextCrdtDoc;
  const bLocal = (await b.client.loadLocalDocument(note)) as TextCrdtDoc;
  const base = aLocal.versionVector();
  aLocal.text.insert(0, 'A ');
  bLocal.text.insert(bLocal.text.length, ' B');
  await a.client.enqueue(note, aLocal.exportUpdates(base), 'offline-a');
  await b.client.enqueue(note, bLocal.exportUpdates(base), 'online-b');
  try {
    const bSocket = await connect(b);
    await catchUpMeta(bSocket, meta);
    await until(() =>
      bSocket
        .frames('subscribe')
        .some((frame) => frame.docId === note && frame.afterSeq === 1),
    );
    bSocket.receive(done(note, 1));
    await until(() => bSocket.frames('update').length === 1);
    const bEdit = bSocket.frames('update')[0];
    server.import(bEdit.payload);
    bSocket.receive({
      type: 'ack',
      docId: note,
      seq: 2,
      clientOpId: bEdit.clientOpId,
      duplicate: false,
    });
    // ACK can precede the echo. Simulate losing the connection and ACK's in-memory receipt.
    await b.client.subscribe(note);
    expect(await b.storage.listOutbox(welcome.workspaceId)).toHaveLength(1);
    expect(b.pendingWork.at(-1)).toBe(1);
    b.client.stop();
    const compacted = server.exportSnapshot();

    const aSocket = await connect(a);
    await catchUpMeta(aSocket, meta);
    await until(() =>
      aSocket.frames('subscribe').some((frame) => frame.docId === note),
    );
    aSocket.receive(snapshot(note, 2, compacted), done(note, 2));
    await until(() => aSocket.frames('update').length === 1);
    const aEdit = aSocket.frames('update')[0];
    expect(aEdit.clientOpId).toBe('offline-a');
    expect(aEdit.seq).toBe(0);
    server.import(aEdit.payload);
    const committed = update(note, 3, aEdit.payload, aEdit.clientOpId);
    aSocket.receive(committed, {
      type: 'ack',
      docId: note,
      seq: 3,
      clientOpId: aEdit.clientOpId,
      duplicate: false,
    });

    b.sockets.length = 0;
    const bReconnect = await connect(b);
    await catchUpMeta(bReconnect, meta, 1);
    await until(() =>
      bReconnect.frames('subscribe').some((frame) => frame.docId === note),
    );
    bReconnect.receive(snapshot(note, 2, compacted), committed, done(note, 3));
    await until(() => bReconnect.frames('update').length === 1);
    expect(bReconnect.frames('update')[0].clientOpId).toBe('online-b');
    bReconnect.receive({
      type: 'ack',
      docId: note,
      seq: 2,
      clientOpId: 'online-b',
      duplicate: true,
    });
    for (const h of [a, b]) {
      await until(
        () => h.storage.outbox.get(welcome.workspaceId)?.length === 0,
      );
      const local = (await h.client.loadLocalDocument(note)) as TextCrdtDoc;
      expect(h.pendingWork.at(-1)).toBe(0);
      expect(local.text.toString()).toBe('A Shared B');
      expect(
        (await h.storage.loadDocument(welcome.workspaceId, note))?.seq,
      ).toBe(3);
    }
    expect(server.text.toString()).toBe('A Shared B');
  } finally {
    a.client.stop();
    b.client.stop();
  }
});

test('new workspaces validate bootstrap metadata before publishing any text', async () => {
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  for (const schema of [1, 2, 3]) {
    meta.meta.set('appSchemaVersion', schema);
    const h = harness();
    const text = new TextCrdtDoc(note);
    text.text.insert(0, 'First note');
    await h.client.enqueue(note, text.exportUpdates(), 'initial-text');
    await h.client.enqueue(META_DOC_ID, meta.exportUpdates(), 'initial-meta');
    try {
      const socket = await connect(h);
      await until(() => socket.frames('subscribe').length === 1);
      socket.receive(done(META_DOC_ID, 0));
      if (schema !== APP_SCHEMA_VERSION) {
        await until(() => h.client.state.status === 'fenced-update-required');
        expect(socket.frames('update')).toHaveLength(0);
        continue;
      }
      await until(() => socket.frames('update').length === 1);
      expect(socket.frames('update')[0].docId).toBe(META_DOC_ID);
      socket.receive(done(note, 0));
      await h.client.subscribe(note);
      expect(socket.frames('update')).toHaveLength(1);
      socket.receive(
        update(META_DOC_ID, 1, meta.exportUpdates(), 'initial-meta'),
      );
      await until(() => socket.frames('update').length === 2);
      expect(socket.frames('update')[1].docId).toBe(note);
    } finally {
      h.client.stop();
    }
  }
});

test('waits for blob preparation without blocking a live downgrade or losing the queued manifest', async () => {
  const pending = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const h = harness(new MemoryStorage(), () => {
    preparing.resolve();
    return pending.promise;
  });
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    const version = meta.versionVector();
    meta.setWorkspaceMeta({ name: 'Unsent manifest' });
    await h.client.enqueue(
      META_DOC_ID,
      meta.exportUpdates(version),
      'manifest',
    );
    await preparing.promise;
    expect(socket.frames('update')).toHaveLength(0);

    socket.receive({ type: 'role_changed', role: 'viewer' });
    await until(() =>
      h.states.some(
        (state) => state.status === 'ready' && state.role === 'viewer',
      ),
    );
    pending.resolve();
    await h.client.drain();
    expect(socket.frames('update')).toHaveLength(0);
    expect(await h.storage.listOutbox(welcome.workspaceId)).toHaveLength(1);

    socket.receive({ type: 'role_changed', role: 'editor' });
    await until(() => socket.frames('update').length === 1);
    expect(socket.frames('update')[0].clientOpId).toBe('manifest');
  } finally {
    pending.resolve();
    h.client.stop();
  }
});

test('pipelines catch-up subscriptions, avoids quota_exceeded reconnect loops, and blocks causal chains on oversized ops', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  for (let i = 0; i < 10; i++) await h.client.subscribe(`doc-${i}`);
  try {
    const socket = await connect(h, {
      limits: { maxFrameBytes: 4096, maxBlobBytes: 100_000 },
    });
    await catchUpMeta(socket, meta);
    await until(() => socket.frames('subscribe').length === 5);
    // Only 4 text docs should be catching up concurrently (+ meta).
    expect(
      socket.frames('subscribe').filter((frame) => frame.docId !== META_DOC_ID),
    ).toHaveLength(4);
    for (let i = 0; i < 10; i++) {
      await until(() =>
        socket.frames('subscribe').some((frame) => frame.docId === `doc-${i}`),
      );
      socket.receive(done(`doc-${i}`, 0));
    }
    await until(() => socket.frames('subscribe').length === 11);

    // Oversized op for doc-0 blocks doc-0's subsequent op while doc-1 still sends.
    const big = new Uint8Array(5000);
    await h.storage.appendOutbox(welcome.workspaceId, {
      docId: 'doc-0',
      clientOpId: 'too-big',
      payload: big,
    });
    await h.storage.appendOutbox(welcome.workspaceId, {
      docId: 'doc-0',
      clientOpId: 'dependent',
      payload: Uint8Array.of(1),
    });
    await h.storage.appendOutbox(welcome.workspaceId, {
      docId: 'doc-1',
      clientOpId: 'ok-op',
      payload: Uint8Array.of(2),
    });
    await h.client.outboxChanged();
    await until(() => socket.frames('update').length === 1);
    expect(socket.frames('update')[0].clientOpId).toBe('ok-op');
    expect(
      (await h.storage.listOutbox(welcome.workspaceId)).map(
        (e) => e.clientOpId,
      ),
    ).toEqual(['too-big', 'dependent', 'ok-op']);

    // quota_exceeded keeps the socket connected instead of reconnecting in a loop.
    socket.receive({
      type: 'error',
      code: 'quota_exceeded',
      message: 'Quota exceeded',
      docId: 'doc-1',
      clientOpId: 'ok-op',
      fatal: false,
    });
    await until(() => h.errors.length >= 2);
    expect(h.sockets).toHaveLength(1);
    expect(h.client.state.status).toBe('ready');
    expect(socket.frames('update')).toHaveLength(1);
  } finally {
    h.client.stop();
  }
});

test('prioritizes open docs first and paces ready-time subscribe bursts under the concurrency cap', async () => {
  const storage = new MemoryStorage();
  const sockets: Socket[] = [];
  const client = new SyncClient({
    workspaceId: workspace.meta.id,
    clientId: 'priority-client',
    appVersion: '0.1.0',
    storage,
    maxConcurrentCatchups: 2,
    openSocket: () => {
      const s = new Socket();
      sockets.push(s);
      return s;
    },
  });
  const h = { client, storage, sockets, states: [], errors: [], projected: [] };
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  for (let i = 0; i < 6; i++) await client.subscribe(`bg-${i}`);
  await client.subscribe('open-doc', { priority: true });
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => socket.frames('subscribe').length === 2);
    // Only META and the priority doc should be subscribed before the priority doc finishes.
    expect(socket.frames('subscribe').map((f) => f.docId)).toEqual([
      META_DOC_ID,
      'open-doc',
    ]);

    socket.receive(done('open-doc', 0));
    await until(() => socket.frames('subscribe').length === 4);
    expect(socket.frames('subscribe').map((f) => f.docId)).toEqual([
      META_DOC_ID,
      'open-doc',
      'bg-0',
      'bg-1',
    ]);

    // Ready-time burst of additional subscriptions also respects the cap of 2.
    await Promise.all([
      client.subscribe('bg-6'),
      client.subscribe('bg-7'),
      client.subscribe('late-open', { priority: true }),
    ]);
    expect(socket.frames('subscribe')).toHaveLength(4);

    // Completing one background catch-up immediately dispatches the newly prioritized doc next.
    socket.receive(done('bg-0', 0));
    await until(() => socket.frames('subscribe').length === 5);
    expect(socket.frames('subscribe').at(-1)?.docId).toBe('late-open');

    // Burst of 50 ready-time subscribes coalesces into a single outbox scan.
    let outboxScans = 0;
    const origListOutbox = storage.listOutbox.bind(storage);
    storage.listOutbox = async (workspaceId: string) => {
      outboxScans++;
      return origListOutbox(workspaceId);
    };
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => client.subscribe(`burst-${i}`)),
    );
    expect(outboxScans).toBe(1);

    // Fatal rate_limited error backs off and retries instead of entering permanent failed state.
    socket.receive({
      type: 'error',
      code: 'rate_limited',
      message: 'Frame rate exceeded',
      fatal: true,
    });
    await until(() => client.state.status === 'backoff');
  } finally {
    client.stop();
  }
});

test('subscription_required error transitions to billing-paused without blocking local outbox edits', async () => {
  const h = harness();
  try {
    const socket = await connect(h);
    socket.receive({
      type: 'error',
      code: 'subscription_required',
      message: 'Active subscription required',
      fatal: true,
    });
    await until(() => h.client.state.status === 'billing-paused');
    expect(h.client.state).toEqual({
      status: 'billing-paused',
      reason: 'Active subscription required',
    });

    // Local edits must continue queueing durably while billing-paused.
    const doc = new TextCrdtDoc(note);
    doc.text.insert(0, 'Offline edit during billing pause');
    const opId = await h.client.enqueue(
      note,
      doc.exportUpdates(),
      'offline-op',
    );
    expect(opId).toBe('offline-op');
    const outbox = await h.storage.listOutbox(welcome.workspaceId);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].clientOpId).toBe('offline-op');
  } finally {
    h.client.stop();
  }
});

test('restored generations keep the old replica and recover missing history before unsent edits', async () => {
  const h = harness();
  const workspaceId = welcome.workspaceId;
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const server = new TextCrdtDoc(note);
  server.text.insert(0, 'Shared');
  const previous = new TextCrdtDoc(note);
  previous.import(server.exportSnapshot());
  const lost = Buffer.from(
    crypto.getRandomValues(new Uint8Array(6000)),
  ).toString('base64');
  previous.text.insert(previous.text.length, lost);
  await h.storage.saveDocument(workspaceId, note, {
    historyGeneration: welcome.historyGeneration,
    seq: 2,
    snapshot: previous.exportSnapshot(),
  });
  const base = previous.versionVector();
  previous.text.insert(previous.text.length, ' unsent');
  await h.client.enqueue(note, previous.exportUpdates(base), 'offline');
  server.text.insert(0, 'New branch. ');
  const serverBase = server.exportSnapshot();
  const newGeneration = {
    historyGeneration: 'gen-2',
    limits: { ...welcome.limits, maxFrameBytes: 2048 },
  };
  const restarted = harness(h.storage);
  try {
    await h.client.subscribe(note);
    const socket = await connect(h, newGeneration);
    await catchUpMeta(socket, meta);
    await until(() => socket.frames('subscribe').length === 2);
    expect(socket.frames('subscribe')[1]).toMatchObject({
      docId: note,
      afterSeq: 0,
      historyGeneration: 'gen-2',
    });
    const first = snapshot(note, 2, serverBase);
    first.chunkCount = 2;
    socket.receive({ ...first, payload: serverBase.subarray(0, 1) });
    await h.client.drain();
    expect(
      (await h.storage.loadDocument(workspaceId, note))?.historyGeneration,
    ).toBe('gen-1');
    socket.receive(
      { ...first, chunkIndex: 1, payload: serverBase.subarray(1) },
      done(note, 2),
    );
    await until(() => socket.frames('update').length === 1);
    expect(socket.frames('update')[0].clientOpId).not.toBe('offline');
    expect(
      (await h.storage.loadDocument(workspaceId, note))?.recoverySnapshot,
    ).toBeDefined();
    expect(
      ((await h.client.loadLocalDocument(note)) as TextCrdtDoc).text.toString(),
    ).toBe(`New branch. Shared${lost} unsent`);
    // Crash before the first recovery operation is confirmed.
    h.client.stop();
    await restarted.client.subscribe(note);
    const resumed = await connect(restarted, newGeneration);
    await catchUpMeta(resumed, meta, 1);
    await until(() => resumed.frames('subscribe').length === 2);
    expect(resumed.frames('subscribe')[1]).toMatchObject({
      docId: note,
      afterSeq: 2,
    });
    resumed.receive(done(note, 2));
    for (let index = 0; index < 20; index++) {
      await until(() => resumed.frames('update').length > index);
      const entry = resumed.frames('update')[index];
      expect(encodeFrame(entry).length).toBeLessThanOrEqual(
        newGeneration.limits.maxFrameBytes,
      );
      server.import(entry.payload);
      const seq = 3 + index;
      resumed.receive(update(note, seq, entry.payload, entry.clientOpId), {
        type: 'ack',
        docId: note,
        clientOpId: entry.clientOpId,
        seq,
        duplicate: false,
      });
      if (entry.clientOpId === 'offline') break;
    }
    await until(() => h.storage.outbox.get(workspaceId)?.length === 0);
    expect(server.text.toString()).toBe(`New branch. Shared${lost} unsent`);
    expect(
      (await h.storage.loadDocument(workspaceId, note))?.recoverySnapshot,
    ).toBeUndefined();
  } finally {
    h.client.stop();
    restarted.client.stop();
  }
});

test('reopening a note held for an unacknowledged edit projects it without a new catch-up', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const local = new TextCrdtDoc(note);
  local.text.insert(0, 'pending');
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => h.client.state.status === 'ready');
    await h.client.enqueue(note, local.exportUpdates(), 'edit');
    socket.receive(done(note, 0));
    await until(() => socket.frames('update').length === 1);
    expect(h.projected).toEqual([META_DOC_ID]);
    await h.client.subscribe(note);
    await h.client.subscribe(note, { priority: true });
    expect(h.projected).toEqual([META_DOC_ID, note]);
    expect(socket.frames('subscribe')).toHaveLength(2);
  } finally {
    h.client.stop();
    meta.free();
    local.free();
  }
});

test('releasing a catalog note still finishes recovery after a history reset', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  const local = new TextCrdtDoc(note);
  local.text.insert(0, 'previously confirmed');
  await h.storage.saveDocument(welcome.workspaceId, note, {
    historyGeneration: 'old',
    seq: 1,
    snapshot: local.exportSnapshot(),
  });
  try {
    await h.client.subscribe(note);
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => socket.frames('subscribe').length === 2);
    socket.receive(done(note, 0));
    await h.client.drain();
    const [frame] = socket.frames('update');
    expect(frame.docId).toBe(note);
    await h.client.unsubscribe(note);
    socket.receive(
      { ...frame, seq: 1 },
      {
        type: 'ack',
        docId: note,
        clientOpId: frame.clientOpId,
        seq: 1,
        duplicate: false,
      },
    );
    await h.client.drain();
    expect(
      (await h.storage.loadDocument(welcome.workspaceId, note))
        ?.recoverySnapshot,
    ).toBeUndefined();
    await until(() => socket.frames('unsubscribe').length === 1);
    expect(h.errors).toEqual([]);
  } finally {
    h.client.stop();
    meta.free();
    local.free();
  }
});

test('fences remote metadata with supported appSchemaVersion but unsupported workspace version', async () => {
  const h = harness();
  const meta = MetaCrdtDoc.bootstrap(workspace, []);
  try {
    const socket = await connect(h);
    await catchUpMeta(socket, meta);
    await until(() => h.states.at(-1)?.status === 'ready');
    const before = meta.versionVector();
    meta.setWorkspaceMeta({ version: 3 });
    socket.receive(update(META_DOC_ID, 2, meta.exportUpdates(before)));
    before.free();
    await until(() => h.states.at(-1)?.status === 'fenced-update-required');
    expect(h.errors).toEqual([]);
  } finally {
    h.client.stop();
    meta.free();
  }
});

test('fences unsupported persisted metadata version during history recovery instead of publishing it', async () => {
  const h = harness();
  const unsupported = MetaCrdtDoc.bootstrap(workspace, []);
  unsupported.setWorkspaceMeta({ version: 3 });
  await h.storage.saveDocument(welcome.workspaceId, META_DOC_ID, {
    historyGeneration: 'old-gen',
    seq: 1,
    snapshot: unsupported.exportSnapshot(),
  });
  try {
    const socket = await connect(h, {
      ...welcome,
      historyGeneration: 'new-gen',
    });
    await until(() => socket.frames('subscribe').length === 1);
    socket.receive(done(META_DOC_ID, 0));
    await until(() => h.states.at(-1)?.status === 'fenced-update-required');
    expect(socket.frames('update')).toEqual([]);
  } finally {
    h.client.stop();
    unsupported.free();
  }
});

test('only the first metadata update is validated while preparing bootstrap blobs', async () => {
  const gate = Promise.withResolvers<void>();
  const prepared: string[] = [];
  const h = harness(new MemoryStorage(), async (entry) => {
    prepared.push(entry.clientOpId);
    await gate.promise;
  });
  const doc = MetaCrdtDoc.bootstrap(workspace, []);
  const initial = doc.exportUpdates();
  const base = doc.versionVector();
  try {
    doc.setWorkspaceMeta({ name: 'Second edit' });
    await h.client.enqueue(META_DOC_ID, initial, 'first');
    await h.client.enqueue(META_DOC_ID, doc.exportUpdates(base), 'second');
    const socket = await connect(h);
    await until(() => socket.frames('subscribe').length === 1);
    socket.receive(done(META_DOC_ID, 0));
    await until(() => prepared.length > 0);
    await h.client.drain();
    expect(h.errors).toEqual([]);
    expect(h.client.state.status).toBe('ready');
    expect(prepared).toEqual(['first']);
    gate.resolve();
    await until(() => socket.frames('update').length === 1);
    socket.receive(update(META_DOC_ID, 1, initial, 'first'), {
      type: 'ack',
      docId: META_DOC_ID,
      seq: 1,
      clientOpId: 'first',
      duplicate: false,
    });
    await until(() => socket.frames('update').length === 2);
    expect(prepared).toEqual(['first', 'second']);
  } finally {
    gate.resolve();
    h.client.stop();
    base.free();
    doc.free();
  }
});

test('a failed local import releases the temporary metadata document', async () => {
  const h = harness();
  await h.storage.saveDocument(workspace.meta.id, META_DOC_ID, {
    seq: 1,
    snapshot: Uint8Array.of(42),
  });
  const release = spyOn(MetaCrdtDoc.prototype, 'free');
  try {
    await expect(h.client.loadLocalDocument(META_DOC_ID)).rejects.toThrow();
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    release.mockRestore();
  }
});
