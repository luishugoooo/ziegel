import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  type HostedProject,
  LORO_BINARY_FORMAT_VERSION,
  META_DOC_ID,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { ProjectManager } from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import { SyncAuthStore } from '../src/main/sync/auth-store';
import { DiskSyncStorage } from '../src/main/sync/storage';
import { SyncService } from '../src/main/sync/sync-service';
import type { SyncAccount, SyncNotificationEvent } from '../src/shared/ipc';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAuthStore(registryDir: string) {
  return new SyncAuthStore(registryDir, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8'),
    decryptString: (value) => value.toString('utf8'),
  });
}

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface MockDocUpdate {
  seq: number;
  clientOpId: string;
  payload: Uint8Array;
}

function startMockSyncServer(options?: { supportPatchMe?: boolean }) {
  const supportPatchMe = options?.supportPatchMe ?? true;
  const projects = new Map<string, HostedProject>();
  const docUpdates = new Map<string, Map<string, MockDocUpdate[]>>();
  const tickets = new Map<string, string>();
  let currentUser = { id: 'user-1', email: 'ada@example.com', name: 'ada' };
  let pendingEmailChange: { email: string; code: string } | undefined;
  const takenEmails = new Set(['taken@example.com']);
  const sockets = new Set<{
    ws: Bun.ServerWebSocket<{ projectId: string }>;
    projectId: string;
    subscribed: Set<string>;
  }>();
  let listCalls = 0;
  let createCalls = 0;

  const ensureDoc = (projectId: string, docId: string) => {
    let byDoc = docUpdates.get(projectId);
    if (!byDoc) {
      byDoc = new Map();
      docUpdates.set(projectId, byDoc);
    }
    let updates = byDoc.get(docId);
    if (!updates) {
      updates = [];
      byDoc.set(docId, updates);
    }
    return updates;
  };

  const server = Bun.serve<{ projectId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/ws') {
        const ticket = url.searchParams.get('ticket') ?? '';
        const projectId = tickets.get(ticket);
        if (!projectId) return new Response('Unauthorized', { status: 401 });
        tickets.delete(ticket);
        if (server.upgrade(request, { data: { projectId } })) return;
        return new Response('Upgrade failed', { status: 400 });
      }
      if (url.pathname === '/v1/auth/otp/verify' && request.method === 'POST') {
        const body = (await request.json()) as { email: string; code: string };
        currentUser = {
          id: 'user-1',
          email: body.email,
          name: body.email.split('@')[0] || body.email,
        };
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
      if (
        supportPatchMe &&
        url.pathname === '/v1/auth/me' &&
        request.method === 'PATCH'
      ) {
        const body = (await request.json()) as { name?: string | null };
        const trimmed = typeof body.name === 'string' ? body.name.trim() : '';
        currentUser = {
          ...currentUser,
          name: trimmed || currentUser.email.split('@')[0] || currentUser.email,
        };
        return Response.json(currentUser);
      }
      if (
        url.pathname === '/v1/auth/email/request' &&
        request.method === 'POST'
      ) {
        const body = (await request.json()) as { email: string };
        const normalized = body.email.trim().toLowerCase();
        if (takenEmails.has(normalized)) {
          return Response.json(
            { code: 'conflict', message: 'Email address is already in use' },
            { status: 409 },
          );
        }
        pendingEmailChange = { email: normalized, code: '654321' };
        return Response.json({
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
      }
      if (
        url.pathname === '/v1/auth/email/verify' &&
        request.method === 'POST'
      ) {
        const body = (await request.json()) as { email: string; code: string };
        const normalized = body.email.trim().toLowerCase();
        if (
          !pendingEmailChange ||
          pendingEmailChange.email !== normalized ||
          pendingEmailChange.code !== body.code
        ) {
          return Response.json(
            { code: 'invalid_otp', message: 'Invalid or expired code' },
            { status: 401 },
          );
        }
        const prevDefault =
          currentUser.email.split('@')[0] || currentUser.email;
        currentUser = {
          ...currentUser,
          email: normalized,
          name:
            currentUser.name === prevDefault
              ? normalized.split('@')[0] || normalized
              : currentUser.name,
        };
        pendingEmailChange = undefined;
        return Response.json(currentUser);
      }
      if (url.pathname === '/v1/auth/ws-ticket' && request.method === 'POST') {
        const body = (await request.json()) as { projectId: string };
        if (!projects.has(body.projectId)) {
          return Response.json(
            { code: 'not_found', message: 'Project not found' },
            { status: 404 },
          );
        }
        const ticket = crypto.randomUUID();
        tickets.set(ticket, body.projectId);
        return Response.json({
          ticket,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (url.pathname === '/v1/projects' && request.method === 'GET') {
        listCalls++;
        return Response.json({ projects: [...projects.values()] });
      }
      if (url.pathname === '/v1/projects' && request.method === 'POST') {
        createCalls++;
        const body = (await request.json()) as { name: string };
        const now = new Date(Date.now() + createCalls * 1000).toISOString();
        const project: HostedProject = {
          id: `remote-${createCalls}`,
          name: body.name,
          role: 'owner',
          createdAt: now,
          updatedAt: now,
          encryption: 'none',
          syncAvailability: 'active',
        };
        projects.set(project.id, project);
        return Response.json(project);
      }
      const projectMatch = /^\/v1\/projects\/([^/]+)$/.exec(url.pathname);
      if (projectMatch) {
        const id = decodeURIComponent(projectMatch[1]);
        const project = projects.get(id);
        if (!project) {
          return Response.json(
            { code: 'not_found', message: 'Project not found' },
            { status: 404 },
          );
        }
        if (request.method === 'GET') return Response.json(project);
        if (request.method === 'DELETE') {
          projects.delete(id);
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
          projectId: ws.data.projectId,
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
          const project = projects.get(client.projectId);
          send({
            type: 'welcome',
            projectId: client.projectId,
            wireVersion: WIRE_PROTOCOL_VERSION,
            loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
            historyGeneration: 'test-generation',
            role: project?.role ?? 'owner',
            serverTime: Date.now(),
            limits: {
              maxFrameBytes: 4 * 1024 * 1024,
              maxBlobBytes: 64 * 1024 * 1024,
            },
          });
        } else if (frame.type === 'subscribe') {
          client.subscribed.add(frame.docId);
          const updates = ensureDoc(client.projectId, frame.docId);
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
          const updates = ensureDoc(client.projectId, frame.docId);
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
                peer.projectId === client.projectId &&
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
    projects,
    get listCalls() {
      return listCalls;
    },
    async waitForMeta(projectId: string) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if ((docUpdates.get(projectId)?.get(META_DOC_ID)?.length ?? 0) > 0)
          return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for meta doc for ${projectId}`);
    },
  };
}

async function makeDevice(root: string, name: string, endpointUrl: string) {
  const registryDir = join(root, name);
  const projectsDir = join(registryDir, 'projects');
  const manager = new ProjectManager({
    registryDir,
    getProjectsDir: () => projectsDir,
  });
  const settings = new SettingsStore(registryDir);
  const authStore = makeAuthStore(registryDir);
  const accounts: SyncAccount[] = [];
  const notifications: SyncNotificationEvent[] = [];
  const sync = new SyncService({
    manager,
    settings,
    authStore,
    getProjectsDir: () => projectsDir,
    openExternal: async () => {},
    appVersion: '0.1.0',
    endpointOverride: endpointUrl,
    onAccount: (account) => accounts.push(account),
    onNotification: (event) => notifications.push(event),
  });
  cleanups.push(async () => {
    await manager.closeProject();
    await sync.dispose();
  });
  return {
    manager,
    settings,
    authStore,
    sync,
    accounts,
    notifications,
    projectsDir,
  };
}

describe('remote synced project discovery & opening across devices', () => {
  test('listRemoteProjects returns empty when signed out and emits account updates on auth changes', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-auth-');
    const device = await makeDevice(root, 'device-a', server.url);

    // Signed out -> no HTTP request, empty list
    expect(await device.sync.listRemoteProjects()).toEqual([]);
    expect(server.listCalls).toBe(0);

    // Sign in emits onAccount with user
    const signedIn = await device.sync.verifyOtp('ada@example.com', '123456');
    expect(signedIn.user?.email).toBe('ada@example.com');
    expect(device.accounts.at(-1)?.user?.email).toBe('ada@example.com');

    // Notify helper emits notification
    device.sync.notify('Test warning', 'error');
    expect(device.notifications).toEqual([
      { message: 'Test warning', kind: 'error' },
    ]);

    // Changing endpoint emits onAccount (signed out for new endpoint)
    const switched = await device.sync.setEndpointUrl('http://127.0.0.1:41998');
    expect(switched.user).toBeUndefined();
    expect(device.accounts.at(-1)?.endpointUrl).toBe('http://127.0.0.1:41998');

    // Switch back and sign out
    await device.sync.setEndpointUrl(server.url);
    const signedOut = await device.sync.signOut();
    expect(signedOut.user).toBeUndefined();
    expect(device.accounts.at(-1)?.user).toBeUndefined();
  });

  test('synced projects created on device A appear on device B, open cleanly, and deduplicate locally', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-sync-');
    const deviceA = await makeDevice(root, 'device-a', server.url);
    const deviceB = await makeDevice(root, 'device-b', server.url);

    await deviceA.sync.verifyOtp('ada@example.com', '123456');
    await deviceB.sync.verifyOtp('ada@example.com', '123456');

    // Create an unsynced local project on Device B to verify peekConfig doesn't mutate it
    const localOnly = await deviceB.manager.createManagedProject('Local Only');
    await deviceB.manager.closeProject();

    // Create two synced projects on Device A
    const first = await deviceA.manager.createManagedProject('Alpha Study');
    await deviceA.manager.createNote('notes/intro.md', '# Intro\nFrom A');
    const hostedAlpha = await deviceA.sync.shareActiveProject();
    await server.waitForMeta(hostedAlpha.id);

    const second = await deviceA.manager.createManagedProject('Beta Paper');
    const hostedBeta = await deviceA.sync.shareActiveProject();
    await server.waitForMeta(hostedBeta.id);

    // Device A already has both locally (active Beta + inactive recent Alpha) -> 0 remote-only projects
    expect(await deviceA.sync.listRemoteProjects()).toEqual([]);

    // Device B sees both remote projects, newest first (Beta before Alpha)
    const remoteOnB = await deviceB.sync.listRemoteProjects();
    expect(remoteOnB.map((project) => project.id)).toEqual([
      hostedBeta.id,
      hostedAlpha.id,
    ]);
    // Unsynced project on Device B was not touched by peekConfig
    expect(existsSync(join(localOnly.path, '.ziegel/sync'))).toBe(false);

    // Device B opens Alpha Study directly without an invite token
    const openedAlpha = await deviceB.sync.openRemoteProject({
      remoteProjectId: hostedAlpha.id,
    });
    expect(openedAlpha.project.meta.id).toBe(first.project.meta.id);
    expect(openedAlpha.project.meta.name).toBe('Alpha Study');
    expect(await deviceB.manager.readNote('notes/intro.md')).toBe(
      '# Intro\nFrom A',
    );
    expect(deviceB.sync.getStatus().remoteProjectId).toBe(hostedAlpha.id);

    // Alpha is now local on Device B -> only Beta remains in remote-only list
    const remainingOnB = await deviceB.sync.listRemoteProjects();
    expect(remainingOnB.map((project) => project.id)).toEqual([hostedBeta.id]);

    // Opening Alpha again via openRemoteProject reuses the existing local folder instead of cloning a duplicate
    await deviceB.manager.closeProject();
    const reopenedAlpha = await deviceB.sync.openRemoteProject({
      remoteProjectId: hostedAlpha.id,
    });
    expect(reopenedAlpha.path).toBe(openedAlpha.path);
    expect(reopenedAlpha.project.meta.id).toBe(first.project.meta.id);

    // Unlinking Alpha on Device B makes it reappear as a remote project
    await deviceB.sync.unlinkActiveProject();
    const afterUnlink = await deviceB.sync.listRemoteProjects();
    expect(afterUnlink.map((project) => project.id)).toEqual([
      hostedBeta.id,
      hostedAlpha.id,
    ]);

    // A local project linked to a different server endpoint does not mask a remote project
    const storage = new DiskSyncStorage(localOnly.path);
    await storage.saveConfig({
      remoteProjectId: hostedBeta.id,
      endpointUrl: 'https://other-sync.example',
      role: 'owner',
      blobPolicy: 'lazy',
    });
    const withDifferentEndpoint = await deviceB.sync.listRemoteProjects();
    expect(withDifferentEndpoint.map((project) => project.id)).toContain(
      hostedBeta.id,
    );
    expect(second.project.meta.name).toBe('Beta Paper');
  });

  test('updateNickname persists custom nickname, resets to email default, and surfaces server errors', async () => {
    const server = startMockSyncServer({ supportPatchMe: true });
    const root = await makeTempDir('ziegel-nickname-');
    const device = await makeDevice(root, 'device-a', server.url);

    await device.sync.verifyOtp('ada.lovelace@example.com', '123456');
    expect((await device.sync.getAccount()).user?.name).toBe('ada.lovelace');

    const renamed = await device.sync.updateNickname('  Ada L.  ');
    expect(renamed.user?.name).toBe('Ada L.');
    expect(device.accounts.at(-1)?.user?.name).toBe('Ada L.');

    const reset = await device.sync.updateNickname('');
    expect(reset.user?.name).toBe('ada.lovelace');
    expect(device.accounts.at(-1)?.user?.name).toBe('ada.lovelace');

    // Missing PATCH /v1/auth/me must fail rather than inventing local-only state.
    const brokenServer = startMockSyncServer({ supportPatchMe: false });
    const brokenDevice = await makeDevice(
      root,
      'device-broken',
      brokenServer.url,
    );
    await brokenDevice.sync.verifyOtp('grace@example.com', '123456');
    await expect(
      brokenDevice.sync.updateNickname('Grace H.'),
    ).rejects.toThrow();
    expect((await brokenDevice.sync.getAccount()).user?.name).toBe('grace');

    // A delayed updateNickname response must not resurrect a signed-out session.
    const slow = Promise.withResolvers<void>();
    const slowServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/v1/auth/otp/verify') {
          return Response.json({
            token: 'slow-token',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            user: { id: 'u-slow', email: 'slow@example.com', name: 'slow' },
          });
        }
        if (req.method === 'GET' && url.pathname === '/v1/auth/me') {
          return Response.json({
            id: 'u-slow',
            email: 'slow@example.com',
            name: 'slow',
            billing: {
              enabled: false,
              entitled: true,
              status: 'none',
              hasCustomer: false,
            },
          });
        }
        if (req.method === 'PATCH' && url.pathname === '/v1/auth/me') {
          await slow.promise;
          return Response.json({
            id: 'u-slow',
            email: 'slow@example.com',
            name: 'Delayed',
          });
        }
        return new Response(null, { status: 204 });
      },
    });
    try {
      const slowDevice = await makeDevice(
        root,
        'device-slow',
        `http://127.0.0.1:${slowServer.port}`,
      );
      await slowDevice.sync.verifyOtp('slow@example.com', '123456');
      const pendingRename = slowDevice.sync.updateNickname('Delayed');
      await slowDevice.sync.signOut();
      slow.resolve();
      await expect(pendingRename).rejects.toThrow('superseded');
      expect((await slowDevice.sync.getAccount()).user).toBeUndefined();
    } finally {
      slowServer.stop(true);
    }
  });

  test('requestEmailChange and verifyEmailChange update cached account and handle errors safely', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-email-change-');
    const device = await makeDevice(root, 'device-a', server.url);

    await expect(
      device.sync.requestEmailChange('new@example.com'),
    ).rejects.toThrow('Sign in');

    await device.sync.verifyOtp('ada@example.com', '123456');
    expect((await device.sync.getAccount()).user?.email).toBe(
      'ada@example.com',
    );

    await expect(
      device.sync.requestEmailChange('taken@example.com'),
    ).rejects.toThrow('already in use');

    const requested = await device.sync.requestEmailChange(
      '  ada.new@example.com  ',
    );
    expect(Date.parse(requested.expiresAt)).toBeGreaterThan(Date.now());

    await expect(
      device.sync.verifyEmailChange('ada.new@example.com', 'abc'),
    ).rejects.toThrow('six-digit');
    await expect(
      device.sync.verifyEmailChange('ada.new@example.com', '000000'),
    ).rejects.toThrow('Invalid or expired code');

    const updated = await device.sync.verifyEmailChange(
      'ada.new@example.com',
      ' 654321 ',
    );
    expect(updated.user).toEqual({
      id: 'user-1',
      email: 'ada.new@example.com',
      name: 'ada.new',
    });
    expect(device.accounts.at(-1)?.user).toEqual(updated.user);
    expect((await device.sync.getAccount()).user).toEqual(updated.user);

    // A delayed verifyEmailChange response must not resurrect a signed-out session.
    const slow = Promise.withResolvers<void>();
    const requestStarted = Promise.withResolvers<void>();
    const slowServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/v1/auth/otp/verify') {
          return Response.json({
            token: 'slow-token',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            user: { id: 'u-slow', email: 'slow@example.com', name: 'slow' },
          });
        }
        if (req.method === 'GET' && url.pathname === '/v1/auth/me') {
          return Response.json({
            id: 'u-slow',
            email: 'slow@example.com',
            name: 'slow',
            billing: {
              enabled: false,
              entitled: true,
              status: 'none',
              hasCustomer: false,
            },
          });
        }
        if (req.method === 'POST' && url.pathname === '/v1/auth/email/verify') {
          requestStarted.resolve();
          await slow.promise;
          return Response.json({
            id: 'u-slow',
            email: 'slow.new@example.com',
            name: 'slow.new',
          });
        }
        return new Response(null, { status: 204 });
      },
    });
    try {
      const slowDevice = await makeDevice(
        root,
        'device-slow',
        `http://127.0.0.1:${slowServer.port}`,
      );
      await slowDevice.sync.verifyOtp('slow@example.com', '123456');
      const pending = slowDevice.sync.verifyEmailChange(
        'slow.new@example.com',
        '123456',
      );
      const outcome = pending.catch((error: unknown) => error);
      await requestStarted.promise;
      const signingOut = slowDevice.sync.signOut();
      slow.resolve();
      await signingOut;
      expect(await outcome).toEqual(new Error('Sign-in was superseded.'));
      expect((await slowDevice.sync.getAccount()).user).toBeUndefined();
    } finally {
      slowServer.stop(true);
    }
  });

  test('deleteActiveProject and deleteRemoteProject remove hosted projects from server and detach locally', async () => {
    const server = startMockSyncServer();
    const root = await makeTempDir('ziegel-remote-delete-');
    const deviceA = await makeDevice(root, 'device-a', server.url);
    const deviceB = await makeDevice(root, 'device-b', server.url);

    await deviceA.sync.verifyOtp('ada@example.com', '123456');
    await deviceB.sync.verifyOtp('ada@example.com', '123456');

    await deviceA.manager.createManagedProject('Alpha Study');
    await deviceA.manager.createNote('notes/keep.md', '# Keep locally');
    const hostedAlpha = await deviceA.sync.shareActiveProject();
    await server.waitForMeta(hostedAlpha.id);

    await deviceA.manager.createManagedProject('Beta Paper');
    const hostedBeta = await deviceA.sync.shareActiveProject();
    await server.waitForMeta(hostedBeta.id);

    expect(
      (await deviceB.sync.listRemoteProjects()).map((project) => project.id),
    ).toEqual([hostedBeta.id, hostedAlpha.id]);

    // Delete active project (Beta) on device A: detaches locally and removes from server
    await deviceA.sync.deleteActiveProject();
    expect(deviceA.sync.getStatus().state).toBe('unlinked');
    expect(deviceA.sync.getStatus().remoteProjectId).toBeUndefined();
    expect((await deviceA.manager.getActiveProject())?.project.meta.name).toBe(
      'Beta Paper',
    );
    expect(
      (await deviceB.sync.listRemoteProjects()).map((project) => project.id),
    ).toEqual([hostedAlpha.id]);

    // Delete remote-only project (Alpha) from device B without cloning it
    await deviceB.sync.deleteRemoteProject(hostedAlpha.id);
    expect(await deviceB.sync.listRemoteProjects()).toEqual([]);
  });
});
