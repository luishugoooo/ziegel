import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { MetaCrdtDoc, projectMetadata } from '@ziegel/sync-core';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  LORO_BINARY_FORMAT_VERSION,
  META_DOC_ID,
  routes,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { WorkspaceBlobs } from '../src/main/sync/blobs';
import {
  HttpBlobTransferAdapter,
  SyncHttpClient,
  SyncHttpError,
} from '../src/main/sync/http-client';
import { DiskSyncStorage } from '../src/main/sync/storage';
import type { SyncStatus } from '../src/shared/ipc';
import { noscoDocument, noscoIndex } from './fixtures/nosco-v2';

import { createSyncHarness } from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();
const cleanups: Array<() => Promise<void> | void> = [];

async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) await Bun.sleep(10);
  expect(await predicate()).toBe(true);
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
    const workspacesDir = join(root, 'workspaces');
    const workspaceDir = join(workspacesDir, 'paper');

    const subscribeOrder: string[] = [];
    const pendingSubscribes = new Map<
      string,
      Bun.ServerWebSocket<{ workspaceId: string }>
    >();
    let activeCatchups = 0;
    let maxObservedCatchups = 0;

    const sendFrame = (
      ws: Bun.ServerWebSocket<{ workspaceId: string }>,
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

    const server = Bun.serve<{ workspaceId: string }>({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === routes.websocket) {
          if (srv.upgrade(request, { data: { workspaceId: 'remote-pace-1' } }))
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
              workspaceId: ws.data.workspaceId,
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
      workspacesDir,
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
    const workspace = await manager.createWorkspace(
      workspaceDir,
      'Paced Workspace',
    );
    for (let i = 0; i < 8; i++) {
      await manager.createNote(`notes/doc-${i}.md`, `# Note ${i}`);
    }
    const storage = new DiskSyncStorage(workspaceDir);
    await storage.saveConfig({
      remoteWorkspaceId: 'remote-pace-1',
      role: 'owner',
      endpointUrl: endpoint,
      blobPolicy: 'lazy',
    });
    await manager.closeWorkspace();
    await manager.openWorkspace(workspaceDir);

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
      workspaceId: workspace.workspace.meta.id,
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
    const blobs = new WorkspaceBlobs(
      storage,
      'ws-1',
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
      unauthAdapter.download('ws-1', validHash),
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
      await expect(adapter.download('ws-1', 'a'.repeat(64))).rejects.toThrow(
        /unsafe blob redirect/i,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('sync blob transfers', () => {
  async function setupTransfers(failUploadOnce = false) {
    const remote = new MetaCrdtDoc();
    cleanups.push(() => remote.free());
    const rejected = new Set<string>();
    const missingAtPublish: string[] = [];
    const root = await makeTempDir('ziegel-progress-reset-');
    const registryDir = join(root, 'registry');
    const workspacesDir = join(root, 'workspaces');
    const workspaceDir = join(workspacesDir, 'paper');
    const pdf1 = join(root, 'first.pdf');
    const pdf2 = join(root, 'second.pdf');
    const bytes1 = new TextEncoder().encode('%PDF-1.7\n% First\n');
    const bytes2 = new TextEncoder().encode('%PDF-1.7\n% Second\n');
    await writeFile(pdf1, bytes1);
    await writeFile(pdf2, bytes2);

    const blobContents = new Map<string, Uint8Array>();
    const requestedGets: string[] = [];
    const uploadErrorSeen = Promise.withResolvers<void>();
    let rejectIndexes = false;
    let holdFirstGet = false;
    const firstGetStarted = Promise.withResolvers<void>();
    const releaseFirstGet = Promise.withResolvers<void>();
    const activeSockets = new Set<
      Bun.ServerWebSocket<{ workspaceId: string }>
    >();
    let helloCount = 0;
    const docSeq = new Map<string, number>();

    const sendFrame = (
      ws: Bun.ServerWebSocket<{ workspaceId: string }>,
      frame: Frame,
    ) => {
      ws.sendBinary(encodeFrame(frame));
    };

    const server = Bun.serve<{ workspaceId: string }>({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === routes.websocket) {
          if (srv.upgrade(request, { data: { workspaceId: 'remote-reset-1' } }))
            return;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === routes.wsTicket && request.method === 'POST') {
          return Response.json({
            ticket: 'reset-ticket',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        const blobMatch =
          /^\/v1\/workspaces\/[^/]+\/blobs\/([a-f0-9]{64})$/.exec(url.pathname);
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
            if (body[0] === 31 && body[1] === 139 && rejectIndexes) {
              rejected.add(blobId);
              return new Response('Quota exceeded', { status: 413 });
            }
            blobContents.set(blobId, body);
            return Response.json({ blobId, sizeBytes: body.byteLength });
          }
          if (request.method === 'GET') {
            requestedGets.push(blobId);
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
              workspaceId: ws.data.workspaceId,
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
            if (frame.docId === META_DOC_ID) {
              remote.import(frame.payload);
              for (const hash of remote.pdfIndexes.keys()) {
                const id = remote.pdfIndexBlob(hash);
                if (id && !blobContents.has(id)) missingAtPublish.push(id);
              }
            }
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
      workspacesDir,
      {
        endpointOverride: endpoint,
        onStatus: (status) => statuses.push(status),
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
    await manager.createWorkspace(workspaceDir, 'Reset Progress Workspace');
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

    const storage = new DiskSyncStorage(workspaceDir);
    cleanups.push(() => storage.close());
    await storage.saveConfig({
      remoteWorkspaceId: 'remote-reset-1',
      role: 'owner',
      endpointUrl: endpoint,
      blobPolicy: 'offline-all',
    });
    await manager.closeWorkspace();
    const { workspace } = await manager.openWorkspace(workspaceDir);
    return {
      sync,
      manager,
      workspaceDir,
      workspaceId: workspace.meta.id,
      sha1,
      sha2,
      storage,
      uploadErrorSeen,
      remote,
      blobContents,
      rejected,
      missingAtPublish,
      rejectIndexes: () => {
        rejectIndexes = true;
      },
      hold: () => {
        holdFirstGet = true;
      },
      requestedGets,
      firstGetStarted,
      releaseFirstGet,
      activeSockets,
      statuses,
      helloCount: () => helloCount,
    };
  }

  test('backfills Nosco before publishing, replaces an index, and keeps edits syncing if a later upload fails', async () => {
    const {
      sync,
      manager,
      storage,
      workspaceDir,
      workspaceId,
      sha1,
      remote,
      blobContents,
      rejected,
      missingAtPublish,
      rejectIndexes,
    } = await setupTransfers();
    const cache = join(workspaceDir, '.ziegel/cache');
    await mkdir(cache, { recursive: true });
    const save = async (noscoVersion: string) => {
      const index = { ...noscoIndex(sha1, noscoDocument(1)), noscoVersion };
      await writeFile(join(cache, `${sha1}.json`), JSON.stringify(index));
      return index;
    };
    const first = await save('v1');
    await sync.setOnline(true);
    await until(() => !!remote.pdfIndexBlob(sha1));
    const firstId = remote.pdfIndexBlob(sha1);
    const bytes = firstId && blobContents.get(firstId);
    if (!bytes) throw new Error('Missing published index');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(firstId);
    expect(JSON.parse(gunzipSync(bytes).toString())).toEqual(first);
    // The test server echoes updates live but doesn't replay them on reconnect.
    await until(async () => !(await storage.listOutbox(workspaceId)).length);
    await sync.setOnline(false);
    await save('v2');
    sync.pdfIndexed(workspaceId, sha1);
    await manager.closeWorkspace();
    await manager.openWorkspace(workspaceDir);
    await sync.setOnline(true);
    await until(() => remote.pdfIndexBlob(sha1) !== firstId);
    const secondId = remote.pdfIndexBlob(sha1);
    expect(remote.pdfIndexes.get(sha1)).toEqual({
      blobId: secondId,
      schemaVersion: 2,
      noscoVersion: 'v2',
    });
    expect(missingAtPublish).toEqual([]);
    rejectIndexes();
    await save('v3');
    sync.pdfIndexed(workspaceId, sha1);
    await until(() => rejected.size > 0);
    const added = await manager.addSource({ title: 'After failure' });
    await until(() =>
      projectMetadata(remote).workspace.sources.some((s) => s.id === added.id),
    );
    expect(remote.pdfIndexBlob(sha1)).toBe(secondId);
    expect(sync.getStatus().state).toBe('ready');
  });

  async function beginDownload(failUploadOnce = false) {
    const {
      sync,
      storage,
      sha1,
      sha2,
      uploadErrorSeen,
      hold,
      requestedGets,
      firstGetStarted,
      releaseFirstGet,
      activeSockets,
      statuses,
      helloCount,
    } = await setupTransfers(failUploadOnce);

    // 1. First upload throws HTTP 500 inside prepareSend -> pendingUploads must reset
    // and never stay stuck after retry succeeds.
    const expectUploadFailure = failUploadOnce;
    await sync.setOnline(true);
    if (expectUploadFailure) await uploadErrorSeen.promise;
    const transport = () =>
      (
        sync as unknown as {
          active?: {
            transport?: { pendingUploads: number; pendingDownloads: number };
          };
        }
      ).active?.transport;
    await until(() => transport()?.pendingUploads === 0);
    await until(
      () => sync.getStatus().state === 'ready' && !sync.getStatus().progress,
    );

    await sync.setOnline(false);
    await rm(await storage.blobPath(sha1), { force: true });
    await rm(await storage.blobPath(sha2), { force: true });
    hold();
    requestedGets.length = 0;
    const hellosBefore = helloCount();

    await sync.setOnline(true);
    await firstGetStarted.promise;
    await until(() => (sync.getStatus().progress?.total ?? 0) >= 2);
    return {
      sync,
      statuses,
      requestedGets,
      releaseFirstGet,
      activeSockets,
      transport,
      hellosBefore,
      helloCount,
    };
  }

  test('clears pendingDownloads and progress when switching blobPolicy to lazy mid-download', async () => {
    const { sync, statuses, requestedGets, releaseFirstGet } =
      await beginDownload();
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
  });

  test('resets pendingDownloads on connecting transition and pendingUploads when blobs.upload throws', async () => {
    const {
      sync,
      statuses,
      releaseFirstGet,
      activeSockets,
      transport,
      hellosBefore,
      helloCount,
    } = await beginDownload(true);
    const transportBeforeDrop = transport();
    expect(transportBeforeDrop?.pendingDownloads).toBeGreaterThanOrEqual(2);
    statuses.length = 0;
    // Drop the server websocket to force backoff -> connecting -> ready on the same transport.
    for (const ws of activeSockets) ws.close(1011, 'simulated drop');
    await until(() => statuses.some((s) => s.state === 'connecting'));
    await until(() => transportBeforeDrop?.pendingDownloads === 0);

    // Release the in-flight download and switch policy to lazy; progress must clear cleanly.
    await sync.setBlobPolicy('lazy');
    releaseFirstGet.resolve();
    await until(
      () =>
        helloCount() > hellosBefore + 1 &&
        sync.getStatus().state === 'ready' &&
        sync.getStatus().progress === undefined,
    );
    expect(transportBeforeDrop?.pendingDownloads).toBe(0);
  });
});
