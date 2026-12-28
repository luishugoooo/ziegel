import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { AccountBilling, AccountStorage } from '@ziegel-app/sync-protocol';
import {
  formatStorageBytes,
  shouldShowDocStorage,
  storageSummary,
  storageTooltip,
  storageUsagePercent,
  storageUsageTone,
} from '../src/renderer/src/lib/storage-usage';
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

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const KiB = 1024;

describe('storage usage helpers', () => {
  test('formatStorageBytes formats binary sizes cleanly across units', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(-10)).toBe('0 B');
    expect(formatStorageBytes(Number.NaN)).toBe('0 B');
    expect(formatStorageBytes(512)).toBe('512 B');
    expect(formatStorageBytes(KiB)).toBe('1 KB');
    expect(formatStorageBytes(1.5 * KiB)).toBe('1.5 KB');
    expect(formatStorageBytes(512 * KiB)).toBe('512 KB');
    expect(formatStorageBytes(1023.9 * KiB)).toBe('1 MB');
    expect(formatStorageBytes(12.4 * MiB)).toBe('12.4 MB');
    expect(formatStorageBytes(420 * MiB)).toBe('420 MB');
    expect(formatStorageBytes(1.4 * GiB)).toBe('1.4 GB');
    expect(formatStorageBytes(2 * GiB)).toBe('2 GB');
    expect(formatStorageBytes(50 * GiB)).toBe('50 GB');
    expect(formatStorageBytes(1.25 * 1024 ** 4)).toBe('1.3 TB');
  });

  test('percent, tone, summary, doc visibility, and tooltip handle thresholds', () => {
    expect(storageUsagePercent(0, 50 * GiB)).toBe(0);
    expect(storageUsagePercent(25 * GiB, 50 * GiB)).toBe(50);
    expect(storageUsagePercent(60 * GiB, 50 * GiB)).toBe(100);
    expect(storageUsagePercent(10, 0)).toBe(100);

    expect(storageUsageTone(39 * GiB, 50 * GiB)).toBe('normal');
    expect(storageUsageTone(40 * GiB, 50 * GiB)).toBe('warning');
    expect(storageUsageTone(47.4 * GiB, 50 * GiB)).toBe('warning');
    expect(storageUsageTone(47.5 * GiB, 50 * GiB)).toBe('critical');
    expect(storageUsageTone(50 * GiB, 50 * GiB)).toBe('critical');

    expect(storageSummary(1.4 * GiB, 50 * GiB)).toBe('1.4 GB of 50 GB');
    expect(storageSummary(50 * GiB, 50 * GiB)).toBe('50 GB of 50 GB · Full');

    expect(
      shouldShowDocStorage({
        blobBytes: 100 * MiB,
        blobQuotaBytes: 50 * GiB,
        docBytes: 10 * MiB,
        docQuotaBytes: 2 * GiB,
      }),
    ).toBe(false);
    expect(
      shouldShowDocStorage({
        blobBytes: 100 * MiB,
        blobQuotaBytes: 50 * GiB,
        docBytes: 1.5 * GiB,
        docQuotaBytes: 2 * GiB,
      }),
    ).toBe(true);

    expect(
      storageTooltip({
        blobBytes: 1.5 * GiB,
        blobQuotaBytes: 50 * GiB,
        docBytes: 4 * MiB,
        docQuotaBytes: 2 * GiB,
      }),
    ).toBe('Files: 1.5 GB of 50 GB · Notes & history: 4 MB of 2 GB');
  });
});

