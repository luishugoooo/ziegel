import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import {
  createWillQuitHandler,
  finishDesktopShutdown,
  installWindowLifecycle,
} from '../src/main/window-lifecycle';
import {
  WINDOW_SAVE_CANCEL,
  WINDOW_SAVE_READY,
  WINDOW_SAVE_REQUEST,
  WINDOW_SAVE_RESULT,
} from '../src/shared/ipc';

function windowFixture(timeoutMs?: number) {
  const ipc = new EventEmitter();
  const senderFrame = {};
  const actions: string[] = [];
  const messages: [string, number][] = [];
  const contents = Object.assign(new EventEmitter(), {
    ipc,
    mainFrame: senderFrame,
    reload: () => actions.push('reload'),
    reloadIgnoringCache: () => actions.push('force reload'),
    send: (channel: string, id: number) => messages.push([channel, id]),
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    close() {
      let prevented = false;
      this.emit('close', {
        preventDefault: () => {
          prevented = true;
        },
      });
      if (!prevented) actions.push('close');
    },
  });
  const lifecycle = installWindowLifecycle(
    window as unknown as BrowserWindow,
    () => actions.push('failed'),
    timeoutMs,
  );
  function quit() {
    let prevented = false;
    lifecycle.beforeQuit(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      quit,
    );
    if (!prevented) {
      window.close();
      actions.push('quit');
    }
  }
  ipc.emit(WINDOW_SAVE_READY, { senderFrame });
  return {
    actions,
    messages,
    window,
    contents,
    lifecycle,
    quit,
    reply(id: number, saved: boolean, frame = senderFrame) {
      ipc.emit(WINDOW_SAVE_RESULT, { senderFrame: frame }, id, saved);
    },
  };
}

test('native close and quit wait for the renderer before unloading', async () => {
  for (const action of ['close', 'quit'] as const) {
    const fixture = windowFixture();
    const request =
      action === 'quit' ? fixture.quit : () => fixture.window.close();
    request();
    request();
    expect(fixture.actions).toEqual([]);
    expect(fixture.messages).toEqual([[WINDOW_SAVE_REQUEST, 1]]);
    fixture.reply(1, true, {});
    await Promise.resolve();
    expect(fixture.actions).toEqual([]);
    fixture.reply(1, true);
    await Promise.resolve();
    expect(fixture.actions).toEqual(
      action === 'quit' ? ['close', 'quit'] : ['close'],
    );
  }
});

test('failed saves veto force reload and let the next request retry', async () => {
  const { lifecycle, actions, messages, reply } = windowFixture();
  lifecycle.reload(true);
  reply(1, false);
  await Promise.resolve();
  expect(actions).toEqual(['failed']);
  expect(messages).toEqual([
    [WINDOW_SAVE_REQUEST, 1],
    [WINDOW_SAVE_CANCEL, 1],
  ]);
  lifecycle.reload(true);
  reply(2, true);
  await Promise.resolve();
  expect(actions).toEqual(['failed', 'force reload']);
});

test('a renderer unload veto waits for a successful save before retrying reload', async () => {
  const { contents, actions, messages, reply } = windowFixture();
  contents.emit('will-prevent-unload', {
    preventDefault: () => actions.push('ignored veto'),
  });
  expect(messages).toEqual([[WINDOW_SAVE_REQUEST, 1]]);
  expect(actions).toEqual([]);
  reply(1, true);
  await Promise.resolve();
  expect(actions).toEqual(['reload']);
});

test('an unresponsive renderer retains its window and late replies cannot approve unload', async () => {
  const { window, actions, messages, reply } = windowFixture(5);
  window.close();
  await Bun.sleep(20);
  expect(messages).toEqual([
    [WINDOW_SAVE_REQUEST, 1],
    [WINDOW_SAVE_CANCEL, 1],
  ]);
  reply(1, true);
  await Promise.resolve();
  expect(actions).toEqual(['failed']);
});

test('shutdown stops Nosco before removing its sandbox', () => {
  const actions: string[] = [];
  finishDesktopShutdown(
    { dispose: () => actions.push('nosco') },
    { cleanup: () => actions.push('cleanup') },
  );
  expect(actions).toEqual(['nosco', 'cleanup']);
});

