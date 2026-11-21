import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import {
  rewritePreviewHtml,
  TinymistPreviewProxy,
} from '../src/main/tinymist-preview-proxy';

let proxy: TinymistPreviewProxy;
const servers: ReturnType<typeof createServer>[] = [];

beforeEach(() => {
  proxy = new TinymistPreviewProxy();
});
afterEach(async () => {
  proxy.dispose();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(server: ReturnType<typeof createServer>) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('gates each session and rewrites preview HTML and asset URLs', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/asset.js?version=1') {
      response
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end('export {}');
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        '<!doctype html><html><head><script type="module" src="/asset.js"></script></head>' +
          '<body><script>let urlObject = new URL("/", window.location.href);</script></body></html>',
      );
  });
  const port = await listen(server);
  const id = proxy.createSession();
  const url = new URL(await proxy.setUpstream(id, `127.0.0.1:${port}`, port));
  const token = url.pathname.split('/')[1];
  expect(token).toMatch(/^[\w-]{32}$/);
  expect((await fetch(url.origin)).status).toBe(403);
  expect((await fetch(new URL(`/wrong/${id}/`, url))).status).toBe(403);
  expect((await fetch(new URL(`/${token}/missing/`, url))).status).toBe(404);
  const secondProxy = new TinymistPreviewProxy();
  try {
    expect(
      new URL(
        await secondProxy.setUpstream(
          secondProxy.createSession(),
          `127.0.0.1:${port}`,
          port,
        ),
      ).pathname.split('/')[1],
    ).not.toBe(token);
  } finally {
    secondProxy.dispose();
  }

  const response = await fetch(url);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain(`<base href="${url.pathname}">`);
  expect(html).toContain(`src="${url.pathname}asset.js"`);
  expect(html).toContain(
    'new URL(window.location.pathname, window.location.href)',
  );
  expect(html).toContain('#typst-top-toolbar, #typst-help-panel');
  expect(html).toContain('var(--maple-page-filter, none)');
  expect(html).toContain('maple-preview-fade 900ms');
  expect(html).toContain('maple-typst-preview');
  const script = /<script id="maple-preview-bridge">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];
  expect(script).toBeDefined();
  const listeners: Record<string, (event: object) => void> = {};
  const postMessage = (message: object) => messages.push(message);
  const messages: object[] = [];
  runInNewContext(script ?? '', {
    addEventListener: (type: string, callback: (event: object) => void) => {
      listeners[type] = callback;
    },
    document: { addEventListener() {} },
    navigator: { platform: 'Linux' },
    parent: { postMessage },
  });
  const shortcut = {
    ctrlKey: true,
    preventDefault() {},
    stopImmediatePropagation() {},
  };
  listeners.keydown({ ...shortcut, key: '\\' });
  listeners.keydown({ ...shortcut, key: 'c' });
  expect(messages).toEqual([
    {
      source: 'maple-typst-preview',
      type: 'shortcut',
      key: '\\',
      shiftKey: undefined,
      altKey: undefined,
    },
  ]);

  const asset = await fetch(new URL('asset.js?version=1', url));
  expect(await asset.text()).toBe('export {}');
  proxy.suspendSession(id);
  expect((await fetch(url)).status).toBe(503);
  proxy.removeSession(id);
  expect((await fetch(url)).status).toBe(404);
});

