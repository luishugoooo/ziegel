import { randomBytes, randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  request,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { typstPreviewBridgeHtml } from '../shared/typst-preview-bridge';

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
  overflow-anchor: none;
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
html[data-dim-pages] .typst-page canvas,
html[data-dim-pages] svg.typst-doc > g.typst-page > :not(foreignObject, .tsel, :has(foreignObject, .tsel)),
html[data-dim-pages] svg.typst-doc g.typst-page :has(> .tsel) > :not(foreignObject, .tsel, :has(foreignObject, .tsel)) {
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

const upstreamPageGap =
  'const heightMargin = this.isContentPreview ? 6 * scale : 5 * scale;';
const ziegelPageGap =
  'const heightMargin = this.isContentPreview ? 6 * scale : 8 * scale;';

// Tinymist embeds its preview client in the release executable. Check the
// inline SVG renderer before patching its page geometry for source jumps.
export function patchPreviewPageGap(
  html: string,
  warn: (message: string) => void,
): string {
  const offset = html.indexOf(upstreamPageGap);
  if (
    offset >= 0 &&
    html.indexOf(upstreamPageGap, offset + upstreamPageGap.length) === -1
  ) {
    return html.replace(upstreamPageGap, ziegelPageGap);
  }
  warn(
    'Tinymist preview client is incompatible with the Ziegel page-gap patch. Expected one inline SVG renderer heightMargin expression. Source jump positions may be inaccurate.',
  );
  return html;
}

export function rewritePreviewHtml(
  html: string,
  sessionPath: string,
  warn = console.warn,
) {
  // Only offscreen placeholders use canvas. Set their resolution before
  // Tinymist allocates the first batch, keeping visible pages as SVG.
  return patchPreviewPageGap(html, warn)
    .replace(
      'svgDoc.setPartialRendering(true);',
      'svgDoc.impl.pixelPerPt = 1; svgDoc.setPartialRendering(true);',
    )
    .replace(
      /new URL\(\s*(['"])\/\1\s*,\s*window\.location\.href\s*\)/g,
      'new URL(window.location.pathname, window.location.href)',
    )
    .replace(
      /(<(?:script|link|img|source)\b[^>]*?\s(?:src|href)=["'])\/(?!\/)/gi,
      `$1${sessionPath}`,
    )
    .replace(
      /<head(?:\s[^>]*)?>/i,
      (head) => `${head}<base href="${sessionPath}">${typstPreviewBridgeHtml}`,
    )
    .replace(/<\/head>/i, `${previewStyle}</head>`);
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
  private warnedAboutPageGap = false;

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
            (message) => {
              if (this.warnedAboutPageGap) return;
              this.warnedAboutPageGap = true;
              console.warn(message);
            },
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
