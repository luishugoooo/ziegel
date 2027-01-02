import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import {
  type BillingReturnStatus,
  bindDeepLinkWebContents,
  DeepLinkController,
  findDeepLinkInArgv,
  parseZiegelDeepLink,
} from '../src/main/sync/deep-link';
import { installWindowLifecycle } from '../src/main/window-lifecycle';
import {
  type SyncAccount,
  type SyncDeepLinkEvent,
  WINDOW_SAVE_READY,
  WINDOW_SAVE_RESULT,
} from '../src/shared/ipc';

function mockAccount(overrides: Partial<SyncAccount> = {}): SyncAccount {
  return {
    endpointUrl: 'https://sync.ziegel.app',
    user: { id: 'usr_1', email: 'reader@example.com', name: 'Reader' },
    encryptionAvailable: true,
    ...overrides,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('parseZiegelDeepLink', () => {
  test('parses bare focus links and external source/highlight links', () => {
    const hash = 'c'.repeat(64);
    expect(
      parseZiegelDeepLink(`ziegel://source/paper?file=${hash}&page=7`),
    ).toEqual({
      kind: 'source',
      sourceId: 'paper',
      page: 7,
      attachmentSha256: hash,
    });
    expect(
      parseZiegelDeepLink('ziegel://source/paper?file=unknown'),
    ).toBeNull();
    expect(parseZiegelDeepLink('ziegel://')).toEqual({ kind: 'focus' });
    expect(parseZiegelDeepLink('ziegel:///')).toEqual({ kind: 'focus' });
    expect(parseZiegelDeepLink('ZIEGEL://')).toEqual({ kind: 'focus' });

    expect(parseZiegelDeepLink('ziegel://source/src-1')).toEqual({
      kind: 'source',
      sourceId: 'src-1',
    });
    expect(
      parseZiegelDeepLink('ziegel://source/src-1/?workspace=ws-9'),
    ).toEqual({
      kind: 'source',
      sourceId: 'src-1',
      workspaceId: 'ws-9',
    });
    expect(
      parseZiegelDeepLink(
        'ziegel://source/Source%20%2F%20%CE%B1?workspace=ws-1&page=12&hl=mark%20%281%29',
      ),
    ).toEqual({
      kind: 'source',
      sourceId: 'Source / α',
      workspaceId: 'ws-1',
      page: 12,
      highlightId: 'mark (1)',
    });
  });

  test('rejects traversal, encoded dot segments, duplicate params, bad UTF-8, credentials, and malformed links', () => {
    for (const bad of [
      'ziegel:////',
      'ziegel://?foo=bar',
      'ziegel:///#frag',
      'ziegel://user:pass@source/src-1',
      'ziegel://source:8080/src-1',
      'ziegel://source/',
      'ziegel://source//src-1',
      'ziegel://source/src-1//',
      'ziegel://source/a/b',
      'ziegel://source/a\\b',
      'ziegel://source/../src-1',
      'ziegel://source/a/%2e%2e/b',
      'ziegel://source/a/%2E%2E/b',
      'ziegel://source/%2e%2e',
      'ziegel://source/%2e',
      'ziegel://source/%E0%A4%A',
      'ziegel://source/src-1?workspace=',
      'ziegel://source/src-1?workspace=..',
      'ziegel://source/src-1?workspace=a/b',
      'ziegel://source/src-1?workspace=%C0%AF',
      'ziegel://source/src-1?workspace=p1&workspace=p2',
      'ziegel://source/src-1?page=0',
      'ziegel://source/src-1?page=-2',
      'ziegel://source/src-1?page=2.5',
      'ziegel://source/src-1?page=abc',
      'ziegel://source/src-1?page=9007199254740993',
      'ziegel://source/src-1?page=1&page=2',
      'ziegel://source/src-1?hl=',
      'ziegel://source/src-1?hl=%A0',
      'ziegel://source/src-1?hl=h1&hl=h2',
      'ziegel://source/src%001',
      'ziegel://join/a/../token_1234567890',
      'ziegel://join/a/%2e%2e/token_1234567890',
      'ziegel://auth/callback?code=code_1234&code=code_5678',
      'ziegel://auth/callback?code=%E0%A4%A',
      'ziegel://billing/return?status=success&status=cancel',
      'ziegel://unknown/foo',
    ]) {
      expect(parseZiegelDeepLink(bad)).toBeNull();
    }
  });

  test('extracts bare and source deep links from argv', () => {
    expect(
      findDeepLinkInArgv(['/usr/bin/ziegel', '--flag', 'ziegel://']),
    ).toEqual({ kind: 'focus' });
    expect(
      findDeepLinkInArgv([
        '/usr/bin/ziegel',
        'ziegel://source/src-7?workspace=ws-3&page=2',
      ]),
    ).toEqual({
      kind: 'source',
      sourceId: 'src-7',
      workspaceId: 'ws-3',
      page: 2,
    });
  });
});

describe('DeepLinkController lifecycle', () => {
  test('queues cold-start links before renderer is ready and drains on consumePendingEvents', () => {
    let focusCalls = 0;
    const sent: SyncDeepLinkEvent[] = [];
    const controller = new DeepLinkController({
      focusOrCreateWindow: () => {
        focusCalls += 1;
      },
      sendEvent: (event) => {
        sent.push(event);
        return true;
      },
    });

    expect(controller.handleUrl('ziegel://source/src-1?workspace=ws-1')).toBe(
      true,
    );
    expect(controller.handleUrl('ziegel://join/token_1234567890')).toBe(true);
    expect(controller.handleUrl('ziegel://')).toBe(true);
    expect(controller.handleUrl('ziegel://invalid/path')).toBe(false);

    expect(focusCalls).toBe(3);
    expect(sent).toEqual([]);

    const drained = controller.consumePendingEvents();
    expect(drained).toEqual([
      { kind: 'source', sourceId: 'src-1', workspaceId: 'ws-1' },
      { kind: 'join', token: 'token_1234567890' },
    ]);

    // Subsequent events deliver live.
    controller.handleUrl('ziegel://source/src-2?page=5&hl=hl-9');
    expect(sent).toEqual([
      { kind: 'source', sourceId: 'src-2', page: 5, highlightId: 'hl-9' },
    ]);
  });

  test('preserves readiness on cancelled navigations/reloads and resets on committed reload or crash', async () => {
    const ipc = new EventEmitter();
    const senderFrame = {};
    let reloadCount = 0;
    let lastSaveId = 0;
    const contents = Object.assign(new EventEmitter(), {
      ipc,
      mainFrame: senderFrame,
      reload: () => {
        reloadCount += 1;
      },
      reloadIgnoringCache: () => {
        reloadCount += 1;
      },
      send: (_channel: string, id: number) => {
        lastSaveId = id;
      },
    });
    const win = Object.assign(new EventEmitter(), {
      webContents: contents,
      isDestroyed: () => false,
    });

    const sent: SyncDeepLinkEvent[] = [];
    const controller = new DeepLinkController({
      focusOrCreateWindow: () => {},
      sendEvent: (event) => {
        sent.push(event);
        return true;
      },
    });
    bindDeepLinkWebContents(contents, controller);
    const lifecycle = installWindowLifecycle(
      win as unknown as BrowserWindow,
      () => {},
      1000,
      () => controller.markRendererNotReady(),
    );
    ipc.emit(WINDOW_SAVE_READY, { senderFrame });
    controller.consumePendingEvents();

    // Cancelled navigation (did-start-navigation + blocked will-navigate, no did-navigate)
    // must NOT disable live deep-link delivery.
    contents.emit('did-start-navigation', {
      url: 'https://example.com',
      isMainFrame: true,
      isSameDocument: false,
    });
    contents.emit(
      'will-navigate',
      { preventDefault: () => {} },
      'https://example.com',
    );
    controller.handleUrl('ziegel://source/still-live');
    expect(sent).toEqual([{ kind: 'source', sourceId: 'still-live' }]);

    // Failed save cancels reload -> renderer stays mounted and ready.
    lifecycle.reload();
    ipc.emit(WINDOW_SAVE_RESULT, { senderFrame }, lastSaveId, false);
    await flushMicrotasks();
    expect(reloadCount).toBe(0);
    controller.handleUrl('ziegel://source/after-aborted-reload');
    expect(sent).toEqual([
      { kind: 'source', sourceId: 'still-live' },
      { kind: 'source', sourceId: 'after-aborted-reload' },
    ]);

    // Genuine reload commits -> marks renderer not ready until next consumePendingEvents().
    sent.length = 0;
    lifecycle.reload();
    ipc.emit(WINDOW_SAVE_RESULT, { senderFrame }, lastSaveId, true);
    await flushMicrotasks();
    expect(reloadCount).toBe(1);
    controller.handleUrl('ziegel://source/during-reload');
    expect(sent).toEqual([]);
    expect(controller.consumePendingEvents()).toEqual([
      { kind: 'source', sourceId: 'during-reload' },
    ]);

    // Committed navigation (did-navigate) and renderer crash reset readiness too.
    contents.emit('did-navigate');
    controller.handleUrl('ziegel://source/after-did-navigate');
    expect(sent).toEqual([]);
    expect(controller.consumePendingEvents()).toEqual([
      { kind: 'source', sourceId: 'after-did-navigate' },
    ]);

    contents.emit('render-process-gone');
    controller.handleUrl('ziegel://source/after-crash');
    expect(sent).toEqual([]);
    expect(controller.consumePendingEvents()).toEqual([
      { kind: 'source', sourceId: 'after-crash' },
    ]);
  });

  test('re-queues events on send failures', () => {
    const sent: SyncDeepLinkEvent[] = [];
    let canSend = true;
    const controller = new DeepLinkController({
      focusOrCreateWindow: () => {},
      sendEvent: (event) => {
        if (!canSend) return false;
        sent.push(event);
        return true;
      },
    });

    controller.consumePendingEvents();
    canSend = false;
    controller.handleUrl('ziegel://join/token_after_destroy');
    expect(sent).toEqual([]);
    canSend = true;
    expect(controller.consumePendingEvents()).toEqual([
      { kind: 'join', token: 'token_after_destroy' },
    ]);
  });

  test('queues auth and billing links until SyncService is attached and surfaces errors', async () => {
    const sent: SyncDeepLinkEvent[] = [];
    let focusCalls = 0;
    const controller = new DeepLinkController({
      focusOrCreateWindow: () => {
        focusCalls += 1;
      },
      sendEvent: (event) => {
        sent.push(event);
        return true;
      },
    });
    controller.consumePendingEvents();

    controller.handleUrl(
      'ziegel://auth/callback?code=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    );
    controller.handleUrl('ziegel://billing/return?status=success');
    expect(sent).toEqual([]);
    expect(focusCalls).toBe(2);

    const account = mockAccount();
    const seenStatuses: BillingReturnStatus[] = [];
    controller.setSyncService({
      completeBrowserSignIn: async (code) => {
        if (code === 'yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy')
          throw new Error('Invalid handoff code');
        return account;
      },
      handleBillingReturn: async (status) => {
        seenStatuses.push(status);
        if (status === 'cancel') throw new Error('Billing refresh failed');
        return account;
      },
    });

    await flushMicrotasks();
    expect(seenStatuses).toEqual(['success']);
    expect(sent).toEqual([
      { kind: 'auth-completed', account },
      { kind: 'billing-return', status: 'success', account },
    ]);

    sent.length = 0;
    controller.handleUrl(
      'ziegel://auth/callback?code=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy',
    );
    controller.handleUrl('ziegel://billing/return?status=cancel');
    await flushMicrotasks();
    expect(sent).toEqual([
      { kind: 'auth-error', message: 'Invalid handoff code' },
      { kind: 'billing-error', message: 'Billing refresh failed' },
    ]);
  });

  test('focusWindow invokes focusOrCreateWindow for second-instance activation', () => {
    let focusCalls = 0;
    const controller = new DeepLinkController({
      focusOrCreateWindow: () => {
        focusCalls += 1;
      },
      sendEvent: () => true,
    });

    controller.focusWindow();
    expect(focusCalls).toBe(1);
    expect(controller.handleArgv(['/usr/bin/ziegel', '--flag'])).toBe(false);
    expect(focusCalls).toBe(1);
  });
});