test('proxies bidirectional WebSocket frames with loopback Host and Origin', async () => {
  const server = createServer();
  let observed: unknown;
  server.on('upgrade', (request, socket) => {
    observed = {
      host: request.headers.host,
      origin: request.headers.origin,
      path: request.url,
    };
    const accept = createHash('sha1')
      .update(
        `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (frame: Buffer) => {
      const mask = frame.subarray(2, 6);
      const data = Buffer.from(frame.subarray(6, 6 + (frame[1] & 127)));
      data.forEach((byte, index) => {
        data[index] = byte ^ mask[index % 4];
      });
      socket.write(Buffer.concat([Buffer.from([0x81, data.length]), data]));
    });
    socket.on('end', () => socket.destroy());
  });
  const port = await listen(server);
  const url = await proxy.setUpstream(
    proxy.createSession(),
    '127.0.0.1:1',
    port,
  );
  const ws = new WebSocket(url.replace(/^http:/, 'ws:'));
  try {
    const echoed = await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => ws.send('maple'), { once: true });
      ws.addEventListener('message', (event) => resolve(event.data), {
        once: true,
      });
      ws.addEventListener(
        'error',
        () => reject(new Error('Preview WebSocket handshake failed.')),
        { once: true },
      );
    });
    expect(echoed).toBe('maple');
    expect(observed).toEqual({
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      path: '/',
    });

    const rejected = new WebSocket(
      new URL('/invalid', url.replace(/^http:/, 'ws:')),
    );
    await new Promise<void>((resolve, reject) => {
      rejected.addEventListener('error', () => resolve(), { once: true });
      rejected.addEventListener(
        'open',
        () => {
          rejected.close();
          reject(new Error('Invalid token accepted.'));
        },
        { once: true },
      );
    });
  } finally {
    ws.close();
  }
});

test('drives the pinned preview document, theme and scroll sync through the bridge', () => {
  const html = rewritePreviewHtml('<head></head>', '/token/session/');
  const script = /<script id="maple-preview-bridge">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];
  if (!script) throw new Error('Missing preview bridge');
  const eventHandlers = new Map<string, (event?: object) => void>();
  const props = new Map<string, string>();
  const queued: Array<() => void> = [];
  const messages: object[] = [];
  let sourceJumps = 0;
  let explicitJumps = 0;
  const main = {
    clientWidth: 848,
    clientHeight: 600,
    addEventListener() {},
    getBoundingClientRect: () => ({ top: 0 }),
  };
  const page = {
    firstElementChild: null,
    getAttribute: (name: string) => (name === 'data-page-width' ? '600' : '0'),
    getBoundingClientRect: () => ({ bottom: 800 }),
    scrollIntoView() {
      explicitJumps++;
    },
  };
  const impl = {
    currentScaleRatio: 1,
    cachedDOMState: { width: 848 },
    retrieveDOMState: () => ({ width: 848 }),
  };
  const container = {
    documents: [
      {
        impl,
        kModule: { retrievePagesInfo: () => [{ width: 600 }] },
        addViewportChange() {
          impl.cachedDOMState = impl.retrieveDOMState();
        },
      },
    ],
    handleTypstLocation() {
      sourceJumps++;
    },
  };
  const parent = { postMessage: (message: object) => messages.push(message) };
  const style = {
    setProperty: (key: string, value: string) => props.set(key, value),
    colorScheme: '',
  };
  const elements: Record<string, object> = {
    'typst-container-main': main,
    'typst-container': container,
    'typst-app': {},
  };
  const listen = (event: string, callback: (payload?: object) => void) => {
    eventHandlers.set(event, callback);
  };
  runInNewContext(script, {
    addEventListener: listen,
    document: {
      documentElement: { style },
      getElementById: (id: string) => elements[id],
      querySelectorAll: () => [page],
      addEventListener: listen,
    },
    parent,
    MutationObserver: class {
      observe() {}
    },
    requestAnimationFrame: (callback: () => void) => queued.push(callback),
  });
  const emit = (type: string, data?: object) => {
    const handler = eventHandlers.get(type);
    if (!handler) throw new Error(`Missing ${type} listener`);
    handler(data);
  };
  const send = (type: string, payload: object) =>
    emit('message', {
      source: parent,
      data: { type, source: 'maple-typst-preview', ...payload },
    });
  emit('DOMContentLoaded');
  queued.shift()?.();
  expect(impl.cachedDOMState.width).toBe(800);
  expect(messages).toEqual(
    expect.arrayContaining([
      { source: 'maple-typst-preview', type: 'ready' },
      { source: 'maple-typst-preview', type: 'render-status', ready: true },
      {
        source: 'maple-typst-preview',
        type: 'state',
        pageNumber: 1,
        totalPages: 1,
        zoomMode: 'width',
        zoomPercent: 100,
      },
    ]),
  );
  send('zoom', { mode: 'percent', value: 125 });
  queued.shift()?.();
  expect(impl.currentScaleRatio).toBe(1.25);
  expect(messages.at(-1)).toMatchObject({
    type: 'state',
    zoomMode: 'percent',
    zoomPercent: 125,
  });
  send('theme', {
    tokens: {
      dark: true,
      dimPagesInDark: false,
      canvas: '#123',
      shadowPaper: '0 1px 3px rgb(0, 0, 0), 0 2px 4px #222',
      pageFilter: 'brightness(.9)',
    },
  });
  expect(props.get('--maple-canvas')).toBe('#123');
  expect(props.get('--maple-page-filter')).toBe('none');
  expect(props.get('--maple-svg-paper-shadow')).toBe(
    'drop-shadow(0 1px 3px rgb(0, 0, 0)) drop-shadow(0 2px 4px #222)',
  );
  expect(style.colorScheme).toBe('dark');
  container.handleTypstLocation();
  send('scroll-sync', { enabled: false });
  container.handleTypstLocation();
  send('jump-page', { page: 1 });
  expect(sourceJumps).toBe(1);
  expect(explicitJumps).toBe(1);
});
