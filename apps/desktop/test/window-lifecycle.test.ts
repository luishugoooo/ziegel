import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import {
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

test('shutdown stops Nosco before removing its sandbox and exiting Electron', () => {
  const actions: string[] = [];
  finishDesktopShutdown(
    { dispose: () => actions.push('nosco') },
    { cleanup: () => actions.push('cleanup') },
    () => actions.push('exit'),
  );
  expect(actions).toEqual(['nosco', 'cleanup', 'exit']);
});
