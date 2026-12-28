import { afterEach, describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AccountBilling,
  decodeFrame,
  encodeFrame,
  type Frame,
  type HostedWorkspace,
  LORO_BINARY_FORMAT_VERSION,
  WIRE_PROTOCOL_VERSION,
} from '@ziegel-app/sync-protocol';
import { parseZiegelDeepLink } from '../src/main/sync/deep-link';
import { DiskSyncStorage } from '../src/main/sync/storage';
import {
  billingGraceRemainingText,
  billingPlanSummary,
} from '../src/renderer/src/lib/billing-copy';
import type { SyncStatus } from '../src/shared/ipc';

import { createSyncHarness } from './helpers/sync-harness';
import { trackTempDirs } from './helpers/temp-dir';

const { makeTempDir, removeTempDirs } = trackTempDirs();
const cleanups: Array<() => Promise<void> | void> = [];

async function waitFor(fn: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  await removeTempDirs();
});

function startBillingMockServer() {
  let user = { id: 'user-1', email: 'ada@example.com', name: 'ada' };
  let billing: AccountBilling = {
    enabled: true,
    entitled: true,
    status: 'active',
    plan: { kind: 'monthly-subscription', renews: true },
    currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    hasCustomer: true,
  };
  let ticketStatus = 200;
  let blobHeadStatus = 404;
  let meCallsBeforeEntitled = 0;
  let cancelAfterResponse = false;
  let checkoutUrlOverride: string | undefined;
  let holdFirstMe: PromiseWithResolvers<void> | undefined;
  const workspaces = new Map<string, HostedWorkspace>();
  const sockets = new Set<Bun.ServerWebSocket<{ workspaceId: string }>>();
  const docUpdates = new Map<string, Frame<'update'>[]>();

  const server = Bun.serve<{ workspaceId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/ws') {
        const workspaceId = url.searchParams.get('ticket') ?? '';
        if (!workspaceId) return new Response('Unauthorized', { status: 401 });
        if (srv.upgrade(request, { data: { workspaceId } })) return;
        return new Response('Upgrade failed', { status: 400 });
      }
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
        if (cancelAfterResponse) {
          cancelAfterResponse = false;
          const previous = billing;
          billing = {
            ...billing,
            plan: { kind: 'monthly-subscription', renews: false },
          };
          return Response.json({ ...user, billing: previous });
        }
        if (holdFirstMe) {
          const snapshot = { ...user, billing };
          const gate = holdFirstMe;
          holdFirstMe = undefined;
          await gate.promise;
          return Response.json(snapshot);
        }
        if (meCallsBeforeEntitled > 0) {
          meCallsBeforeEntitled--;
          if (meCallsBeforeEntitled === 0) {
            billing = { ...billing, entitled: true, status: 'active' };
            ticketStatus = 200;
          }
        }
        return Response.json({ ...user, billing });
      }
      if (url.pathname === '/v1/auth/me' && request.method === 'PATCH') {
        const body = (await request.json()) as { name?: string | null };
        user = { ...user, name: body.name?.trim() || 'ada' };
        return Response.json(user);
      }
      if (
        url.pathname === '/v1/auth/email/verify' &&
        request.method === 'POST'
      ) {
        const body = (await request.json()) as { email: string; code: string };
        user = { ...user, email: body.email.trim().toLowerCase() };
        return Response.json(user);
      }
      if (
        url.pathname === '/v1/billing/checkout' &&
        request.method === 'POST'
      ) {
        const body = (await request.json()) as { interval: string };
        return Response.json({
          url:
            checkoutUrlOverride ??
            `https://checkout.stripe.com/c/pay/cs_${body.interval}`,
        });
      }
      if (url.pathname === '/v1/billing/portal' && request.method === 'POST') {
        return Response.json({
          url: 'https://billing.stripe.com/p/session/bps_1',
        });
      }
      if (url.pathname === '/v1/auth/ws-ticket' && request.method === 'POST') {
        const body = (await request.json()) as { workspaceId: string };
        if (ticketStatus === 402) {
          return Response.json(
            {
              code: 'subscription_required',
              message: 'Active subscription required',
            },
            { status: 402 },
          );
        }
        return Response.json({
          ticket: body.workspaceId,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        });
      }
      if (url.pathname === '/v1/workspaces' && request.method === 'POST') {
        const body = (await request.json()) as { name: string };
        const now = new Date().toISOString();
        const hosted: HostedWorkspace = {
          id: `remote-${workspaces.size + 1}`,
          name: body.name,
          role: 'owner',
          createdAt: now,
          updatedAt: now,
          encryption: 'none',
          syncAvailability: billing.entitled ? 'active' : 'billing_paused',
        };
        workspaces.set(hosted.id, hosted);
        return Response.json(hosted);
      }
      const workspaceMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(url.pathname);
      if (workspaceMatch && request.method === 'GET') {
        const hosted = workspaces.get(workspaceMatch[1]);
        if (!hosted) {
          return Response.json(
            { code: 'not_found', message: 'Not found' },
            { status: 404 },
          );
        }
        return Response.json({
          ...hosted,
          syncAvailability: billing.entitled ? 'active' : 'billing_paused',
        });
      }
      const blobMatch =
        /^\/v1\/workspaces\/([^/]+)\/blobs\/([a-f0-9]{64})$/.exec(url.pathname);
      if (blobMatch) {
        if (request.method === 'HEAD') {
          return new Response(null, { status: blobHeadStatus });
        }
        if (request.method === 'PUT') {
          const data = new Uint8Array(await request.arrayBuffer());
          return Response.json({
            blobId: blobMatch[2],
            sizeBytes: data.byteLength,
            contentType: 'application/octet-stream',
          });
        }
      }
      return Response.json(
        { code: 'not_found', message: 'Not found' },
        { status: 404 },
      );
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(ws, raw) {
        const frame = decodeFrame(
          raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer),
        );
        if (frame.type === 'hello') {
          ws.sendBinary(
            encodeFrame({
              type: 'welcome',
              wireVersion: WIRE_PROTOCOL_VERSION,
              loroFormatVersion: LORO_BINARY_FORMAT_VERSION,
              historyGeneration: 'test-generation',
              role: 'owner',
              workspaceId: ws.data.workspaceId,
              serverTime: Date.now(),
              limits: { maxFrameBytes: 1_048_576, maxBlobBytes: 268_435_456 },
            }),
          );
        } else if (frame.type === 'subscribe') {
          // A billing pause can interrupt an update before its echo reaches the client.
          const updates = docUpdates.get(frame.docId) ?? [];
          for (const update of updates.slice(frame.afterSeq))
            ws.sendBinary(encodeFrame(update));
          ws.sendBinary(
            encodeFrame({
              type: 'catchup_done',
              docId: frame.docId,
              highWaterSeq: updates.length,
            }),
          );
        } else if (frame.type === 'update') {
          const updates = docUpdates.get(frame.docId) ?? [];
          const nextSeq = updates.length + 1;
          const update = { ...frame, seq: nextSeq };
          updates.push(update);
          docUpdates.set(frame.docId, updates);
          ws.sendBinary(encodeFrame(update));
          ws.sendBinary(
            encodeFrame({
              type: 'ack',
              docId: frame.docId,
              clientOpId: frame.clientOpId,
              seq: nextSeq,
              duplicate: false,
            }),
          );
        }
      },
    },
  });

  cleanups.push(() => server.stop(true));

  return {
    url: `http://127.0.0.1:${server.port}`,
    cancelAfterNextResponse() {
      cancelAfterResponse = true;
    },
    setBilling(next: AccountBilling) {
      billing = next;
    },
    setTicketStatus(code: number) {
      ticketStatus = code;
    },
    setBlobHeadStatus(code: number) {
      blobHeadStatus = code;
    },
    setEntitledAfterMeCalls(count: number) {
      meCallsBeforeEntitled = count;
    },
    setCheckoutUrlOverride(url: string | undefined) {
      checkoutUrlOverride = url;
    },
    holdNextMe() {
      const gate = Promise.withResolvers<void>();
      holdFirstMe = gate;
      return gate;
    },
    seedWorkspace(hosted: HostedWorkspace) {
      workspaces.set(hosted.id, hosted);
    },
    broadcastSubscriptionRequired() {
      const frame: Frame = {
        type: 'error',
        code: 'subscription_required',
        message: 'Active subscription required',
        fatal: true,
      };
      for (const ws of sockets) {
        ws.sendBinary(encodeFrame(frame));
        ws.close(1008, 'subscription_required');
      }
    },
  };
}

