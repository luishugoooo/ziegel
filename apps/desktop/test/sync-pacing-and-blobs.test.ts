import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  LORO_BINARY_FORMAT_VERSION,
  META_DOC_ID,
  routes,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { ProjectBlobs } from '../src/main/sync/blobs';
import {
  HttpBlobTransferAdapter,
  SyncHttpClient,
  SyncHttpError,
} from '../src/main/sync/http-client';
import { DiskSyncStorage } from '../src/main/sync/storage';
import type { SyncStatus } from '../src/shared/ipc';

import { createSyncHarness } from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();
const cleanups: Array<() => Promise<void> | void> = [];

async function until(predicate: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  await removeTempDirs();
});

describe('desktop sync priority-first catch-up pacing', () => {
  test('subscribes open docs before background docs and caps concurrent catch-ups', async () => {
    const root = await makeTempDir('ziegel-pacing-');
    const registryDir = join(root, 'registry');
    const projectsDir = join(root, 'projects');
    const projectDir = join(projectsDir, 'paper');

    const subscribeOrder: string[] = [];
    const pendingSubscribes = new Map<
      string,
      Bun.ServerWebSocket<{ projectId: string }>
    >();
    let activeCatchups = 0;
    let maxObservedCatchups = 0;

    const sendFrame = (
      ws: Bun.ServerWebSocket<{ projectId: string }>,
      frame: Frame,
    ) => {
      ws.sendBinary(encodeFrame(frame));
    };

    const completeCatchup = (docId: string) => {
      const ws = pendingSubscribes.get(docId);
      if (!ws) throw new Error(`No pending catch-up for ${docId}`);
      pendingSubscribes.delete(docId);
      activeCatchups--;
      sendFrame(ws, { type: 'catchup_done', docId, highWaterSeq: 0 });
    };

    const server = Bun.serve<{ projectId: string }>({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === routes.websocket) {
          if (srv.upgrade(request, { data: { projectId: 'remote-pace-1' } }))
            return;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === routes.wsTicket && request.method === 'POST') {
          return Response.json({
            ticket: 'pace-ticket',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const bytes =
            typeof message === 'string'
              ? new TextEncoder().encode(message)
              : new Uint8Array(message);
          const frame = decodeFrame(bytes);
          if (frame.type === 'hello') {
            sendFrame(ws, {
              type: 'welcome',
              wireVersion: WIRE_PROTOCOL_VERSION,
              loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
              historyGeneration: 'test-generation',
              role: 'owner',
              projectId: ws.data.projectId,
              serverTime: Date.now(),
              limits: { maxFrameBytes: 256 * 1024, maxBlobBytes: 1024 * 1024 },
            });
          } else if (frame.type === 'subscribe') {
            subscribeOrder.push(frame.docId);
            if (frame.docId === META_DOC_ID) {
              sendFrame(ws, {
                type: 'catchup_done',
                docId: META_DOC_ID,
                highWaterSeq: 0,
              });
            } else {
              activeCatchups++;
              maxObservedCatchups = Math.max(
                maxObservedCatchups,
                activeCatchups,
              );
              pendingSubscribes.set(frame.docId, ws);
            }
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const endpoint = `http://127.0.0.1:${server.port}`;
    const statuses: SyncStatus[] = [];
    const { manager, authStore, sync } = createSyncHarness(
      registryDir,
      projectsDir,
      {
        endpointOverride: endpoint,
        onStatus: (status) => statuses.push(status),
      },
    );
    await authStore.save({
      endpointUrl: endpoint,
      token: 'pace-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: { id: 'u1', email: 'ada@example.com', name: 'Ada' },
    });
    cleanups.push(() => sync.dispose());

    await sync.setOnline(false);
    const project = await manager.createProject(projectDir, 'Paced Project');
    for (let i = 0; i < 8; i++) {
      await manager.createNote(`notes/doc-${i}.md`, `# Note ${i}`);
    }
    const storage = new DiskSyncStorage(projectDir);
    await storage.saveConfig({
      remoteProjectId: 'remote-pace-1',
      role: 'owner',
      endpointUrl: endpoint,
      blobPolicy: 'lazy',
    });
    await manager.closeProject();
    await manager.openProject(projectDir);

    // Open the last note in the editor before going online.
    const opened = await sync.openMirror('notes/doc-6.md');
    if (!opened) throw new Error('Expected open mirror');
    const queued = (await storage.listOutbox('remote-pace-1')).length;
    expect(queued).toBeGreaterThan(0);

    await sync.setOnline(true);

    // Meta catches up first, followed exclusively by the open doc while it is in-flight.
    await until(() => subscribeOrder.length >= 2);
    await Bun.sleep(40);
    expect(subscribeOrder).toEqual([META_DOC_ID, opened.docId]);
    expect(pendingSubscribes.size).toBe(1);
    // Include all eight notes even though only one has a catch-up slot.
    await until(() => statuses.at(-1)?.progress?.total === queued + 8);
    expect(statuses.at(-1)).toMatchObject({
      projectId: project.project.meta.id,
      state: 'ready',
      progress: { completed: 0, total: queued + 8 },
    });

    // Once the open doc finishes catching up, background docs trickle under the concurrency cap (3).
    completeCatchup(opened.docId);
    await until(() => subscribeOrder.length === 5);
    await Bun.sleep(40);
    expect(subscribeOrder).toHaveLength(5);
    expect(pendingSubscribes.size).toBe(3);
    expect(sync.getStatus().progress).toEqual({
      completed: 1,
      total: queued + 8,
    });

    // Drain remaining background docs one by one and confirm concurrency never exceeds 3.
    while (subscribeOrder.length < 9 || pendingSubscribes.size > 0) {
      const next = pendingSubscribes.keys().next().value;
      if (next) completeCatchup(next);
      await Bun.sleep(10);
    }
    expect(maxObservedCatchups).toBeLessThanOrEqual(3);
    expect(new Set(subscribeOrder).size).toBe(9);
    // This server deliberately never acknowledges local edits.
    await until(() => statuses.at(-1)?.progress?.completed === 8);
    expect(
      statuses.some((status) => status.state === 'ready' && !status.progress),
    ).toBe(false);

    sync.closeMirror(opened.docId);
    await sync.setOnline(false);
    expect(sync.getStatus().progress).toBeUndefined();
    await storage.close();
  });
});

describe('desktop signed-URL 302 blob downloads', () => {
  test('follows 302 cross-origin without leaking Authorization and verifies SHA-256', async () => {
    const root = await makeTempDir('ziegel-blob-302-');
    const storage = new DiskSyncStorage(root);
    const payload = new TextEncoder().encode('signed-s3-blob-content');
    const validHash = createHash('sha256').update(payload).digest('hex');
    const tamperedHash = createHash('sha256')
      .update('expected-different-bytes')
      .digest('hex');

    const s3AuthHeaders: Array<string | null> = [];
    const s3Server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        s3AuthHeaders.push(request.headers.get('authorization'));
        const url = new URL(request.url);
        if (url.pathname === '/valid') {
          return new Response(payload, {
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        if (url.pathname === '/tampered') {
          return new Response('corrupted-bytes', {
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response('Missing', { status: 404 });
      },
    });
    cleanups.push(() => s3Server.stop(true));

    const apiServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get('authorization') !== 'Bearer secret-token') {
          return Response.json(
            { code: 'unauthenticated', message: 'Unauthorized' },
            { status: 401 },
          );
        }
        if (url.pathname.endsWith(`/${validHash}`)) {
          return new Response(null, {
            status: 302,
            headers: {
              location: `http://127.0.0.1:${s3Server.port}/valid?X-Amz-Signature=ok`,
              'cache-control': 'no-store',
            },
          });
        }
        if (url.pathname.endsWith(`/${tamperedHash}`)) {
          return new Response(null, {
            status: 302,
            headers: {
              location: `http://127.0.0.1:${s3Server.port}/tampered?X-Amz-Signature=ok`,
              'cache-control': 'no-store',
            },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });
    cleanups.push(() => apiServer.stop(true));

    // Use localhost for API and 127.0.0.1:otherPort for S3 so the redirect is strictly cross-origin.
    const http = new SyncHttpClient(
      `http://localhost:${apiServer.port}`,
      'secret-token',
    );
    const blobs = new ProjectBlobs(
      storage,
      'proj-1',
      new HttpBlobTransferAdapter(http),
      new AbortController().signal,
    );

    await blobs.download(validHash);
    const cached = await readFile(await storage.blobPath(validHash));
    expect(new Uint8Array(cached)).toEqual(payload);
    expect(s3AuthHeaders).toEqual([null]);

    // Tampered payload from presigned URL must fail SHA-256 check.
    await expect(blobs.download(tamperedHash)).rejects.toThrow(/SHA-256/);
    expect(s3AuthHeaders).toEqual([null, null]);

    // Unauthorized client still gets 401 and never hits S3.
    const unauthAdapter = new HttpBlobTransferAdapter(
      new SyncHttpClient(`http://localhost:${apiServer.port}`),
    );
    await expect(
      unauthAdapter.download('proj-1', validHash),
    ).rejects.toBeInstanceOf(SyncHttpError);
    expect(s3AuthHeaders).toHaveLength(2);
  });

  test('rejects unsafe blob redirects such as HTTPS to HTTP downgrade', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: 'http://insecure.example.test/blob',
          'cache-control': 'no-store',
        },
      })) as unknown as typeof fetch;
    try {
      const adapter = new HttpBlobTransferAdapter(
        new SyncHttpClient('https://sync.ziegel.example', 'secret-token'),
      );
      await expect(adapter.download('proj-1', 'a'.repeat(64))).rejects.toThrow(
        /unsafe blob redirect/i,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('sync progress ring reset on policy switch, reconnect, and upload failure', () => {
  test('clears pendingDownloads and progress when switching blobPolicy to lazy mid-download', async () => {
    const root = await makeTempDir('ziegel-policy-switch-');
    const registryDir = join(root, 'registry');
    const projectsDir = join(root, 'projects');
    const projectDir = join(projectsDir, 'paper');
    const pdf1 = join(root, 'first.pdf');
    const pdf2 = join(root, 'second.pdf');
    const bytes1 = new TextEncoder().encode('%PDF-1.7\n% First PDF\n');
    const bytes2 = new TextEncoder().encode('%PDF-1.7\n% Second PDF\n');
    await writeFile(pdf1, bytes1);
    await writeFile(pdf2, bytes2);

    const blobContents = new Map<string, Uint8Array>();
    const requestedGets: string[] = [];
    let firstGetStarted = Promise.withResolvers<void>();
    let releaseFirstGet = Promise.withResolvers<void>();
    let holdNextGet = false;
    const docSeq = new Map<string, number>();

    const sendFrame = (
      ws: Bun.ServerWebSocket<{ projectId: string }>,
      frame: Frame,
    ) => {
      ws.sendBinary(encodeFrame(frame));
    };

    const server = Bun.serve<{ projectId: string }>({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === routes.websocket) {
          if (srv.upgrade(request, { data: { projectId: 'remote-policy-1' } }))
            return;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === routes.wsTicket && request.method === 'POST') {
          return Response.json({
            ticket: 'policy-ticket',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        const blobMatch = /^\/v1\/projects\/[^/]+\/blobs\/([a-f0-9]{64})$/.exec(
          url.pathname,
        );
        if (blobMatch) {
          const blobId = blobMatch[1];
          const data = blobContents.get(blobId);
          if (request.method === 'HEAD') {
            return data
              ? new Response(null, {
                  status: 200,
                  headers: { 'content-length': String(data.byteLength) },
                })
              : new Response(null, { status: 404 });
          }
          if (request.method === 'PUT') {
            const body = new Uint8Array(await request.arrayBuffer());
            blobContents.set(blobId, body);
            return Response.json({ blobId, sizeBytes: body.byteLength });
          }
          if (request.method === 'GET') {
            requestedGets.push(blobId);
            if (holdNextGet) {
              holdNextGet = false;
              firstGetStarted.resolve();
              await releaseFirstGet.promise;
            }
            return data
              ? new Response(data, {
                  headers: { 'content-type': 'application/octet-stream' },
                })
              : new Response(null, { status: 404 });
          }
        }
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const bytes =
            typeof message === 'string'
              ? new TextEncoder().encode(message)
              : new Uint8Array(message);
          const frame = decodeFrame(bytes);
          if (frame.type === 'hello') {
            sendFrame(ws, {
              type: 'welcome',
              wireVersion: WIRE_PROTOCOL_VERSION,
              loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
              historyGeneration: 'gen-policy',
              role: 'owner',
              projectId: ws.data.projectId,
              serverTime: Date.now(),
              limits: { maxFrameBytes: 256 * 1024, maxBlobBytes: 1024 * 1024 },
            });
          } else if (frame.type === 'subscribe') {
            sendFrame(ws, {
              type: 'catchup_done',
              docId: frame.docId,
              highWaterSeq: docSeq.get(frame.docId) ?? 0,
            });
          } else if (frame.type === 'update') {
            const seq = (docSeq.get(frame.docId) ?? 0) + 1;
            docSeq.set(frame.docId, seq);
            sendFrame(ws, {
              type: 'update',
              docId: frame.docId,
              seq,
              clientOpId: frame.clientOpId,
              payload: frame.payload,
            });
            sendFrame(ws, {
              type: 'ack',
              docId: frame.docId,
              clientOpId: frame.clientOpId,
              seq,
              duplicate: false,
            });
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const endpoint = `http://127.0.0.1:${server.port}`;
    const statuses: SyncStatus[] = [];
    const { manager, authStore, sync } = createSyncHarness(
      registryDir,
      projectsDir,
      {
        endpointOverride: endpoint,
        onStatus: (status) => statuses.push(status),
      },
    );
    await authStore.save({
      endpointUrl: endpoint,
      token: 'policy-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: { id: 'u1', email: 'ada@example.com', name: 'Ada' },
    });
    cleanups.push(() => sync.dispose());

    await sync.setOnline(false);
    await manager.createProject(projectDir, 'Policy Switch Project');
    const source1 = await manager.addSource({
      title: 'Paper One',
      localFilePath: pdf1,
    });
    const source2 = await manager.addSource({
      title: 'Paper Two',
      localFilePath: pdf2,
    });
    const sha1 = source1.attachments[0]?.sha256 ?? '';
    const sha2 = source2.attachments[0]?.sha256 ?? '';
    blobContents.set(sha1, bytes1);
    blobContents.set(sha2, bytes2);

    const storage = new DiskSyncStorage(projectDir);
    await storage.saveConfig({
      remoteProjectId: 'remote-policy-1',
      role: 'owner',
      endpointUrl: endpoint,
      blobPolicy: 'offline-all',
    });
    await manager.closeProject();
    await manager.openProject(projectDir);

    // Wait for initial outbox sync while blobs are cached locally, then clear
    // local blob cache and reopen so offline-all triggers HTTP downloads.
    await sync.setOnline(true);
    await until(
      () => sync.getStatus().state === 'ready' && !sync.getStatus().progress,
    );
    await sync.setOnline(false);
    await rm(await storage.blobPath(sha1), { force: true });
    await rm(await storage.blobPath(sha2), { force: true });
    requestedGets.length = 0;
    firstGetStarted = Promise.withResolvers<void>();
    releaseFirstGet = Promise.withResolvers<void>();
    holdNextGet = true;

    await sync.setOnline(true);
    await firstGetStarted.promise;
    await until(() => (sync.getStatus().progress?.total ?? 0) >= 2);

    // Switch to lazy mid-download and release the in-flight first download.
    await sync.setBlobPolicy('lazy');
    releaseFirstGet.resolve();

    // Only the in-flight download should have been requested, and progress must clear.
    await until(() => sync.getStatus().progress === undefined);
    await until(() => statuses.at(-1)?.progress === undefined);
    expect(requestedGets).toHaveLength(1);
    expect(sync.getStatus()).toMatchObject({
      state: 'ready',
      blobPolicy: 'lazy',
      progress: undefined,
    });
    await storage.close();
  });

  test('resets pendingDownloads on connecting transition and pendingUploads when blobs.upload throws', async () => {
    const root = await makeTempDir('ziegel-progress-reset-');
    const registryDir = join(root, 'registry');
    const projectsDir = join(root, 'projects');
    const projectDir = join(projectsDir, 'paper');
    const pdf1 = join(root, 'first.pdf');
    const pdf2 = join(root, 'second.pdf');
    const bytes1 = new TextEncoder().encode('%PDF-1.7\n% First\n');
    const bytes2 = new TextEncoder().encode('%PDF-1.7\n% Second\n');
    await writeFile(pdf1, bytes1);
    await writeFile(pdf2, bytes2);

    const blobContents = new Map<string, Uint8Array>();
    let failUploadOnce = true;
    const uploadErrorSeen = Promise.withResolvers<void>();
    let holdFirstGet = false;
    let firstGetStarted = Promise.withResolvers<void>();
    let releaseFirstGet = Promise.withResolvers<void>();
    const activeSockets = new Set<Bun.ServerWebSocket<{ projectId: string }>>();
    let helloCount = 0;
    const docSeq = new Map<string, number>();

    const sendFrame = (
      ws: Bun.ServerWebSocket<{ projectId: string }>,
      frame: Frame,
    ) => {
      ws.sendBinary(encodeFrame(frame));
    };

    const server = Bun.serve<{ projectId: string }>({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === routes.websocket) {
          if (srv.upgrade(request, { data: { projectId: 'remote-reset-1' } }))
            return;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === routes.wsTicket && request.method === 'POST') {
          return Response.json({
            ticket: 'reset-ticket',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        const blobMatch = /^\/v1\/projects\/[^/]+\/blobs\/([a-f0-9]{64})$/.exec(
          url.pathname,
        );
        if (blobMatch) {
          const blobId = blobMatch[1];
          const data = blobContents.get(blobId);
          if (request.method === 'HEAD') {
            return data
              ? new Response(null, {
                  status: 200,
                  headers: { 'content-length': String(data.byteLength) },
                })
              : new Response(null, { status: 404 });
          }
          if (request.method === 'PUT') {
            if (failUploadOnce) {
              failUploadOnce = false;
              uploadErrorSeen.resolve();
              return Response.json(
                { code: 'internal_error', message: 'Transient upload failure' },
                { status: 500 },
              );
            }
            const body = new Uint8Array(await request.arrayBuffer());
            blobContents.set(blobId, body);
            return Response.json({ blobId, sizeBytes: body.byteLength });
          }
          if (request.method === 'GET') {
            if (holdFirstGet) {
              holdFirstGet = false;
              firstGetStarted.resolve();
              await releaseFirstGet.promise;
            }
            return data
              ? new Response(data, {
                  headers: { 'content-type': 'application/octet-stream' },
                })
              : new Response(null, { status: 404 });
          }
        }
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          activeSockets.add(ws);
        },
        close(ws) {
          activeSockets.delete(ws);
        },
        message(ws, message) {
          const bytes =
            typeof message === 'string'
              ? new TextEncoder().encode(message)
              : new Uint8Array(message);
          const frame = decodeFrame(bytes);
          if (frame.type === 'hello') {
            helloCount++;
            sendFrame(ws, {
              type: 'welcome',
              wireVersion: WIRE_PROTOCOL_VERSION,
              loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
              historyGeneration: 'gen-reset',
              role: 'owner',
              projectId: ws.data.projectId,
              serverTime: Date.now(),
              limits: { maxFrameBytes: 256 * 1024, maxBlobBytes: 1024 * 1024 },
            });
          } else if (frame.type === 'subscribe') {
            sendFrame(ws, {
              type: 'catchup_done',
              docId: frame.docId,
              highWaterSeq: docSeq.get(frame.docId) ?? 0,
            });
          } else if (frame.type === 'update') {
            const seq = (docSeq.get(frame.docId) ?? 0) + 1;
            docSeq.set(frame.docId, seq);
            sendFrame(ws, {
              type: 'update',
              docId: frame.docId,
              seq,
              clientOpId: frame.clientOpId,
              payload: frame.payload,
            });
            sendFrame(ws, {
              type: 'ack',
              docId: frame.docId,
              clientOpId: frame.clientOpId,
              seq,
              duplicate: false,
            });
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const endpoint = `http://127.0.0.1:${server.port}`;
    const observedStates: SyncStatus['state'][] = [];
    const { manager, authStore, sync } = createSyncHarness(
      registryDir,
      projectsDir,
      {
        endpointOverride: endpoint,
        onStatus: (status) => observedStates.push(status.state),
      },
    );
    await authStore.save({
      endpointUrl: endpoint,
      token: 'reset-token',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: { id: 'u1', email: 'ada@example.com', name: 'Ada' },
    });
    cleanups.push(() => sync.dispose());

    await sync.setOnline(false);
    await manager.createProject(projectDir, 'Reset Progress Project');
    const source1 = await manager.addSource({
      title: 'Paper One',
      localFilePath: pdf1,
    });
    const source2 = await manager.addSource({
      title: 'Paper Two',
      localFilePath: pdf2,
    });
    const sha1 = source1.attachments[0]?.sha256 ?? '';
    const sha2 = source2.attachments[0]?.sha256 ?? '';

    const storage = new DiskSyncStorage(projectDir);
    await storage.saveConfig({
      remoteProjectId: 'remote-reset-1',
      role: 'owner',
      endpointUrl: endpoint,
      blobPolicy: 'offline-all',
    });
    await manager.closeProject();
    await manager.openProject(projectDir);

    // 1. First upload throws HTTP 500 inside prepareSend -> pendingUploads must reset
    // and never stay stuck after retry succeeds.
    await sync.setOnline(true);
    await uploadErrorSeen.promise;
    const activeTransport = (
      sync as unknown as {
        active?: {
          transport?: { pendingUploads: number; pendingDownloads: number };
        };
      }
    ).active?.transport;
    await until(() => activeTransport?.pendingUploads === 0);
    await until(
      () => sync.getStatus().state === 'ready' && !sync.getStatus().progress,
    );

    // 2. Force a reconnect ('connecting') mid-download -> pendingDownloads resets on
    // 'connecting' and does not go negative or stay stuck when the download finishes.
    await sync.setOnline(false);
    await rm(await storage.blobPath(sha1), { force: true });
    await rm(await storage.blobPath(sha2), { force: true });
    holdFirstGet = true;
    firstGetStarted = Promise.withResolvers<void>();
    releaseFirstGet = Promise.withResolvers<void>();
    const hellosBefore = helloCount;

    await sync.setOnline(true);
    await firstGetStarted.promise;
    const transportBeforeDrop = (
      sync as unknown as {
        active?: {
          transport?: { pendingUploads: number; pendingDownloads: number };
        };
      }
    ).active?.transport;
    expect(transportBeforeDrop?.pendingDownloads).toBeGreaterThanOrEqual(2);

    // Drop the server websocket to force backoff -> connecting -> ready on the same transport.
    for (const ws of activeSockets) ws.close(1011, 'simulated drop');
    await until(() => observedStates.includes('connecting'));
    await until(() => transportBeforeDrop?.pendingDownloads === 0);

    // Release the in-flight download and switch policy to lazy; progress must clear cleanly.
    await sync.setBlobPolicy('lazy');
    releaseFirstGet.resolve();
    await until(
      () =>
        helloCount > hellosBefore + 1 &&
        sync.getStatus().state === 'ready' &&
        sync.getStatus().progress === undefined,
    );
    expect(transportBeforeDrop?.pendingDownloads).toBe(0);
    await storage.close();
  });
});
