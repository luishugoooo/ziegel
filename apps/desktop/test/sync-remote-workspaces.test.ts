import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  type HostedWorkspace,
  LORO_BINARY_FORMAT_VERSION,
  META_DOC_ID,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { DiskSyncStorage } from '../src/main/sync/storage';
import type { SyncAccount, SyncNotificationEvent } from '../src/shared/ipc';
import {
  browserSignIn,
  createSyncHarness,
  handoff,
} from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  await removeTempDirs();
});

interface MockDocUpdate {
  seq: number;
  clientOpId: string;
  payload: Uint8Array;
}

function startMockSyncServer() {
  const workspaces = new Map<string, HostedWorkspace>();
  const docUpdates = new Map<string, Map<string, MockDocUpdate[]>>();
  const tickets = new Map<string, string>();
  const currentUser = { id: 'user-1', email: 'ada@example.com', name: 'ada' };
  const sockets = new Set<{
    ws: Bun.ServerWebSocket<{ workspaceId: string }>;
    workspaceId: string;
    subscribed: Set<string>;
  }>();
  let listCalls = 0;
  let createCalls = 0;

  const ensureDoc = (workspaceId: string, docId: string) => {
    let byDoc = docUpdates.get(workspaceId);
    if (!byDoc) {
      byDoc = new Map();
      docUpdates.set(workspaceId, byDoc);
    }
    let updates = byDoc.get(docId);
    if (!updates) {
      updates = [];
      byDoc.set(docId, updates);
    }
    return updates;
  };

  const server = Bun.serve<{ workspaceId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/ws') {
        const ticket = url.searchParams.get('ticket') ?? '';
        const workspaceId = tickets.get(ticket);
        if (!workspaceId) return new Response('Unauthorized', { status: 401 });
        tickets.delete(ticket);
        if (server.upgrade(request, { data: { workspaceId } })) return;
        return new Response('Upgrade failed', { status: 400 });
      }
      if (url.pathname === '/v1/auth/handoff') return handoff(url);
      if (url.pathname === '/v1/auth/exchange' && request.method === 'POST') {
        return Response.json({
          token: 'test-session-token',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          user: currentUser,
        });
      }
      if (url.pathname === '/v1/auth/logout' && request.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (
        request.headers.get('authorization') !== 'Bearer test-session-token'
      ) {
        return Response.json(
          { code: 'unauthenticated', message: 'Unauthorized' },
          { status: 401 },
        );
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'GET') {
        return Response.json({
          ...currentUser,
          billing: {
            enabled: false,
            entitled: true,
            status: 'none',
            hasCustomer: false,
          },
        });
      }
      if (url.pathname === '/v1/auth/ws-ticket' && request.method === 'POST') {
        const body = (await request.json()) as { workspaceId: string };
        if (!workspaces.has(body.workspaceId)) {
          return Response.json(
            { code: 'not_found', message: 'Workspace not found' },
            { status: 404 },
          );
        }
        const ticket = crypto.randomUUID();
        tickets.set(ticket, body.workspaceId);
        return Response.json({
          ticket,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (url.pathname === '/v1/workspaces' && request.method === 'GET') {
        listCalls++;
        return Response.json({ workspaces: [...workspaces.values()] });
      }
      if (url.pathname === '/v1/workspaces' && request.method === 'POST') {
        createCalls++;
        const body = (await request.json()) as { name: string };
        const now = new Date(Date.now() + createCalls * 1000).toISOString();
        const workspace: HostedWorkspace = {
          id: `remote-${createCalls}`,
          name: body.name,
          role: 'owner',
          createdAt: now,
          updatedAt: now,
          encryption: 'none',
          syncAvailability: 'active',
        };
        workspaces.set(workspace.id, workspace);
        return Response.json(workspace);
      }
      const workspaceMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(url.pathname);
      if (workspaceMatch) {
        const id = decodeURIComponent(workspaceMatch[1]);
        const workspace = workspaces.get(id);
        if (!workspace) {
          return Response.json(
            { code: 'not_found', message: 'Workspace not found' },
            { status: 404 },
          );
        }
        if (request.method === 'GET') return Response.json(workspace);
        if (request.method === 'DELETE') {
          workspaces.delete(id);
          return new Response(null, { status: 204 });
        }
      }
      return Response.json(
        { code: 'not_found', message: 'Not found' },
        { status: 404 },
      );
    },
    websocket: {
      open(ws) {
        sockets.add({
          ws,
          workspaceId: ws.data.workspaceId,
          subscribed: new Set(),
        });
      },
      close(ws) {
        for (const entry of sockets) {
          if (entry.ws === ws) sockets.delete(entry);
        }
      },
      message(ws, raw) {
        const client = [...sockets].find((entry) => entry.ws === ws);
        if (!client) return;
        const bytes =
          raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw as unknown as ArrayBuffer);
        const frame = decodeFrame(bytes);
        const send = (out: Frame) => ws.send(encodeFrame(out));
        if (frame.type === 'hello') {
          const workspace = workspaces.get(client.workspaceId);
          send({
            type: 'welcome',
            workspaceId: client.workspaceId,
            wireVersion: WIRE_PROTOCOL_VERSION,
            loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
            historyGeneration: 'test-generation',
            role: workspace?.role ?? 'owner',
            serverTime: Date.now(),
            limits: {
              maxFrameBytes: 4 * 1024 * 1024,
              maxBlobBytes: 64 * 1024 * 1024,
            },
          });
        } else if (frame.type === 'subscribe') {
          client.subscribed.add(frame.docId);
          const updates = ensureDoc(client.workspaceId, frame.docId);
          for (const update of updates) {
            if (update.seq > frame.afterSeq) {
              send({
                type: 'update',
                docId: frame.docId,
                seq: update.seq,
                clientOpId: update.clientOpId,
                payload: update.payload,
              });
            }
          }
          send({
            type: 'catchup_done',
            docId: frame.docId,
            highWaterSeq: updates.at(-1)?.seq ?? 0,
          });
        } else if (frame.type === 'update') {
          const updates = ensureDoc(client.workspaceId, frame.docId);
          let record = updates.find(
            (item) => item.clientOpId === frame.clientOpId,
          );
          const duplicate = Boolean(record);
          if (!record) {
            record = {
              seq: updates.length + 1,
              clientOpId: frame.clientOpId,
              payload: frame.payload,
            };
            updates.push(record);
            const broadcast = encodeFrame({
              type: 'update',
              docId: frame.docId,
              seq: record.seq,
              clientOpId: record.clientOpId,
              payload: record.payload,
            });
            for (const peer of sockets) {
              if (
                peer.workspaceId === client.workspaceId &&
                peer.subscribed.has(frame.docId)
              ) {
                peer.ws.send(broadcast);
              }
            }
          }
          send({
            type: 'ack',
            docId: frame.docId,
            clientOpId: frame.clientOpId,
            seq: record.seq,
            duplicate,
          });
        }
      },
    },
  });

  cleanups.push(() => {
    server.stop(true);
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    workspaces,
    get listCalls() {
      return listCalls;
    },
    async waitForMeta(workspaceId: string) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if ((docUpdates.get(workspaceId)?.get(META_DOC_ID)?.length ?? 0) > 0)
          return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for meta doc for ${workspaceId}`);
    },
  };
}

async function makeDevice(root: string, name: string, endpointUrl: string) {
  const registryDir = join(root, name);
  const workspacesDir = join(registryDir, 'workspaces');
  const accounts: SyncAccount[] = [];
  const notifications: SyncNotificationEvent[] = [];
  const { manager, settings, authStore, sync } = createSyncHarness(
    registryDir,
    workspacesDir,
    {
      endpointOverride: endpointUrl,
      onAccount: (account) => accounts.push(account),
      onNotification: (event) => notifications.push(event),
    },
  );
  cleanups.push(async () => {
    await manager.closeWorkspace();
    await sync.dispose();
  });
  return {
    manager,
    settings,
    authStore,
    sync,
    accounts,
    notifications,
    workspacesDir,
  };
}

describe('remote synced workspace discovery & opening across devices', () => {
  test('listRemoteWorkspaces returns empty when signed out and emits account updates on auth changes', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-auth-');
    const device = await makeDevice(root, 'device-a', server.url);

    // Signed out -> no HTTP request, empty list
    expect(await device.sync.listRemoteWorkspaces()).toEqual([]);
    expect(server.listCalls).toBe(0);

    // Sign in emits onAccount with user
    const signedIn = await browserSignIn(device.sync);
    expect(signedIn.user?.email).toBe('ada@example.com');
    expect(device.accounts.at(-1)?.user?.email).toBe('ada@example.com');

    // Notify helper emits notification
    device.sync.notify('Test warning', 'error');
    expect(device.notifications).toEqual([
      { message: 'Test warning', kind: 'error' },
    ]);

    // Sign out clears user and emits onAccount
    const signedOut = await device.sync.signOut();
    expect(signedOut.user).toBeUndefined();
    expect(device.accounts.at(-1)?.user).toBeUndefined();
  });

  test('synced workspaces created on device A appear on device B, open cleanly, and deduplicate locally', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-sync-');
    const deviceA = await makeDevice(root, 'device-a', server.url);
    const deviceB = await makeDevice(root, 'device-b', server.url);

    await browserSignIn(deviceA.sync);
    await browserSignIn(deviceB.sync);

    // Create an unsynced local workspace on Device B to verify peekConfig doesn't mutate it
    const localOnly =
      await deviceB.manager.createManagedWorkspace('Local Only');
    await deviceB.manager.closeWorkspace();

    // Create two synced workspaces on Device A
    const first = await deviceA.manager.createManagedWorkspace('Alpha Study');
    await deviceA.manager.createNote('notes/intro.md', '# Intro\nFrom A');
    const hostedAlpha = await deviceA.sync.shareActiveWorkspace();
    await server.waitForMeta(hostedAlpha.id);

    const second = await deviceA.manager.createManagedWorkspace('Beta Paper');
    const hostedBeta = await deviceA.sync.shareActiveWorkspace();
    await server.waitForMeta(hostedBeta.id);

    // Device A already has both locally (active Beta + inactive recent Alpha) -> 0 remote-only workspaces
    expect(await deviceA.sync.listRemoteWorkspaces()).toEqual([]);

    // Device B sees both remote workspaces, newest first (Beta before Alpha)
    const remoteOnB = await deviceB.sync.listRemoteWorkspaces();
    expect(remoteOnB.map((workspace) => workspace.id)).toEqual([
      hostedBeta.id,
      hostedAlpha.id,
    ]);
    // Unsynced workspace on Device B was not touched by peekConfig
    expect(existsSync(join(localOnly.path, '.ziegel/sync'))).toBe(false);

    // Device B opens Alpha Study directly without an invite token
    const openedAlpha = await deviceB.sync.openRemoteWorkspace({
      remoteWorkspaceId: hostedAlpha.id,
    });
    expect(openedAlpha.workspace.meta.id).toBe(first.workspace.meta.id);
    expect(openedAlpha.workspace.meta.name).toBe('Alpha Study');
    expect(await deviceB.manager.readNote('notes/intro.md')).toBe(
      '# Intro\nFrom A',
    );
    expect(deviceB.sync.getStatus().remoteWorkspaceId).toBe(hostedAlpha.id);

    // Alpha is now local on Device B -> only Beta remains in remote-only list
    const remainingOnB = await deviceB.sync.listRemoteWorkspaces();
    expect(remainingOnB.map((workspace) => workspace.id)).toEqual([
      hostedBeta.id,
    ]);

    // Opening Alpha again via openRemoteWorkspace reuses the existing local folder instead of cloning a duplicate
    await deviceB.manager.closeWorkspace();
    const reopenedAlpha = await deviceB.sync.openRemoteWorkspace({
      remoteWorkspaceId: hostedAlpha.id,
    });
    expect(reopenedAlpha.path).toBe(openedAlpha.path);
    expect(reopenedAlpha.workspace.meta.id).toBe(first.workspace.meta.id);

    // Unlinking Alpha on Device B makes it reappear as a remote workspace
    await deviceB.sync.unlinkActiveWorkspace();
    const afterUnlink = await deviceB.sync.listRemoteWorkspaces();
    expect(afterUnlink.map((workspace) => workspace.id)).toEqual([
      hostedBeta.id,
      hostedAlpha.id,
    ]);

    // A local workspace linked to a different server endpoint does not mask a remote workspace
    const storage = new DiskSyncStorage(localOnly.path);
    await storage.saveConfig({
      remoteWorkspaceId: hostedBeta.id,
      endpointUrl: 'https://other-sync.example',
      role: 'owner',
      blobPolicy: 'lazy',
    });
    const withDifferentEndpoint = await deviceB.sync.listRemoteWorkspaces();
    expect(withDifferentEndpoint.map((workspace) => workspace.id)).toContain(
      hostedBeta.id,
    );
    expect(second.workspace.meta.name).toBe('Beta Paper');
  });

  test('deleteActiveWorkspace and deleteRemoteWorkspace remove hosted workspaces from server and detach locally', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-delete-');
    const deviceA = await makeDevice(root, 'device-a', server.url);
    const deviceB = await makeDevice(root, 'device-b', server.url);

    await browserSignIn(deviceA.sync);
    await browserSignIn(deviceB.sync);

    await deviceA.manager.createManagedWorkspace('Alpha Study');
    await deviceA.manager.createNote('notes/keep.md', '# Keep locally');
    const hostedAlpha = await deviceA.sync.shareActiveWorkspace();
    await server.waitForMeta(hostedAlpha.id);

    await deviceA.manager.createManagedWorkspace('Beta Paper');
    const hostedBeta = await deviceA.sync.shareActiveWorkspace();
    await server.waitForMeta(hostedBeta.id);

    expect(
      (await deviceB.sync.listRemoteWorkspaces()).map(
        (workspace) => workspace.id,
      ),
    ).toEqual([hostedBeta.id, hostedAlpha.id]);

    // Delete active workspace (Beta) on device A: detaches locally and removes from server
    await deviceA.sync.deleteActiveWorkspace();
    expect(deviceA.sync.getStatus().state).toBe('unlinked');
    expect(deviceA.sync.getStatus().remoteWorkspaceId).toBeUndefined();
    expect(
      (await deviceA.manager.getActiveWorkspace())?.workspace.meta.name,
    ).toBe('Beta Paper');
    expect(
      (await deviceB.sync.listRemoteWorkspaces()).map(
        (workspace) => workspace.id,
      ),
    ).toEqual([hostedAlpha.id]);

    // Delete remote-only workspace (Alpha) from device B without cloning it
    await deviceB.sync.deleteRemoteWorkspace(hostedAlpha.id);
    expect(await deviceB.sync.listRemoteWorkspaces()).toEqual([]);
  });
});