describe('billing deep links and copy helpers', () => {
  test('parseZiegelDeepLink handles billing return statuses safely', () => {
    expect(
      parseZiegelDeepLink('ziegel://billing/return?status=success'),
    ).toEqual({
      kind: 'billing-return',
      status: 'success',
    });
    expect(
      parseZiegelDeepLink('ziegel://billing/return?status=cancel'),
    ).toEqual({
      kind: 'billing-return',
      status: 'cancel',
    });
    expect(
      parseZiegelDeepLink('ziegel://billing/return?status=portal'),
    ).toEqual({
      kind: 'billing-return',
      status: 'portal',
    });
    expect(parseZiegelDeepLink('ziegel://billing/return?status=other')).toEqual(
      {
        kind: 'billing-return',
        status: 'portal',
      },
    );
    expect(parseZiegelDeepLink('ziegel://billing/other')).toBeNull();
  });

  test('distinguishes prepaid yearly passes from monthly subscriptions', () => {
    const monthly: AccountBilling = {
      enabled: true,
      entitled: true,
      status: 'active',
      plan: { kind: 'monthly-subscription', renews: true },
      currentPeriodEnd: '2027-12-01T00:00:00.000Z',
      hasCustomer: true,
    };
    const yearlyPass: AccountBilling = {
      enabled: true,
      entitled: true,
      status: 'active',
      plan: { kind: 'yearly-pass' },
      currentPeriodEnd: '2027-12-01T00:00:00.000Z',
      hasCustomer: true,
    };
    expect(billingPlanSummary(monthly)).toMatch(/^Monthly plan · Renews .+/);
    expect(billingPlanSummary({ ...monthly, status: 'trialing' })).toMatch(
      /^Monthly plan · Renews .+/,
    );
    expect(
      billingPlanSummary({
        ...monthly,
        plan: { kind: 'monthly-subscription', renews: false },
      }),
    ).toMatch(/^Monthly plan · Ends .+/);
    expect(
      billingPlanSummary({ ...monthly, currentPeriodEnd: undefined }),
    ).toBe('Monthly plan');
    expect(
      billingPlanSummary({
        ...monthly,
        plan: { kind: 'monthly-subscription', renews: false },
        currentPeriodEnd: undefined,
      }),
    ).toBe('Monthly plan');
    expect(
      billingPlanSummary({ ...monthly, currentPeriodEnd: 'not-a-date' }),
    ).toBe('Monthly plan');
    expect(billingPlanSummary(yearlyPass)).toMatch(/^Yearly pass · Ends .+/);
    expect(
      billingPlanSummary({ ...yearlyPass, currentPeriodEnd: undefined }),
    ).toBe('Yearly pass · Does not renew');
    expect(
      billingPlanSummary({ ...yearlyPass, currentPeriodEnd: 'not-a-date' }),
    ).toBe('Yearly pass · Does not renew');
    expect(
      billingPlanSummary({ ...monthly, entitled: false, status: 'unpaid' }),
    ).toBe('Payment failed · Sync paused');
    expect(
      billingPlanSummary({ ...monthly, entitled: false, status: 'canceled' }),
    ).toBe('Subscription ended');
    expect(
      billingPlanSummary({ ...monthly, entitled: false, status: 'none' }),
    ).toBe('No active plan');
    expect(
      billingPlanSummary({
        ...monthly,
        plan: undefined,
        currentPeriodEnd: undefined,
      }),
    ).toBe('Active plan');
    expect(billingPlanSummary({ ...monthly, status: 'past_due' })).toBe(
      'Payment issue',
    );
    expect(
      billingPlanSummary({ ...monthly, entitled: false, status: 'past_due' }),
    ).toBe('Payment overdue · Sync paused');
  });

  test('billing copy helpers summarize plans and grace windows', () => {
    const now = Date.parse('2026-12-01T00:00:00.000Z');
    expect(
      billingGraceRemainingText('2026-12-05T00:00:00.000Z', now),
    ).toContain('4 days left');
    expect(billingGraceRemainingText('not-a-date', now)).toBeUndefined();
    expect(
      billingPlanSummary({
        enabled: true,
        entitled: true,
        status: 'comped',
        plan: { kind: 'complimentary' },
        currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        hasCustomer: false,
      }),
    ).toContain('Complimentary access · Until');
    expect(
      billingPlanSummary({
        enabled: true,
        entitled: true,
        status: 'comped',
        plan: { kind: 'complimentary' },
        hasCustomer: false,
      }),
    ).toBe('Complimentary access');
  });
});

