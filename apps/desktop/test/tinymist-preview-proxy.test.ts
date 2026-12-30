import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import {
  rewritePreviewHtml,
  TinymistPreviewProxy,
} from '../src/main/tinymist-preview-proxy';
import { typstPreviewBridgeHtml } from '../src/shared/typst-preview-bridge';
import { renderMockPreviewHtml } from '../src/ui-harness/preview-page';

const pinnedPageGap =
  'const heightMargin = this.isContentPreview ? 6 * scale : 5 * scale;';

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
          `<body><script>let urlObject = new URL("/", window.location.href); ${pinnedPageGap}</script></body></html>`,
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
  expect(html).toContain('var(--ziegel-page-filter, none)');
  expect(html).toContain('ziegel-preview-fade 900ms');
  expect(html).toContain('ziegel-typst-preview');
  const script = /<script id="ziegel-preview-bridge">([\s\S]*?)<\/script>/.exec(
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
  listeners.keydown({ ...shortcut, key: '=' });
  listeners.keydown({ ...shortcut, key: '-' });
  listeners.keydown({ ...shortcut, key: '0' });
  listeners.keydown({ ...shortcut, key: '2' });
  listeners.keydown({ ...shortcut, key: 'p' });
  listeners.keydown({ ...shortcut, shiftKey: true, key: 'B' });
  listeners.keydown({ ...shortcut, shiftKey: true, key: 'P' });
  listeners.keydown({ ...shortcut, shiftKey: true, key: 'T' });
  listeners.keydown({ ...shortcut, key: 'Tab' });
  listeners.keydown({ ...shortcut, altKey: true, key: 'ArrowRight' });
  listeners.keydown({ ...shortcut, key: '\\', repeat: true });
  listeners.keydown({ ...shortcut, key: 'w', isComposing: true });
  listeners.keydown({ ...shortcut, key: 'b' });
  listeners.keydown({ ...shortcut, key: 'k' });
  listeners.keydown({ ...shortcut, key: 'c' });
  listeners.keydown({ ...shortcut, key: 'a' });
  expect(messages).toEqual([
    ...['\\', '=', '-', '0', '2', 'p'].map((key) => ({
      source: 'ziegel-typst-preview',
      type: 'shortcut',
      key,
      code: undefined,
      ctrlKey: true,
      metaKey: undefined,
      shiftKey: undefined,
      altKey: undefined,
      repeat: undefined,
    })),
    ...['b', 'p', 't'].map((key) => ({
      source: 'ziegel-typst-preview',
      type: 'shortcut',
      key,
      code: undefined,
      ctrlKey: true,
      metaKey: undefined,
      shiftKey: true,
      altKey: undefined,
      repeat: undefined,
    })),
    {
      source: 'ziegel-typst-preview',
      type: 'shortcut',
      key: 'tab',
      code: undefined,
      ctrlKey: true,
      metaKey: undefined,
      shiftKey: undefined,
      altKey: undefined,
      repeat: undefined,
    },
    {
      source: 'ziegel-typst-preview',
      type: 'shortcut',
      key: 'arrowright',
      code: undefined,
      ctrlKey: true,
      metaKey: undefined,
      shiftKey: undefined,
      altKey: true,
      repeat: undefined,
    },
    {
      source: 'ziegel-typst-preview',
      type: 'shortcut',
      key: '\\',
      code: undefined,
      ctrlKey: true,
      metaKey: undefined,
      shiftKey: undefined,
      altKey: undefined,
      repeat: true,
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
      ws.addEventListener('open', () => ws.send('ziegel'), { once: true });
      ws.addEventListener('message', (event) => resolve(event.data), {
        once: true,
      });
      ws.addEventListener(
        'error',
        () => reject(new Error('Preview WebSocket handshake failed.')),
        { once: true },
      );
    });
    expect(echoed).toBe('ziegel');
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
  const html = rewritePreviewHtml('<head></head>', '/token/session/', () => {});
  const script = /<script id="ziegel-preview-bridge">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];
  if (!script) throw new Error('Missing preview bridge');
  const eventHandlers = new Map<string, (event?: object) => void>();
  const props = new Map<string, string>();
  const queued: Array<() => void> = [];
  const messages: object[] = [];
  let sourceJumps = 0;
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
      data: { type, source: 'ziegel-typst-preview', ...payload },
    });
  emit('DOMContentLoaded');
  queued.shift()?.();
  expect(impl.cachedDOMState.width).toBe(800);
  expect(messages).toEqual(
    expect.arrayContaining([
      { source: 'ziegel-typst-preview', type: 'ready' },
      { source: 'ziegel-typst-preview', type: 'render-status', ready: true },
      {
        source: 'ziegel-typst-preview',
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
  expect(props.get('--ziegel-canvas')).toBe('#123');
  expect(props.get('--ziegel-page-filter')).toBe('none');
  expect(props.get('--ziegel-svg-paper-shadow')).toBe(
    'drop-shadow(0 1px 3px rgb(0, 0, 0)) drop-shadow(0 2px 4px #222)',
  );
  expect(style.colorScheme).toBe('dark');
  container.handleTypstLocation();
  send('scroll-sync', { enabled: false });
  container.handleTypstLocation();
  expect(sourceJumps).toBe(1);
});

test('handles continuous pinch zoom smoothly and protects preview text selection', () => {
  const html = rewritePreviewHtml('<head></head>', '/token/session/', () => {});
  expect(html).toContain('scrollbar-gutter: stable;');
  expect(html).toContain('#typst-container { cursor: auto !important; }');
  expect(html).toContain('#typst-app .tsel span::selection');
  const script = /<script id="ziegel-preview-bridge">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];
  if (!script) throw new Error('Missing preview bridge');

  const windowHandlers = new Map<string, (event?: object) => void>();
  const docHandlers = new Map<string, (event?: object) => void>();
  const containerHandlers = new Map<string, (event?: object) => void>();
  const queued: Array<() => void> = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const messages: object[] = [];
  let rescales = 0;
  let viewportChanges = 0;
  let selectedText = '';

  let pageReads = 0;
  let gap = 16;
  let onPatch: (records: { target: object }[]) => void = () => {};
  const main = {
    clientWidth: 848,
    clientHeight: 600,
    scrollWidth: 1200,
    scrollHeight: 1146000,
    scrollLeft: 0,
    scrollTop: 900 * 1016,
    scrollTo({
      left = this.scrollLeft,
      top = this.scrollTop,
    }: ScrollToOptions) {
      this.scrollLeft = left;
      this.scrollTop = top;
    },
    addEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 848, height: 600 }),
  };
  const impl = {
    currentScaleRatio: 1,
    cachedDOMState: { width: 800 },
    retrieveDOMState: () => ({ width: 848 }),
    r: {
      rescale() {
        rescales++;
      },
    },
  };
  const style = { scale: '' };
  const svg = {
    tagName: 'svg',
    width: { baseVal: { value: 800 } },
    getAttribute: (name: string) => (name === 'data-width' ? '600' : null),
    children: Array.from({ length: 1000 }, (_, index) => ({
      classList: { contains: (name: string) => name === 'typst-page-inner' },
      getAttribute: () => String(index),
      getBoundingClientRect() {
        pageReads++;
        const scale = impl.currentScaleRatio * Number(style.scale || 1);
        return {
          left: 24 - main.scrollLeft,
          top: 24 + index * (1000 + gap) * scale - main.scrollTop,
          width: 800 * scale,
          height: 1000 * scale,
        };
      },
    })),
  };
  const container = {
    documents: [
      {
        impl,
        addViewportChange() {
          viewportChanges++;
          impl.cachedDOMState = impl.retrieveDOMState();
        },
      },
    ],
    addEventListener: (type: string, callback: (event?: object) => void) => {
      containerHandlers.set(type, callback);
    },
  };
  const elements: Record<string, object> = {
    'typst-container-main': main,
    'typst-container': container,
    'typst-app': { firstElementChild: svg, style },
  };
  const parent = { postMessage: (message: object) => messages.push(message) };
  runInNewContext(script, {
    addEventListener: (type: string, callback: (event?: object) => void) => {
      windowHandlers.set(type, callback);
    },
    document: {
      documentElement: { style: { setProperty() {}, colorScheme: '' } },
      getElementById: (id: string) => elements[id],
      addEventListener: (type: string, callback: (event?: object) => void) => {
        docHandlers.set(type, callback);
      },
    },
    getSelection: () => ({
      isCollapsed: selectedText.length === 0,
      toString: () => selectedText,
    }),
    parent,
    MutationObserver: class {
      constructor(callback: typeof onPatch) {
        onPatch = callback;
      }
      observe() {}
    },
    requestAnimationFrame: (callback: () => void) => queued.push(callback),
    setTimeout: (callback: () => void) => {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
  });

  docHandlers.get('DOMContentLoaded')?.();
  queued.shift()?.();
  viewportChanges = 0;

  pageReads = 0;
  // Coalesce all deltas into a single frame, without resizing the SVG.
  for (let i = 0; i < 3; i++) {
    let prevented = false;
    let stopped = false;
    windowHandlers.get('wheel')?.({
      ctrlKey: true,
      deltaMode: 0,
      deltaY: -4,
      clientX: 424,
      clientY: 324,
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation: () => {
        stopped = true;
      },
    });
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
  }
  queued.shift()?.();
  expect(pageReads).toBeLessThan(30);
  expect(rescales).toBe(0);
  expect(Number(style.scale)).toBeCloseTo(Math.exp(0.12));
  expect(viewportChanges).toBe(0);
  expect(impl.currentScaleRatio).toBe(1);
  expect(main.scrollLeft).toBeGreaterThan(0);
  expect(main.scrollTop).toBeGreaterThan(0);

  // After the pinch settles, zoom rounds to an integer and reconciles once.
  const settle = [...timers.values()].at(-1);
  expect(settle).toBeDefined();
  timers.clear();
  settle?.();
  queued.shift()?.();
  expect(viewportChanges).toBe(1);
  expect(rescales).toBe(1);
  expect(style.scale).toBe('');
  expect(impl.currentScaleRatio).toBe(1.13);
  gap = 16 / impl.currentScaleRatio;
  onPatch([{ target: svg }]);
  queued.shift()?.();
  const bounds = svg.children[900].getBoundingClientRect();
  expect(bounds.top + bounds.height * 0.3).toBeCloseTo(324);
  expect(bounds.left + bounds.width * 0.5).toBeCloseTo(424);
  expect(messages.at(-1)).toMatchObject({
    type: 'state',
    zoomMode: 'percent',
    zoomPercent: 113,
    pageNumber: 901,
    totalPages: 1000,
  });

  const { scrollLeft, scrollTop } = main;
  for (const [deltaX, deltaY] of [
    [1, 15],
    [12, 4],
  ]) {
    windowHandlers.get('wheel')?.({
      deltaMode: 0,
      deltaX,
      deltaY,
      timeStamp: 10,
      cancelable: true,
      preventDefault() {},
    });
  }
  expect(main.scrollLeft).toBe(scrollLeft);
  expect(main.scrollTop).toBe(scrollTop + 19);

  // Left-button mousedown on #typst-container blocks Tinymist's drag-pan hijack.
  let leftStopped = false;
  let middleStopped = false;
  containerHandlers.get('mousedown')?.({
    button: 0,
    stopImmediatePropagation: () => {
      leftStopped = true;
    },
  });
  containerHandlers.get('mousedown')?.({
    button: 1,
    stopImmediatePropagation: () => {
      middleStopped = true;
    },
  });
  expect(leftStopped).toBe(true);
  expect(middleStopped).toBe(false);

  // Dragging, active selection, or multi-click suppresses source-jump click propagation.
  let sourceJumps = 0;
  const clickTarget = {
    isConnected: true,
    closest: (selector: string) => (selector === '#typst-app' ? {} : null),
    parentElement: {
      sourceMappingHandler: () => {
        sourceJumps++;
      },
    },
  };
  const fireClick = (detail = 1) => {
    let stopped = false;
    windowHandlers.get('click')?.({
      target: clickTarget,
      clientX: 40,
      clientY: 50,
      button: 0,
      detail,
      stopPropagation: () => {
        stopped = true;
      },
    });
    return stopped;
  };
  windowHandlers.get('mousedown')?.({ button: 0, clientX: 10, clientY: 10 });
  windowHandlers.get('mousemove')?.({ clientX: 30, clientY: 10 });
  windowHandlers.get('mouseup')?.({});
  expect(fireClick(1)).toBe(true);
  expect(timers.size).toBe(0);

  selectedText = 'Typst';
  expect(fireClick(1)).toBe(true);
  expect(timers.size).toBe(0);
  selectedText = '';

  // Double-click cancels click 1's pending jump before click 2 selects the word.
  expect(fireClick(1)).toBe(true);
  expect(timers.size).toBe(1);
  windowHandlers.get('mousedown')?.({ button: 0, clientX: 40, clientY: 50 });
  expect(timers.size).toBe(0);
  expect(fireClick(2)).toBe(true);
  expect(sourceJumps).toBe(0);

  // Clean single-click invokes the source jump after the double-click window.
  expect(fireClick(1)).toBe(true);
  expect(timers.size).toBe(1);
  const replay = [...timers.values()][0];
  timers.clear();
  replay?.();
  expect(sourceJumps).toBe(1);
});