test('will-quit prevents first termination, runs cleanup once, and re-enters app.quit() cleanly', async () => {
  const events: string[] = [];
  let releaseDispose: (() => void) | undefined;
  let quitCalls = 0;

  const onWillQuit = createWillQuitHandler({
    disposeAsync: async () => {
      events.push('dispose:start');
      await new Promise<void>((resolve) => {
        releaseDispose = resolve;
      });
      events.push('dispose:end');
    },
    finalize: () => events.push('finalize'),
    quit: () => {
      quitCalls++;
      events.push('quit');
    },
    timeoutMs: 1_000,
  });

  // First will-quit prevents default and starts async cleanup.
  let prevented1 = false;
  onWillQuit({ preventDefault: () => (prevented1 = true) });
  expect(prevented1).toBe(true);
  expect(events).toEqual(['dispose:start']);

  // Re-entrant will-quit during shutdown still prevents default without duplicating cleanup.
  let preventedReentrant = false;
  onWillQuit({ preventDefault: () => (preventedReentrant = true) });
  expect(preventedReentrant).toBe(true);
  expect(events).toEqual(['dispose:start']);

  releaseDispose?.();
  await Bun.sleep(10);
  expect(events).toEqual(['dispose:start', 'dispose:end', 'finalize', 'quit']);
  expect(quitCalls).toBe(1);

  // Subsequent will-quit after shutdownComplete allows normal Electron termination.
  let prevented2 = false;
  onWillQuit({ preventDefault: () => (prevented2 = true) });
  expect(prevented2).toBe(false);
  expect(quitCalls).toBe(1);
});

test('will-quit defers app.quit() past the microtask checkpoint so Electron does not ignore it', async () => {
  let isQuitting = false;
  let didShutdown = false;
  let ignoredQuits = 0;

  const onWillQuit = createWillQuitHandler({
    disposeAsync: async () => {},
    finalize: () => {},
    quit: () => {
      if (isQuitting) {
        ignoredQuits++;
        return;
      }
      isQuitting = true;
      let prevented = false;
      onWillQuit({ preventDefault: () => (prevented = true) });
      if (prevented) {
        isQuitting = false;
      } else {
        didShutdown = true;
      }
    },
    timeoutMs: 1_000,
  });

  // Mirror Electron's Browser::NotifyAndShutdown(): is_quitting_ remains true
  // through Emit('will-quit') and its V8 microtask checkpoint before being
  // cleared when preventDefault() was called.
  isQuitting = true;
  let prevented = false;
  onWillQuit({ preventDefault: () => (prevented = true) });
  expect(prevented).toBe(true);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(ignoredQuits).toBe(0);
  expect(didShutdown).toBe(false);
  isQuitting = false;

  await Bun.sleep(10);
  expect(ignoredQuits).toBe(0);
  expect(didShutdown).toBe(true);
});

test('will-quit still completes quit when async cleanup fails, throws synchronously, or times out', async () => {
  let quitCalls = 0;
  const onWillQuitReject = createWillQuitHandler({
    disposeAsync: async () => {
      throw new Error('cleanup failed');
    },
    finalize: () => {},
    quit: () => {
      quitCalls++;
    },
    timeoutMs: 1_000,
  });

  let prevented = false;
  onWillQuitReject({ preventDefault: () => (prevented = true) });
  expect(prevented).toBe(true);
  await Bun.sleep(10);
  expect(quitCalls).toBe(1);

  let preventedAfter = false;
  onWillQuitReject({ preventDefault: () => (preventedAfter = true) });
  expect(preventedAfter).toBe(false);

  let syncThrowQuits = 0;
  const onWillQuitSyncThrow = createWillQuitHandler({
    disposeAsync: () => {
      throw new Error('sync failure');
    },
    finalize: () => {},
    quit: () => {
      syncThrowQuits++;
    },
    timeoutMs: 1_000,
  });
  onWillQuitSyncThrow({ preventDefault: () => {} });
  await Bun.sleep(10);
  expect(syncThrowQuits).toBe(1);

  // Hanging cleanup falls back to timeout so quit never hangs forever.
  let timeoutQuits = 0;
  const onWillQuitHang = createWillQuitHandler({
    disposeAsync: () => new Promise<void>(() => {}),
    finalize: () => {},
    quit: () => {
      timeoutQuits++;
    },
    timeoutMs: 20,
  });
  onWillQuitHang({ preventDefault: () => {} });
  await Bun.sleep(40);
  expect(timeoutQuits).toBe(1);
});
