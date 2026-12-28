import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { AccountBilling } from '@ziegel-app/sync-protocol';
import { SyncHttpClient } from '../src/main/sync/http-client';
import { createSyncHarness } from './helpers/sync-harness';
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

const DAY_MS = 24 * 60 * 60 * 1000;

function startSessionMockServer(initial?: {
  initialExpiryMsFromNow?: number;
  refreshedExpiryMsFromNow?: number;
  dateHeaderOffsetMs?: number;
}) {
  let user = { id: 'user-1', email: 'ada@example.com', name: 'ada' };
  const billing: AccountBilling = {
    enabled: false,
    entitled: true,
    status: 'none',
    hasCustomer: false,
  };
  let initialExpiryMsFromNow = initial?.initialExpiryMsFromNow ?? 30 * DAY_MS;
  let refreshedSessionExpiresAt: unknown = () =>
    new Date(
      Date.now() + (initial?.refreshedExpiryMsFromNow ?? 30 * DAY_MS),
    ).toISOString();
  let dateHeaderOffsetMs = initial?.dateHeaderOffsetMs ?? 0;
  let meCount = 0;
  let holdNextMe: PromiseWithResolvers<void> | undefined;
  let nextMeStarted: PromiseWithResolvers<void> | undefined;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers();
      if (dateHeaderOffsetMs !== 0) {
        headers.set(
          'date',
          new Date(Date.now() + dateHeaderOffsetMs).toUTCString(),
        );
      }
      if (url.pathname === '/v1/auth/otp/verify' && request.method === 'POST') {
        return Response.json(
          {
            token: 'token-1',
            expiresAt: new Date(
              Date.now() + initialExpiryMsFromNow,
            ).toISOString(),
            user,
          },
          { headers },
        );
      }
      if (request.headers.get('authorization') !== 'Bearer token-1') {
        return Response.json(
          { code: 'unauthenticated', message: 'Unauthorized' },
          { status: 401, headers },
        );
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'GET') {
        meCount += 1;
        if (holdNextMe) {
          const gate = holdNextMe;
          holdNextMe = undefined;
          nextMeStarted?.resolve();
          await gate.promise;
        }
        const rawExpiry =
          typeof refreshedSessionExpiresAt === 'function'
            ? (refreshedSessionExpiresAt as () => unknown)()
            : refreshedSessionExpiresAt;
        return Response.json(
          {
            ...user,
            billing,
            ...(rawExpiry !== undefined ? { sessionExpiresAt: rawExpiry } : {}),
          },
          { headers },
        );
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'PATCH') {
        const body = (await request.json()) as { name?: string | null };
        user = { ...user, name: body.name?.trim() || 'ada' };
        return Response.json(user, { headers });
      }
      if (url.pathname === '/v1/auth/logout' && request.method === 'POST') {
        return new Response(null, { status: 204, headers });
      }
      return Response.json(
        { code: 'not_found', message: 'Not found' },
        { status: 404, headers },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  return {
    url: `http://127.0.0.1:${server.port}`,
    get meCount() {
      return meCount;
    },
    resetMeCount() {
      meCount = 0;
    },
    setInitialExpiryMsFromNow(ms: number) {
      initialExpiryMsFromNow = ms;
    },
    setRefreshedSessionExpiresAt(value: unknown) {
      refreshedSessionExpiresAt = value;
    },
    setDateHeaderOffsetMs(ms: number) {
      dateHeaderOffsetMs = ms;
    },
    holdNextMe() {
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      holdNextMe = gate;
      nextMeStarted = started;
      return { started: started.promise, resolve: gate.resolve };
    },
  };
}

describe('desktop sliding session refresh', () => {
  test('SyncHttpClient.getMe adjusts sessionExpiresAt for clock skew and drops malformed values', async () => {
    const server = startSessionMockServer({
      refreshedExpiryMsFromNow: 30 * DAY_MS,
      dateHeaderOffsetMs: -60_000,
    });
    const serverExpiry = new Date(Date.now() - 60_000 + 30 * DAY_MS);
    server.setRefreshedSessionExpiresAt(serverExpiry.toISOString());

    const client = new SyncHttpClient(server.url, 'token-1');
    const skewed = await client.getMe();
    expect(skewed.sessionExpiresAt).toBeDefined();
    // Server clock was 60s behind local clock, so local-adjusted expiry moves forward ~60s.
    const deltaMs =
      Date.parse(skewed.sessionExpiresAt ?? '') - serverExpiry.getTime();
    expect(deltaMs).toBeGreaterThan(58_000);
    expect(deltaMs).toBeLessThan(62_000);

    server.setDateHeaderOffsetMs(0);
    server.setRefreshedSessionExpiresAt('not-a-date');
    const malformed = await client.getMe();
    expect(malformed.sessionExpiresAt).toBeUndefined();

    server.setRefreshedSessionExpiresAt(undefined);
    const omitted = await client.getMe();
    expect(omitted.sessionExpiresAt).toBeUndefined();
  });

  test('refreshSessionIfDue skips fresh sessions, refreshes aged sessions, deduplicates concurrent calls, and persists extended expiry', async () => {
    const server = startSessionMockServer({
      initialExpiryMsFromNow: 30 * DAY_MS,
      refreshedExpiryMsFromNow: 30 * DAY_MS,
    });
    const root = await makeTempDir('ziegel-session-refresh-');
    const { manager, sync, authStore } = createSyncHarness(
      join(root, 'registry'),
      join(root, 'workspaces'),
      { endpointOverride: server.url },
    );
    cleanups.push(async () => {
      await manager.closeWorkspace();
      await sync.dispose();
    });

    // Signed-out check is a no-op.
    expect(await sync.refreshSessionIfDue()).toBe(false);
    expect(server.meCount).toBe(0);

    await sync.verifyOtp('ada@example.com', '123456');
    server.resetMeCount();

    // Fresh 30-day session does not trigger a network refresh.
    expect(await sync.refreshSessionIfDue()).toBe(false);
    expect(server.meCount).toBe(0);

    // Age stored expiry to 10 days remaining: concurrent calls deduplicate to one GET /v1/auth/me.
    const agedExpiry = new Date(Date.now() + 10 * DAY_MS).toISOString();
    expect(
      await authStore.updateExpiry(server.url, 'token-1', agedExpiry),
    ).toBe(true);
    const gate = server.holdNextMe();
    const first = sync.refreshSessionIfDue();
    await gate.started;
    const second = sync.refreshSessionIfDue();
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(server.meCount).toBe(1);

    const refreshed = await sync.getAccount();
    expect(Date.parse(refreshed.expiresAt ?? '') - Date.now()).toBeGreaterThan(
      29.5 * DAY_MS,
    );

    // Subsequent check immediately after refresh is a no-op again.
    expect(await sync.refreshSessionIfDue()).toBe(false);
    expect(server.meCount).toBe(1);

    // Malformed or past expiresAt never overwrites valid stored expiry.
    expect(
      await authStore.updateExpiry(
        server.url,
        'token-1',
        new Date(Date.now() - 1000).toISOString(),
      ),
    ).toBe(false);
    expect(
      await authStore.updateExpiry(server.url, 'wrong-token', agedExpiry),
    ).toBe(false);
    expect((await sync.getAccount()).expiresAt).toBe(refreshed.expiresAt);
  });

  test('refreshAccount preserves both concurrent nickname edits and the extended session expiry', async () => {
    const server = startSessionMockServer({
      initialExpiryMsFromNow: 10 * DAY_MS,
      refreshedExpiryMsFromNow: 30 * DAY_MS,
    });
    const root = await makeTempDir('ziegel-session-race-');
    const { manager, sync, authStore } = createSyncHarness(
      join(root, 'registry'),
      join(root, 'workspaces'),
      { endpointOverride: server.url },
    );
    cleanups.push(async () => {
      await manager.closeWorkspace();
      await sync.dispose();
    });

    await sync.verifyOtp('ada@example.com', '123456');
    const agedExpiry = new Date(Date.now() + 10 * DAY_MS).toISOString();
    await authStore.updateExpiry(server.url, 'token-1', agedExpiry);

    const gate = server.holdNextMe();
    const refreshPromise = sync.refreshAccount();
    await gate.started;
    await sync.updateNickname('Ada Lovelace');
    gate.resolve();
    await refreshPromise;

    const finalAccount = await sync.getAccount();
    expect(finalAccount.user?.name).toBe('Ada Lovelace');
    expect(
      Date.parse(finalAccount.expiresAt ?? '') - Date.now(),
    ).toBeGreaterThan(29.5 * DAY_MS);
  });

  test('startSessionRefresh immediately refreshes an aged credential on startup', async () => {
    const server = startSessionMockServer({
      initialExpiryMsFromNow: 10 * DAY_MS,
      refreshedExpiryMsFromNow: 30 * DAY_MS,
    });
    const root = await makeTempDir('ziegel-session-startup-');
    const { manager, sync, authStore } = createSyncHarness(
      join(root, 'registry'),
      join(root, 'workspaces'),
      { endpointOverride: server.url },
    );
    cleanups.push(async () => {
      await manager.closeWorkspace();
      await sync.dispose();
    });

    await sync.verifyOtp('ada@example.com', '123456');
    await authStore.updateExpiry(
      server.url,
      'token-1',
      new Date(Date.now() + 10 * DAY_MS).toISOString(),
    );
    server.resetMeCount();

    sync.startSessionRefresh();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && server.meCount === 0) {
      await Bun.sleep(10);
    }
    expect(server.meCount).toBe(1);
    const updated = await sync.getAccount();
    expect(Date.parse(updated.expiresAt ?? '') - Date.now()).toBeGreaterThan(
      29.5 * DAY_MS,
    );
  });
});