function startStorageMockServer() {
  let user = { id: 'user-1', email: 'ada@example.com', name: 'ada' };
  const billing: AccountBilling = {
    enabled: false,
    entitled: true,
    status: 'none',
    hasCustomer: false,
  };
  let storage: unknown = {
    blobBytes: 120 * MiB,
    blobQuotaBytes: 50 * GiB,
    docBytes: 2 * MiB,
    docQuotaBytes: 2 * GiB,
  } satisfies AccountStorage;
  const firstMeStarted = Promise.withResolvers<void>();
  let holdFirstMe: PromiseWithResolvers<void> | undefined;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/auth/otp/verify' && request.method === 'POST') {
        return Response.json({
          token: 'token-1',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          user,
        });
      }
      if (request.headers.get('authorization') !== 'Bearer token-1') {
        return Response.json(
          { code: 'unauthenticated', message: 'Unauthorized' },
          { status: 401 },
        );
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'GET') {
        const snapshot = {
          ...user,
          billing,
          ...(storage !== undefined ? { storage } : {}),
        };
        if (holdFirstMe) {
          const gate = holdFirstMe;
          holdFirstMe = undefined;
          firstMeStarted.resolve();
          await gate.promise;
        }
        return Response.json(snapshot);
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'PATCH') {
        const body = (await request.json()) as { name?: string | null };
        user = { ...user, name: body.name?.trim() || 'ada' };
        return Response.json(user);
      }
      if (url.pathname === '/v1/auth/logout' && request.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return Response.json(
        { code: 'not_found', message: 'Not found' },
        { status: 404 },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  return {
    url: `http://127.0.0.1:${server.port}`,
    setStorage(next: unknown) {
      storage = next;
    },
    holdNextMe() {
      const gate = Promise.withResolvers<void>();
      holdFirstMe = gate;
      return { started: firstMeStarted.promise, resolve: gate.resolve };
    },
  };
}

describe('SyncService storage usage lifecycle', () => {
  test('caches storage across profile edits, ignores missing or malformed storage, handles overlapping refreshes, and clears on sign-out', async () => {
    const server = startStorageMockServer();
    const root = await makeTempDir('ziegel-storage-');
    const { manager, sync } = createSyncHarness(
      join(root, 'registry'),
      join(root, 'workspaces'),
      { endpointOverride: server.url },
    );
    cleanups.push(async () => {
      await manager.closeWorkspace();
      await sync.dispose();
    });

    const signedIn = await sync.verifyOtp('ada@example.com', '123456');
    expect(signedIn.storage).toEqual({
      blobBytes: 120 * MiB,
      blobQuotaBytes: 50 * GiB,
      docBytes: 2 * MiB,
      docQuotaBytes: 2 * GiB,
    });

    // Nickname edits preserve cached storage without refetching.
    const renamed = await sync.updateNickname('Ada Lovelace');
    expect(renamed.storage).toEqual(signedIn.storage);

    // Overlapping older refresh must not overwrite newer storage usage.
    const slowMe = server.holdNextMe();
    const staleRefresh = sync.refreshAccount();
    await slowMe.started;
    server.setStorage({
      blobBytes: 2 * GiB,
      blobQuotaBytes: 50 * GiB,
      docBytes: 8 * MiB,
      docQuotaBytes: 2 * GiB,
    });
    const newerRefresh = await sync.refreshAccount();
    expect(newerRefresh.storage?.blobBytes).toBe(2 * GiB);
    slowMe.resolve();
    await staleRefresh;
    expect((await sync.getAccount()).storage?.blobBytes).toBe(2 * GiB);

    // Older server omitting storage is handled gracefully.
    server.setStorage(undefined);
    const withoutStorage = await sync.refreshAccount();
    expect(withoutStorage.storage).toBeUndefined();

    // Malformed storage payload is safely dropped instead of failing getMe().
    server.setStorage({
      blobBytes: -5,
      blobQuotaBytes: 50 * GiB,
      docBytes: 0,
      docQuotaBytes: 2 * GiB,
    });
    const malformed = await sync.refreshAccount();
    expect(malformed.storage).toBeUndefined();

    // Restore valid storage, then verify sign-out clears it.
    server.setStorage({
      blobBytes: 500 * MiB,
      blobQuotaBytes: 50 * GiB,
      docBytes: 4 * MiB,
      docQuotaBytes: 2 * GiB,
    });
    expect((await sync.refreshAccount()).storage?.blobBytes).toBe(500 * MiB);
    const signedOut = await sync.signOut();
    expect(signedOut.storage).toBeUndefined();
  });
});