test('opens external HTML and SVG links without navigating the iframe', () => {
  const html = rewritePreviewHtml('<head></head>', '/token/session/', () => {});
  const script = /<script id="ziegel-preview-bridge">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];
  if (!script) throw new Error('Missing preview bridge');
  const listeners = new Map<string, (event: object) => void>();
  const messages: object[] = [];
  runInNewContext(script, {
    addEventListener: (type: string, callback: (event: object) => void) =>
      listeners.set(type, callback),
    document: { addEventListener() {} },
    parent: { postMessage: (message: object) => messages.push(message) },
  });

  function click(attribute: string, url: string, type = 'click') {
    const actions: string[] = [];
    listeners.get(type)?.({
      button: type === 'click' ? 0 : 1,
      detail: 1,
      target: {
        closest(selector: string) {
          expect(selector).toBe('a');
          return {
            getAttribute: (name: string) => (name === attribute ? url : null),
          };
        },
      },
      preventDefault: () => actions.push('prevent'),
      stopImmediatePropagation: () => actions.push('stop'),
    });
    return actions;
  }

  expect(click('href', 'https://example.com')).toEqual(['prevent', 'stop']);
  expect(click('xlink:href', 'http://example.com')).toEqual([
    'prevent',
    'stop',
  ]);
  expect(click('href', 'mailto:editor@example.com', 'auxclick')).toEqual([
    'prevent',
    'stop',
  ]);
  expect(click('xlink:href', '#loc-2x0x0')).toEqual([]);
  expect(click('href', 'javascript:void(0)')).toEqual(['prevent', 'stop']);
  expect(messages).toEqual(
    [
      'https://example.com',
      'http://example.com',
      'mailto:editor@example.com',
    ].map((url) => ({
      source: 'ziegel-typst-preview',
      type: 'open-external',
      url,
    })),
  );
});

test('checks the embedded page-gap signature and reports absent or ambiguous matches', () => {
  const rule = pinnedPageGap;
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const original = `<head></head><script>${rule}</script>`;
  expect(rewritePreviewHtml(original, '/token/session/', warn)).toContain(
    'const heightMargin = this.isContentPreview ? 6 * scale : 8 * scale;',
  );
  expect(warnings).toEqual([]);
  for (const script of ['', rule + rule]) {
    const html = rewritePreviewHtml(
      `<head></head><script>${script}</script>`,
      '/token/session/',
      warn,
    );
    expect(html).toContain(`<script>${script}</script>`);
    expect(html).toContain(typstPreviewBridgeHtml);
  }
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain('incompatible with the Ziegel page-gap patch');
  expect(renderMockPreviewHtml()).toContain(typstPreviewBridgeHtml);
});
