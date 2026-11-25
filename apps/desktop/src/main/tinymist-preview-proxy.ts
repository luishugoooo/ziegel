import { randomBytes, randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  request,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { ZIEGEL_PREVIEW_SOURCE } from '../shared/typst-preview-bridge';

const previewStyle = `<style id="ziegel-preview-style">
:root, html, body, #typst-app {
  --typst-preview-background-color: var(--ziegel-canvas, #f4efe9);
  background: var(--typst-preview-background-color) !important;
}
#typst-top-toolbar, #typst-help-panel { display: none !important; }
#typst-container-main {
  box-sizing: border-box;
  padding: 24px;
  overflow: auto !important;
  scrollbar-gutter: stable;
  scrollbar-color: var(--ziegel-scrollbar, #a99688) transparent;
  scrollbar-width: thin;
}
#typst-container { cursor: auto !important; }
.typst-doc[data-render-mode="canvas"] {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}
.typst-doc[data-render-mode="canvas"] > .typst-page {
  margin: 0 !important;
  background: var(--ziegel-paper, white);
  box-shadow: var(--ziegel-shadow-paper, 0 2px 8px #0002);
}
.typst-page-inner {
  fill: var(--ziegel-paper, white);
  filter: var(--ziegel-svg-paper-shadow, drop-shadow(0 1px 2px #0003));
}
.typst-page canvas, svg.typst-doc > g.typst-page > :not(foreignObject, .tsel, :has(foreignObject, .tsel)),
svg.typst-doc g.typst-page :has(> .tsel) > :not(foreignObject, .tsel, :has(foreignObject, .tsel)) {
  filter: var(--ziegel-page-filter, none);
}
#typst-app .tsel, #typst-app .tsel span { cursor: text; }
#typst-app .tsel::selection, #typst-app .tsel ::selection, #typst-app .tsel span::selection {
  color: transparent !important;
  background: var(--ziegel-pdf-selection, #d99c7c70) !important;
}
.hover .typst-text, .typst-text:hover {
  --glyph_fill: inherit !important;
  --glyph_stroke: inherit !important;
}
.typst-jump-ripple, .ziegel-preview-flash {
  border: 0 !important;
  outline: 1.5px solid color-mix(in oklab, var(--ziegel-primary, #a74430) 50%, transparent);
  border-radius: 2px !important;
  width: 12px !important;
  height: 12px !important;
  margin: -6px !important;
  pointer-events: none;
  animation: ziegel-preview-fade 900ms ease-out both !important;
}
@keyframes ziegel-preview-fade { to { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .typst-jump-ripple, .ziegel-preview-flash { animation-timing-function: steps(1, end) !important; }
}
</style>`;

// Runs in the preview iframe, before Tinymist's module installs its event handlers.
const previewBridge = `<script id="ziegel-preview-bridge">
(() => {
  const source = ${JSON.stringify(ZIEGEL_PREVIEW_SOURCE)};
  const send = (type, data = {}) => parent.postMessage({ source, type, ...data }, '*');
  const MIN_ZOOM = 50, MAX_ZOOM = 400;
  const clampZoom = value => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
  const theme = { canvas:'canvas', paper:'paper', shadowPaper:'shadow-paper', pageFilter:'page-filter',
    scrollbar:'scrollbar', pdfSelection:'pdf-selection', primary:'primary' };
  let mode = 'width', percent = 100, requested = 100, sync = true, frame = 0, previous = '', rendered;
  let pinchTimer, clickTimer, lastPointer, down = null, dragged = false;
  const configured = new WeakSet();
  const byId = (id) => document.getElementById(id);
  const pages = () => [...document.querySelectorAll(
    '#typst-app .typst-page-inner, #typst-app .typst-doc[data-render-mode="canvas"] > .typst-page')];
  function metrics() {
    const main = byId('typst-container-main'), container = byId('typst-container');
    if (!main || !container) return null;
    const doc = container.documents?.at(-1), renderer = doc?.impl ?? doc, visiblePages = pages();
    const info = doc?.kModule?.retrievePagesInfo() ?? [];
    const width = Math.max(...info.map(page => page.width), ...visiblePages.map(page =>
      Number((page.firstElementChild ?? page).getAttribute('data-page-width'))), 0);
    const availableWidth = Math.max(1, main.clientWidth - 48);
    const fit = width ? 100 * availableWidth / (width * 4 / 3) : 100;
    if (renderer && width && !configured.has(doc)) {
      const retrieve = renderer.retrieveDOMState.bind(renderer);
      renderer.retrieveDOMState = () => { const state = retrieve(); return { ...state, width: Math.max(1, state.width - 48) }; };
      configured.add(doc);
    }
    return { main, container, doc, renderer, visiblePages, info, width, availableWidth, fit };
  }
  const canRescale = (renderer) => typeof renderer?.r?.rescale === 'function';
  const hasSelection = () => {
    const selection = typeof getSelection === 'function' ? getSelection() : null;
    return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0);
  };
  function applyScale(m, syncOnly) {
    const { doc, renderer, width, availableWidth, fit } = m;
    if (!renderer || !width) return false;
    const ratio = mode === 'width' ? 1 : requested / fit;
    if (Math.abs(renderer.currentScaleRatio - ratio) <= 0.00001 && renderer.cachedDOMState?.width === availableWidth) {
      return false;
    }
    renderer.currentScaleRatio = ratio;
    if (syncOnly && canRescale(renderer)) {
      renderer.cachedDOMState = renderer.retrieveDOMState();
      renderer.r.rescale();
      return true;
    }
    doc.addViewportChange();
    return true;
  }
  function anchorZoom(m, point, syncOnly) {
    const { main } = m;
    const target = byId('typst-app')?.firstElementChild;
    const before = target?.getBoundingClientRect?.();
    const view = main.getBoundingClientRect();
    const px = point?.x ?? view.left + view.width / 2;
    const py = point?.y ?? view.top + view.height / 3;
    const rx = before && before.width > 0 ? (px - before.left) / before.width : null;
    const ry = before && before.height > 0 ? (py - before.top) / before.height : null;
    const synced = syncOnly && canRescale(m.renderer);
    applyScale(m, syncOnly);
    if (!target || rx === null || ry === null) return;
    const applyScroll = () => {
      const after = target.getBoundingClientRect();
      if (after.width > 0 && after.height > 0) {
        main.scrollLeft += after.left + after.width * rx - px;
        main.scrollTop += after.top + after.height * ry - py;
      }
    };
    if (synced) applyScroll();
    else requestAnimationFrame(applyScroll);
  }
  const clearPinch = () => { if (pinchTimer !== undefined) { clearTimeout(pinchTimer); pinchTimer = undefined; } };
  const clearClick = () => { if (clickTimer !== undefined) { clearTimeout(clickTimer); clickTimer = undefined; } };
  function update() {
    frame = 0;
    const m = metrics();
    if (!m) return;
    const { main, visiblePages, info, fit } = m;
    percent = mode === 'width' ? Math.round(fit) : Math.round(requested);
    if (!pinchTimer) applyScale(m, false);
    const anchor = main.getBoundingClientRect().top + main.clientHeight * 0.35;
    let index = visiblePages.findIndex(page => page.getBoundingClientRect().bottom > anchor);
    if (index < 0) index = Math.max(0, visiblePages.length - 1);
    const page = visiblePages[index], totalPages = info.length || visiblePages.length;
    const pageNumber = Number(page?.getAttribute('data-page-number') ?? index) + 1;
    const state = { pageNumber, totalPages, zoomMode: mode, zoomPercent: percent };
    const key = JSON.stringify(state);
    if (key !== previous) { previous = key; send('state', state); }
    const ready = visiblePages.length > 0;
    if (rendered !== ready) { rendered = ready; send('render-status', { ready }); }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  addEventListener('message', ({ source: sender, data }) => {
    if (sender !== parent || data?.source !== source) return;
    if (data.type === 'theme') {
      const style = document.documentElement.style;
      for (const [key, variable] of Object.entries(theme)) style.setProperty('--ziegel-' + variable, data.tokens[key]);
      const shadow = data.tokens.shadowPaper?.split(/,(?![^()]*\\))/).map(part => 'drop-shadow(' + part.trim() + ')').join(' ');
      if (shadow) style.setProperty('--ziegel-svg-paper-shadow', shadow);
      if (!data.tokens.dark || !data.tokens.dimPagesInDark) style.setProperty('--ziegel-page-filter', 'none');
      style.colorScheme = data.tokens.dark ? 'dark' : 'light';
    } else if (data.type === 'zoom') {
      clearPinch();
      mode = data.mode;
      requested = data.value > 0 ? clampZoom(data.value) : percent;
      const m = metrics();
      if (m) {
        anchorZoom(m, null, true);
        if (canRescale(m.renderer)) m.doc?.addViewportChange?.();
      }
      schedule();
    } else if (data.type === 'scroll-sync') sync = data.enabled;
  });
  addEventListener('keydown', event => {
    if (event.isComposing) return;
    const key = event.key.toLowerCase(), mod = /mac/i.test(navigator.platform) ? event.metaKey : event.ctrlKey;
    const isCtrlTab = event.ctrlKey && !event.metaKey && !event.altKey && key === 'tab';
    const isPaneMove = mod && event.altKey && !event.shiftKey && (key === 'arrowleft' || key === 'arrowright');
    const isModShortcut = mod && !event.altKey && ((!event.shiftKey && ['s','k','p','b','n','w',',','\\\\','1','2','3','4','5','6','7','8','9'].includes(key))
        || ['=', '+', '-', '0'].includes(key)
        || (event.shiftKey && (key === 'v' || event.code === 'BracketLeft' || event.code === 'BracketRight')));
    if (isModShortcut || isCtrlTab || isPaneMove) {
      event.preventDefault(); event.stopImmediatePropagation();
      send('shortcut', { key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey, repeat: event.repeat });
    } else if (key.startsWith('arrow') || key === ' ' || ['?', 'o', 'g', 'h', 'j', 'k', 'l', 't'].includes(key)) {
      event.stopImmediatePropagation();
    }
  }, true);
  addEventListener('mousedown', event => {
    clearClick();
    if (event.button !== 0) return;
    down = { x: event.clientX, y: event.clientY };
    dragged = false;
  }, true);
  addEventListener('mousemove', event => {
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) dragged = true;
  }, true);
  addEventListener('mouseup', () => { down = null; }, true);
  addEventListener('blur', () => { clearClick(); down = null; dragged = false; });
  function handleLink(event, allowNavigation) {
    const anchor = event.target?.closest?.('a');
    if (!anchor) return false;
    const href = (anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href'))?.trim();
    if (href == null) return false;
    if (allowNavigation && href.startsWith('#')) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (allowNavigation && /^(https?:|mailto:)/i.test(href)) send('open-external', { url: href });
    return true;
  }
  addEventListener('auxclick', event => {
    handleLink(event, event.button === 1);
  }, true);
  addEventListener('click', event => {
    clearClick();
    const suppress = dragged || hasSelection() || event.detail > 1;
    dragged = false;
    if (handleLink(event, !suppress)) return;
    const target = event.target;
    const app = target?.closest?.('#typst-app');
    if (!app) return;
    event.stopPropagation();
    if (suppress) return;
    // Delay only Tinymist's source jump so a double-click can select text.
    let root = target;
    while (root && !root.sourceMappingHandler) root = root.parentElement;
    if (!root) return;
    clickTimer = setTimeout(() => {
      clickTimer = undefined;
      if (hasSelection() || target.isConnected === false) return;
      root.sourceMappingHandler?.(event);
    }, 240);
  }, true);
  addEventListener('wheel', event => {
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const m = metrics();
    if (!m) return;
    const current = mode === 'width' ? m.fit : requested;
    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * 100 : event.deltaY;
    const clamped = Math.max(-25, Math.min(25, pixels));
    const next = clampZoom(current * Math.exp(-clamped * 0.01));
    if (Math.abs(next - current) < 0.001 && mode === 'percent') return;
    mode = 'percent';
    requested = next;
    lastPointer = { x: event.clientX, y: event.clientY };
    anchorZoom(m, lastPointer, true);
    schedule();
    clearPinch();
    pinchTimer = setTimeout(() => {
      pinchTimer = undefined;
      const settled = metrics();
      if (!settled) return;
      const rounded = Math.round(requested);
      if (Math.abs(rounded - requested) > 0.001) {
        requested = rounded;
        anchorZoom(settled, lastPointer, true);
      }
      settled.doc?.addViewportChange?.();
      schedule();
    }, 140);
  }, { capture: true, passive: false });
  document.addEventListener('DOMContentLoaded', () => {
    const container = byId('typst-container'), main = byId('typst-container-main'), app = byId('typst-app');
    container?.addEventListener?.('mousedown', event => {
      if (event.button === 0) event.stopImmediatePropagation();
    });
    if (container && typeof container.handleTypstLocation === 'function') {
      const jump = container.handleTypstLocation;
      container.handleTypstLocation = function (...args) { if (sync) return jump.apply(this, args); };
    }
    if (app) new MutationObserver(schedule).observe(app, { childList: true, subtree: true });
    main?.addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    send('ready'); schedule();
  });
})();
</script>`;

export function rewritePreviewHtml(html: string, sessionPath: string) {
  return (
    html
      .replace(
        /new URL\(\s*(['"])\/\1\s*,\s*window\.location\.href\s*\)/g,
        'new URL(window.location.pathname, window.location.href)',
      )
      // The bundled SVG renderer computes page geometry, including the gap used for source jumps.
      .replace(
        'const heightMargin = this.isContentPreview ? 6 * scale : 5 * scale;',
        'const heightMargin = this.isContentPreview ? 6 * scale : 8 * scale;',
      )
      .replace(
        /(<(?:script|link|img|source)\b[^>]*?\s(?:src|href)=["'])\/(?!\/)/gi,
        `$1${sessionPath}`,
      )
      .replace(
        /<head(?:\s[^>]*)?>/i,
        (head) => `${head}<base href="${sessionPath}">${previewBridge}`,
      )
      .replace(/<\/head>/i, `${previewStyle}</head>`)
  );
}

interface Session {
  revision: number;
  staticPort?: number;
  dataPort?: number;
  sockets: Set<Duplex>;
}

export class TinymistPreviewProxy {
  private readonly token = randomBytes(24).toString('base64url');
  private readonly sessions = new Map<string, Session>();
  private readonly connections = new Set<Duplex>();
  private readonly server = createServer((incoming, outgoing) =>
    this.handleHttp(incoming, outgoing),
  );
  private listening?: Promise<number>;
  private disposed = false;

  constructor() {
    this.server.on('upgrade', (incoming, socket, head) =>
      this.handleUpgrade(incoming, socket, head),
    );
    this.server.on('connection', (socket) => {
      this.connections.add(socket);
      socket.once('close', () => this.connections.delete(socket));
    });
  }

  private listen() {
    if (!this.listening) {
      this.listening = new Promise<number>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', () => {
          this.server.off('error', reject);
          const address = this.server.address();
          if (this.disposed || !address || typeof address === 'string')
            reject(new Error('The preview proxy is unavailable.'));
          else resolve(address.port);
        });
      }).catch((error) => {
        this.listening = undefined;
        throw error;
      });
    }
    return this.listening;
  }

  createSession() {
    if (this.disposed) throw new Error('The preview proxy is disposed.');
    const id = randomUUID();
    this.sessions.set(id, { revision: 0, sockets: new Set() });
    return id;
  }

  async setUpstream(id: string, address: string, dataPort: number) {
    const staticPort = Number(/^127\.0\.0\.1:(\d+)$/.exec(address)?.[1]);
    if (
      ![staticPort, dataPort].every(
        (port) => Number.isInteger(port) && port > 0 && port <= 65535,
      )
    ) {
      throw new Error('Tinymist returned an invalid preview address.');
    }
    const session = this.sessions.get(id);
    if (!session) throw new Error('The preview session is closed.');
    const revision = session.revision;
    const port = await this.listen();
    if (session.revision !== revision)
      throw new Error('The preview upstream changed.');
    session.staticPort = staticPort;
    session.dataPort = dataPort;
    return `http://127.0.0.1:${port}/${this.token}/${id}/`;
  }

  suspendSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.revision++;
    session.staticPort = undefined;
    session.dataPort = undefined;
    for (const socket of session.sockets) socket.destroy();
    session.sockets.clear();
  }

  removeSession(id: string) {
    this.suspendSession(id);
    this.sessions.delete(id);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of this.sessions.keys()) this.removeSession(id);
    this.server.close();
    for (const socket of this.connections) socket.destroy();
  }

  private route(target = '') {
    const match = /^\/([^/?]+)\/([^/?]+)(\/[^#]*)$/.exec(target);
    if (match?.[1] !== this.token) return { status: 403 } as const;
    const [, , id, path] = match;
    const session = this.sessions.get(id);
    if (!session) return { status: 404 } as const;
    if (!session.staticPort || !session.dataPort)
      return { status: 503 } as const;
    return {
      status: 200,
      path,
      sessionPath: `/${this.token}/${id}/`,
      session,
      staticPort: session.staticPort,
      dataPort: session.dataPort,
    } as const;
  }

  private handleHttp(incoming: IncomingMessage, outgoing: ServerResponse) {
    const route = this.route(incoming.url);
    outgoing.setHeader('Cache-Control', 'no-store');
    outgoing.setHeader('Referrer-Policy', 'no-referrer');
    if (route.status !== 200 || incoming.method !== 'GET') {
      outgoing.writeHead(route.status !== 200 ? route.status : 405).end();
      return;
    }
    const upstream = request(
      { hostname: '127.0.0.1', port: route.staticPort, path: route.path },
      (response) => {
        const status = response.statusCode ?? 502;
        const type =
          response.headers['content-type'] ??
          (route.path === '/' ? 'text/html' : 'application/octet-stream');
        response.on('error', () => outgoing.destroy());
        if (!type.includes('text/html') || status !== 200) {
          outgoing.writeHead(status, { 'Content-Type': type });
          response.pipe(outgoing);
          return;
        }
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const html = rewritePreviewHtml(
            Buffer.concat(chunks).toString('utf8'),
            route.sessionPath,
          );
          outgoing
            .writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
            .end(html);
        });
      },
    );
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502).end();
      else outgoing.destroy();
    });
    outgoing.on('close', () => upstream.destroy());
    upstream.end();
  }

  private handleUpgrade(
    incoming: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) {
    const route = this.route(incoming.url);
    socket.on('error', () => socket.destroy());
    if (
      route.status !== 200 ||
      incoming.headers.upgrade?.toLowerCase() !== 'websocket' ||
      incoming.method !== 'GET'
    ) {
      socket.end(
        `HTTP/1.1 ${route.status !== 200 ? route.status : 400} Preview unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const address = `127.0.0.1:${route.dataPort}`;
    const headers: Record<string, string | string[]> = {
      Host: address,
      Origin: `http://${address}`,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
    };
    for (const name of [
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
    ]) {
      const value = incoming.headers[name];
      if (value) headers[name] = value;
    }
    const upstream = request({
      hostname: '127.0.0.1',
      port: route.dataPort,
      path: route.path,
      headers,
    });
    route.session.sockets.add(socket);
    socket.once('close', () => {
      route.session.sockets.delete(socket);
      upstream.destroy();
    });
    upstream.once('error', () => socket.destroy());
    upstream.once('response', (response) => {
      response.resume();
      socket.destroy();
    });
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.once('upgrade', (response, peer, buffered) => {
      peer.setTimeout(0);
      peer.on('error', () => socket.destroy());
      peer.once('close', () => socket.destroy());
      socket.once('close', () => peer.destroy());
      if (socket.destroyed) {
        peer.destroy();
        return;
      }
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        lines.push(
          `${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`,
        );
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (buffered.length) socket.write(buffered);
      if (head.length) peer.write(head);
      socket.pipe(peer).pipe(socket);
    });
    upstream.end();
  }
}