describe('SyncService billing lifecycle', () => {
  test('402 ticket/WS/blob HEAD pause sync without detaching local link, preserve billing across profile edits, block paused clones, and reconnect on billing return', async () => {
    const server = startBillingMockServer();
    const root = await makeTempDir('ziegel-billing-');
    const workspacesDir = join(root, 'workspaces');
    const registryDir = join(root, 'registry');
    const openedUrls: string[] = [];
    const statuses: SyncStatus[] = [];
    const { manager, sync: service } = createSyncHarness(
      registryDir,
      workspacesDir,
      {
        endpointOverride: server.url,
        openExternal: async (url) => {
          openedUrls.push(url);
        },
        onStatus: (status) => statuses.push(status),
      },
    );
    cleanups.push(async () => {
      await manager.closeWorkspace();
      await service.dispose();
    });

    // Sign in fetches billing via /v1/auth/me
    const signedIn = await service.verifyOtp('ada@example.com', '123456');
    expect(signedIn.billing?.entitled).toBe(true);
    expect(signedIn.billing?.status).toBe('active');

    // Nickname and email updates must NOT wipe cached billing
    const renamed = await service.updateNickname('Ada Lovelace');
    expect(renamed.user?.name).toBe('Ada Lovelace');
    expect(renamed.billing?.status).toBe('active');

    const reemailed = await service.verifyEmailChange(
      'ada.new@example.com',
      '123456',
    );
    expect(reemailed.user?.email).toBe('ada.new@example.com');
    expect(reemailed.billing?.status).toBe('active');

    // Checkout & Portal open external Stripe URLs
    await service.billingCheckout('yearly');
    await service.billingPortal();
    expect(openedUrls).toEqual([
      'https://checkout.stripe.com/c/pay/cs_yearly',
      'https://billing.stripe.com/p/session/bps_1',
    ]);

    // Share a workspace and verify it connects
    const created = await manager.createWorkspace(
      join(workspacesDir, 'paper'),
      'Billing Paper',
    );
    await service.shareActiveWorkspace();
    await waitFor(() =>
      statuses.some((status) => status.state === 'ready' && !status.progress),
    );

    // Fatal WS subscription_required transitions to billing-paused WITHOUT detaching local storage
    server.setBilling({
      enabled: true,
      entitled: false,
      status: 'unpaid',
      hasCustomer: true,
    });
    server.setTicketStatus(402);
    server.broadcastSubscriptionRequired();
    await waitFor(() => service.getStatus().state === 'billing-paused');
    expect(service.getStatus().progress).toBeUndefined();
    expect(await new DiskSyncStorage(created.path).peekConfig()).toBeDefined();

    // Retry while still unpaid stays billing-paused (402 on ws-ticket never revokes)
    await service.resumePaused();
    await waitFor(() => service.getStatus().state === 'billing-paused');
    expect(await new DiskSyncStorage(created.path).peekConfig()).toBeDefined();

    // Billing return deep-link polls until webhook activates and reconnects automatically
    server.setEntitledAfterMeCalls(2);
    const refreshed = await service.handleBillingReturn('success');
    expect(refreshed.billing?.entitled).toBe(true);
    await waitFor(() => service.getStatus().state === 'ready');

    // Status-only 402 on blob HEAD during outbox send transitions to billing-paused without revoking
    // Keep ticketStatus=200 here so the transition is specifically driven by the blob HEAD 402!
    server.setBlobHeadStatus(402);
    server.setBilling({
      enabled: true,
      entitled: false,
      status: 'canceled',
      hasCustomer: true,
    });
    await manager.createNote('notes/blob-trigger.md', 'hello');
    await manager.importNoteImage(
      'notes/blob-trigger.md',
      'diagram.png',
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    await waitFor(() => service.getStatus().state === 'billing-paused');
    expect(await new DiskSyncStorage(created.path).peekConfig()).toBeDefined();

    // Opening a remote workspace with syncAvailability: 'billing_paused' fails BEFORE creating staging folders
    server.seedWorkspace({
      id: 'remote-paused',
      name: 'Paused Cloud Paper',
      role: 'owner',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      encryption: 'none',
      syncAvailability: 'billing_paused',
    });
    const beforeEntries = await readdir(workspacesDir);
    await expect(
      service.openRemoteWorkspace({ remoteWorkspaceId: 'remote-paused' }),
    ).rejects.toThrow(/restore billing/i);
    const afterEntries = await readdir(workspacesDir);
    expect(afterEntries).toEqual(beforeEntries);
    expect(statuses.some((s) => s.state === 'revoked')).toBe(false);

    // Reject untrusted Checkout host (even HTTPS) and mismatched Stripe host
    server.setCheckoutUrlOverride('https://evil.example/pay');
    await expect(service.billingCheckout('monthly')).rejects.toThrow(
      /untrusted billing URL/i,
    );
    server.setCheckoutUrlOverride('https://billing.stripe.com/p/session/wrong');
    await expect(service.billingCheckout('monthly')).rejects.toThrow(
      /untrusted billing URL/i,
    );
    server.setCheckoutUrlOverride(undefined);

    // Portal return polls and reconnects automatically when webhook lands after return
    server.setBlobHeadStatus(404);
    server.setEntitledAfterMeCalls(2);
    const portalRecovered = await service.handleBillingReturn('portal');
    expect(portalRecovered.billing?.entitled).toBe(true);
    await waitFor(() => {
      const status = service.getStatus();
      return status.state === 'ready' && !status.progress;
    });

    // Older overlapping refreshAccount must not overwrite a newer nickname edit or newer billing state
    const slowMe = server.holdNextMe();
    const staleRefresh = service.refreshAccount();
    await service.updateNickname('Fresh Name');
    server.setBilling({
      enabled: true,
      entitled: true,
      status: 'active',
      plan: { kind: 'yearly-pass' },
      hasCustomer: true,
    });
    const newerRefresh = await service.refreshAccount();
    expect(newerRefresh.user?.name).toBe('Fresh Name');
    expect(newerRefresh.billing?.plan).toEqual({ kind: 'yearly-pass' });
    slowMe.resolve();
    await staleRefresh;
    const finalAccount = await service.getAccount();
    expect(finalAccount.user?.name).toBe('Fresh Name');
    expect(finalAccount.billing?.plan).toEqual({ kind: 'yearly-pass' });
  });
});

test('portal return waits for a delayed cancellation while still entitled', async () => {
  const server = startBillingMockServer();
  const root = await makeTempDir('ziegel-portal-');
  const { sync } = createSyncHarness(
    join(root, 'registry'),
    join(root, 'workspaces'),
    { endpointOverride: server.url },
  );
  cleanups.push(() => sync.dispose());
  const account = await sync.verifyOtp('ada@example.com', '123456');
  expect(account.billing?.plan).toMatchObject({ renews: true });
  server.cancelAfterNextResponse();
  const updated = await sync.handleBillingReturn('portal');
  expect(updated.billing?.plan).toMatchObject({ renews: false });
  expect(updated.billing?.entitled).toBe(true);
});
